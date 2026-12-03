#!/usr/bin/env bash
# fleet-deploy-guard.sh — coalesce, rate-limit and serialize Coolify deploys
# for ONE app. Instantiated per app via fleet-deploy-guard@<app>.timer.
#
# Usage: fleet-deploy-guard.sh <app-key>
#   reads /etc/fleet-deploy-guard.d/<app-key>.env for APP_UUID / APP_NAME / HEALTH_URL
#   reads /etc/congress-health-recover.env for COOLIFY_TOKEN + PUSHOVER_* (shared)
#
# WHY THIS EXISTS (2026-08-10 .. 2026-08-12, all measured in production):
#   * Every push fires a Coolify webhook deploy. In one busy window that produced
#     NINE deploys in 47 minutes, several overlapping.
#   * Two overlapping deploys of one app can leave it with ZERO containers when
#     compose finishes its remove-phase and the start-phase never runs. That is
#     the 6h45m congress.trade outage on 2026-08-10.
#   * Serializing the server (concurrent_builds=1) fixed the overlap but made a
#     slow build block every OTHER app: on 2026-08-12 one congress-trade build
#     waited 65 minutes for its turn while 3 more CT deploys and 2 usage-monitor
#     deploys queued behind it.
#
# So each app needs its own guard. Previously only congress-trade had one, which
# is why the CT queue collapsed to zero while socratic-app and usage-monitor kept
# piling up.
#
# BEHAVIOUR, once per minute per app:
#   1. Read the GLOBAL in-flight deployment list and keep only this app's rows.
#      (The per-app history endpoint returns full logs inline and TIMES OUT once
#      an app accumulates a few hundred deployments — measured take=15 -> timeout
#      vs /api/v1/deployments -> 3.4s. It is also newest-first, so a smaller
#      take= would hide the RUNNING row and let the guard stack a second build on
#      a live one.)
#   2. Cancel every QUEUED deploy and remember that main is ahead. Coolify always
#      deploys branch HEAD, so one later deploy delivers the newest commit and N
#      queued merges collapse into ONE build. Safe while a build runs: a queued
#      deploy has not started and owns no containers.
#   3. Trigger that single deploy at most once per MIN_DEPLOY_INTERVAL_SEC, and
#      never while a build for this app is in flight.
#   4. EXCEPT when the app is actually down — recovery ignores the rate limit.
#
# OPS-996 (2026-10-25): on Coolify 4.5.0, GET /api/v1/deployments returns an
# empty list with HTTP 200 even while deployments exist, so an API-only guard
# saw zero rows forever, never created pending_since, and exited 0 every
# minute — overlap protection silently off since 2026-09-01.  The guard now
# cross-checks the Coolify database (application_deployment_queues, via the
# coolify-db container) whenever the API reports zero rows, treats an
# unrecognised payload shape as an error instead of an empty list, and FAILS
# LOUDLY (exit 1 + notify) when no source can see deployments.  Every run
# that reads a source successfully stamps $STATE_DIR/last_ok, and
# `fleet-deploy-guard.sh <app-key> --self-test` probes both sources and
# reports which one can engage.
#
# Secrets are read from files and passed via a 0600 header file; never logged.

set -uo pipefail

APP_KEY="${1:?usage: fleet-deploy-guard.sh <app-key>}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
RELEVANCE_PY="${RELEVANCE_PY:-}"
if [[ -z "$RELEVANCE_PY" ]]; then
  if [[ -f "${SCRIPT_DIR}/deploy_relevance.py" ]]; then
    RELEVANCE_PY="${SCRIPT_DIR}/deploy_relevance.py"
  elif [[ -f /usr/local/lib/congress/deploy_relevance.py ]]; then
    RELEVANCE_PY=/usr/local/lib/congress/deploy_relevance.py
  fi
fi
GITHUB_REPO="${GITHUB_REPO:-Simple-With-Us/Congress.Trade}"
GITHUB_API="${GITHUB_API:-https://api.github.com}"

CONF="${GUARD_CONF:-/etc/fleet-deploy-guard.d/${APP_KEY}.env}"
SHARED_ENV="${SHARED_ENV:-/etc/congress-health-recover.env}"
# shellcheck disable=SC1090
[[ -r "$SHARED_ENV" ]] && { set -a; . "$SHARED_ENV"; set +a; }
# shellcheck disable=SC1090
if [[ -r "$CONF" ]]; then set -a; . "$CONF"; set +a; else
  echo "fleet-deploy-guard: missing config $CONF" >&2; exit 1
fi

: "${APP_UUID:?APP_UUID required in $CONF}"
: "${APP_NAME:?APP_NAME required in $CONF}"
HEALTH_URL="${HEALTH_URL:-}"
COOLIFY_BASE_URL="${COOLIFY_BASE_URL:-https://host.jays.services}"
MIN_DEPLOY_INTERVAL_SEC="${MIN_DEPLOY_INTERVAL_SEC:-1800}"
SELF_GRACE_SEC="${SELF_GRACE_SEC:-600}"
STATE_DIR="${STATE_DIR:-/var/lib/fleet-deploy-guard/${APP_KEY}}"
LOCK_FILE="${LOCK_FILE:-/var/lock/fleet-deploy-guard-${APP_KEY}.lock}"
LOG_TAG="${LOG_TAG:-fleet-deploy-guard-${APP_KEY}}"
# OPS-996: database fallback source (Coolify's own postgres).  The API stays
# primary; the DB is consulted whenever the API reports zero deployments.
COOLIFY_DB_CONTAINER="${COOLIFY_DB_CONTAINER:-coolify-db}"
COOLIFY_DB_USER="${COOLIFY_DB_USER:-coolify}"
COOLIFY_DB_NAME="${COOLIFY_DB_NAME:-coolify}"
# Set ALLOW_EMPTY_DEPLOY_SOURCE=1 only on a host that has genuinely never
# deployed anything; otherwise zero rows from the API with no working DB
# fallback is treated as blindness and fails loudly.
ALLOW_EMPTY_DEPLOY_SOURCE="${ALLOW_EMPTY_DEPLOY_SOURCE:-0}"

mkdir -p "$STATE_DIR"
PENDING_FILE="$STATE_DIR/pending_since"
LAST_DEPLOY_FILE="$STATE_DIR/last_deploy"
LAST_DEPLOY_UUID_FILE="$STATE_DIR/last_deploy_uuid"
NOTIFY_FILE="$STATE_DIR/last_notify"

# Build a curl -K config for Pushover creds.  Values are escaped for curl's
# quoted config syntax (backslash, then double quote); values with CR/LF are
# rejected because they cannot be represented safely on one config line.
pushover_curl_config() {
  local t="${PUSHOVER_APP_TOKEN:-}" u="${PUSHOVER_USER_KEY:-}"
  case "$t$u" in
    *$'\n'*|*$'\r'*) return 1 ;;
  esac
  t=${t//\\/\\\\}; t=${t//\"/\\\"}
  u=${u//\\/\\\\}; u=${u//\"/\\\"}
  printf 'form-string = "token=%s"\nform-string = "user=%s"\n' "$t" "$u"
}

log() {
  printf '%s [%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$APP_KEY" "$*"
  command -v logger >/dev/null 2>&1 && logger -t "$LOG_TAG" -- "$*" || true
}
now() { date +%s; }

notify() {
  [[ -z "${PUSHOVER_APP_TOKEN:-}" || -z "${PUSHOVER_USER_KEY:-}" ]] && return 0
  local last=0
  [[ -f "$NOTIFY_FILE" ]] && last=$(cat "$NOTIFY_FILE" 2>/dev/null || echo 0)
  [[ $(( $(now) - last )) -lt 3600 ]] && return 0
  now > "$NOTIFY_FILE"
  local _po_cfg
  if ! _po_cfg=$(pushover_curl_config); then
    log "warn: pushover config rejected (token/user contains CR/LF); notify skipped"
    return 0
  fi
  curl -sS -m 15 -o /dev/null \
    -K <(printf '%s\n' "$_po_cfg") \
    --form-string "title=${APP_NAME} deploy guard" \
    --form-string "message=$1" \
    --form-string "priority=1" \
    https://api.pushover.net/1/messages.json >/dev/null 2>&1 \
    || log "warn: pushover notify failed (curl exit $?; bad config or network)"
}

exec 9>"$LOCK_FILE" || { log "cannot open lock"; exit 1; }
flock -n 9 || { log "another guard run in progress; exiting"; exit 0; }

if [[ -z "${COOLIFY_TOKEN:-}" ]]; then
  log "COOLIFY_TOKEN missing (${SHARED_ENV}) — cannot manage deploys"
  notify "Deploy guard cannot run: COOLIFY_TOKEN missing on the host."
  exit 1
fi

HDR_FILE=$(mktemp) || exit 1
trap 'rm -f "$HDR_FILE"' EXIT
chmod 600 "$HDR_FILE"
printf 'Authorization: Bearer %s\n' "$COOLIFY_TOKEN" > "$HDR_FILE"

api() {
  local method="$1" path="$2"
  curl -sS -m 120 -X "$method" -H @"$HDR_FILE" -H 'Accept: application/json' \
    "${COOLIFY_BASE_URL%/}${path}" 2>/dev/null
}

app_is_down() {
  [[ -z "$HEALTH_URL" ]] && return 1   # no health probe configured: never claim down
  local code
  code=$(curl -sS -m 12 -o /dev/null -w '%{http_code}' "$HEALTH_URL" 2>/dev/null || echo 000)
  [[ "$code" != "200" ]]
}

# 0 = HEAD needs a Coolify rebuild, 1 = skip (docs/iOS/ops only), 2 = unknown.
# Unknown must fail closed: the existing deploy path stays.
head_deploy_relevance() {
  local live head files rc
  [[ -n "$HEALTH_URL" && -n "$RELEVANCE_PY" && -f "$RELEVANCE_PY" ]] || return 2

  live=$(curl -sS -m 12 -A 'congress-deploy-guard/1' "$HEALTH_URL" 2>/dev/null \
    | python3 -c 'import json,sys
try:
    d=json.load(sys.stdin)
    sha=(d.get("build") or {}).get("sha") or ""
except Exception:
    sha=""
print(sha.lower())') || return 2
  [[ "$live" =~ ^[0-9a-f]{7,40}$ ]] || return 2

  head=$(curl -sS -m 20 -H 'Accept: application/vnd.github+json' \
    -K <(if [[ -n "${GH_TOKEN:-}" ]]; then printf 'header = "Authorization: Bearer %s"\n' "$GH_TOKEN"; fi) \
    "${GITHUB_API}/repos/${GITHUB_REPO}/commits/main" 2>/dev/null \
    | python3 -c 'import json,sys
try:
    print((json.load(sys.stdin).get("sha") or "").lower())
except Exception:
    print("")') || return 2
  [[ "$head" =~ ^[0-9a-f]{7,40}$ ]] || return 2

  if [[ "$live" == "$head" ]]; then
    log "live sha ${live:0:12} already is main; nothing to deploy"
    return 1
  fi

  files=$(curl -sS -m 30 -H 'Accept: application/vnd.github+json' \
    -K <(if [[ -n "${GH_TOKEN:-}" ]]; then printf 'header = "Authorization: Bearer %s"\n' "$GH_TOKEN"; fi) \
    "${GITHUB_API}/repos/${GITHUB_REPO}/compare/${live}...${head}" 2>/dev/null \
    | python3 -c 'import json,sys
try:
    d=json.load(sys.stdin)
except Exception:
    raise SystemExit(2)
if d.get("truncated") is True:
    raise SystemExit(2)
files=d.get("files")
if not isinstance(files, list):
    raise SystemExit(2)
for f in files:
    name=f.get("filename")
    if name:
        print(name)
') || return 2

  if [[ -z "$files" ]]; then
    log "compare ${live:0:12}...${head:0:12} is empty; skip"
    return 1
  fi

  rc=0
  printf '%s\n' "$files" | python3 "$RELEVANCE_PY" --from-stdin >/dev/null || rc=$?
  case "$rc" in
    0) log "HEAD ${head:0:12} is deploy-relevant vs live ${live:0:12}"; return 0 ;;
    1) log "HEAD ${head:0:12} vs live ${live:0:12} is docs/iOS/ops only; skip"; return 1 ;;
    *) return 2 ;;
  esac
}

# One retry, and a generous timeout: when a build is IN FLIGHT this endpoint
# inlines that deployment's growing log blob, and at 45s the response was
# truncated mid-JSON — the guard then logged "could not parse deployments
# payload" every tick and went blind for the whole build (observed 2026-08-12:
# four UM deploys queued up unconalesced behind one failing build).
read_deployments_api() {
  local attempt json
  for attempt in 1 2; do
    json=$(api GET "/api/v1/deployments")
    if [[ -n "$json" ]] && printf '%s' "$json" | python3 -c 'import json,sys; json.load(sys.stdin)' 2>/dev/null; then
      printf '%s' "$json"
      return 0
    fi
    [[ "$attempt" -eq 1 ]] && sleep 5
  done
  return 1
}

# Count the deployment rows in a payload using the same shape rules as the
# main parser.  Prints the row count, or -1 when the shape is unrecognised.
count_deployments() {
  python3 -c '
import json,sys
try:
    d=json.load(sys.stdin)
except Exception:
    print(-1); raise SystemExit
if isinstance(d, list):
    print(len(d))
elif isinstance(d, dict):
    inner = d.get("data", d.get("deployments"))
    if isinstance(inner, list):
        print(len(inner))
    elif isinstance(inner, dict):
        print(len(inner))
    elif d and all(str(k).isdigit() for k in d.keys()):
        print(len(d))
    elif not d:
        print(0)
    else:
        print(-1)
else:
    print(-1)
'
}

# Rows are bounded by status: unlike the API's live queue list, this table
# keeps history, and an abandoned row stuck in 'in_progress' must not read
# as a build running forever and hold every future trigger.  Live statuses
# (in_progress / building / running) count only while the row is under 6
# hours old -- no fleet build runs anywhere near that long, so a live row
# older than that is abandoned.  Every other status keeps the 7-day window,
# whose fleet-wide row count stays the source-health signal.
# OPS-996 fallback source: Coolify's own deployment queue table.  The API on
# 4.5.0 can report an empty list while this table holds queued and running
# deployments, so when the API says zero this is the source of truth.  Emits
# the same JSON row shape the parser consumes; returns non-zero when the DB
# cannot be read at all (no docker, no container, query failure).
read_deployments_db() {
  command -v docker >/dev/null 2>&1 || return 1
  local raw
  raw=$(docker exec "$COOLIFY_DB_CONTAINER" psql -U "$COOLIFY_DB_USER" -d "$COOLIFY_DB_NAME" -At -F '|' -c "
    SELECT q.deployment_uuid, q.status, a.uuid, a.name,
           to_char(q.created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS'),
           CASE WHEN q.force_rebuild THEN 't' ELSE 'f' END
      FROM application_deployment_queues q
      JOIN applications a ON a.id = q.application_id
     WHERE (q.status IN ('in_progress', 'building', 'running')
              AND q.created_at >= NOW() - INTERVAL '6 hours')
        OR (q.status NOT IN ('in_progress', 'building', 'running')
              AND q.created_at >= NOW() - INTERVAL '7 days')
     ORDER BY q.created_at DESC
     LIMIT 2000" 2>/dev/null) || return 1
  printf '%s' "$raw" | python3 -c '
import json,sys
rows=[]
for line in sys.stdin:
    line=line.rstrip("\n")
    if not line:
        continue
    parts=line.split("|")
    if len(parts)!=6:
        continue
    rows.append({
        "deployment_uuid": parts[0],
        "status": parts[1],
        "application_uuid": parts[2],
        "application_name": parts[3],
        "created_at": parts[4],
        "force_rebuild": parts[5]=="t",
    })
print(json.dumps(rows))
'
}

# Resolve the deployment list across both sources.  Sets DEPLOYS_JSON and
# DEPLOYS_SOURCE.  Returns 1 only when the guard is BLIND: the API answered
# with zero rows (or an unparseable/unrecognised payload) AND the database
# fallback could not be read — exactly the OPS-996 silent no-op signature,
# which must fail loudly instead of exiting 0.
DEPLOYS_JSON=""
DEPLOYS_SOURCE=""
resolve_deployments() {
  local api_json="" db_json=""
  local n_api=-1 n_db=-1
  if api_json=$(read_deployments_api); then
    n_api=$(printf '%s' "$api_json" | count_deployments)
  fi
  if [[ "$n_api" -gt 0 ]]; then
    DEPLOYS_JSON="$api_json"; DEPLOYS_SOURCE="api"
    return 0
  fi
  # API saw nothing (or nothing parseable): cross-check the database.
  if db_json=$(read_deployments_db); then
    n_db=$(printf '%s' "$db_json" | count_deployments)
    if [[ "$n_db" -gt 0 ]]; then
      log "api reported ${n_api} deployment row(s); using database fallback (${n_db} rows) — the API list is not trustworthy on this Coolify version"
      DEPLOYS_JSON="$db_json"; DEPLOYS_SOURCE="db"
      return 0
    fi
    if [[ "$n_db" -eq 0 ]]; then
      # Both sources agree there are no deployments: genuinely idle, and the
      # DB read proves the guard CAN see the queue when rows exist.
      DEPLOYS_JSON="[]"; DEPLOYS_SOURCE="db-verified-empty"
      return 0
    fi
  fi
  if [[ "$ALLOW_EMPTY_DEPLOY_SOURCE" == "1" && "$n_api" -eq 0 ]]; then
    log "warn: api reported 0 deployments and the database fallback is unavailable; ALLOW_EMPTY_DEPLOY_SOURCE=1 set, proceeding blind"
    DEPLOYS_JSON="[]"; DEPLOYS_SOURCE="api-empty-allowed"
    return 0
  fi
  return 1
}

# --self-test: probe both sources and report whether the guard can engage.
if [[ "${2:-}" == "--self-test" ]]; then
  st_api_count=-1 st_db_count=-1
  if st_json=$(read_deployments_api); then
    st_api_count=$(printf '%s' "$st_json" | count_deployments)
  fi
  if st_db_json=$(read_deployments_db); then
    st_db_count=$(printf '%s' "$st_db_json" | count_deployments)
  fi
  echo "self-test: api rows=${st_api_count} db rows=${st_db_count}"
  if [[ "$st_api_count" -gt 0 || "$st_db_count" -ge 0 ]]; then
    echo "self-test: PASS — a deployment source can engage"
    exit 0
  fi
  echo "self-test: FAIL — no deployment source can see the queue (OPS-996 blindness)"
  exit 1
fi

if ! resolve_deployments; then
  log "DEPLOY SOURCE BLIND: api returned no usable deployments and the database fallback (${COOLIFY_DB_CONTAINER}) could not be read — guard cannot engage (OPS-996)"
  notify "Deploy guard is BLIND: the Coolify API lists no deployments and the database fallback is unreadable. Overlap protection is OFF."
  exit 1
fi
# Heartbeat: a run that read a source stamps last_ok, so a guard that stops
# engaging is visible from the state dir instead of silently passing.
now > "$STATE_DIR/last_ok"
printf '%s\n' "$DEPLOYS_SOURCE" > "$STATE_DIR/last_source"

read -r RUNNING QUEUED_UUIDS QUEUED_FORCE <<<"$(printf '%s' "$DEPLOYS_JSON" \
  | APP_UUID="$APP_UUID" APP_NAME="$APP_NAME" python3 -c '
import json,os,sys
try:
    d=json.load(sys.stdin)
except Exception:
    print("ERR - 0"); raise SystemExit
# Coolify 4.x /api/v1/deployments is a JSON object with numeric keys
# ({"0": row, "1": row}), not an array.  Treating that as .get("data")
# produced [] and the guard went silently blind while duplicates queued.
if isinstance(d, list):
    rows = d
elif isinstance(d, dict):
    inner = d.get("data", d.get("deployments"))
    if isinstance(inner, list):
        rows = inner
    elif isinstance(inner, dict):
        rows = list(inner.values())
    elif d and all(str(k).isdigit() for k in d.keys()):
        rows = list(d.values())
    elif not d:
        rows = []
    else:
        # OPS-996: an unrecognised shape used to collapse to [], which the
        # guard read as "no deployments" and exited 0 on.  Fail loudly.
        print("ERR - 0"); raise SystemExit
else:
    rows = []
if not isinstance(rows, list):
    print("ERR - 0"); raise SystemExit
uuid=os.environ.get("APP_UUID",""); name=os.environ.get("APP_NAME","")
def mine(x):
    return (x.get("application_id")==uuid or x.get("application_uuid")==uuid
            or x.get("application_name")==name)
ds=[x for x in rows if mine(x)]
running=[x for x in ds if x.get("status") in ("in_progress","building","running")]
queued=[x for x in ds if x.get("status")=="queued"]
queued.sort(key=lambda x: x.get("created_at",""))
force=1 if any(x.get("force_rebuild") for x in queued) else 0
print(len(running), ",".join(x["deployment_uuid"] for x in queued) or "-", force)
')"

if [[ "$RUNNING" == "ERR" ]]; then
  log "could not parse deployments payload"
  exit 1
fi
log "saw running=${RUNNING} queued=${QUEUED_UUIDS}"

RUNNING_NOW=0
if [[ "${RUNNING:-0}" -gt 0 ]]; then
  RUNNING_NOW=1
  log "deploy in progress (${RUNNING}); will coalesce the queue but not trigger"
fi

# --- coalesce queued deploys ----------------------------------------------
if [[ "$QUEUED_UUIDS" != "-" && -n "$QUEUED_UUIDS" ]]; then
  IFS=',' read -r -a QU_ALL <<<"$QUEUED_UUIDS"

  OWN_UUID=""
  [[ -f "$LAST_DEPLOY_UUID_FILE" ]] && OWN_UUID=$(cat "$LAST_DEPLOY_UUID_FILE" 2>/dev/null || echo "")
  OWN_TS=0
  [[ -f "$LAST_DEPLOY_FILE" ]] && OWN_TS=$(cat "$LAST_DEPLOY_FILE" 2>/dev/null || echo 0)

  if [[ -n "$OWN_UUID" && $(( $(now) - OWN_TS )) -lt "$SELF_GRACE_SEC" ]]; then
    QU=()
    for u in "${QU_ALL[@]}"; do [[ "$u" == "$OWN_UUID" ]] && continue; QU+=("$u"); done
    [[ "${#QU[@]}" -lt "${#QU_ALL[@]}" ]] && \
      log "leaving our own queued deploy ${OWN_UUID:0:8} alone (within ${SELF_GRACE_SEC}s grace)"
  else
    QU=("${QU_ALL[@]}")
  fi

  if [[ "${#QU[@]}" -eq 0 ]]; then
    log "only our own deploy is queued; nothing to coalesce"
  else
    log "coalescing ${#QU[@]} queued deploy(s) into one"
    cancel_failed=0
    for u in "${QU[@]}"; do
      out=$(api POST "/api/v1/deployments/${u}/cancel")
      [[ -z "$out" ]] && out=$(api DELETE "/api/v1/deployments/${u}")
      if [[ -z "$out" ]]; then log "warn: could not cancel queued deploy ${u:0:8}"; cancel_failed=1; fi
    done
    if [[ "$cancel_failed" -eq 1 ]]; then
      log "cancellation incomplete; letting Coolify drain the queue serially"
      exit 0
    fi
    [[ -f "$PENDING_FILE" ]] || now > "$PENDING_FILE"
    [[ "${QUEUED_FORCE:-0}" == "1" ]] && now > "$STATE_DIR/pending_force"
  fi
fi

if [[ ! -f "$PENDING_FILE" ]]; then
  log "no pending deploy for ${APP_KEY}; guard idle (source=${DEPLOYS_SOURCE})"
  exit 0
fi

if [[ "$RUNNING_NOW" -eq 1 ]]; then
  log "main is ahead; holding trigger until the in-flight build finishes"
  exit 0
fi

PENDING_SINCE=$(cat "$PENDING_FILE" 2>/dev/null || echo 0)
LAST_DEPLOY=0
[[ -f "$LAST_DEPLOY_FILE" ]] && LAST_DEPLOY=$(cat "$LAST_DEPLOY_FILE" 2>/dev/null || echo 0)
AGE=$(( $(now) - LAST_DEPLOY ))

if app_is_down; then
  REASON="app down — bypassing rate limit"
elif [[ "$AGE" -ge "$MIN_DEPLOY_INTERVAL_SEC" ]]; then
  REASON="rate-limit window elapsed (${AGE}s >= ${MIN_DEPLOY_INTERVAL_SEC}s)"
else
  WAIT=$(( MIN_DEPLOY_INTERVAL_SEC - AGE ))
  log "main is ahead; holding ${WAIT}s more (pending $(( $(now) - PENDING_SINCE ))s)"
  if [[ $(( $(now) - PENDING_SINCE )) -gt $(( MIN_DEPLOY_INTERVAL_SEC * 3 )) ]]; then
    notify "Deploy pending $(( ($(now) - PENDING_SINCE) / 60 ))min without shipping. Guard may be stuck."
  fi
  exit 0
fi

if ! app_is_down; then
  rel_rc=0
  head_deploy_relevance || rel_rc=$?
  if [[ "$rel_rc" -eq 1 ]]; then
    rm -f "$PENDING_FILE" "$STATE_DIR/pending_force"
    log "cleared pending — Coolify rebuild would not change the running image"
    exit 0
  fi
  if [[ "$rel_rc" -eq 2 ]]; then
    log "could not decide deploy relevance; keeping the existing trigger path"
  fi
fi

FORCE_FLAG=false
[[ -f "$STATE_DIR/pending_force" ]] && { FORCE_FLAG=true; log "honouring a force-rebuild request from a coalesced deploy"; }

log "deploying latest main (force=${FORCE_FLAG}): $REASON"
# Coolify 4.x changed /api/v1/deploy from GET to POST (405:
# "This endpoint has changed to a POST request.").  A GET here
# cancelled every webhook and then failed to fire the replacement,
# which is why CT sat on 984af2c9 for hours after later merges.
RESP=$(api POST "/api/v1/deploy?uuid=${APP_UUID}&force=${FORCE_FLAG}")
if printf '%s' "$RESP" | grep -q 'deployment_uuid'; then
  now > "$LAST_DEPLOY_FILE"
  printf '%s' "$RESP" | python3 -c '
import json,sys
try: d=json.load(sys.stdin)
except Exception: raise SystemExit
ds=d.get("deployments") if isinstance(d,dict) else None
if isinstance(ds,list) and ds: print(ds[0].get("deployment_uuid",""), end="")
elif isinstance(d,dict): print(d.get("deployment_uuid",""), end="")
' > "$LAST_DEPLOY_UUID_FILE" 2>/dev/null || : > "$LAST_DEPLOY_UUID_FILE"
  rm -f "$PENDING_FILE" "$STATE_DIR/pending_force"
  log "deploy queued OK (uuid $(cut -c1-8 < "$LAST_DEPLOY_UUID_FILE" 2>/dev/null))"
else
  fail_msg=$(printf '%s' "$RESP" | python3 -c '
import json,sys
try:
    d=json.load(sys.stdin)
    print(str(d.get("message") or d.get("error") or "no-message")[:120])
except Exception:
    print("unparseable")
' 2>/dev/null || echo unparseable)
  log "deploy trigger FAILED (${fail_msg})"
  notify "Deploy guard could not trigger a deploy via the Coolify API (${fail_msg})."
  exit 1
fi
