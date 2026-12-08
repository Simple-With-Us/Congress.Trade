#!/usr/bin/env bash
# ship-testflight.sh - Archive + upload an iOS app to TestFlight without Xcode UI.
#
# Usage:
#   bash /Users/jay/apps/ios-fleet/ship-testflight.sh <socratic|congress|usage|usage-local|dealdex|autorotate|autorotate-mac|contactlogo|contactlogo-mac|botfleet|botfleet-mac> [options]
#
# Options:
#   --repo-root PATH   Repo root (default: cwd)
#   --build N          Force CURRENT_PROJECT_VERSION (exact; default: the repo
#                      commit count, raised above the App Store Connect floor;
#                      fixed-version apps plan max(S, M + 1) instead)
#   --version X.Y.Z    Force MARKETING_VERSION (exact; default: the next patch
#                      on the app's train)
#   --export-only      Build IPA only; do not upload
#   --upload-only IPA  Skip archive; upload an existing IPA via ASC API key
#   --dry-run          Print plan and exit
#   --skip-xcodegen    Do not regenerate .xcodeproj
#   --allow-dirty      Allow shipping from a dirty git worktree
#   --force-ship       Bypass min-interval + same-HEAD skip (emergency / owner)
#   --sync-project-version  Write the resolved version into project.pbxproj
#   --allow-unverified-seq  Ship even if App Store Connect cannot be consulted
#                           (dangerous: the marketing version and the build
#                           number are then planned from unverified state)
#
# Version numbering (owner directive 2026-10-24, AFC-517 / CT-2444; replaces
# the 1.0.<commit_count> scheme unified in #2801 on 2026-10-18):
#   MARKETING_VERSION       = <prefix>.<P+1>
#       <prefix> is the train from marketingVersionDefault (1.0).  P is the
#       highest patch already used on that train in App Store Connect, counting
#       BOTH the App Store versions (appStoreVersions.versionString) AND the
#       TestFlight trains (preReleaseVersions.version) for the app's platform.
#       A TestFlight train that holds a build named after its own patch (the
#       "1.0.2358 (2358)" drift trains) is IGNORED, so those uploads no longer
#       push the version forward.  App Store versions are never ignored.
#   CURRENT_PROJECT_VERSION = the repo commit count (git rev-list --count
#       HEAD), raised when needed so that it is strictly greater than every
#       build already in the TARGET marketing train (old 12-digit UTC stamps
#       included:  Apple requires build numbers to grow inside one train) and
#       than the app's highest plain-integer build below 1000000000 on that
#       platform.  On macOS EVERY build counts, because macOS build numbers
#       have to grow across all trains.
#   The two numbers are INDEPENDENT:  the build number never names the
#   marketing version, and the marketing version never names the build.  The
#   only coupling is a safety rule:  a ship must never look like "1.0.N (N)",
#   so a build that happens to equal the patch number moves one up.
#   --version X.Y.Z is an exact marketing override and --build N an exact build
#   override.  With --version only the build is still automatic (the commit
#   count, floored against that train);  with --build only the marketing
#   version is still the automatic next patch.
#   App Store Connect renders "<marketing> (<build>)", e.g. "1.0.237 (2360)".
#
# ---------------------------------------------------------------------------
# WHAT IS HOLDING BACK AUTOMATIC SHIPPING: THE MIN-INTERVAL RATE LIMIT
# ---------------------------------------------------------------------------
# Applies to uploads only (--export-only and --dry-run are free):
#   DEFAULT MINIMUM INTERVAL BETWEEN SUCCESSFUL TESTFLIGHT SHIPS, PER APP:
#       DEFAULT_MIN_INTERVAL_SEC=3600  (3600 seconds = 1 hour)
#   That constant is defined a few dozen lines below and is the main reason a
#   merge to main does not become a TestFlight build. .github/workflows/
#   ios-ship.yml fires on every push to main touching clients/ios/**, and this
#   gate turns most of those runs into a no-op skip (exit 0).
#   Override for one run:  IOS_TF_MIN_INTERVAL_SEC=7200 (2h)  or  --force-ship
#   Change the default:    edit DEFAULT_MIN_INTERVAL_SEC below (owner's call).
#
#   Also skips when git HEAD matches the last successful ship (no new commits).
#   Skip exits 0 ("nothing to do") so agent loops stay quiet, and a skipped run
#   does NOT resolve or consume a version (see the ship-gate ordering note
#   at the call site).
#   State: ~/.cache/ios-fleet/last-ship-<app>.txt  (unix_ts + space + git_sha)
#
# ---------------------------------------------------------------------------
# POST-UPLOAD: ensure-tf-ready AND TESTFLIGHT RELEASE NOTES (2026-08-13)
# ---------------------------------------------------------------------------
# ensure_tf_ready now passes BUILD_NUM (CFBundleVersion) to asc-api.mjs, which
# polls App Store Connect until THAT EXACT BUILD appears and only then declares
# export compliance on it. Before this it took "the newest build", which for the
# first minutes after an upload is the PREVIOUS ship -- so compliance was
# declared on the wrong build and the "testers can install this" line described
# a build it had never looked at.
#   IOS_TF_READY_TIMEOUT_SEC   discovery + readiness budget (default 900s)
#   exit 4 from asc-api.mjs    uploaded build never surfaced; warn, do NOT fail
#                              (record_successful_ship must still run or the rate
#                              gate never advances)
#
# It also renders the mandatory AG***-S**C "What to Test" release note from the
# commit range since the last successful ship. THIS IS OPT-IN, because it writes
# copy every TestFlight tester reads:
#   IOS_TF_RELEASE_NOTES=1     publish to App Store Connect
#   IOS_TF_RELEASE_NOTES=0     off entirely
#   unset (DEFAULT)            dry render into the ship log; nothing is written
#   IOS_TF_RELEASE_TITLE=...   override the "<App> Update" title
# CI needs `fetch-depth: 0` on actions/checkout or the runner workspace holds a
# single commit and the range is uncomputable (verified 2026-08-13 on all three
# fleet runners).
#
# Secrets (never printed):
#   APPLE_API_KEY_ID / APPLE_API_ISSUER_ID / APPLE_API_KEY_P8_BASE64 from env
#   (the hosted form, base64, which is what crosses a CI step boundary), else
#   ASC_KEY_ID / ASC_ISSUER_ID / ASC_KEY_P8 from env, else Infisical /asc via
#   `fleet-secrets get` (ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8;  the .p8 is
#   written to a 0600 temp file and removed on exit).  A path on disk is NOT a
#   credential source (AFC-459, Kody rule 42):  a named ASC_KEY_PATH is ignored
#   wherever it appears.  This shell layer owns the credential and hands the
#   key to the node client in the child's environment.  The only file that
#   exists is the staging copy this layer WRITES from the credential it just
#   resolved, for altool and Xcode, which can only read a key from disk.
#   No local secrets folder is read (AFC-359).
#   or Xcode-signed-in session for destination=upload export
#   SENTRY_AUTH_TOKEN  (dSYM + Size Analysis upload; env, else `fleet-secrets get`)
#   SENTRY_DSN         (injected into xcodebuild so Cocoa plist $(SENTRY_DSN) is set)
#
# Sentry after a successful archive (2026-09-01):
#   debug-files upload of the xcarchive dSYMs, then `sentry-cli build upload`
#   for Size Analysis.  Failures WARN and do not fail the TestFlight ship.
#   Quota: 100 size-analysis builds/month on the sponsored plan.  No LaunchAgent.
#
# ASCII-only (Apple bash 3.2 safe). Team: CC8UTF7ATG.

set -euo pipefail

# LaunchAgents inherit a tiny PATH (no Homebrew). Node is required for
# ensure-tf-ready and for the App Store Connect queries. Prioritize /usr/bin and /bin so Apple distribution tools (rsync -E) use native macOS binaries.
# Homebrew rsync 3.5.1 first on PATH shadows the system rsync that `xcodebuild
# -exportArchive` spawns for the server half, and the IPA step then fails with
# "rsync: --extended-attributes: unknown option" / "exportArchive Copy failed".
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin:${PATH}"
# IOS_FLEET_STUB_BIN lets the offline tests (test-ship-seq.sh) keep their stub
# curl/xcodebuild ahead of the system dirs above.  A real ship leaves it unset.
if [ -n "${IOS_FLEET_STUB_BIN:-}" ]; then
  export PATH="${IOS_FLEET_STUB_BIN}:${PATH}"
fi
# The node that runs asc-api.mjs.  IOS_FLEET_NODE lets the offline tests
# (scripts/ios-fleet/test-ship-seq.sh) answer App Store Connect from a stub;
# a real ship leaves it unset and uses node from PATH.
ASC_NODE="${IOS_FLEET_NODE:-node}"

FLEET_DIR="$(cd "$(dirname "$0")" && pwd)"
APPS_JSON="${FLEET_DIR}/apps.json"
TEAM_ID="CC8UTF7ATG"
FLEET_SECRETS_BIN="${FLEET_SECRETS:-${HOME}/.local/bin/fleet-secrets}"
# Temp dir holding the .p8 read from Infisical /asc (0700 dir, 0600 file), removed on exit.
ASC_TMP_DIR=""
asc_cleanup() {
  if [[ -n "$ASC_TMP_DIR" ]]; then
    rm -rf "$ASC_TMP_DIR" 2>/dev/null || true
  fi
  return 0
}
# 1 hour — owner 2026-08-14: ship unbuilt iOS updates as often as once per hour.
# Not Apple compute; local/process hygiene. Cron ticks twice an hour so a
# trailing merge inside the window is picked up on the next eligible tick.
DEFAULT_MIN_INTERVAL_SEC=3600
# Overridable so the ship-gate state can be pointed at a scratch dir
# for testing without touching real ship history.
STATE_DIR="${IOS_FLEET_STATE_DIR:-${HOME}/.cache/ios-fleet}"

APP_KEY=""
REPO_ROOT=""
FORCE_BUILD=""
FORCE_VERSION=""
EXPORT_ONLY=0
UPLOAD_ONLY_IPA=""
DRY_RUN=0
SKIP_XCODEGEN=0
ALLOW_DIRTY=0
FORCE_SHIP=0
ALLOW_UNVERIFIED_SEQ=0
SYNC_PROJECT_VERSION=0

die() { echo "error: $*" >&2; exit 1; }
log() { echo "[ios-ship] $*"; }
# Same prefix, but on stderr — for use inside $(...) helpers whose stdout is
# the return value and must stay clean.
logerr() { echo "[ios-ship] $*" >&2; }

usage() {
  # Print the header comment block: everything before the first non-comment line.
  sed -n '2,${/^[^#]/q;p;}' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

need_cmd() { command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"; }

json_get() {
  # json_get <app_key> <field>
  /usr/bin/python3 - "$APPS_JSON" "$1" "$2" <<'PY'
import json, sys
path, app, field = sys.argv[1], sys.argv[2], sys.argv[3]
data = json.load(open(path))
apps = data["apps"]
if app not in apps:
    print("", end="")
    sys.exit(0)
val = apps[app].get(field)
if val is None:
    print("", end="")
elif isinstance(val, list):
    print(",".join(val), end="")
else:
    print(val, end="")
PY
}

resolve_project() {
  local root="$1" rel="$2" alt="$3"
  if [[ -n "$rel" && -e "${root}/${rel}" ]]; then
    echo "${root}/${rel}"
    return 0
  fi
  if [[ -n "$alt" && -e "${root}/${alt}" ]]; then
    echo "${root}/${alt}"
    return 0
  fi
  return 1
}

# Read one value from Infisical Fleet-OPS via fleet-secrets.  Prints the value (no
# trailing newline) or nothing; never prints errors.
fleet_secret_get() {
  local bin="$FLEET_SECRETS_BIN" v
  [[ -x "$bin" ]] || bin="$(command -v fleet-secrets 2>/dev/null || true)"
  [[ -n "$bin" && -x "$bin" ]] || return 1
  v="$("$bin" get "$1" --path "$2" 2>/dev/null </dev/null)" || return 1
  printf '%s' "$v" | tr -d '\r'
}

# Expand only a leading "~/" (not "~user/"), so a typo is never merged with $HOME.
expand_tilde() {
  case "$1" in
    "~/"*) printf '%s' "${HOME}/${1#\~/}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# Load ASC credentials into the CURRENT shell (must not run inside $(...) or the
# exported ASC_* vars are discarded with the subshell). Sets AUTH_MODE to
# "api_key" or "none".  Never prints secret values.
#
# WHY THE KEY IS HANDED OVER IN THE ENVIRONMENT (AFC-459, revision 2,
# Kody rule 42):
#   A private key on disk is not an approved secret source AT ALL, so a named
#   ASC_KEY_PATH is ignored wherever it appears:  a stale or foreign path in an
#   operator's shell can never decide which key signs the upload.  This shell
#   layer owns the credential, resolves it, and hands it to the node client in
#   the child's environment:  the key is never an argument, never on this
#   script's stdout, and never in a log line.  Sources, in order:
#     1. the hosted APPLE_API_* trio (APPLE_API_KEY_ID, APPLE_API_ISSUER_ID,
#        APPLE_API_KEY_P8_BASE64), which is what crosses a CI step boundary,
#     2. an ambient ASC_KEY_P8 in the environment (with ASC_KEY_ID and
#        ASC_ISSUER_ID),
#     3. Infisical Fleet-OPS /asc (ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8).
#   The only file that exists is the staging copy this layer WRITES from the
#   credential it just resolved, for altool and Xcode, which can only read a
#   key from disk.  It is never read back as a credential.
load_secrets() {
  AUTH_MODE="none"
  local kid="${ASC_KEY_ID:-}" iss="${ASC_ISSUER_ID:-}" p8="" fkid="" lower
  local key_pem="" key_path="" rc=0
  #  A named ASC_KEY_PATH is not a credential source.  It is remembered only so
  #  the run can say that it ignored it.
  local named_path="${ASC_KEY_PATH:-}"

  # 1. The hosted APPLE_API_* trio:  the key id, the issuer and the key belong
  #    together, so all three names have to be there.  The p8 body is base64.
  if [[ -n "${APPLE_API_KEY_ID:-}" && -n "${APPLE_API_ISSUER_ID:-}" && -n "${APPLE_API_KEY_P8_BASE64:-}" ]]; then
    case "$APPLE_API_KEY_P8_BASE64" in
      *BEGIN*) p8="$APPLE_API_KEY_P8_BASE64" ;;
      *) p8="$(printf '%s' "$APPLE_API_KEY_P8_BASE64" | base64 --decode 2>/dev/null)" || p8="" ;;
    esac
    if [[ -n "$p8" ]]; then
      key_pem="$p8"
      kid="${APPLE_API_KEY_ID}"
      iss="${APPLE_API_ISSUER_ID}"
    fi
    p8=""
  fi

  # 2. An ambient ASC_KEY_P8:  the key is already in the environment, so it is
  #    used as it is.  It is only usable with a key id and an issuer, and only
  #    when it really holds a PEM private key.
  if [[ -z "$key_pem" && -n "${ASC_KEY_P8:-}" ]]; then
    if [[ -z "$kid" || -z "$iss" ]]; then
      log "ASC_KEY_P8 is set without ASC_KEY_ID and ASC_ISSUER_ID; ignoring it"
      unset ASC_KEY_P8
    else
      rc=0
      node "${FLEET_DIR}/asc-key.mjs" validate >/dev/null 2>&1 <<<"$ASC_KEY_P8" || rc=$?
      if [[ "$rc" -ne 0 ]]; then
        log "ASC_KEY_P8 is set but does not hold a PEM private key; ignoring it"
        unset ASC_KEY_P8
      else
        key_pem="$ASC_KEY_P8"
      fi
    fi
  fi

  # 3. The fleet credential:  Infisical Fleet-OPS /asc.  The /asc issuer
  #    belongs to the /asc key, so a key id that is not the /asc one never gets
  #    the /asc issuer; it gets its own key from /authkey-<id>-p8.
  if [[ -z "$key_pem" ]]; then
    fkid="$(fleet_secret_get ASC_KEY_ID /asc || true)"
    if [[ -z "$kid" ]]; then
      kid="$fkid"
      iss="$(fleet_secret_get ASC_ISSUER_ID /asc || true)"
    elif [[ -z "$iss" && "$kid" == "$fkid" ]]; then
      iss="$(fleet_secret_get ASC_ISSUER_ID /asc || true)"
    fi
    if [[ -z "$kid" || -z "$iss" ]]; then
      log "no ASC credentials: set APPLE_API_KEY_ID / APPLE_API_ISSUER_ID / APPLE_API_KEY_P8_BASE64 (or ASC_KEY_ID / ASC_ISSUER_ID / ASC_KEY_P8) in the environment, or store ASC_KEY_ID, ASC_ISSUER_ID and ASC_KEY_P8 in Infisical /asc"
      return 0
    fi
    if [[ "$kid" == "$fkid" ]]; then
      p8="$(fleet_secret_get ASC_KEY_P8 /asc || true)"
    else
      lower="$(printf '%s' "$kid" | tr 'A-Z' 'a-z')"
      p8="$(fleet_secret_get "AUTHKEY_${kid}" "/authkey-${lower}-p8" || true)"
    fi
    if [[ -z "$p8" ]]; then
      log "no ASC key for key id ${kid}: Infisical /asc ASC_KEY_P8 (the /asc key) or /authkey-<id>-p8 AUTHKEY_<id>"
      return 0
    fi
    p8="${p8//\\n/$'\n'}"  # tolerate a PEM stored with literal backslash-n separators
    key_pem="$p8"
    p8=""
  fi

  # ASC_KEY_ID is interpolated into file paths below; Apple key ids are always
  # 10 uppercase alphanumerics, so reject anything else before it can traverse.
  if [[ ! "$kid" =~ ^[A-Z0-9]{10}$ ]]; then
    log "ASC_KEY_ID must be 10 uppercase alphanumeric chars (Apple App Store Connect key id)"
    return 0
  fi

  # The key has to be in a mode-600 file for altool and Xcode, and in the
  # environment for the node client, which never reads a file.  The file is
  # written FROM the credential that was just resolved, so it is never read
  # back as a credential.
  if [[ -z "$ASC_TMP_DIR" ]]; then
    ASC_TMP_DIR="$(umask 077; mktemp -d "${TMPDIR:-/tmp}/asc-key.XXXXXX")" || {
      ASC_TMP_DIR=""
      log "could not create a temp dir for the ASC key"
      return 0
    }
    chmod 700 "$ASC_TMP_DIR"
  fi
  trap asc_cleanup EXIT
  key_path="${ASC_TMP_DIR}/AuthKey_${kid}.p8"
  if ! node "${FLEET_DIR}/asc-key.mjs" write "$key_path" <<<"$key_pem"; then
    rm -f "$key_path"
    log "the ASC key for ${kid} did not hold a PEM private key; the credential is not usable"
    return 0
  fi
  # altool searches API_PRIVATE_KEYS_DIR first, so no link into ~/.appstoreconnect is needed.
  export API_PRIVATE_KEYS_DIR="$ASC_TMP_DIR"

  export ASC_KEY_ID="$kid" ASC_ISSUER_ID="$iss" ASC_KEY_PATH="$key_path"
  # The client takes the key from the environment:  a path is not an approved
  # secret source, so it never reads one.
  export ASC_KEY_P8="$key_pem"
  key_pem=""
  if [[ -n "$named_path" && "$named_path" != "$key_path" ]]; then
    log "ASC_KEY_PATH is not a credential source; the credential came from the environment or from Infisical"
  fi
  AUTH_MODE="api_key"
  return 0
}

# Run the App Store Connect client.
#
# The client takes the key from its environment and never reads a file.  It is
# run directly:  there is no wrapper and no exec, because a path is not an
# approved secret source and the key is already in the environment.  The key is
# never an argument, never on this script's stdout, and never in a log line.
asc_client() {
  "$ASC_NODE" "${FLEET_DIR}/asc-api.mjs" "$@"
}

# Map ship APP_KEY to Sentry project slug in org simple-with-us.
sentry_project_for_app() {
  case "${APP_KEY}" in
    socratic) echo "socratic-trade" ;;
    congress) echo "congress-trade" ;;
    usage|usage-local) echo "usage-monitor" ;;
    dealdex) echo "dealdex" ;;
    autorotate|autorotate-mac) echo "autorotate" ;;
    contactlogo|contactlogo-mac) echo "contactlogo" ;;
    botfleet|botfleet-mac) echo "botfleet" ;;
    *) echo "" ;;
  esac
}

# Pull SENTRY_AUTH_TOKEN from the environment, else from `fleet-secrets get`
# (Infisical Fleet-OPS) when that CLI is installed.  Extract into a var, never
# echo; a missing CLI or an absent key just leaves the token unset.
load_sentry_auth() {
  if [[ -n "${SENTRY_AUTH_TOKEN:-}" ]]; then
    return 0
  fi
  if command -v fleet-secrets >/dev/null 2>&1; then
    SENTRY_AUTH_TOKEN="$(fleet-secrets get SENTRY_AUTH_TOKEN 2>/dev/null | tr -d '\r' || true)"
    if [[ -n "$SENTRY_AUTH_TOKEN" ]]; then
      export SENTRY_AUTH_TOKEN
    else
      unset SENTRY_AUTH_TOKEN
    fi
  fi
}

# After a successful archive: upload dSYMs and Size Analysis.  Never fail the
# TestFlight ship if Sentry is missing or the upload errors.
upload_sentry_artifacts() {
  local project archive
  project="$(sentry_project_for_app)"
  archive="${ARCHIVE_PATH:-}"
  if [[ -z "$project" ]]; then
    log "sentry: no project mapping for app=${APP_KEY}; skipping artifact upload"
    return 0
  fi
  if [[ -z "$archive" || ! -d "$archive" ]]; then
    log "sentry: archive missing; skipping artifact upload"
    return 0
  fi
  load_sentry_auth
  if [[ -z "${SENTRY_AUTH_TOKEN:-}" ]]; then
    log "sentry: SENTRY_AUTH_TOKEN unset; skipping dSYM / Size Analysis upload"
    return 0
  fi
  if ! command -v sentry-cli >/dev/null 2>&1; then
    log "sentry: sentry-cli not on PATH; trying official installer"
    if ! curl -sL https://sentry.io/get-cli/ | SENTRY_CLI_VERSION="3.4.0" bash >/dev/null 2>&1; then
      log "warning: sentry-cli install failed; TestFlight ship continues"
      return 0
    fi
    export PATH="${HOME}/.sentry-cli:${PATH}:/opt/homebrew/bin"
  fi
  if ! command -v sentry-cli >/dev/null 2>&1; then
    log "warning: sentry-cli still missing; skipping artifact upload"
    return 0
  fi
  # Sentry CLI v4 renamed the command to `sentry` and changed commands and
  # flags, so a v4 binary invoked as sentry-cli exits rc=1 at startup, before
  # either upload runs.  The installer above pins 3.4.0 for that reason;
  # assert the resolved binary really is v3 before uploading.  The probe
  # runs inside the condition below, so a binary that exits nonzero at
  # startup lands in the skip branch instead of aborting the ship under
  # errexit.
  local sentry_cli_version
  if ! sentry_cli_version="$(sentry-cli --version 2>/dev/null | awk '{print $NF}')" || [[ "$sentry_cli_version" != 3.* ]]; then
    log "warning: sentry-cli 3.x required (pinned 3.4.0) but found '${sentry_cli_version:-unusable}'; skipping artifact upload"
    return 0
  fi
  log "sentry: uploading debug files for project=${project} (token length ${#SENTRY_AUTH_TOKEN})"
  set +e
  SENTRY_ORG=simple-with-us SENTRY_PROJECT="$project" \
    sentry-cli debug-files upload --include-sources "$archive" \
    >"${LOG_DIR}/sentry-debug-files.log" 2>&1
  local dif_rc=$?
  set -e
  if [[ $dif_rc -eq 0 ]]; then
    log "sentry: debug-files upload ok"
  else
    log "warning: sentry debug-files upload rc=${dif_rc}; see ${LOG_DIR}/sentry-debug-files.log"
  fi
  log "sentry: Size Analysis build upload for project=${project}"
  set +e
  SENTRY_ORG=simple-with-us SENTRY_PROJECT="$project" \
    sentry-cli build upload "$archive" \
    >"${LOG_DIR}/sentry-build-upload.log" 2>&1
  local build_rc=$?
  set -e
  if [[ $build_rc -eq 0 ]]; then
    log "sentry: build upload ok"
  else
    log "warning: sentry build upload rc=${build_rc}; see ${LOG_DIR}/sentry-build-upload.log"
  fi
  return 0
}

link_private_key() {
  # altool / iTMSTransporter look for AuthKey_<id>.p8 in standard dirs.
  #
  # AFC-459 (revision 2):  the only file that may exist is the short-lived,
  # owner-only materialization load_secrets WROTE from the credential it just
  # resolved, and it lives in ASC_TMP_DIR, which is removed on exit.  There is
  # no other legal key file, so nothing is linked into ~/.appstoreconnect and
  # no key outlives the run.  API_PRIVATE_KEYS_DIR points at the staging
  # directory, which altool searches first.
  local key_path="$1"
  if [[ -n "$ASC_TMP_DIR" && "$key_path" == "${ASC_TMP_DIR}/"* ]]; then
    return 0
  fi
  log "link_private_key: no staging copy to link; the key stays in the environment"
  return 0
}

# ---------------------------------------------------------------------------
# THE VERSION NUMBERS (owner directive 2026-10-24, AFC-517 / CT-2444)
# ---------------------------------------------------------------------------
# The rule itself is in the header comment above; this is where it is applied.
# The readable, unit-tested copy of it is scripts/ios-fleet/version-plan.mjs.
#
# MARKETING_VERSION (CFBundleShortVersionString) is <prefix>.<P+1>:
#   <prefix> is the train from marketingVersionDefault, and P is the highest
#   patch App Store Connect already holds on that train (App Store versions
#   AND TestFlight trains, drift trains ignored).  The marketing version is
#   the next patch, so it never collides with an existing one.
#
# CURRENT_PROJECT_VERSION (CFBundleVersion) is the repo commit count:
#   - it names the EXACT commit a build came from, so a TestFlight or Sparkle
#     build can be traced to source without a second lookup
#   - it is monotonic by construction, so it can never regress
#   - it is raised above the App Store Connect floor when it has to be (a
#     shallow checkout understates the count, and the retired UTC stamps are
#     still higher than a fresh commit count)
#
# The two numbers are independent.  The build number is NEVER derived from
# the marketing version, and the marketing version is never derived from the
# build number:  that is what stopped App Store Connect from showing
# "1.0.2358 (2358)".
#
# App Store Connect is the only record that shipping advances, so it is the
# only record that can answer "which patches does this train hold?" and
# "which build numbers are taken?".  The local build-seq counter
# (~/.cache/ios-fleet/build-seq-<app>.txt) and the MARKETING_VERSION in
# project.pbxproj are NOT sources any more:  the counter is never written,
# and the project file is only read to print the agreement NOTICE.

# Highest N in MARKETING_VERSION = <prefix>.N across the project's build
# configurations. 0 when the file is unreadable or holds no on-train value.
#
# NOT A SEQUENCING INPUT.  project.pbxproj does not feed the marketing
# version or the build number any more (AFC-517); this only backs the
# agreement NOTICE below, so a stale value in the project file is visible
# instead of silently steering a ship.
project_marketing_seq() {
  local proj_file="$1" prefix="$2" quiet="${3:-}" best=0 v n off_train=""
  if [[ ! -f "$proj_file" ]]; then
    printf '0'
    return 0
  fi
  while IFS= read -r v; do
    [[ -n "$v" ]] || continue
    n="${v#${prefix}.}"
    if [[ "$n" =~ ^[0-9]+$ && "$n" != "$v" ]]; then
      [[ "$n" -gt "$best" ]] && best="$n"
    else
      off_train="$v"
    fi
  done < <(grep -o 'MARKETING_VERSION = [^;]*;' "$proj_file" \
             | sed 's/MARKETING_VERSION = //; s/;$//' | sort -u)
  if [[ -n "$off_train" && -z "$quiet" ]]; then
    logerr "WARNING: project.pbxproj has MARKETING_VERSION=${off_train}, which is not on the ${prefix}.N train."
    logerr "WARNING: that value is ignored for sequencing. If you meant to start a new train,"
    logerr "WARNING: update marketingVersionDefault for '${APP_KEY}' in ${APPS_JSON}."
  fi
  printf '%s' "$best"
}

# The next shared merge-timestamp build for a fixed marketing version (owner,
# Oct 29 2026):  ONE build per app across iOS and macOS, max(S, M + 1), where
# S is the committer date of HEAD in America/Chicago as YYYYMMDDHHMM and M is
# the highest first numeric component among every build of the app on iOS and
# macOS plus every extra floor.  This is the same code path the release's one
# upstream plan-build step runs; an operator ship without --build plans here.
# Prints the build on stdout.  Returns 1 (and prints nothing) when it cannot
# be worked out.
#
# Runs inside $(...), so it must not call load_secrets:  the temp key dir that
# call writes would be stranded when the subshell exits.  The main shell
# resolves the credential once before the first call (see the build-number
# section); this only checks that one is available and fails closed otherwise.
asc_next_shared_build() {
  local out rc paired_id feed feed_xml feed_err feed_errfile max floor stamp
  command -v "$ASC_NODE" >/dev/null 2>&1 || return 1
  if [[ -z "${ASC_KEY_ID:-}" && -z "${APPLE_API_KEY_ID:-}" && ! -x "$FLEET_SECRETS_BIN" ]] && ! command -v fleet-secrets >/dev/null 2>&1; then
    logerr "shared-build: no ASC_* in env and no fleet-secrets; cannot verify against App Store Connect"
    return 1
  fi
  stamp="$(TZ=America/Chicago git -C "$REPO_ROOT" show -s --format=%cd --date=format-local:%Y%m%d%H%M HEAD 2>/dev/null || true)"
  if [[ ! "$stamp" =~ ^[1-9][0-9]{11}$ ]]; then
    logerr "shared-build: cannot read a 12-digit merge stamp from HEAD in ${REPO_ROOT}; nothing guessed"
    return 1
  fi
  paired_id="$(json_get "$APP_KEY" pairedBundleId 2>/dev/null || true)"
  [[ "$paired_id" == "null" ]] && paired_id=""
  if [[ -z "$paired_id" ]]; then
    paired_id="$(json_get "$APP_KEY" macBundleId 2>/dev/null || true)"
    [[ "$paired_id" == "null" ]] && paired_id=""
  fi
  if [[ -z "$paired_id" && "${PLATFORM:-}" == "macOS" && -n "${BUNDLE_ID:-}" ]]; then
    paired_id="$(python3 - "$APPS_JSON" "$BUNDLE_ID" 2>/dev/null <<'PY'
import json, sys
path, want = sys.argv[1], sys.argv[2]
try:
    apps = json.load(open(path)).get("apps", {})
except Exception:
    sys.exit(0)
for entry in apps.values():
    if not isinstance(entry, dict):
        continue
    if entry.get("pairedBundleId") == want or entry.get("macBundleId") == want:
        peer = entry.get("bundleId")
        if peer:
            print(peer, end="")
            break
PY
)" || true
    [[ "$paired_id" == "null" ]] && paired_id=""
  fi
  feed="$(json_get "$APP_KEY" pairedBuildFeed 2>/dev/null || true)"
  [[ "$feed" == "null" ]] && feed=""
  floor=""
  if [[ -n "$feed" ]]; then
    case "$feed" in
      https://*) ;;
      *)
        logerr "shared-build: paired build feed ${feed} rejected: URL must start with https://"
        return 1
        ;;
    esac
    if ! command -v curl >/dev/null 2>&1; then
      logerr "shared-build: curl not on PATH; cannot read paired build feed ${feed}"
      return 1
    fi
    feed_errfile="$(mktemp "${TMPDIR:-/tmp}/ios-fleet-feed.XXXXXX" 2>/dev/null || printf '')"
    set +e
    if [[ -n "$feed_errfile" ]]; then
      feed_xml="$(curl -fsSL --proto =https --proto-redir =https --connect-timeout 10 --max-time 30 --max-filesize 5000000 "$feed" 2>"$feed_errfile")"
      rc=$?
      feed_err="$(cat "$feed_errfile" 2>/dev/null || true)"
      rm -f "$feed_errfile" 2>/dev/null || true
    else
      feed_xml="$(curl -fsSL --proto =https --proto-redir =https --connect-timeout 10 --max-time 30 --max-filesize 5000000 "$feed" 2>/dev/null)"
      rc=$?
      feed_err=""
    fi
    set -e
    if [[ $rc -ne 0 || -z "$feed_xml" ]]; then
      logerr "shared-build: paired build feed fetch failed (rc=${rc}): ${feed}${feed_err:+ -- ${feed_err}}"
      return 1
    fi
    max="$(printf '%s' "$feed_xml" | grep -o -E '<sparkle:version>[[:space:]]*[0-9]+[[:space:]]*</sparkle:version>' 2>/dev/null | grep -o -E '[0-9]+' 2>/dev/null | sort -n 2>/dev/null | tail -n 1 2>/dev/null || true)"
    if [[ ! "$max" =~ ^[0-9]+$ ]]; then
      logerr "shared-build: paired build feed ${feed} holds no numeric <sparkle:version>; cannot work out the feed floor"
      return 1
    fi
    max="$(printf '%s' "$max" | sed 's/^0*//')"
    [[ -z "$max" ]] && max="0"
    # Capped at 12 digits:  the planner caps the shared build at 12 digits,
    # so a larger floor could never plan a shippable build.
    if [[ "$max" == "0" || "${#max}" -gt 12 ]]; then
      logerr "shared-build: paired build feed ${feed} floor ${max} rejected: expected numeric, >= 1, at most 12 digits"
      return 1
    fi
    floor="$max"
  fi
  set +e
  if [[ -n "$paired_id" && -n "$floor" ]]; then
    out=$(asc_client plan-release-build "$BUNDLE_ID" "$paired_id" "$floor" --merge-stamp "$stamp")
    rc=$?
  elif [[ -n "$paired_id" ]]; then
    out=$(asc_client plan-release-build "$BUNDLE_ID" "$paired_id" --merge-stamp "$stamp")
    rc=$?
  elif [[ -n "$floor" ]]; then
    out=$(asc_client plan-release-build "$BUNDLE_ID" "$floor" --merge-stamp "$stamp")
    rc=$?
  else
    out=$(asc_client plan-release-build "$BUNDLE_ID" --merge-stamp "$stamp")
    rc=$?
  fi
  set -e
  if [[ $rc -ne 0 || ! "$out" =~ ^[1-9][0-9]{11}$ ]]; then
    logerr "shared-build: cannot work out the next shared merge-timestamp build; nothing guessed"
    return 1
  fi
  printf '%s' "$out"
}

# The highest first numeric component among every build of THIS app on THIS
# platform only (all trains), or 0 when that slice holds no builds.  Backs the
# fixed-mode --build check:  an operator-passed build must be greater than
# every existing build of this app and platform, while the paired platform may
# reuse the same value.  Prints the max on stdout.  Returns 1 (and prints
# nothing) when it cannot be worked out.
#
# Runs inside $(...), so like asc_next_shared_build it must not call
# load_secrets; the main shell resolves the credential once before the first
# fixed-mode call (see the build-number section).
asc_this_platform_max() {
  local out rc
  command -v "$ASC_NODE" >/dev/null 2>&1 || return 1
  if [[ -z "${ASC_KEY_ID:-}" && -z "${APPLE_API_KEY_ID:-}" && ! -x "$FLEET_SECRETS_BIN" ]] && ! command -v fleet-secrets >/dev/null 2>&1; then
    logerr "shared-build: no ASC_* in env and no fleet-secrets; cannot verify against App Store Connect"
    return 1
  fi
  set +e
  out=$(asc_client max-build "$BUNDLE_ID" "$ASC_PLATFORM" 2>/dev/null)
  rc=$?
  set -e
  [[ $rc -eq 0 && "$out" =~ ^[0-9]+$ ]] || return 1
  printf '%s' "$out"
}

# True when the first integer is strictly greater than the second.  Compares
# by length, then lexicographically, so values past 64-bit order correctly
# (bash arithmetic does not reach them).  Both args must be digit strings.
int_greater() {
  local a="$1" b="$2"
  if [[ "${#a}" -gt "${#b}" ]]; then
    return 0
  fi
  if [[ "${#a}" -lt "${#b}" ]]; then
    return 1
  fi
  ( LC_ALL=C; [[ "$a" > "$b" ]] )
}

asc_released_store_version() {
  local plat="${1:-}" out rc
  command -v "$ASC_NODE" >/dev/null 2>&1 || return 1
  load_secrets >/dev/null || return 1
  set +e
  out=$(asc_client released-store-version "$BUNDLE_ID" "$plat" 2>/dev/null)
  rc=$?
  set -e
  [[ $rc -eq 0 ]] || return 1
  printf '%s' "$out"
}

asc_latest_marketing_patch() {
  local prefix="$1" plat="${2:-}" out rc
  if ! command -v "$ASC_NODE" >/dev/null 2>&1; then
    logerr "asc-patch: node not on PATH; cannot verify against App Store Connect"
    return 1
  fi
  # The hosted trio is a credential source too (AFC-459), so the guard has to
  # know about it:  a run that carries only APPLE_API_KEY_ID can still be
  # verified against App Store Connect.
  if [[ -z "${ASC_KEY_ID:-}" && -z "${APPLE_API_KEY_ID:-}" && ! -x "$FLEET_SECRETS_BIN" ]] && ! command -v fleet-secrets >/dev/null 2>&1; then
    logerr "asc-patch: no ASC_* in env and no fleet-secrets; cannot verify against App Store Connect"
    return 1
  fi
  # The client never reads a key file, so the credential is resolved here and
  # handed over in the child's environment.  This runs in a subshell, so the
  # staged copy is released when the query ends.
  if ! load_secrets >/dev/null; then
    logerr "asc: load_secrets failed; cannot verify against App Store Connect"
    return 1
  fi
  set +e
  out=$(asc_client latest-marketing-patch "$BUNDLE_ID" "$prefix" "$plat" 2>/dev/null)
  rc=$?
  if [[ $rc -eq 4 ]]; then
    set -e
    logerr "asc-patch: App Store Connect rejected the credential (HTTP 401/403)"
    return 4
  fi
  set -e
  if [[ $rc -ne 0 || ! "$out" =~ ^[0-9]+$ ]]; then
    logerr "asc-patch: query failed (rc=${rc}); cannot verify against App Store Connect"
    return 1
  fi
  printf '%s' "$out"
}

# The build floor for one marketing train:  every build already in that train
# (Apple requires build numbers to grow inside one train, so the retired UTC
# stamps still hold the floor up) plus the app's plain-integer builds below
# 1000000000 (EVERY build on macOS, where build numbers grow across trains).
#
# Prints "<floor> <train> <app>" on stdout -- the three numbers the version
# plan log line names.  Returns 1 (and prints nothing) when ASC cannot be
# consulted.
asc_build_floor() {
  local version="$1" plat="${2:-}" out rc err train app errfile
  if ! command -v "$ASC_NODE" >/dev/null 2>&1; then
    logerr "asc-floor: node not on PATH; cannot verify against App Store Connect"
    return 1
  fi
  if [[ -z "${ASC_KEY_ID:-}" && -z "${APPLE_API_KEY_ID:-}" && ! -x "$FLEET_SECRETS_BIN" ]] && ! command -v fleet-secrets >/dev/null 2>&1; then
    logerr "asc-floor: no ASC_* in env and no fleet-secrets; cannot verify against App Store Connect"
    return 1
  fi
  if ! load_secrets >/dev/null; then
    logerr "asc: load_secrets failed; cannot verify against App Store Connect"
    return 1
  fi
  errfile="$(mktemp "${TMPDIR:-/tmp}/ios-fleet-floor.XXXXXX" 2>/dev/null || printf '')"
  set +e
  out=$(asc_client build-floor "$BUNDLE_ID" "$version" "$plat" 2>"$errfile")
  rc=$?
  # Keep the client's build-floor lines:  they carry Apple's HTTP status,
  # which the fatal message below tells the operator to look for.
  if [[ -s "$errfile" ]]; then
    while IFS= read -r _fl; do
      case "$_fl" in build-floor:*|latest-build-seq:*) logerr "asc-floor: ${_fl}" ;; esac
    done <"$errfile"
  fi
  if [[ $rc -eq 4 ]]; then
    set -e
    logerr "asc-floor: App Store Connect rejected the credential (HTTP 401/403)"
    rm -f "$errfile" >/dev/null 2>&1 || true
    return 4
  fi
  set -e
  err="$(cat "$errfile" 2>/dev/null || true)"
  rm -f "$errfile" 2>/dev/null || true
  if [[ $rc -ne 0 || ! "$out" =~ ^[0-9]+$ ]]; then
    logerr "asc-floor: query failed (rc=${rc}); cannot verify against App Store Connect"
    return 1
  fi
  # The client prints the two parts of the floor on stderr, so the log line
  # can name them; fall back to the combined floor when they are missing.
  train="$(printf '%s' "$err" | sed -n 's/.*[^a-z]train=\([0-9][0-9]*\).*/\1/p' | tail -n 1)"
  app="$(printf '%s' "$err" | sed -n 's/.*[^a-z]app=\([0-9][0-9]*\).*/\1/p' | tail -n 1)"
  printf '%s %s %s' "$out" "${train:-$out}" "${app:-$out}"
}

# The major.minor train a marketing version belongs to: "2.0.123" -> "2.0",
# "3" -> "3.0".  The floor is per-train, so the train has to come from the
# version actually being shipped rather than always from the default.
version_prefix() {
  printf '%s' "${1:-1.0}" | awk -F. '{ if (NF >= 2) print $1"."$2; else print $1".0" }'
}

marketing_prefix() {
  # "1.0" from marketingVersionDefault (1.0 or 1.0.x both yield 1.0).
  version_prefix "${DEFAULT_MARKETING:-1.0}"
}

ship_state_path() {
  echo "${STATE_DIR}/last-ship-${APP_KEY}.txt"
}

repo_head_sha() {
  git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo "unknown"
}

# Decide whether this run may upload: rate limit + "no new commits since the
# last successful ship". Does not apply to --export-only (local IPA only) or
# --force-ship.
#
# This function DECIDES and LOGS; it does not exit. That separation is the fix
# for the ordering bug observed live on 2026-08-12: the gate used to be
# evaluated after the build counter had already committed floor+1 to it, so a
# rate-limited attempt still burned a build number. The sequence advanced
# 5 -> 6 while the run skipped, leaving 1.0.6 existing nowhere and the local
# counter drifting further from App Store Connect. The caller now evaluates the
# gate BEFORE any version is resolved, so a skipped run consumes nothing.
#
# Sets SHIP_GATE_DECISION to "proceed" or "skip".
SHIP_GATE_DECISION="proceed"
evaluate_ship_gate() {
  SHIP_GATE_DECISION="proceed"
  if [[ "$FORCE_SHIP" -eq 1 ]]; then
    log "force-ship: bypassing min-interval / same-HEAD gate"
    return 0
  fi
  if [[ "$EXPORT_ONLY" -eq 1 ]]; then
    return 0
  fi

  local min_sec min_src path last_ts last_sha now elapsed head_sha
  # Report which source the number came from, so the log answers "why did this
  # not ship" without anyone reading the script. Non-numeric / empty -> default,
  # and say so rather than crediting the env var for a value it did not supply.
  if [[ -n "${IOS_TF_MIN_INTERVAL_SEC:-}" && "${IOS_TF_MIN_INTERVAL_SEC}" =~ ^[0-9]+$ ]]; then
    min_sec="$IOS_TF_MIN_INTERVAL_SEC"
    min_src="IOS_TF_MIN_INTERVAL_SEC"
  else
    min_sec="$DEFAULT_MIN_INTERVAL_SEC"
    min_src="DEFAULT_MIN_INTERVAL_SEC in $(basename "$0")"
    if [[ -n "${IOS_TF_MIN_INTERVAL_SEC:-}" ]]; then
      log "ship-gate: IOS_TF_MIN_INTERVAL_SEC is not a number; using the default"
    fi
  fi
  path="$(ship_state_path)"
  head_sha="$(repo_head_sha)"
  now="$(date +%s)"

  if [[ ! -f "$path" ]]; then
    log "ship-gate: no prior ship for ${APP_KEY}; proceeding"
    return 0
  fi

  # Format: "<unix_ts> <git_sha>"
  read -r last_ts last_sha <"$path" || true
  if ! [[ "${last_ts:-}" =~ ^[0-9]+$ ]]; then
    log "ship-gate: bad state file; proceeding"
    return 0
  fi

  if [[ -n "${last_sha:-}" && "$last_sha" != "unknown" && "$head_sha" == "$last_sha" ]]; then
    log "ship-gate: skip — HEAD ${head_sha:0:10} already shipped for ${APP_KEY} (no new commits)"
    log "ship-gate: use --force-ship to upload the same HEAD again"
    SHIP_GATE_DECISION="skip"
    return 0
  fi

  elapsed=$((now - last_ts))
  if [[ "$elapsed" -lt "$min_sec" ]]; then
    local remain=$((min_sec - elapsed))
    local remain_m=$(( (remain + 59) / 60 ))
    local min_m=$(( min_sec / 60 ))
    log "ship-gate: skip — last ${APP_KEY} ship ${elapsed}s ago; min interval ${min_sec}s (~${remain_m}m left)"
    log "ship-gate: that ${min_sec}s (${min_m}m) limit comes from ${min_src}."
    log "ship-gate: it is THE throttle on automatic shipping — .github/workflows/ios-ship.yml"
    log "ship-gate: runs on every push to main touching clients/ios/**, and most runs skip here."
    log "ship-gate: override this run with IOS_TF_MIN_INTERVAL_SEC=<seconds> or --force-ship;"
    log "ship-gate: change the standing limit by editing DEFAULT_MIN_INTERVAL_SEC (owner's call)."
    SHIP_GATE_DECISION="skip"
    return 0
  fi

  log "ship-gate: ok — ${elapsed}s since last ship (min ${min_sec}s from ${min_src}); HEAD ${head_sha:0:10}"
}

record_successful_ship() {
  local path head_sha now
  path="$(ship_state_path)"
  head_sha="$(repo_head_sha)"
  now="$(date +%s)"
  mkdir -p "$STATE_DIR"
  chmod 700 "$STATE_DIR" 2>/dev/null || true
  printf '%s %s\n' "$now" "$head_sha" >"$path"
  chmod 600 "$path" 2>/dev/null || true
  log "ship-gate: recorded success ts=${now} sha=${head_sha:0:10} -> ${path}"
  # Public version manifest for the in-app update prompt.  Best-effort —
  # a publish miss must never fail a ship that already uploaded.
  if [[ -n "${BUNDLE_ID:-}" && -n "${MARKETING:-}" ]]; then
    local apple_id display
    local -a pub_args
    apple_id="$(json_get "$APP_KEY" appleId || true)"
    display="$(json_get "$APP_KEY" displayName || true)"
    pub_args=(--bundle-id "$BUNDLE_ID" --version "$MARKETING")
    [[ -n "${BUILD_NUM:-}" ]] && pub_args+=(--build "$BUILD_NUM")
    [[ -n "${apple_id:-}" ]] && pub_args+=(--apple-id "$apple_id")
    [[ -n "${display:-}" ]] && pub_args+=(--display-name "$display")
    if bash "${FLEET_DIR}/publish-ios-versions.sh" "${pub_args[@]}" >/dev/null 2>&1; then
      log "version-manifest: published ${BUNDLE_ID} ${MARKETING}"
    else
      log "warning: version-manifest publish failed (non-fatal)"
    fi
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo-root) REPO_ROOT="$2"; shift 2 ;;
    --build) FORCE_BUILD="$2"; shift 2 ;;
    --version) FORCE_VERSION="$2"; shift 2 ;;
    --export-only) EXPORT_ONLY=1; shift ;;
    --upload-only) UPLOAD_ONLY_IPA="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --skip-xcodegen) SKIP_XCODEGEN=1; shift ;;
    --allow-dirty) ALLOW_DIRTY=1; shift ;;
    --force-ship) FORCE_SHIP=1; shift ;;
    --allow-unverified-seq) ALLOW_UNVERIFIED_SEQ=1; shift ;;
    --sync-project-version) SYNC_PROJECT_VERSION=1; shift ;;
    -h|--help) usage ;;
    -*) die "unknown option: $1 (try --help)" ;;
    *)
      if [[ -z "$APP_KEY" ]]; then
        APP_KEY="$1"; shift
      else
        die "unexpected arg: $1"
      fi
      ;;
  esac
done

[[ -n "$APP_KEY" ]] || die "app key required (e.g. socratic, congress, usage, usage-local, dealdex, autorotate, autorotate-mac, contactlogo, contactlogo-mac, botfleet, botfleet-mac)"
[[ -f "$APPS_JSON" ]] || die "missing apps registry: $APPS_JSON"

# Validate APP_KEY against apps.json before requiring Xcode tools so --help-adjacent
# and CI unit tests can reject unknown keys on Linux runners without xcodebuild.
_EARLY_BUNDLE="$(json_get "$APP_KEY" bundleId)"
_EARLY_SCHEME="$(json_get "$APP_KEY" scheme)"
_EARLY_PROJECT="$(json_get "$APP_KEY" projectRel)"
[[ -n "$_EARLY_BUNDLE" && -n "$_EARLY_SCHEME" && -n "$_EARLY_PROJECT" ]] || die "unknown app key or incomplete registry: $APP_KEY"

# Prefer stable Xcode.app over Xcode-beta for TestFlight / ASC compatibility.
# Beta toolchains + beta macOS stamp BuildMachineOSBuild that App Store review
# rejects as INVALID_BINARY even when TestFlight accepts the same IPA.
if [[ -z "${DEVELOPER_DIR:-}" ]]; then
  if [[ -d /Applications/Xcode.app/Contents/Developer ]]; then
    export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
  elif [[ -d /Applications/Xcode-beta.app/Contents/Developer ]]; then
    echo "[ios-ship] warning: only Xcode-beta present; ASC Invalid Binary risk" >&2
    export DEVELOPER_DIR=/Applications/Xcode-beta.app/Contents/Developer
  fi
fi
if [[ -n "${DEVELOPER_DIR:-}" ]]; then
  echo "[ios-ship] DEVELOPER_DIR=${DEVELOPER_DIR}"
fi

need_cmd xcodebuild
need_cmd /usr/bin/python3

# Owner 2026-08-11: always use stable Xcode.app for archive/export/upload.
# Xcode-beta breaks TestFlight / App Store Connect tooling compatibility.
# Override only if DEVELOPER_DIR is already set to a non-beta path.
if [[ -z "${DEVELOPER_DIR:-}" || "$DEVELOPER_DIR" == *Xcode-beta* ]]; then
  if [[ -d /Applications/Xcode.app/Contents/Developer ]]; then
    export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
  fi
fi
if [[ -n "${DEVELOPER_DIR:-}" ]]; then
  log "using DEVELOPER_DIR=${DEVELOPER_DIR}"
  xcodebuild -version || die "xcodebuild broken under DEVELOPER_DIR=${DEVELOPER_DIR}"
fi


if [[ -z "$REPO_ROOT" ]]; then
  REPO_ROOT="$(pwd)"
fi
REPO_ROOT="$(cd "$REPO_ROOT" && pwd)"

DISPLAY_NAME="$(json_get "$APP_KEY" displayName)"
BUNDLE_ID="$(json_get "$APP_KEY" bundleId)"
PLATFORM="$(json_get "$APP_KEY" platform)"
SCHEME="$(json_get "$APP_KEY" scheme)"
PROJECT_REL="$(json_get "$APP_KEY" projectRel)"
PROJECT_REL_ALT="$(json_get "$APP_KEY" projectRelAlt)"
XCODEGEN_DIR="$(json_get "$APP_KEY" xcodegenDir)"
DEFAULT_MARKETING="$(json_get "$APP_KEY" marketingVersionDefault)"
# Optional fixed-version policy (owner, Oct 29 2026): the marketing version does
# not count up per ship; the build is one shared merge-timestamp build per app
# across iOS and macOS, max(S, M + 1) (see asc-api.mjs plan-release-build and
# shared-build.mjs).  S is the committer date of HEAD in America/Chicago as
# YYYYMMDDHHMM; M is the highest first numeric component among every build of
# the app on iOS and macOS plus every extra floor.
# apps.json keys: fixedMarketingVersion ("1.1.3"), optional pairedBundleId (the
# paired app whose builds join the inventory: the Mac bundle id on an iOS
# entry, the iOS bundle id on a macOS entry; macBundleId is an accepted alias),
# optional pairedBuildFeed (a Sparkle appcast URL whose max <sparkle:version>
# joins as an extra floor).  Absent fixedMarketingVersion keeps the next-patch
# behaviour.  Fixed mode works on both platforms: the build sits above every
# build of both apps, which is what macOS needs.
FIXED_MARKETING="$(json_get "$APP_KEY" fixedMarketingVersion)"

if [[ -z "$PLATFORM" ]]; then
  if [[ "$APP_KEY" == *-mac || "$SCHEME" == *[Mm]ac* ]]; then
    PLATFORM="macOS"
  else
    PLATFORM="iOS"
  fi
fi

[[ -n "$BUNDLE_ID" && -n "$SCHEME" && -n "$PROJECT_REL" ]] || die "unknown app key or incomplete registry: $APP_KEY"
if [[ "$BUNDLE_ID" == "me.grok.dealdex" ]]; then
  die "refusing to upload me.grok.dealdex"
fi
if [[ "$APP_KEY" == "dealdex" && "$BUNDLE_ID" != "net.dealdex" ]]; then
  die "DealDex live bundle is net.dealdex, not ${BUNDLE_ID}"
fi

if [[ -z "$UPLOAD_ONLY_IPA" && "$DRY_RUN" -eq 0 ]]; then
  if [[ "$ALLOW_DIRTY" -eq 0 ]]; then
    if ! git -C "$REPO_ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      die "not a git repo: $REPO_ROOT (pass --allow-dirty to override)"
    fi
    if [[ -n "$(git -C "$REPO_ROOT" status --porcelain 2>/dev/null)" ]]; then
      die "dirty worktree at $REPO_ROOT (commit first, or pass --allow-dirty)"
    fi
  fi
fi

# ---------------------------------------------------------------------------
# SHIP GATE FIRST, THEN THE BUILD NUMBER.
# ---------------------------------------------------------------------------
# Ordering matters and used to be wrong. The gate was evaluated ~60 lines below
# the point where the build counter committed floor+1, so every
# rate-limited attempt burned a version that never shipped (observed live
# 2026-08-12: skipped at 4392s of a 9000s interval, sequence still went 5 -> 6).
#
# Everything the gate needs is already resolved above: APP_KEY, REPO_ROOT (for
# HEAD), EXPORT_ONLY, FORCE_SHIP, STATE_DIR. Nothing between here and the old
# call site set up anything it reads, so moving it earlier drops no step. What
# it now runs BEFORE is: PBXPROJ resolution, the App Store Connect queries
# (the marketing patch and the build floor), the project-version agreement
# check, --sync-project-version, load_secrets, and the output dirs.  No
# number is consumed from a local cache any more:  App Store Connect is the
# only record that shipping advances.
# The dirty-worktree check stays ahead of the gate so a dirty tree still fails
# loudly rather than being masked by a quiet rate-limit skip.
#
# --force-ship and --export-only still bypass the gate exactly as before, and
# --dry-run still reports the gate outcome alongside the version plan (it peeks
# at the version without shipping it, so evaluating early changes nothing for
# it beyond ordering the log lines).
evaluate_ship_gate

# Capture the previously-shipped sha for the TestFlight release notes BEFORE
# anything can rewrite the state file. record_successful_ship() overwrites it
# after ensure_tf_ready, so reading it later happens to work today -- capturing
# it here makes the notes immune to a future reordering, which is exactly the
# class of bug the ship-gate comment above documents.
PREV_SHIP_SHA=""
if [[ -f "$(ship_state_path)" ]]; then
  read -r _prev_ts PREV_SHIP_SHA <"$(ship_state_path)" || true
  [[ "${PREV_SHIP_SHA:-}" != "unknown" ]] || PREV_SHIP_SHA=""
fi
# Which subtree is "this app's iOS code" -- used only as the tie-break when the
# commit range exceeds the release-notes bullet cap.
IOS_PATH_PREFIX="$(dirname "$PROJECT_REL")"

if [[ "$SHIP_GATE_DECISION" == "skip" && "$DRY_RUN" -eq 0 ]]; then
  log "ship-gate: exiting 0 before any build number is consumed (sequence untouched)"
  exit 0
fi

# Where the version the project itself declares lives. Best-effort: for
# XcodeGen apps the .xcodeproj may not exist until it is generated below, in
# which case there is nothing to compare the shipped version against.
PBXPROJ=""
if _proj_dir="$(resolve_project "$REPO_ROOT" "$PROJECT_REL" "$PROJECT_REL_ALT" 2>/dev/null)"; then
  PBXPROJ="${_proj_dir}/project.pbxproj"
fi

MARKETING_PREFIX="$(marketing_prefix)"

# The App Store Connect platform key.  "macOS" in apps.json is MAC_OS there.
ASC_PLATFORM="IOS"
if [[ "$PLATFORM" == "macOS" ]]; then
  ASC_PLATFORM="MAC_OS"
fi

# What the version plan is built from.  Printed in the "version plan:" log
# line so the log answers "where did that build number come from?" without
# anyone reading the script.
PLAN_ASC_PATCH="n/a"
PLAN_TARGET_PATCH=""
PLAN_FLOOR="n/a"
PLAN_TRAIN_FLOOR="n/a"
PLAN_APP_FLOOR="n/a"
PLAN_COMMIT_COUNT="n/a"
FIXED_MODE=0
PLAN_READY=0

if [[ -n "$UPLOAD_ONLY_IPA" ]]; then
  # The IPA already carries the versions it was built with. Resolving — let
  # alone consuming — a version here would burn a marketing version on a run
  # that cannot possibly use it, which is the same defect as the gate-ordering
  # bug above. It would also drag in the App Store Connect queries' hard
  # failure when ASC is unreachable, blocking a legitimate retry of an
  # already-built IPA.
  MARKETING="(from IPA)"
  BUILD_NUM="(from IPA)"
  log "version: taken from the existing IPA (--upload-only); sequence neither consulted nor consumed"
else
  PLAN_READY=1

  # The repo commit count:  the build number names the exact commit a build
  # came from, so it is the starting point for CFBundleVersion.  It is not
  # enough on its own — the App Store Connect floor below raises it when it
  # has to be — but it is never invented:  a checkout with no readable git
  # history cannot be numbered at all.
  COMMIT_COUNT="$(git -C "$REPO_ROOT" rev-list --count HEAD 2>/dev/null || true)"
  if [[ "$COMMIT_COUNT" =~ ^[0-9]+$ ]]; then
    PLAN_COMMIT_COUNT="$COMMIT_COUNT"
  fi

  # ---- the marketing version ---------------------------------------------
  # --version is an exact override.  Otherwise the version is the next patch
  # on the default train, and P comes from App Store Connect.
  FIXED_MODE=0
  if [[ -n "$FIXED_MARKETING" && ( -z "$FORCE_VERSION" || "$FORCE_VERSION" == "$FIXED_MARKETING" ) ]]; then
    [[ "$FIXED_MARKETING" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] \
      || die "fixedMarketingVersion '${FIXED_MARKETING}' for ${APP_KEY} in apps.json is not M.m.p (three dot-separated integers).  Nothing was shipped."
    FORCE_VERSION="$FIXED_MARKETING"
    FIXED_MODE=1
    log "version: fixed marketing version ${FIXED_MARKETING} from apps.json; it does not count up per ship"
    # A released App Store version closes its train:  a fixed version at or
    # below one is refused, never silently bumped.
    _rel="$(asc_released_store_version "$ASC_PLATFORM" 2>/dev/null)" \
      || die "cannot read the released App Store version for ${BUNDLE_ID}, so fixedMarketingVersion ${FIXED_MARKETING} cannot be checked against a closed train.  Nothing was shipped or bumped."
    if [[ -n "$_rel" ]]; then
      if ! python3 -c 'import sys
a=[int(x) for x in sys.argv[1].split(".")]; b=[int(x) for x in sys.argv[2].split(".")]
n=max(len(a),len(b)); a+= [0]*(n-len(a)); b+=[0]*(n-len(b))
sys.exit(0 if a>b else 1)' "$FIXED_MARKETING" "$_rel"; then
        die "fixedMarketingVersion ${FIXED_MARKETING} is at or below the released App Store version ${_rel}.  Apple requires each new version to be greater than the last released one.  Nothing was bumped.  Pick a version above ${_rel} in apps.json."
      fi
    fi
  fi
  if [[ -n "$FORCE_VERSION" ]]; then
    MARKETING="$FORCE_VERSION"
    # The patch the operator pinned, on its own train ("2.0.5" -> 5).
    _pinned="${FORCE_VERSION##*.}"
    if [[ "$_pinned" =~ ^[0-9]+$ ]]; then
      PLAN_ASC_PATCH="pinned"
      PLAN_TARGET_PATCH="$_pinned"
    fi
  else
    set +e
    _patch="$(asc_latest_marketing_patch "$MARKETING_PREFIX" "$ASC_PLATFORM")"
    _rc=$?
    if [[ $_rc -eq 4 ]]; then
      die "App Store Connect rejected the API key (HTTP 401/403) while reading the next marketing version.
  Fix the key (ASC_* in env or Infisical /asc; fleet-secrets doctor) and re-run.
  --allow-unverified-seq does not cover a rejected credential:  the upload would fail with it too."
    fi
    set -e
    if [[ $_rc -ne 0 || ! "$_patch" =~ ^[0-9]+$ ]]; then
      if [[ "$ALLOW_UNVERIFIED_SEQ" -eq 0 ]]; then
        die "cannot determine the next marketing version.
  App Store Connect could not be consulted.  The marketing version is the next
  patch on the ${MARKETING_PREFIX} train, and App Store Connect is the only
  record of which patches that train already holds:  guessing would ship a
  version that already exists (or skip one that does not).
  Fix one of these, then re-run:
    1) restore ASC access: check ASC_* in env or Infisical /asc (fleet-secrets doctor) and that 'node' is on PATH, then
       run: node ${FLEET_DIR}/asc-api.mjs latest-marketing-patch ${BUNDLE_ID} ${MARKETING_PREFIX} ${ASC_PLATFORM}
     2) or pin the version explicitly:  --version <X.Y.Z>
        --version is honoured exactly, so the marketing version no longer needs
        App Store Connect.  The build number is still automatic:  the repo
        commit count, raised above the floor of that train.
    3) or, only if you are certain, re-run with --allow-unverified-seq"
      fi
      logerr "WARNING: --allow-unverified-seq set; the marketing version is planned from an UNVERIFIED patch (P=0)"
      _patch=0
    fi
    PLAN_ASC_PATCH="$_patch"
    PLAN_TARGET_PATCH="$((_patch + 1))"
    MARKETING="${MARKETING_PREFIX}.${PLAN_TARGET_PATCH}"
  fi

  # Fixed mode resolves the App Store Connect credential once here, in the
  # main shell:  asc_next_shared_build runs inside $(...), where the temp key
  # dir load_secrets writes would be stranded when the subshell exits.  Guarded
  # to fixed mode, after the last per-query subshell helper on that path, so
  # the next-patch path keeps resolving per query exactly as before.
  if [[ "$FIXED_MODE" -eq 1 ]]; then
    load_secrets >/dev/null || true
  fi

  # ---- the build number ---------------------------------------------------
  if [[ -n "$FORCE_BUILD" ]]; then
    if [[ "$FIXED_MODE" -eq 1 ]]; then
      [[ "$FORCE_BUILD" =~ ^[1-9][0-9]{11}$ ]] || die "fixed mode requires a 12-digit merge-timestamp build (YYYYMMDDHHMM, no leading zero); nothing shipped"
      _this_max="$(asc_this_platform_max)" || die "cannot verify the existing builds of ${BUNDLE_ID} on ${ASC_PLATFORM}, so --build ${FORCE_BUILD} cannot be checked against them.  Nothing was shipped."
      _this_max="$(printf '%s' "$_this_max" | sed 's/^0*//')"
      [[ -z "$_this_max" ]] && _this_max="0"
      int_greater "$FORCE_BUILD" "$_this_max" || die "--build ${FORCE_BUILD} is at or below the highest existing build ${_this_max} of ${BUNDLE_ID} on ${ASC_PLATFORM}; nothing shipped"
    fi
    # An explicit --build is honoured exactly, and it does NOT move the
    # marketing version:  the two numbers are independent.
    BUILD_NUM="$FORCE_BUILD"
    # An explicit --build is honoured exactly, but never as the retired
    # "1.0.N (N)" pair (AFC-517):  refuse rather than silently change it.
    if [[ -n "$PLAN_TARGET_PATCH" && "$BUILD_NUM" == "$PLAN_TARGET_PATCH" ]]; then
      die "--build ${BUILD_NUM} equals the patch of ${MARKETING}, which would ship ${MARKETING} (${BUILD_NUM}): the 1.0.N (N) form the owner retired (AFC-517).  Pass a different --build."
    fi
    log "version: operator override (--build/--version); the local build-seq counter is not consulted"
  elif [[ "$FIXED_MODE" -eq 1 ]]; then
    BUILD_NUM="$(asc_next_shared_build)" || die "cannot work out the next shared merge-timestamp build: incomplete inventory, unreadable merge stamp or unusable floor; nothing shipped"
    log "build: shared merge-timestamp build ${BUILD_NUM} for fixed version ${MARKETING}"
  else
    [[ "$PLAN_COMMIT_COUNT" =~ ^[0-9]+$ ]] || die "could not read the commit count from ${REPO_ROOT}; CFBundleVersion is the repo commit count and UTC timestamps are retired"

    # The floor:  every build already in the TARGET train, plus the app's own
    # plain-integer builds.  It is per-train, so it is read from the train
    # this run actually ships to — reading 1.0's floor for a 2.0 ship is what
    # produced stale builds like "2.0 (build 202510190002)".
    set +e
    _floor_line="$(asc_build_floor "$MARKETING" "$ASC_PLATFORM")"
    _rc=$?
    if [[ $_rc -eq 4 ]]; then
      die "App Store Connect rejected the API key (HTTP 401/403) while reading the build floor.
  Fix the key (ASC_* in env or Infisical /asc; fleet-secrets doctor) and re-run.
  --allow-unverified-seq does not cover a rejected credential:  the upload would fail with it too."
    fi
    set -e
    if [[ $_rc -ne 0 || -z "$_floor_line" ]]; then
      if [[ "$ALLOW_UNVERIFIED_SEQ" -eq 0 ]]; then
        die "cannot determine the build floor for ${MARKETING}.
  App Store Connect could not be consulted.  The build number must be greater
  than every build already in that train and greater than the app's own
  builds, and App Store Connect is the only record of them:  a build number
  that is not greater is rejected as a duplicate.
  Fix one of these, then re-run:
    1) restore ASC access: check ASC_* in env or Infisical /asc (fleet-secrets doctor) and that 'node' is on PATH, then
       run: node ${FLEET_DIR}/asc-api.mjs build-floor ${BUNDLE_ID} ${MARKETING} ${ASC_PLATFORM}
     2) or pass the build number explicitly:  --build <N>
        --build is honoured exactly:  CFBundleVersion becomes N.  It must be
        greater than every build already in that train.  --build does NOT move
        the marketing version any more:  the two numbers are independent.
     3) or, only if you are certain this train is empty, re-run with --allow-unverified-seq"
      fi
      logerr "WARNING: --allow-unverified-seq set; the build floor is UNVERIFIED (0)"
      _floor_line="0 0 0"
    fi
    # "<floor> <train> <app>":  the two parts of the floor, and the result.
    PLAN_FLOOR="$(printf '%s' "$_floor_line" | awk '{print $1}')"
    PLAN_TRAIN_FLOOR="$(printf '%s' "$_floor_line" | awk '{print $2}')"
    PLAN_APP_FLOOR="$(printf '%s' "$_floor_line" | awk '{print $3}')"
    [[ "$PLAN_FLOOR" =~ ^[0-9]+$ ]] || PLAN_FLOOR=0
    [[ "$PLAN_TRAIN_FLOOR" =~ ^[0-9]+$ ]] || PLAN_TRAIN_FLOOR=0
    [[ "$PLAN_APP_FLOOR" =~ ^[0-9]+$ ]] || PLAN_APP_FLOOR=0

    # Strictly-increasing guard:  ASC rejects a repeated (version, build)
    # pair, so never ship at or below the known floor.  The guard fires when
    # the floor is at or above the commit count — because App Store Connect
    # already holds it, or because a shallow checkout understates the commit
    # count — so the log line names the floor rather than asserting the
    # commit count was shipped.
    BUILD_NUM="$PLAN_COMMIT_COUNT"
    if [[ "$FIXED_MODE" -ne 1 && "$BUILD_NUM" -le "$PLAN_FLOOR" ]]; then
      BUILD_NUM="$((PLAN_FLOOR + 1))"
      log "build: floor ${PLAN_FLOOR} is at or above the commit count ${PLAN_COMMIT_COUNT}; using ${BUILD_NUM} instead"
    fi
    # A ship must never look like "1.0.N (N)":  if the build number happens
    # to be the patch number of the marketing version, move it one up.
    # Not in fixed mode:  the merge-timestamp build is its own 12-digit
    # sequence and never equals a patch number.
    if [[ "$FIXED_MODE" -ne 1 && -n "$PLAN_TARGET_PATCH" && "$BUILD_NUM" -eq "$PLAN_TARGET_PATCH" ]]; then
      _bumped="$((BUILD_NUM + 1))"
      log "build: ${BUILD_NUM} equals the patch number; using ${_bumped} so the ship does not read ${MARKETING} (${BUILD_NUM})"
      BUILD_NUM="$_bumped"
    fi
  fi
fi

# The project file and the shipped version must never disagree silently. The
# version above is passed on the xcodebuild command line and overrides whatever
# project.pbxproj says, so a stale value there is invisible without this check.
# The project file is NOT a sequencing input any more (AFC-517):  this only
# reports the disagreement.
PROJECT_SEQ_NOW="$(project_marketing_seq "$PBXPROJ" "$MARKETING_PREFIX" quiet)"
if [[ -n "$UPLOAD_ONLY_IPA" ]]; then
  : # no version was resolved for --upload-only; nothing to compare against
elif [[ -z "$PBXPROJ" ]]; then
  log "project version: .xcodeproj not resolvable yet; skipping agreement check"
elif [[ "${MARKETING_PREFIX}.${PROJECT_SEQ_NOW}" != "$MARKETING" ]]; then
  log "NOTICE: project.pbxproj says MARKETING_VERSION=${MARKETING_PREFIX}.${PROJECT_SEQ_NOW}, shipping ${MARKETING}."
  log "NOTICE: the shipped value wins (passed to xcodebuild). To record it in the repo,"
  log "NOTICE: add --sync-project-version to the next REAL ship, then commit"
  log "NOTICE: clients/ios/*.xcodeproj/project.pbxproj. Syncing from a --dry-run would"
  log "NOTICE: write a number the next real ship then exceeds, re-creating this gap."
fi

# Write the resolved version into project.pbxproj so the repo records what
# shipped. Opt-in: it dirties the worktree, and the ship path itself requires a
# clean one.
if [[ "$SYNC_PROJECT_VERSION" -eq 1 ]]; then
  # A dry-run only peeks; nothing is consumed, so the next real ship
  # would exceed whatever we wrote here and the file would be stale again.
  [[ "$DRY_RUN" -eq 0 ]] || die "--sync-project-version cannot be combined with --dry-run.
  A dry-run does not ship anything, so writing ${MARKETING} now would be
  superseded by the next real ship. Pass --sync-project-version on the real ship instead."
  [[ -z "$UPLOAD_ONLY_IPA" ]] || die "--sync-project-version cannot be combined with --upload-only.
  An upload-only run resolves no version of its own — the IPA already carries one — so
  there is nothing to write back. Pass it on the run that builds the archive."
  [[ -n "$PBXPROJ" && -f "$PBXPROJ" ]] || die "--sync-project-version: project.pbxproj not found under $REPO_ROOT"
  /usr/bin/sed -i '' \
    -e "s/MARKETING_VERSION = [^;]*;/MARKETING_VERSION = ${MARKETING};/g" \
    -e "s/CURRENT_PROJECT_VERSION = [^;]*;/CURRENT_PROJECT_VERSION = ${BUILD_NUM};/g" \
    "$PBXPROJ"
  log "synced project.pbxproj -> MARKETING_VERSION=${MARKETING} CURRENT_PROJECT_VERSION=${BUILD_NUM}"
  log "commit that change; it is the repo's record of this version"
fi
AUTH_MODE="none"
load_secrets

STAMP="$(date +%Y%m%d-%H%M%S)"
OUT_ROOT="${TMPDIR:-/tmp}/ios-ship-${APP_KEY}-${STAMP}"
ARCHIVE_PATH="${OUT_ROOT}/${SCHEME}.xcarchive"
EXPORT_DIR="${OUT_ROOT}/export"
LOG_DIR="${OUT_ROOT}/logs"
mkdir -p "$LOG_DIR"

log "app=${DISPLAY_NAME} key=${APP_KEY}"
log "bundleId=${BUNDLE_ID}"
log "scheme=${SCHEME}"
log "repo=${REPO_ROOT}"
if [[ "$PLAN_READY" -eq 1 ]]; then
  log "version plan: asc_patch=${PLAN_ASC_PATCH} -> marketing=${MARKETING}; build floors: train=${PLAN_TRAIN_FLOOR} app=${PLAN_APP_FLOOR} commit_count=${PLAN_COMMIT_COUNT} -> build=${BUILD_NUM}"
fi
log "marketing=${MARKETING} build=${BUILD_NUM}"
log "App Store Connect will show this as: ${MARKETING} (${BUILD_NUM})"
log "auth=${AUTH_MODE} export_only=${EXPORT_ONLY} force_ship=${FORCE_SHIP}"
log "out=${OUT_ROOT}"

# The gate already ran, before any build number was consumed. A real run that
# was told to skip exited there; only --dry-run reaches this point still
# holding a "skip" decision, and it reports it as part of the plan.
if [[ "$DRY_RUN" -eq 1 ]]; then
  if [[ "$SHIP_GATE_DECISION" == "skip" ]]; then
    log "dry-run: ship-gate would SKIP this run; no build number would be consumed"
  else
    log "dry-run: would archive + ship; exiting"
  fi
  exit 0
fi

if [[ -n "$UPLOAD_ONLY_IPA" ]]; then
  [[ -f "$UPLOAD_ONLY_IPA" ]] || die "package not found: $UPLOAD_ONLY_IPA"
  [[ "$AUTH_MODE" == "api_key" ]] || die "upload-only requires APPLE_API_KEY_ID / APPLE_API_ISSUER_ID / APPLE_API_KEY_P8_BASE64 (or ASC_KEY_ID / ASC_ISSUER_ID / ASC_KEY_P8) in env or Infisical /asc"
  link_private_key "$ASC_KEY_PATH" "$ASC_KEY_ID"
  log "uploading existing package via altool (api key)"
  set +e
  xcrun altool --upload-package "$UPLOAD_ONLY_IPA" \
    --apiKey "$ASC_KEY_ID" \
    --apiIssuer "$ASC_ISSUER_ID" \
    2>&1 | tee "${LOG_DIR}/upload.log"
  UPLOAD_RC=${PIPESTATUS[0]}
  set -e
  [[ $UPLOAD_RC -eq 0 ]] || die "altool upload failed (rc=$UPLOAD_RC); see ${LOG_DIR}/upload.log"
  record_successful_ship
  log "upload submitted; watch TestFlight processing in App Store Connect"
  exit 0
fi

# Optional XcodeGen regenerate
if [[ -n "$XCODEGEN_DIR" && "$XCODEGEN_DIR" != "null" && "$SKIP_XCODEGEN" -eq 0 ]]; then
  if command -v xcodegen >/dev/null 2>&1; then
    log "xcodegen generate in ${REPO_ROOT}/${XCODEGEN_DIR}"
    (cd "${REPO_ROOT}/${XCODEGEN_DIR}" && xcodegen generate) 2>&1 | tee "${LOG_DIR}/xcodegen.log"
  else
    log "xcodegen not installed; using checked-in .xcodeproj"
  fi
fi

PROJECT_PATH="$(resolve_project "$REPO_ROOT" "$PROJECT_REL" "$PROJECT_REL_ALT")" \
  || die "project not found under $REPO_ROOT ($PROJECT_REL / $PROJECT_REL_ALT)"

log "project=${PROJECT_PATH}"

# Archive (device, not simulator). -allowProvisioningUpdates lets Xcode
# download/create App Store distribution profiles for team CC8UTF7ATG.
# Xcode's saved account session can be rejected (observed 2026-08-09:
# "Unable to log in with account ... login details were rejected"), which fails
# automatic signing even when an ASC API key is available. Passing the key
# straight to xcodebuild removes the dependency on the Xcode UI session.
ASC_AUTH_FLAGS=()
# Only the staging copy this run WROTE from the credential it resolved may be
# handed to xcodebuild.  A named ASC_KEY_PATH is not a credential source
# (AFC-459), so it is never used here:  a stale or foreign path in an
# operator's shell must not decide which key signs the archive.
if [[ "$AUTH_MODE" == "api_key" && -n "${ASC_TMP_DIR:-}" && "${ASC_KEY_PATH:-}" == "${ASC_TMP_DIR}/"* ]]; then
  _asc_key_expanded="$(expand_tilde "$ASC_KEY_PATH")"
  if [[ -f "$_asc_key_expanded" ]]; then
    ASC_AUTH_FLAGS=(-authenticationKeyPath "$_asc_key_expanded" \
      -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID")
    log "signing auth: ASC API key"
  fi
fi

# One Mac hosts three Actions runners. Serialize archive/export so two
# xcodebuild archives cannot thrash DerivedData / codesign at once.
ARCHIVE_LOCK_DIR="${STATE_DIR}/archive.lockdir"
acquire_archive_lock() {
  mkdir -p "$STATE_DIR"
  local tries=0
  until mkdir "$ARCHIVE_LOCK_DIR" 2>/dev/null; do
    tries=$((tries + 1))
    if [[ "$tries" -gt 180 ]]; then
      die "archive lock timeout (${ARCHIVE_LOCK_DIR})"
    fi
    log "archive lock busy; waiting (${tries})"
    sleep 10
  done
  # shellcheck disable=SC2064
  trap "rmdir '$ARCHIVE_LOCK_DIR' 2>/dev/null || true; asc_cleanup" EXIT
}
release_archive_lock() {
  rmdir "$ARCHIVE_LOCK_DIR" 2>/dev/null || true
}

# After a successful upload, declare export compliance if the IPA omitted
# ITSAppUsesNonExemptEncryption. Otherwise TestFlight stays
# MISSING_EXPORT_COMPLIANCE and the phone never sees the build (ST 1.0.1/2
# on 2026-08-12).
ensure_tf_ready() {
  log "verifying TestFlight ready-to-install for ${BUNDLE_ID} build ${BUILD_NUM}"
  set +e
  # BUILD_NUM (CFBundleVersion) is REQUIRED. Without it asc-api.mjs would have to
  # guess "the newest build", which for the first minutes after an upload is the
  # PREVIOUS ship -- so compliance got declared on the wrong build and readiness
  # was reported for a build never inspected (2026-08-13). MARKETING is a second
  # predicate, not a substitute: it identifies a train, not a build.
  IOS_TF_NOTES_REPO="$REPO_ROOT" \
  IOS_TF_NOTES_PREV_SHA="$PREV_SHIP_SHA" \
  IOS_TF_NOTES_APP="$DISPLAY_NAME" \
  IOS_TF_NOTES_IOS_PREFIX="$IOS_PATH_PREFIX" \
  asc_client ensure-tf-ready "$BUNDLE_ID" "$BUILD_NUM" "$MARKETING" \
    >"${LOG_DIR}/ensure-tf-ready.json" 2>"${LOG_DIR}/ensure-tf-ready.err"
  local rc=$?
  set -e
  if [[ -s "${LOG_DIR}/ensure-tf-ready.err" ]]; then
    while IFS= read -r line; do log "tf-ready: $line"; done <"${LOG_DIR}/ensure-tf-ready.err"
  fi
  if [[ $rc -eq 0 ]]; then
    log "TestFlight internal testers can install this build"
    return 0
  fi
  if [[ $rc -eq 5 ]]; then
    # rc=5 / rc=6 are NOT compliance failures: asc-api.mjs returns them only after
    # the build reached IN_BETA_TESTING and the compliance PATCH already landed.
    # This vendored client (see ensure-tf-ready exit codes) currently exits only
    # 0 | 2 | 3 | 4; when internal-tester counting lands, rc=5 means zero internal
    # testers with access to all builds (same contract as Usage-Monitor / ContactLogo).
    log "warning: build ${BUILD_NUM} is compliant and in beta testing, but NO internal tester has access to all builds"
    log "warning: add an internal tester (or a build-access group) in App Store Connect or the phone never gets this build"
    if [[ -n "${GITHUB_ACTIONS:-}" ]]; then
      echo "::warning::ensure-tf-ready: ${BUNDLE_ID} build ${BUILD_NUM} is ready but no internal tester can install it"
    fi
    return 0
  fi
  if [[ $rc -eq 6 ]]; then
    log "warning: build ${BUILD_NUM} is compliant and in beta testing, but the internal tester count could not be read"
    log "warning: installability is unverified -- check the TestFlight groups by hand in App Store Connect"
    if [[ -n "${GITHUB_ACTIONS:-}" ]]; then
      echo "::warning::ensure-tf-ready: ${BUNDLE_ID} build ${BUILD_NUM} is ready but the internal tester state is unreadable"
    fi
    return 0
  fi
  if [[ $rc -eq 3 ]]; then
    log "warning: upload succeeded but ASC has not reached IN_BETA_TESTING yet; watch TestFlight"
    return 0
  fi
  if [[ $rc -eq 4 ]]; then
    # The upload itself succeeded; ASC simply never surfaced the build in time.
    # Warn loudly but do NOT fail: the caller must still record_successful_ship,
    # or the rate gate never advances and the next scheduled run re-ships the
    # same HEAD. A red job after a successful upload also mislabels the outcome.
    log "warning: ASC never surfaced build ${BUILD_NUM}; export compliance NOT declared on it"
    log "warning: if the phone never gets this build, declare compliance by hand in App Store Connect"
    if [[ -n "${GITHUB_ACTIONS:-}" ]]; then
      echo "::warning::ensure-tf-ready could not find uploaded build ${BUILD_NUM} for ${BUNDLE_ID}; export compliance not declared"
    fi
    return 0
  fi
  # rc=2 is a usage error or an ASC API error. Compliance was NOT declared, so
  # this deserves the same CI annotation rc=4 gets -- otherwise the only trace
  # is one log line inside a green job, which is how ST 1.0.1/2 stayed
  # VALID-but-uninstallable without anyone noticing.
  log "warning: ensure-tf-ready failed (rc=$rc); build may be stuck on export compliance"
  if [[ -n "${GITHUB_ACTIONS:-}" ]]; then
    echo "::warning::ensure-tf-ready failed (rc=${rc}) for ${BUNDLE_ID} build ${BUILD_NUM}; export compliance not declared"
  fi
  return 0
}

acquire_archive_lock
log "archiving..."
set +e
if [[ "$PLATFORM" == "macOS" ]]; then
  ARCHIVE_PLATFORM_FLAGS=(-destination "generic/platform=macOS")
else
  ARCHIVE_PLATFORM_FLAGS=(-destination "generic/platform=iOS")
fi

SENTRY_DSN_FLAGS=()
if [[ -n "${SENTRY_DSN:-}" ]]; then
  SENTRY_DSN_FLAGS+=(SENTRY_DSN="$SENTRY_DSN")
  log "SENTRY_DSN present for archive (length ${#SENTRY_DSN})"
else
  # Local debug archives stay silent.  A GitHub Actions TestFlight ship
  # with an empty plist is why congress-trade iOS had 30 days of Sentry
  # silence: Cocoa skips init when $(SENTRY_DSN) is unsubstituted.
  if [[ -n "${GITHUB_ACTIONS:-}" && "${APP_KEY}" == "congress" ]]; then
    die "SENTRY_DSN unset; refusing to archive a mute TestFlight build (Infisical prod SENTRY_DSN)"
  fi
  log "SENTRY_DSN unset; Cocoa no-ops when the plist value is empty"
fi

xcodebuild archive \
  -project "$PROJECT_PATH" \
  -scheme "$SCHEME" \
  -configuration Release \
  "${ARCHIVE_PLATFORM_FLAGS[@]}" \
  -archivePath "$ARCHIVE_PATH" \
  -allowProvisioningUpdates \
  -allowProvisioningDeviceRegistration \
  ${ASC_AUTH_FLAGS[@]:+"${ASC_AUTH_FLAGS[@]}"} \
  DEVELOPMENT_TEAM="$TEAM_ID" \
  CODE_SIGN_STYLE=Automatic \
  MARKETING_VERSION="$MARKETING" \
  CURRENT_PROJECT_VERSION="$BUILD_NUM" \
  ${SENTRY_DSN_FLAGS[@]:+"${SENTRY_DSN_FLAGS[@]}"} \
  2>&1 | tee "${LOG_DIR}/archive.log"
ARCHIVE_RC="${PIPESTATUS[0]:-$?}"
set -e
[[ $ARCHIVE_RC -eq 0 ]] || die "archive failed (rc=$ARCHIVE_RC); see ${LOG_DIR}/archive.log"
upload_sentry_artifacts

EXPORT_PLIST_UPLOAD="${FLEET_DIR}/ExportOptions-appstore.plist"
EXPORT_PLIST_IPA="${FLEET_DIR}/ExportOptions-export-ipa.plist"

if [[ "$EXPORT_ONLY" -eq 1 ]]; then
  log "exporting package only..."
  mkdir -p "$EXPORT_DIR"
  set +e
  xcodebuild -exportArchive \
    -archivePath "$ARCHIVE_PATH" \
    -exportPath "$EXPORT_DIR" \
    -exportOptionsPlist "$EXPORT_PLIST_IPA" \
    -allowProvisioningUpdates \
    ${ASC_AUTH_FLAGS[@]:+"${ASC_AUTH_FLAGS[@]}"} \
    2>&1 | tee "${LOG_DIR}/export.log"
  EXPORT_RC=${PIPESTATUS[0]}
  set -e
  [[ $EXPORT_RC -eq 0 ]] || die "export failed (rc=$EXPORT_RC); see ${LOG_DIR}/export.log"
  PACKAGE="$(ls -1 "$EXPORT_DIR"/*.ipa "$EXPORT_DIR"/*.pkg 2>/dev/null | head -1 || true)"
  [[ -n "$PACKAGE" ]] || die "no IPA or PKG produced in $EXPORT_DIR"
  log "Package ready: $PACKAGE"
  log "Upload later: bash $0 $APP_KEY --upload-only \"$PACKAGE\""
  exit 0
fi

# Prefer: export with destination=upload (uses Xcode session OR ASC if configured in Xcode)
log "exporting + uploading to App Store Connect..."
mkdir -p "$EXPORT_DIR"
set +e
xcodebuild -exportArchive \
  -archivePath "$ARCHIVE_PATH" \
  -exportPath "$EXPORT_DIR" \
  -exportOptionsPlist "$EXPORT_PLIST_UPLOAD" \
  -allowProvisioningUpdates \
  ${ASC_AUTH_FLAGS[@]:+"${ASC_AUTH_FLAGS[@]}"} \
  2>&1 | tee "${LOG_DIR}/export-upload.log"
EXPORT_RC=${PIPESTATUS[0]}
set -e

if [[ $EXPORT_RC -eq 0 ]]; then
  log "upload path succeeded via xcodebuild export (destination=upload)"
  log "build ${MARKETING} (${BUILD_NUM}) submitted for ${BUNDLE_ID}"
  release_archive_lock
  ensure_tf_ready
  record_successful_ship
  log "logs: ${LOG_DIR}"
  exit 0
fi

log "xcodebuild upload export failed (rc=$EXPORT_RC); trying local export + altool"

mkdir -p "$EXPORT_DIR"
set +e
xcodebuild -exportArchive \
  -archivePath "$ARCHIVE_PATH" \
  -exportPath "$EXPORT_DIR" \
  -exportOptionsPlist "$EXPORT_PLIST_IPA" \
  -allowProvisioningUpdates \
  ${ASC_AUTH_FLAGS[@]:+"${ASC_AUTH_FLAGS[@]}"} \
  2>&1 | tee "${LOG_DIR}/export-ipa.log"
EXPORT_RC=${PIPESTATUS[0]}
set -e
[[ $EXPORT_RC -eq 0 ]] || die "export failed (rc=$EXPORT_RC); see ${LOG_DIR}/export-ipa.log and ${LOG_DIR}/export-upload.log"

PACKAGE="$(ls -1 "$EXPORT_DIR"/*.ipa "$EXPORT_DIR"/*.pkg 2>/dev/null | head -1 || true)"
[[ -n "$PACKAGE" ]] || die "no IPA or PKG produced in $EXPORT_DIR"

# Re-load secrets before altool: long xcodebuild sessions can leave ASC_*
# unset under `set -u` even when AUTH_MODE was api_key at plan time.
load_secrets
if [[ "$AUTH_MODE" != "api_key" ]]; then
  log "Package ready at: $PACKAGE"
  log "Upload blocked: no App Store Connect API key."
  log "Owner handoff:"
  log "  1) Create ASC API key (App Manager+) in App Store Connect"
  log "  2) Store it in Infisical Fleet-OPS /asc: ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8 (the .p8 contents)"
  log "     (or export APPLE_API_KEY_ID / APPLE_API_ISSUER_ID / APPLE_API_KEY_P8_BASE64, or ASC_KEY_ID / ASC_ISSUER_ID / ASC_KEY_P8, for a one-off run)"
  log "  3) Re-run: bash $0 $APP_KEY --upload-only \"$PACKAGE\""
  log "Also ensure App Store Connect has an app record for ${BUNDLE_ID}."
  exit 3
fi

link_private_key "${ASC_KEY_PATH}" "${ASC_KEY_ID}"
log "uploading package via altool (api key)"
set +e
xcrun altool --upload-package "$PACKAGE" \
  --apiKey "${ASC_KEY_ID}" \
  --apiIssuer "${ASC_ISSUER_ID}" \
  2>&1 | tee "${LOG_DIR}/upload.log"
UPLOAD_RC=${PIPESTATUS[0]}
set -e
if [[ $UPLOAD_RC -ne 0 ]]; then
  log "altool failed (rc=$UPLOAD_RC). Common cause: no App Store Connect app for ${BUNDLE_ID}."
  log "Create the app in ASC (My Apps → +) with this exact bundle id, then:"
  log "  bash $0 $APP_KEY --upload-only \"$PACKAGE\""
  die "altool upload failed (rc=$UPLOAD_RC); see ${LOG_DIR}/upload.log"
fi

release_archive_lock
ensure_tf_ready
record_successful_ship
log "upload submitted; watch TestFlight processing for ${BUNDLE_ID} build ${BUILD_NUM}"
log "logs: ${LOG_DIR}"
exit 0
