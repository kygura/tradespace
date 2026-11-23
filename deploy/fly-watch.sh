#!/usr/bin/env bash
# Deploy the radar watch to Fly (docs/radar-watch.md). Run from anywhere: ./deploy/fly-watch.sh
# Asks for two tokens (press Enter to keep what Fly already has), stages them as secrets, deploys one machine.
set -euo pipefail
cd "$(dirname "$0")/.."
APP=tradespace-radar-watch
FLY=$(command -v fly || command -v flyctl || true)
[ -n "$FLY" ] || { echo "flyctl is not installed: curl -L https://fly.io/install.sh | sh"; exit 1; }

"$FLY" status --app "$APP" >/dev/null 2>&1 || "$FLY" apps create "$APP"

read -rsp "GitHub token (fine-grained, kygura/tradespace, Contents read+write; Enter keeps the current one): " GH </dev/tty; echo
read -rsp "tradespace events routine token (the CLAUDE_ROUTINE_TOKEN value; Enter keeps the current one): " RT </dev/tty; echo

SECRETS=()
[ -n "$GH" ] && SECRETS+=("RADAR_GITHUB_TOKEN=$GH")
[ -n "$RT" ] && SECRETS+=("RADAR_ROUTINE_TOKEN=$RT")
[ ${#SECRETS[@]} -gt 0 ] && "$FLY" secrets set "${SECRETS[@]}" --app "$APP" --stage >/dev/null
# Left over from an earlier version that had a read API.
"$FLY" secrets unset RADAR_API_TOKEN --app "$APP" --stage >/dev/null 2>&1 || true

"$FLY" deploy --app "$APP" --ha=false
echo "Deployed. Watch it tick: $FLY logs --app $APP"
