#!/usr/bin/env bash
# Deploy the radar watch to Fly (docs/radar-watch.md). Run from anywhere: ./deploy/fly-watch.sh
# Asks for two tokens (press Enter to keep what Fly already has), stages them as secrets, deploys one machine.
# Auto-deploy: .github/workflows/fly-deploy.yml redeploys on push to main (src/, package.json, tsconfig.json, fly.toml,
# the Dockerfile) and needs the repo secret FLY_API_TOKEN from `fly tokens create deploy -a tradespace-radar-watch`.
# This script stays for first setup and for changing secrets.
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
[ -n "$RT" ] && SECRETS+=("CLAUDE_ROUTINE_TOKEN=$RT")
[ ${#SECRETS[@]} -gt 0 ] && "$FLY" secrets set "${SECRETS[@]}" --app "$APP" --stage >/dev/null
# Left over from an earlier version that had a read API.
"$FLY" secrets unset RADAR_API_TOKEN --app "$APP" --stage >/dev/null 2>&1 || true
# The routine token used to be RADAR_ROUTINE_TOKEN here; it is CLAUDE_ROUTINE_TOKEN everywhere now. Drop the old name
# only once the new one is set, so a run that keeps the current token keeps a working one.
if [ -n "$RT" ]; then "$FLY" secrets unset RADAR_ROUTINE_TOKEN --app "$APP" --stage >/dev/null 2>&1 || true; fi

"$FLY" deploy --app "$APP" --ha=false

# Smoke test 1: the first market tick has run (healthz turns 200 only after a tick succeeds).
echo "Waiting for the first tick..."
for i in $(seq 1 24); do
  if curl -fsS "https://$APP.fly.dev/healthz" >/dev/null 2>&1; then echo "Tick OK: https://$APP.fly.dev/healthz"; break; fi
  [ "$i" = 24 ] && { echo "No healthy tick after 4 minutes. Logs: $FLY logs --app $APP"; exit 1; }
  sleep 10
done

# Smoke test 2: write signals/<today>/<time>-SMOKE-smoke.json on main and fire "tradespace events" once.
"$FLY" ssh console --app "$APP" -C "bun /app/src/watch-cli.ts --smoke"
echo "Done. The routine should start a session that says the trigger arrived. Logs: $FLY logs --app $APP"
