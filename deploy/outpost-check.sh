#!/usr/bin/env bash
# Failover drill: bring tradespace up on a throwaway Outpost daemon from ample.toml and check the desk runs.
# Catches drift (a renamed script, a new required env var, a Bun bump) before the day we need the fallback.
#
#   OUTPOST_DIR=/path/to/outpost bash deploy/outpost-check.sh     # default: clone kygura/outpost into a temp dir
#
# Dummy secrets only: the desk starts, ticks in rules-only mode against public market data, and writes its ledger
# to the volume. Nothing reaches real accounts (no store, so everything stays in files; no Anthropic key).
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
OUTPOST_DIR="${OUTPOST_DIR:-}"
if [ -z "$OUTPOST_DIR" ]; then
  OUTPOST_DIR="$WORK/outpost"
  git clone -q --depth 1 https://github.com/kygura/outpost "$OUTPOST_DIR"
fi
(cd "$OUTPOST_DIR" && bun install --frozen-lockfile >/dev/null)

export OUTPOST_HOME="$WORK/home" OUTPOST_TOKEN="drill-$RANDOM$RANDOM" OUTPOST_API_PORT=17070 OUTPOST_PROXY_PORT=18080
export OUTPOST_PORT_RANGE_START=27000 OUTPOST_URL="http://127.0.0.1:17070"
outpost() { bun "$OUTPOST_DIR/src/cli.ts" "$@"; }

bun "$OUTPOST_DIR/src/daemon.ts" >"$WORK/daemon.log" 2>&1 &
DAEMON=$!
fail() {
  echo "FAIL: $*"
  echo "--- daemon log"; tail -40 "$WORK/daemon.log"
  echo "--- up"; cat "$WORK/up1.json" 2>/dev/null | head -60
  echo "--- desk log"; outpost logs --deployment-id tradespace --tail 60 2>/dev/null
  kill "$DAEMON" 2>/dev/null; exit 1
}
trap 'kill "$DAEMON" 2>/dev/null' EXIT
for _ in $(seq 50); do curl -fsS "$OUTPOST_URL/healthz" >/dev/null 2>&1 && break; sleep 0.2; done
curl -fsS "$OUTPOST_URL/healthz" >/dev/null || fail "daemon did not start"

# The server needs APP_PASSWORD off localhost. The store is the SQLite file ample.toml names (KV_SQLITE, on the drill's
# own volume); the Upstash pair stays empty so nothing reaches the live store. The routines' keys are dummies.
SECRETS=(--env KV_REST_API_URL= --env KV_REST_API_TOKEN= --env ANTHROPIC_API_KEY=
  --env APP_PASSWORD=drill --env CLAUDE_ROUTINE_TOKEN= --env AGENT_KEY= --env GLASSNODE_NOTION_PAGE= --env RADAR_READ_KEY=)

echo "==> up without secrets must ask for them"
outpost up "$ROOT" --name tradespace >"$WORK/up0.json"; code=$?
[ "$code" = 2 ] && grep -q missing_secrets "$WORK/up0.json" || fail "expected needs_input missing_secrets (exit $code): $(cat "$WORK/up0.json")"

echo "==> up with dummy secrets"
outpost up "$ROOT" --name tradespace "${SECRETS[@]}" >"$WORK/up1.json" || fail "up failed: $(cat "$WORK/up1.json")"

echo "==> desk stays up and ticks"
ok=""
for _ in $(seq 60); do
  outpost logs --deployment-id tradespace --tail 200 >"$WORK/desk.log" 2>/dev/null
  grep -q "^.*desk: " "$WORK/desk.log" && grep -q "tick\|wake\|startup" "$WORK/desk.log" && { ok=1; break; }
  sleep 2
done
[ -n "$ok" ] || fail "no desk startup line in logs"
sleep 10
outpost service_status --id tradespace >"$WORK/status.json" || fail "service_status failed"
grep -q '"state": *"running"' "$WORK/status.json" || fail "desk not running: $(cat "$WORK/status.json")"
grep -q '"restarts": *0' "$WORK/status.json" || fail "desk restarted: $(cat "$WORK/status.json")"

echo "==> ledger is on the volume, not in the release"
# The first file lands when the first tick ends, after its market reads (about 10s, more on a slow network).
kept=""
for _ in $(seq 30); do
  outpost server_exec --id tradespace -- sh -c 'ls /data/desk' >"$WORK/ls.json" || fail "server_exec failed"
  grep -q "spend.json\|journal.md\|\.json" "$WORK/ls.json" && { kept=1; break; }
  sleep 2
done
[ -n "$kept" ] || fail "no desk state on /data/desk: $(cat "$WORK/ls.json")"

echo "==> second up is a no-op"
outpost up "$ROOT" --name tradespace "${SECRETS[@]}" >"$WORK/up2.json" || fail "second up failed"
grep -q unchanged "$WORK/up2.json" || fail "second up changed something: $(cat "$WORK/up2.json")"

echo "OK: tradespace runs on Outpost from ample.toml"
