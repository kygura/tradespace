#!/usr/bin/env bash
# Deploys this checkout to the live Ample app and checks it answers (.github/workflows/ample-deploy.yml runs it).
# Ample rolls a failed release back by itself. It does NOT stop on a missing secret: it deploys with that variable
# unset. So every secret ample.toml declares must be here, or nothing is deployed, except the ones in OPTIONAL.
set -euo pipefail

APP=tradespace
API=https://api.ample.computer
# Without it the desk runs and shows the Glassnode read as old or missing.
OPTIONAL=GLASSNODE_NOTION_PAGE
# The Ample CLI this deploy runs, held to one build: it sees the secrets. To move up, take the version and the
# ample-linux-amd64 hash from https://get.ample.computer/releases/<version>/release.json.
CLI_VERSION=0.1.47
CLI_SHA256=e94cf88164ff871cdf4cd2f7ec0cc9d91905418fa972ecfc94d2a5c57616ddf9
cd "$(dirname "$0")/.."

declared=$(grep -oE '^[A-Z][A-Z0-9_]* *= *\{ *secret *= *true *\}' ample.toml | grep -oE '^[A-Z0-9_]+' | sort -u)
[ -n "$declared" ] || { echo "::error::no secrets found in ample.toml: has its format changed?"; exit 1; }
missing=()
env_args=()
for k in AMPLE_CLIENT_ID AMPLE_CLIENT_SECRET $declared; do
  [ -n "${!k:-}" ] && continue
  if [ "$k" = "$OPTIONAL" ]; then echo "::warning::$k is not set: the Glassnode page won't be read"; else missing+=("$k"); fi
done
if [ ${#missing[@]} -gt 0 ]; then
  echo "::error::Not deployed. Missing secrets: ${missing[*]} (docs/server.md, Ample runbook)"
  exit 1
fi
for k in $declared; do [ -z "${!k:-}" ] || env_args+=(--env "$k=${!k}"); done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export AMPLE_CONFIG_PATH="$work/config.json" AMPLE_NO_REPORTS=1
curl -fsSL --retry 3 -o "$work/ample" "https://get.ample.computer/releases/$CLI_VERSION/ample-linux-amd64"
echo "$CLI_SHA256  $work/ample" | sha256sum -c --quiet - || { echo "::error::Not deployed. The Ample CLI is not the build this script names."; exit 1; }
chmod +x "$work/ample"
"$work/ample" --version

# The credential doesn't expire; the access token it buys lasts 15 minutes.
AMPLE_TOKEN=$(curl -fsS --retry 3 -X POST "$API/oauth/token" -d grant_type=client_credentials \
  --data-urlencode "client_id=$AMPLE_CLIENT_ID" --data-urlencode "client_secret=$AMPLE_CLIENT_SECRET" \
  -d "resource=$API/mcp" | jq -er .access_token)
echo "::add-mask::$AMPLE_TOKEN"
export AMPLE_TOKEN

# Deploying a name the account doesn't have would start a second desk beside the live one.
"$work/ample" app list --format json >"$work/apps.json"
app_id=$(jq -r --arg n "$APP" '[.. | objects | select(.name? == $n) | .id][0] // empty' "$work/apps.json")
[ -n "$app_id" ] || { echo "::error::Not deployed. This Ample account has no app named $APP."; exit 1; }

code=0
"$work/ample" deploy . --name "$APP" --health-path /healthz "${env_args[@]}" --format json >"$work/deploy.json" || code=$?
# Only these fields: the full answer is long and this log is public.
jq -r '"status: \(.status)  unchanged: \(.unchanged)  deployment: \(.deployment_id)  release: \(.release_id // .current_release_id // "?")"' "$work/deploy.json" || true
if [ "$code" -ne 0 ] || [ "$(jq -r .status "$work/deploy.json")" != live ]; then
  echo "::error::Ample deploy failed (exit $code): $(jq -r '.error.message? // "see ample logs"' "$work/deploy.json")"
  exit 1
fi
[ "$(jq -r .deployment_id "$work/deploy.json")" = "$app_id" ] || { echo "::error::Deployed to a different app than $app_id: check Ample for a second desk."; exit 1; }

# Live on Ample means the port answers. /healthz is 200 only when every loop runs.
url=$(jq -r --arg n "$APP" '[.. | objects | select(.name? == $n) | .url][0] // empty' "$work/apps.json")
for _ in $(seq 30); do
  if curl -fsS -m 10 "$url/healthz" >"$work/health.json" 2>/dev/null && jq -e '.ok == true' "$work/health.json" >/dev/null; then
    jq -r '"healthy: up \(.uptimeSec)s, loops \(.loops | keys | join(", "))"' "$work/health.json"
    exit 0
  fi
  sleep 6
done
echo "::error::The new release is live, but /healthz was not ok within 3 minutes."
exit 1
