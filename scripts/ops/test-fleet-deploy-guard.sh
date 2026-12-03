#!/usr/bin/env bash
# Offline tests for fleet-deploy-guard.sh (OPS-996).
#
# Stubs curl and docker on PATH so the guard runs against fixtures:
#   FIXTURE_API=empty|queued|down   what GET /api/v1/deployments returns
#   FIXTURE_DB=queued|empty|fail    what the coolify-db psql query returns
#
# Cases prove: the guard engages via the database fallback when the API
# silently returns an empty list (the OPS-996 failure), engages via the API
# when the API works, fails loudly when no source can see deployments,
# passes quietly when both sources agree the queue is empty, stamps its
# last_ok heartbeat, and its --self-test reports blindness.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
GUARD="${SCRIPT_DIR}/fleet-deploy-guard.sh"
[[ -f "$GUARD" ]] || { echo "missing $GUARD"; exit 1; }

PASS=0
FAIL=0
ok()   { PASS=$((PASS + 1)); echo "ok  $1"; }
bad()  { FAIL=$((FAIL + 1)); echo "FAIL $1"; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAKEBIN="$WORK/bin"
mkdir -p "$FAKEBIN"

cat > "$FAKEBIN/curl" <<'EOF'
#!/usr/bin/env bash
# Fake curl: only the guard's calls are modelled.
args="$*"
case "$args" in
  *"/api/v1/deployments/"*"/cancel"*) printf '{}'; exit 0 ;;
  *"/api/v1/deployments"*)
    case "${FIXTURE_API:-empty}" in
      queued) printf '{"0":{"deployment_uuid":"q-api-001","status":"queued","application_uuid":"app-uuid-1","application_name":"TestApp","created_at":"2026-09-02T00:00:00","force_rebuild":false}}' ;;
      *) printf '[]' ;;
    esac
    exit 0 ;;
  *"/api/v1/deploy"*) printf '{"deployments":[{"deployment_uuid":"new-deploy-001"}]}'; exit 0 ;;
  *) printf '{}'; exit 0 ;;
esac
EOF

cat > "$FAKEBIN/docker" <<'EOF'
#!/usr/bin/env bash
# Fake docker: models `docker exec coolify-db psql ...` output (pipe rows).
case "${FIXTURE_DB:-fail}" in
  queued) printf 'q-db-001|queued|app-uuid-1|TestApp|2026-09-02T00:00:00|f\n' ;;
  empty)  : ;;
  *) exit 1 ;;
esac
exit 0
EOF
chmod +x "$FAKEBIN/curl" "$FAKEBIN/docker"

# logger may not exist in the test env; the guard tolerates that, but stub it
# anyway so log() never touches the host syslog.
printf '#!/usr/bin/env bash\nexit 0\n' > "$FAKEBIN/logger"
chmod +x "$FAKEBIN/logger"

run_guard() {
  # $1 = case name; env FIXTURE_API / FIXTURE_DB set by caller
  local name="$1"; shift
  local dir="$WORK/$name"
  mkdir -p "$dir/state"
  printf 'APP_UUID=app-uuid-1\nAPP_NAME=TestApp\nHEALTH_URL=\n' > "$dir/app.env"
  : > "$dir/shared.env"
  GUARD_OUT="$dir/out.log"
  env -i PATH="$FAKEBIN:/usr/bin:/bin" HOME="$dir" \
    COOLIFY_TOKEN="fixture-token" \
    FIXTURE_API="${FIXTURE_API:-empty}" FIXTURE_DB="${FIXTURE_DB:-fail}" \
    GUARD_CONF="$dir/app.env" SHARED_ENV="$dir/shared.env" \
    STATE_DIR="$dir/state" LOCK_FILE="$dir/guard.lock" \
    MIN_DEPLOY_INTERVAL_SEC=0 SELF_GRACE_SEC=600 \
    bash "$GUARD" testapp "$@" > "$GUARD_OUT" 2>&1
  GUARD_RC=$?
  GUARD_STATE="$dir/state"
}

# 1. OPS-996 signature: API silently empty, DB holds a queued deploy.
#    The guard must engage via the DB: coalesce, trigger, stamp heartbeat.
FIXTURE_API=empty FIXTURE_DB=queued run_guard db-fallback
if [[ "$GUARD_RC" -eq 0 && -f "$GUARD_STATE/last_deploy" && ! -f "$GUARD_STATE/pending_since" ]] \
   && grep -q "database fallback" "$GUARD_OUT" && grep -q "deploy queued OK" "$GUARD_OUT"; then
  ok "api empty + db queued: guard engages via db fallback and triggers one deploy"
else
  bad "api empty + db queued: guard engages via db fallback (rc=$GUARD_RC)"; cat "$GUARD_OUT"
fi
if [[ -f "$GUARD_STATE/last_ok" && "$(cat "$GUARD_STATE/last_source" 2>/dev/null)" == "db" ]]; then
  ok "heartbeat last_ok stamped with source=db"
else
  bad "heartbeat last_ok stamped with source=db"
fi

# 2. API works (numeric-key object): guard engages via the API alone.
FIXTURE_API=queued FIXTURE_DB=fail run_guard api-works
if [[ "$GUARD_RC" -eq 0 && -f "$GUARD_STATE/last_deploy" ]] && grep -q "deploy queued OK" "$GUARD_OUT"; then
  ok "api queued + db unavailable: guard engages via api"
else
  bad "api queued + db unavailable: guard engages via api (rc=$GUARD_RC)"; cat "$GUARD_OUT"
fi

# 3. Blind: API empty and DB unreadable — must FAIL LOUDLY, never exit 0.
FIXTURE_API=empty FIXTURE_DB=fail run_guard blind
if [[ "$GUARD_RC" -eq 1 ]] && grep -q "DEPLOY SOURCE BLIND" "$GUARD_OUT" && [[ ! -f "$GUARD_STATE/last_deploy" ]]; then
  ok "api empty + db unreadable: guard fails loudly (exit 1, no deploy)"
else
  bad "api empty + db unreadable: guard fails loudly (rc=$GUARD_RC)"; cat "$GUARD_OUT"
fi

# 4. Genuinely idle: API empty and DB readable-but-empty — passes, logs idle.
FIXTURE_API=empty FIXTURE_DB=empty run_guard idle
if [[ "$GUARD_RC" -eq 0 && -f "$GUARD_STATE/last_ok" ]] && grep -q "guard idle" "$GUARD_OUT"; then
  ok "both sources empty (db verified): guard passes and logs idle"
else
  bad "both sources empty (db verified): guard passes and logs idle (rc=$GUARD_RC)"; cat "$GUARD_OUT"
fi

# 5. Self-test reports blindness.
FIXTURE_API=empty FIXTURE_DB=fail run_guard selftest-blind --self-test
if [[ "$GUARD_RC" -eq 1 ]] && grep -q "self-test: FAIL" "$GUARD_OUT"; then
  ok "self-test: blind source exits 1"
else
  bad "self-test: blind source exits 1 (rc=$GUARD_RC)"; cat "$GUARD_OUT"
fi

# 6. Self-test passes when the DB fallback can see the queue.
FIXTURE_API=empty FIXTURE_DB=queued run_guard selftest-db --self-test
if [[ "$GUARD_RC" -eq 0 ]] && grep -q "self-test: PASS" "$GUARD_OUT"; then
  ok "self-test: db fallback visible exits 0"
else
  bad "self-test: db fallback visible exits 0 (rc=$GUARD_RC)"; cat "$GUARD_OUT"
fi

echo
echo "passed=$PASS failed=$FAIL"
[[ "$FAIL" -eq 0 ]]
