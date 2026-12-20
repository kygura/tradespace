# The server (`bun run server`): one backend

The owner's words: "one dedicated monolith backend app that all these apps hook to. This is all the same thing, just
wired for different risk profiles and situations."

One Bun process (`src/server/main.ts`) is the whole backend: the HTTP app and every loop, with its state in the one
Upstash store, so it can run on any host with nothing on disk that matters. It replaces:

| Today | Host | In the server |
|---|---|---|
| The radar watch (`src/watch-cli.ts`) | Fly app `tradespace-radar-watch` | loop `watch` (`src/watch/service.ts`, the same tick) |
| The scheduled scan (`GET /api/cron/scan`) | Vercel cron (`vercel.json` `schedules.scan`), or `src/scheduler.ts` on a box | loop `scan` at `SCAN_TIMES` |
| The session-end sweep, the goals job | Vercel cron (`schedules.session-end`, `schedules.goals`) | loops `session-end`, `goals` |
| The journal, the agent API and MCP (`src/journal/app.ts`) | Vercel function `api/server.ts` | `/api/*`, the same app |
| The desk loop (`src/desk/`) | not deployed (an Ample stopgap was prepared) | loop `desk`, plus `/api/desk/*` for the owner |

Not in it: **kygura/propr-desk** (the Propr paper-trading competition agent, Ample service `propr-agent`) stays as it
is until the competition ends around 7 Dec 2026. Its own repo, its own service.

## What runs

```
bun run server
```

- **HTTP** on `PORT` (8080). `GET /healthz`; `/api/*` is the journal app with the agent API and MCP, exactly as on
  Vercel; `/api/desk/*` the desk's owner commands; anything else serves the built frontend (`vercel-static/`, from
  `bun run build:web`) when it is there.
- **Loops**, chosen by `SERVER_LOOPS` (comma-separated; default `all`; `none` is HTTP only):

| Loop | Runs | Default schedule |
|---|---|---|
| `watch` | the radar watch tick (signal queue, wake, thesis and goals passes) | every `RADAR_INTERVAL_SEC` (300) + 20 s |
| `scan` | `GET /api/cron/scan` in-process: the scan with its state in the store (`scan:state`), the queue, the feed, the eval refresh; the Propr executor only with `CRON_EXECUTE=true` | `SCAN_TIMES`, UTC, default `01:05,03:05,05:05,07:05,09:05,13:05,17:05,21:05` (the same slots as Vercel and `src/scheduler.ts`); `SCAN_ON_START=1` runs one at boot |
| `session-end` | the agent API's session-end sweep | `SESSION_END_TIMES`, default every hour at :07 |
| `goals` | the goals' daily job (macro gate read, goal checks) | `GOALS_TIMES`, default `12:10` |
| `desk` | the desk loop (`docs/desk.md`) on `radar/desk-accounts.json` | polls every `DESK_POLL_SECONDS` (60) |
| `stops` | the stop map (`docs/stops.md`): hypertrade's crawler on BTC and ETH, snapshots in SQLite at `STOPS_DB`. Opt-in: `all` leaves it out, name it | crawl every 5 s, an order pass every `STOPS_EVERY` (15m) |

Each loop is supervised on its own (`src/server/supervisor.ts`): a loop that throws, or returns, is logged and started
again after a backoff (5 s doubling to 5 min, reset after 10 healthy minutes); the others never notice. A failed tick
inside a loop is recorded (`errors`, `lastError`) and the loop goes on. A loop beats while it is alive, between ticks too.

### /healthz

No account data. 200 while every loop is fresh, 503 when one has not beaten for its `staleSec` (a hung tick) or is in a
crash backoff. Per loop: `state` (`running`, `standby`, `backoff`, `stopped`), `stale`, `ageSec`, `lastOkAt`, `note` (the
last tick, the next slot), `lastError`, `errors`, `restarts`, and the lease's holder. A hung tick cannot be killed
from inside the process (a promise can't be stopped): it shows as stale; restart the service.

## The desk's owner commands from the phone

The same commands as `bun run desk <cmd>`, behind `APP_PASSWORD`: the web page's session cookie, or Basic auth with
any user name and the password (an iOS Shortcut's "Get contents of URL" can send either). Fields as JSON, a form body or
the query string; `?format=text` answers one plain line.

```bash
curl -u me:$APP_PASSWORD "$URL/api/desk/status?format=text"
```

```bash
curl -u me:$APP_PASSWORD "$URL/api/desk/fill?format=text" -d ticket=T1A2B3 -d price=90150
```

| Command | Method | Fields |
|---|---|---|
| `/api/desk/status` | GET | |
| `/api/desk/path` | GET | |
| `/api/desk/fill`, `/api/desk/ack` | POST | `ticket`, `price` (open, reduce, close), `qty` |
| `/api/desk/skip` | POST | `ticket` |
| `/api/desk/close` | POST | `position`, `price` |
| `/api/desk/balance` | POST | `account`, `balance`, `equity` |

400 for a refusal the ledger names (no such ticket, a missing price, an unknown account), 503 when the `desk` loop is
not on this server. With no `APP_PASSWORD` there is no owner and every command is refused (403).

## State: the store, not the disk

| State | Where |
|---|---|
| Journal, theses, goals, signal queue, the scan's repeat state and lock, agent keys and audit, the novelty state | Upstash, as before |
| The desk's ledger (one per account) | `DESK_STATE_DIR/<id>.json`, mirrored on every save to `desk:state:<id>`; restored at boot where the store's copy is newer |
| The desk's `spend.json`, `THESIS.md`, `journal.md` (last 256 KB); the watch's `watch.json`, `novelty.json` in `RADAR_STATE_DIR` (default `state/`; `/data/watch` on Ample, on the volume) | on disk, pushed to `server:file:<path>` when changed, every `SERVER_MIRROR_EVERY` (a timeframe, default `1h`; loop `mirror`) and after every owner command; restored at boot where the disk has none or an older copy. The watch's two keep their store names `server:file:state/watch.json` and `server:file:state/novelty.json` wherever `RADAR_STATE_DIR` puts them |
| Which process runs each loop | `server:lease:<loop>` |

Without `KV_REST_API_URL` / `KV_REST_API_TOKEN` (a local run) everything stays in files (`JOURNAL_DATA`, default
`data/journal.json`, and `state/`) and nothing is mirrored.

## Never two: leases

With the store, a loop runs only while this process holds `server:lease:<loop>` (a compare-and-set in Upstash, 15 minutes by
default via SERVER_LEASE_TTL, renewed every third with one command; given back on a clean stop). A second server waits in `standby`. The old hosts check the same
lease and **stand down while the server holds it**:

- the Fly watch and the Actions fallback (`bun run watch`, `--once`): "standing down: the server's watch loop on … holds
  the lease"; Fly's `/healthz` still answers 200, so the fallback stays idle;
- `src/scheduler.ts`: "scan: skipped …";
- Vercel's `/api/cron/scan`, `/api/cron/session-end`, `/api/cron/goals`: `{"status":"skipped"}`.

So a loop moves by switching it on in the server; the old host stops by itself and can be retired at leisure. Leases
only bind processes that run this code against the same store: **deploy this code to the old hosts first** (step 0
below). The leases are a guard, not the plan: the cut-over below still moves one loop at a time.

## Environment

The values the old hosts had, in one place. **Secrets are set by the owner on the Ample service**: Vercel stores them as
sensitive and Fly secrets are write-only, so no tool can copy them across.

| Variable | For |
|---|---|
| `APP_PASSWORD` | required off localhost: the site, the desk's commands. `JOURNAL_PASSWORD`, its old name, is still read when `APP_PASSWORD` is unset |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | the store (Upstash `tradespace-kv`, REST tab). Without them: files, no leases, no mirror |
| `PORT`, `HOST`, `PUBLIC_URL`, `SERVER_PING_SECONDS` | HTTP; `PUBLIC_URL` makes the server ping its own `/healthz` every 25 s so a host that pauses idle servers (Ample) keeps it awake |
| `SERVER_LOOPS`, `SERVER_NAME`, `SERVER_LEASES=off`, `SERVER_STATIC_DIR` | loops, the name in leases and `/healthz`, leases off (never in production), the frontend's folder |
| `SERVER_WEB_URL` | where a page goes when this host has no frontend built (`SERVER_STATIC_DIR` empty): a 302 to the same path there. Default the Vercel site `https://tradespace-projects-8bb1.vercel.app`; `off` keeps the 404. `/api/*` and `/healthz` are never redirected |
| `SERVER_SECRETS_FILE` | owner secrets read at boot for names the env leaves unset: `PROPR_API_KEY`, `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, AES-256-GCM with a key derived from `APP_PASSWORD`, file mode 600. Default `<DESK_STATE_DIR>/../secrets/secrets.enc` (`/data/secrets/secrets.enc` on Ample). A changed `APP_PASSWORD` makes the file unreadable (ignored). `/setup/turso` writes the Turso pair from a browser (site password, or a temporary link: `SERVER_SETUP_LINK`, 24+ characters, until `SERVER_SETUP_LINK_UNTIL`, one save) and restarts the server |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `HISTORY_KEEP` | the year of history in Turso (src/history/turso.ts): verdicts, one short row per signal, the stop and liquidation maps and the sector rows, appended as they are written to the live stores, through Turso's serverless driver (`@tursodatabase/serverless`). Each write chunk is one `BEGIN CONCURRENT` transaction (the database is a Turso/MVCC one), retried on a clash; a database that refuses concurrent transactions drops to one writer at a time and logs it once. Which host writes what: the watch (signals, sector rows) and the stops loop (maps) run on the server; verdicts are written wherever the routine's ack lands (Vercel today); the scan writes none. Each process logs its first write that lands (`history: first write landed, …`). Off without both. `HISTORY_KEEP` (a timeframe, default `365d`) is how long rows stay; the server prunes once a day and fills the history once from what the live stores hold. Calibration reads its 90 days from here plus the live record |
| `CRON_SECRET` | optional here (the loops call the routes in-process with a random one); set it if anything outside should call `/api/cron/*` |
| `SCAN_TIMES`, `SCAN_ON_START`, `CRON_EXECUTE`, `PROPR_LIVE`, `EVAL_REFRESH`, `CYCLE` | the scan, as on Vercel (`api/server.ts`) |
| `SESSION_END_TIMES`, `GOALS_TIMES` | the other two schedules |
| `RADAR_INTERVAL_SEC`, `RADAR_TZ`, `RADAR_QUIET`, `RADAR_GITHUB_TOKEN`, `CLAUDE_ROUTINE_TOKEN`, `RADAR_PUBLISH_GIT` | the watch, as on Fly (`fly.toml`, `deploy/fly-watch.sh`) |
| `RADAR_PUBLIC_READ=1`, `RADAR_PUBLIC_READ_CACHE` | without `RADAR_GITHUB_TOKEN`, read `radar/` and `narratives/` from the public repo's `main` with no token, new commits picked up within the cache (a timeframe, default `5m`); the deployed copy until the first read works (docs/radar-watch.md, Settings). Set on Ample |
| `RADAR_STATE_DIR` | where the watch keeps `watch.json` and `novelty.json` (default `state`, relative to the working dir). On Ample `/data/watch`: the working dir is the release folder, replaced on every deploy |
| `SECTORS_DB`, `SECTORS_RETENTION`, `SECTORS_MAX_MB`, `SECTORS=off` | the sector rows the watch keeps for `GET /api/sectors` (docs/radar-watch.md, Sectors): default `sectors.db` in `RADAR_STATE_DIR`, so on the volume on Ample with no setting |
| `DESK_STATE_DIR`, `DESK_ACCOUNTS_PATH`, `DESK_DRY`, `DESK_*` | the desk (`docs/desk.md`) |
| `STOPS_DB`, `STOPS_COINS`, `STOPS_*` | the stop map (`docs/stops.md`). On Ample `STOPS_DB=/data/stops/stops.db` |
| `ANTHROPIC_API_KEY`, `PROPR_API_KEY`, `PROPR_ACCOUNT_ID`, `THESIS_AGENT_KEY`, `RADAR_READ_KEY`, `TRADING_ENABLED`, `MAX_RISK_PCT`, … | as on Vercel |

## Accounts are risk profiles

`radar/desk-accounts.json` has `profiles`: `breakout-eval` (manual tickets, eval-safe limits), `propr-eval` (the Propr
API, dry unless `PROPR_LIVE`), `funded` (no target; same daily limit and floor; a wider buffer). An account names one
with `"profile"` and overrides any field (its policy field by field). The firm's rules come from platform, plan and
stage (`src/desk/rules.ts`); there is no per-profile code. A funded Breakout account is listed as a disabled template
(`breakout-funded`): switch it on after a pass, with its real size.

## Ample runbook

Ample bills per app (Free 2, Pro $20 / 10, Scale $99 / 50); the server is **one app**, so with `propr-agent` it is two.
The existing server (`srv_00956470`) already has a checkout at `/srv/tradespace` and the desk's state dir `/data/desk`.

1. **Sync the checkout** (GitHub is the source of truth; never edit files there by hand), with `ample_server_exec`:
   ```bash
   cd /srv/tradespace && git fetch -q origin main && git reset --hard origin/main && bun install --frozen-lockfile
   ```
   Optional, to serve the frontend from here too: `bun run build:web` in the same folder.
2. **Secrets**: the owner sets them on the service (table above), at least `APP_PASSWORD`, `KV_REST_API_URL`,
   `KV_REST_API_TOKEN`; then `ANTHROPIC_API_KEY`, `CLAUDE_ROUTINE_TOKEN` as each loop moves. `RADAR_GITHUB_TOKEN` is
   not needed: `RADAR_PUBLIC_READ=1` reads the settings live without it, and it is only for writing signal files.
3. **Start** with `ample_service_start`: directory `/srv/tradespace`, command `bun run server`, public, env
   `PORT=8080`, `PUBLIC_URL=https://<app>.ample.run`, `SERVER_NAME=ample`, `DESK_STATE_DIR=/data/desk`,
   `RADAR_STATE_DIR=/data/watch`, `RADAR_PUBLIC_READ=1`,
   `RADAR_TZ=Atlantic/Canary`, `RADAR_QUIET=23:00-09:00`, and `SERVER_LOOPS=none` for the first start (see the cut-over).
   Background work no request waits on counts as idle on Ample after a minute: `PUBLIC_URL` is what keeps it awake
   (or `ample_server_keep_awake`). Rename the app to something recognisable ("Tradespace server").
4. **Check**: `GET $URL/healthz` is 200 and lists the loops; the log's first line names the loops, the store (`redis`) and
   "password on".
5. **Ship a change**: push to `main`, repeat step 1, `ample_service_restart`; check `git -C /srv/tradespace rev-parse
   --short HEAD` and `/healthz`. A restart gives the leases back and takes them again within seconds.
6. **Change the loops**: edit `SERVER_LOOPS` on the service and restart it.

## Cut-over, one loop at a time

Never two schedulers or two desk loops at once: each would queue, wake, alert or ticket everything twice. Each step:
switch one loop on in the server, watch it work, then retire the old host. Rollback for any step: take the loop out of
`SERVER_LOOPS` and restart; the lease is given back and the old host (until retired) picks up by itself at its next tick.

0. **Lease-aware code everywhere first.** Merge this to `main`: Vercel redeploys (its cron routes now stand down for a
   held lease). Redeploy the Fly watch (`fly deploy --ha=false` from the repo root, or the `fly-deploy` workflow). If
   `src/scheduler.ts` runs anywhere, pull and restart it. Until an old host runs this code, do not switch its loop on in
   the server.
1. **HTTP only.** Start the server with `SERVER_LOOPS=none` (runbook above). Sign in, try `/api/desk/status`.
2. **Desk.** If the stopgap `bun run desk` service was started on Ample, delete it first (`ample_service_delete`, not a
   stop, or it comes back): one desk loop only. Same `DESK_STATE_DIR=/data/desk`, so its ledger carries over. Set
   `SERVER_LOOPS=desk`, restart, then set the real balances:
   `POST /api/desk/balance` with `account=breakout-10k-pro` and `balance=<from the dashboard>`, and the same for
   `breakout-25k-pro`. Check `/healthz` (`desk` running) and the first ticket on the phone.
3. **Watch.** `SERVER_LOOPS=desk,watch`, restart. Within one tick the Fly log says "standing down"; the server's log has
   `watch: tick: …`. After a day: `fly scale count 0 -a tradespace-radar-watch`, disable `.github/workflows/fly-deploy.yml`,
   set the repo variable `WATCH_HEALTH_URL=$URL/healthz` (the Actions fallback then checks the server); a week later
   `fly apps destroy tradespace-radar-watch` (the volume's state is already in the store: `server:file:state/watch.json`).
4. **Scan.** `SERVER_LOOPS=desk,watch,scan`, restart. At the next slot Vercel's run logs "cron scan: skipped" and the
   server logs `scan: done, N idea(s)`. Then remove `schedules.scan` from `vercel.json` and its check in
   `test/schedule.test.ts` in one commit. If `src/scheduler.ts` runs on a box, stop it there.
5. **Session-end and goals.** `SERVER_LOOPS=all`, restart; then remove `schedules.session-end` and `schedules.goals` from
   `vercel.json`.
6. **Vercel itself** is then the frontend and a second copy of `/api/*` on the same store, harmless. To finish: serve the
   frontend from the server (`bun run build:web` in step 1), point the domain at it, and pause the Vercel project.
7. **propr-desk** after the competition (~7 Dec 2026): decide whether its profile joins `radar/desk-accounts.json`;
   then `ample_service_delete` the `propr-agent` service. Not before.

## Files

`src/server/main.ts` (wiring, HTTP, `buildServer`), `supervisor.ts` (loops, backoff, heartbeats, `slotLoop`),
`lease.ts`, `mirror.ts`, `desk-http.ts`; `src/watch/service.ts` (the watch tick as a module; `src/watch-cli.ts` runs it
alone); `deskLoop` in `src/desk/main.ts`. Tests: `test/server.test.ts`.
