# The server (`bun run server`): one backend

The owner's words: "one dedicated monolith backend app that all these apps hook to. This is all the same thing, just
wired for different risk profiles and situations."

One Bun process (`src/server/main.ts`) on Ample is the whole backend: the HTTP app and every loop, with all its state
on the Ample volume (`/data`): the store is one SQLite file (`KV_SQLITE`, `/data/kv/store.db`), beside the desk's
ledger, the watch's files and the stop map. There is no Upstash and no second host. It replaced:

| Was | Old host | Now, in the server |
|---|---|---|
| The radar watch (`src/watch-cli.ts`) | Fly app `tradespace-radar-watch` (scaled to 0) | loop `watch` (`src/watch/service.ts`, the same tick) |
| The scheduled scan (`GET /api/cron/scan`) | Vercel cron | loop `scan` at `SCAN_TIMES` |
| The session-end sweep, the goals job | Vercel cron | loops `session-end`, `goals` |
| The journal, the agent API and MCP (`src/journal/app.ts`) | a Vercel function | `/api/*`, the same app |
| The store | Upstash Redis | SQLite on the volume (`KV_SQLITE`) |
| The desk loop (`src/desk/`) | an Ample stopgap | loop `desk`, plus `/api/desk/*` for the owner |

**Vercel** is the static web host only. It serves the built page at `https://tradespace-projects-8bb1.vercel.app` and
forwards every `/api/*` request to this server (`vercel.json`, an external rewrite; its `headers` are the ones in
`src/server/page-headers.ts`), so the routines, the MCP connector
and the hourly brief keep their URLs. It has no cron and touches no store. Because the browser's origin is the Vercel
site while the request arrives at the ample.run host, `APP_ORIGINS` lists the Vercel origin: sign-in and writes from it
pass the same-origin check, and the session cookie stays `Secure` (`src/journal/app.ts`, `sameOrigin`, `setSession`).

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
| `scan` | `GET /api/cron/scan` in-process: the scan with its state in the store (`scan:state`), the queue, the feed, the eval refresh; it reports ideas and places no order | `SCAN_TIMES`, UTC, default `01:05,03:05,05:05,07:05,09:05,13:05,17:05,21:05` (the same slots as Vercel and `src/scheduler.ts`); `SCAN_ON_START=1` runs one at boot |
| `session-end` | the agent API's session-end sweep | `SESSION_END_TIMES`, default every hour at :07 |
| `goals` | the goals' daily job (macro gate read, goal checks) | `GOALS_TIMES`, default `12:10` |
| `desk` | the desk loop (`docs/desk.md`) on `radar/desk-accounts.json` | polls every `DESK_POLL_SECONDS` (60) |
| `algos` | works the running execution algos (`docs/algos.md`), real and paper, carries out the steps of long plans on paper (`docs/plans.md`), and carries out the instructions that wait (`docs/say.md`): on paper it acts, on a real account it only tells the owner or makes a proposal | every 5 s |
| `stops` | the stop map (`docs/stops.md`): hypertrade's crawler on BTC and ETH, snapshots in SQLite at `STOPS_DB`. Opt-in: `all` leaves it out, name it | crawl every 5 s, an order pass every `STOPS_EVERY` (15m) |
| `push` | rings the owner's phones ("Phone alerts" below). Not in `SERVER_LOOPS`: it runs once a phone has alerts on | looks every 5 s |

Each loop is supervised on its own (`src/server/supervisor.ts`): a loop that throws, or returns, is logged and started
again after a backoff (5 s doubling to 5 min, reset after 10 healthy minutes); the others never notice. A failed tick
inside a loop is recorded (`errors`, `lastError`) and the loop goes on. A loop beats while it is alive, between ticks too.

### /healthz

Public, so states only. 200 while every loop is fresh, 503 when one has not beaten for its `staleSec` (a hung tick) or is in a
crash backoff. Per loop: `state` (`running`, `standby`, `backoff`, `stopped`), `stale` and `failing`; then `uptimeSec`, and
`desk` (`on`, `off`, `not set up`). The rest is the owner's: `GET /api/desk/health` (signed in, or
`curl -u me:$APP_PASSWORD "$URL/api/desk/health"`) adds, per loop, `ageSec`, `lastOkAt`, `note` (the
last tick, the next slot), `lastError`, `errors`, `restarts`, and the lease's holder. `failing` names the loops
whose last three or more ticks all failed; that alone stays 200, since a restart cures no venue outage. A hung tick cannot be killed
from inside the process (a promise can't be stopped): it shows as stale; restart the service.

The owner is told once when a loop goes down (three failed ticks in a row, one failed scan or goals job, two failed
session-end sweeps, three crashes in a row, no beat for its `staleSec`, or two lease lengths in `standby`, which stays 200 on
`/healthz`) and once when it works again: a `server_loop`
item on the signal queue. When the watch is the loop that is down, or the queue cannot be written, the server wakes the
routine itself (`CLAUDE_ROUTINE_TOKEN`). A process that is gone altogether
can't tell anyone, so `.github/workflows/health.yml` asks `/healthz` from outside twice an hour and fails, which GitHub emails.

An off-server backup that is not set up (monthly) or whose last snapshot is over 36 hours old (weekly) is a
`server_backup` item on the same queue.

A scheduled loop keeps its last slot in the store (`server:slot:<loop>`). The newest slot that passed while the server
was down, or whose run or retry a restart cut off, is run at the next start. A failed scan or goals job is run once more 10
minutes later; a failed session-end sweep is taken up by its next hourly slot, since it cancels orders. A scan that finds
the lock of a run that died waits for it to expire (6 minutes from its start) and then runs; a live run renews its lock.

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

## State: all on the volume

| State | Where |
|---|---|
| Journal, theses, goals, signal queue, the scan's repeat state and lock, agent keys and audit, setups, the novelty state | the store: SQLite at `KV_SQLITE` (`/data/kv/store.db` on Ample) |
| The desk's ledger (one per account) | `DESK_STATE_DIR/<id>.json` (`/data/desk`) |
| The desk's `spend.json`, `THESIS.md`, `journal.md`, `breakevens.json`, `chases.json`; the watch's `watch.json`, `novelty.json` | on disk in `DESK_STATE_DIR` and `RADAR_STATE_DIR` (`/data/watch`). The desk's files are copied to the store once an hour, so the daily off-server snapshot has them; the watch's are copied only to a remote Redis store |
| The stop map, sector rows, setup grades | their own SQLite files on the volume (`STOPS_DB`, `SECTORS_DB`, `SETUP_GRADES_DB`) |
| The off-server history and backup | Turso (`TURSO_*`, below), the one copy kept off the box: 90 days of verdicts and signals and a daily snapshot of the key store documents: the trade journal, the agent journal (lessons, notes, reviews), the guard, the desk's ledgers and files, setups, goals, theses, research, the running algos (a restore puts them back paused), the instructions that wait, the tickets and Hyperliquid order records of the accounts on the roster, and the flow-event ledger |

Without `KV_SQLITE` (or the old Upstash pair, which `KV_SQLITE` overrides) a local run keeps everything in files
(`JOURNAL_DATA`, default `data/journal.json`, and `state/`).

## Never two

There is one host, so the rule is simply: never start a second process with the scan, session-end, goals, watch or desk
loop on. The leases (`src/server/lease.ts`) still run, against the local store, and a second process on the same volume
would wait in `standby`; a process on another host has another store and would not see them. Vercel has no cron left
and Fly is scaled to 0.

## Environment

The values the old hosts had, in one place. **Secrets are set by the owner on the Ample service**: Vercel stores them as
sensitive and Fly secrets are write-only, so no tool can copy them across.

| Variable | For |
|---|---|
| `APP_PASSWORD` | required off localhost: the site, the desk's commands. `JOURNAL_PASSWORD`, its old name, is still read when `APP_PASSWORD` is unset |
| `KV_SQLITE` | the store: a SQLite file (`/data/kv/store.db` on Ample). The old Upstash pair (`KV_REST_API_URL`, `KV_REST_API_TOKEN`) is no longer set |
| `APP_ORIGINS` | comma-separated origins that serve the page from another host and send its writes here: `https://tradespace-projects-8bb1.vercel.app`. A listed origin (host and scheme) passes the same-origin check, and an https one makes the session cookie `Secure` |
| `PORT`, `HOST`, `PUBLIC_URL`, `SERVER_PING_SECONDS` | HTTP; `PUBLIC_URL` makes the server ping its own `/healthz` every 25 s so a host that pauses idle servers (Ample) keeps it awake |
| `SERVER_LOOPS`, `SERVER_NAME`, `SERVER_LEASES=off`, `SERVER_STATIC_DIR` | loops, the name in leases and `/healthz`, leases off (never in production), the frontend's folder |
| `SERVER_WEB_URL` | where a page goes when this host has no frontend built (`SERVER_STATIC_DIR` empty): a 302 to the same path there. Default the Vercel site `https://tradespace-projects-8bb1.vercel.app`; `off` keeps the 404. `/api/*` and `/healthz` are never redirected |
| `SERVER_SECRETS_FILE` | owner secrets read at boot for names the env leaves unset: `PROPR_API_KEY`, `HYPERLIQUID_AGENT_KEY`, `ROUTINE_FALLBACK_API_KEY`, `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `PUSH_KEYS`, AES-256-GCM with a key derived from `APP_PASSWORD`, file mode 600. Default `<DESK_STATE_DIR>/../secrets/secrets.enc` (`/data/secrets/secrets.enc` on Ample). To change `APP_PASSWORD`, set the old one as `APP_PASSWORD_PREVIOUS` on the service for one start: the file is sealed again under the new one. Without it the file stays as it is, unread, and `/setup/turso` refuses to save over it. `/setup/turso` writes the Turso pair from a browser (site password, or a temporary link: `SERVER_SETUP_LINK`, 24+ characters, until `SERVER_SETUP_LINK_UNTIL`, one save) and restarts the server |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `HISTORY_KEEP` | the off-server history and backup in Turso (src/history/turso.ts), through Turso's serverless driver (`@tursodatabase/serverless`). Three tables: `verdicts` (each verdict once, the full record with its crowd readings, written on the ack), `signals` (one short row per queued signal, written as the queue takes it) and `docs` (one snapshot a UTC day of the key store documents: `journal`, `journal:meta`, `guard:propr`, `desk:inbox`, `desk:setups`, `desk:cases`, `desk:settings`, `desk:frame:htf`, `desk:frame:ltf`, `goal:index` and each goal it names, `thesis:index` and each subject it names, `signals:verdicts`; absent keys skipped). The verdict views and calibration read `verdicts` and `signals` for what the live store no longer holds (a signal acked without a verdict leaves the queue 6h after its review). The old `stop_maps` and `sector_rows` tables are no longer written or pruned (the server's `STOPS_DB` and `SECTORS_DB` serve those reads); they stay until dropped by hand. Each write chunk is one `BEGIN CONCURRENT` transaction (the database is a Turso/MVCC one), retried on a clash; a database that refuses concurrent transactions drops to one writer at a time and logs it once. Writes come from the server (the watch's signals, the routine's verdict acks, which Vercel forwards here, and the hourly upkeep's snapshot); the scan writes none. Each process logs its first write that lands (`history: first write landed, …`). Off without both. `HISTORY_KEEP` (a timeframe, default and floor `90d`, calibration's longest window; at most `3y`) is how long rows stay; the server's hourly upkeep (src/server/upkeep.ts) prunes once a day, takes the document snapshot once a UTC day, fills the history once from the live verdict record, and on every server drops orphan signal payloads once a day. `bun run src/history/restore.ts --list` lists the snapshots; `--key <k> [--at <iso>]` prints one; add `--to-store` for a dry run of putting it back into the configured store and `--write` to write it (then restart the server). Never run automatically |
| `CRON_SECRET` | optional here (the loops call the routes in-process with a random one); set it if anything outside should call `/api/cron/*` |
| `SCAN_TIMES`, `SCAN_ON_START`, `EVAL_REFRESH`, `CYCLE` | the scan. It reports ideas only: every entry goes through the execution engine (the desk, the routine's takes, the agent API) |
| `SESSION_END_TIMES`, `GOALS_TIMES` | the other two schedules |
| `RADAR_INTERVAL_SEC`, `RADAR_TZ`, `RADAR_QUIET`, `RADAR_GITHUB_TOKEN`, `CLAUDE_ROUTINE_TOKEN`, `RADAR_PUBLISH_GIT` | the watch. `CLAUDE_ROUTINE_URL` overrides which routine the watch wakes (default: "tradespace events"), and with the token it also switches on the page's "Ask Claude" button (`/api/routine`); leave it unset unless both should go to the same routine |
| `RADAR_PUBLIC_READ=1`, `RADAR_PUBLIC_READ_CACHE` | without `RADAR_GITHUB_TOKEN`, read `radar/` and `narratives/` from the public repo's `main` with no token, new commits picked up within the cache (a timeframe, default `5m`); the deployed copy until the first read works (docs/radar-watch.md, Settings). Set on Ample |
| `RADAR_STATE_DIR` | where the watch keeps `watch.json` and `novelty.json` (default `state`, relative to the working dir). On Ample `/data/watch`: the working dir is the release folder, replaced on every deploy |
| `SECTORS_DB`, `SECTORS_RETENTION`, `SECTORS_MAX_MB`, `SECTORS=off` | the sector rows the watch keeps for `GET /api/sectors` (docs/radar-watch.md, Sectors): default `sectors.db` in `RADAR_STATE_DIR`, so on the volume on Ample with no setting |
| `DESK_STATE_DIR`, `DESK_ACCOUNTS_PATH`, `DESK_*` | the desk (`docs/desk.md`) |
| `STOPS_DB`, `STOPS_COINS`, `STOPS_*` | the stop map (`docs/stops.md`). On Ample `STOPS_DB=/data/stops/stops.db` |
| `AGENT_KEY` | (old name `THESIS_AGENT_KEY`, still read when only that is set) the routines' key for `/api/v1/*`: same value as the Vercel project's |
| `RADAR_READ_KEY` | retired, not set on Ample: `GET /api/radar/today` answers 503 without it |
| `TRADING_ENABLED`, `PROPR_GUARD`, `PROPR_KILL` | the trading switches (README, "Trading switches"), kept in `ample.toml`. `TRADING_ENABLED=true` there since 23 Dec 2026: orders go to a firm only on an account the owner took out of dry mode on Today |
| `ANTHROPIC_API_KEY`, `PROPR_API_KEY`, `MAX_RISK_PCT`, `SESSION_END`, … | as they were on Vercel. `ANTHROPIC_API_KEY` is optional: without it, or without credits, the Claude routine does Claude's work; `SESSION_END` switches the session-end sweep on (it then cancels unfilled Propr entries at that hour) |

## Accounts are risk profiles

`radar/desk-accounts.json` has `profiles`: `breakout-eval` (manual tickets, eval-safe limits), `propr-eval` (the Propr
API, dry unless `TRADING_ENABLED=true`), `funded` (no target; same daily limit and floor; a wider buffer). An account names one
with `"profile"` and overrides any field (its policy field by field). The firm's rules come from platform, plan and
stage (`src/desk/rules.ts`); there is no per-profile code. Each account has a `status`: `active` is sized for,
`breached` is never sized for. A hand-listed account (say a funded Breakout after a pass) is added only when the owner
says so: one line with `"profile"`, its real `size` and `"status": "active"`. Propr accounts come only from Propr's
API. `GET /api/public/accounts` serves the combined active list: which accounts and their policy to anyone, balances
and dollar limits only to a session, a read key or the feed token. `GET /api/public/relay` serves run summaries and live
setups to anyone, with no account, size or balance in them (docs/routine.md, "The relay").

## Ample runbook

The server is one Ample app (`tradespace`, service `desk`, deployed from `ample.toml`).

1. **Deploy**: by hand. A merge to `main` deploys nothing. Actions > ample deploy > Run workflow
   (`.github/workflows/ample-deploy.yml`) runs the typecheck and the tests, waits for the owner's click (Review deployments
   on the run), deploys and checks `/healthz`. `ample.toml` is part of it, so a merged change to `TRADING_ENABLED` or
   `PROPR_GUARD` goes live with the next deploy. It stops before the tests unless the
   environment `production` (Settings > Environments) has a required reviewer; limit its deployment branches to `main`. The
   secrets go in that environment, not in the repo's own secrets, so only an approved run reads them:
   - `AMPLE_CLIENT_ID`, `AMPLE_CLIENT_SECRET`: from `ample auth agent create --name github-deploy --scope
     servers:read,servers:write` (`ample auth agent revoke` ends it).
   - `APP_PASSWORD`, `CLAUDE_ROUTINE_TOKEN`, `AGENT_KEY`: what `ample.toml` declares. A deploy builds the env
     from the manifest and Ample unsets any secret it isn't given, so a deploy from anywhere else must pass all three
     with `--name tradespace`. To rotate one, change the environment secret and run the workflow (`AGENT_KEY` also
     in the Vercel project).

   `PROPR_API_KEY` and the Turso pair live in the owner secrets file on the volume (`/setup/turso`), not in the deploy.
2. **Check**: `GET $URL/healthz` is 200 and lists the loops; the log's first line names the loops, the store
   (`sqlite`) and "password on". Through Vercel: `GET https://tradespace-projects-8bb1.vercel.app/api/session` answers.
3. **Change the loops**: edit `SERVER_LOOPS` and redeploy, or set it on the service and restart.

The store moved from Upstash to SQLite once (`src/server/kv-copy.ts` made the copy) and there is no way back to it:
everything since is only in the SQLite file and its daily snapshot in Turso.

## Files

`src/server/main.ts` (wiring, HTTP, `buildServer`), `supervisor.ts` (loops, backoff, heartbeats, `slotLoop`),
`lease.ts`, `mirror.ts`, `desk-http.ts`, `kv-copy.ts`; `src/watch/service.ts` (the watch tick as a module; `src/watch-cli.ts` runs it
alone); `deskLoop` in `src/desk/main.ts`. Tests: `test/server.test.ts`.

## Exchange keys

The **Exchange keys** page (`src/providers/keys.ts`) takes the keys Tradespace uses to reach a trading provider. Agent
keys go the other way: they let an agent reach Tradespace.

- **Paste, check, save.** The key's shape says which provider it is from, and one read-only pass at that provider lists its
  accounts. Nothing is stored until you save. If two providers share a shape, the page asks which one before it sends the
  key anywhere. Recovery phrases and agent keys are refused without a call.
- **Where it goes.** The encrypted secrets file (`SERVER_SECRETS_FILE`). The page never gets a key back, and no log, error
  or audit row holds one. The server restarts itself after a change, as it does for `/setup/turso`.
- **Modes.** An account that is new to the desk starts in dry, even if it had another mode under an earlier key. An account
  the desk already has keeps its mode. When the old key no longer works, nothing counts as new, so putting in a
  regenerated key doesn't stop an account that was running. The page shows each account's mode before you save.
- **A key saved before this page** stays in the same place under the same name. There is nothing to move.
- **A new provider** is one file in `src/providers/` (its shape, its check, how to get a key), a name in `SECRET_NAMES`, and a
  line in `PROVIDERS`. Reading and trading on it is separate work.

## Phone alerts

Accounts, "This phone", on a phone: Turn on alerts, Send a test, Remove. The panel shows once the server answers
`/api/phone`, and only a signed-in page can use it (`src/push/routes.ts`).

- **What rings** is in docs/radar-watch.md, "One push per event". The `push` loop (`src/push/loop.ts`) looks at the signal
  queue every 5 seconds and sends each new item to each phone. An order that was already answered is skipped.
- **Once each.** What went is recorded in `push:sent`, so a restart repeats nothing. A failed send is tried again after 5
  seconds, doubling to 5 minutes, until the alert is too old to matter.
- **The sending keys** (`PUSH_KEYS`) are made the first time a phone asks and kept in the encrypted secrets file. If that
  file is lost, turn alerts on again on each phone.
- **Phones** are in `push:phones` in the store. The server posts only to the push services of Chrome, Firefox, Safari and
  Edge. A phone whose service says it is gone is taken off the list.
- **Signing out** leaves alerts on. Remove turns them off and signs the phone out.

## Devices and fingerprints

Sign-in is the password, for 30 days. Each session cookie names its device, and the server keeps the list
(`desk:devices`, `src/devices/`). Accounts shows it: "This phone" and "Signed in". Remove ends one device's sign-in,
alerts and fingerprint. Sign out ends every copy of that device's cookie and keeps its fingerprint or its OK for the next
sign-in. A cookie from before devices had names keeps working until any device signs out, and is replaced at the next page
load.

**What takes a fingerprint** on a phone: approving an order, switching an account to Automatic, saving or removing an
exchange key, allowing a computer, letting an agent key trade (making one with `trade:execute` or `journal:write`, which can arm setups, resuming it, loosening its
limits, tying it to an account), and a press that lets a setup do more on an account in auto (submitting one armed, arming,
releasing, loosening an armed one, a "go" read). Pausing, revoking, holding, cancelling and tightening never take one, and
agent keys are never asked (`src/desk/loosens.ts`). The phone's PIN works too. The server answers the press with a challenge (428), the
phone signs it, and the page sends the press again. The challenge is made for that order with its numbers, works once and
lasts 2 minutes. The second question, the fresh check at the live price, the 4 hour expiry and `TRADING_ENABLED` are as
before.

**How a phone can't pass for a computer.** The server never goes by what a browser says it is, only by what is on record
for the device its signed cookie names:

1. A device with a fingerprint on record gives it every time.
2. A computer approves with its two presses once a phone's fingerprint has allowed it (Accounts, "Signed in", Allow).
3. Anything else is refused from the first fingerprint on, a script with the password included. That stays so when the
   phone is removed.

Until the first fingerprint is set up everything works as before, except that a phone is asked to set one up.

- **After setting it up,** allow each computer you approve from, once. It keeps the OK through later sign-ins.
- **Another phone:** sign in there and set up its fingerprint within 10 minutes of typing the password. An older sign-in
  has to sign in again first, so a stolen cookie alone can't add a fingerprint.
- **A lost phone:** remove it from any signed-in device, then sign in on another phone and set up its fingerprint.
- **A changed `APP_PASSWORD`** signs every device out for good. Set up the phone again, then allow the computers again.
- **What it doesn't cover:** someone with the password who sets up their own phone, and agent keys, which can't approve
  an order or switch an account to Automatic. Making a key that only reads takes no fingerprint.

## Hyperliquid

An API wallet's key (Hyperliquid also calls it an agent wallet) lets Tradespace trade your own Hyperliquid account. It can
place and cancel orders and can't withdraw. A main wallet's key has the same shape, so the check asks Hyperliquid what the
key's address is and takes only an agent's. The key signs on the server and is never sent.

`src/hyperliquid/venue.ts` answers Propr's calls for the account `hl:0x...` (desk id `hl-...`), so the same engine, modes,
checks, algos and audit log work on it. A new account starts in dry, and with `TRADING_ENABLED` off nothing is sent.

- **No loss floor, no firm's daily limit, no day or week stop.** Nothing halts trading after a run of losses: only you do, with
  the account's mode or the kill switch. The desk's risk per trade and the journal's caps on open risk still apply.
- **One position per coin.** Hyperliquid nets, so an entry against an open position or a resting entry is refused.
- **Part fills need the server running.** Hyperliquid places the stop sent with an entry only when the entry has filled
  whole. For a part fill the server's `hyperliquid` loop places one, looking every 5 seconds while an entry works. It also
  places the targets after the fill. With the server down, or the key removed, a part-filled entry has no stop.
- **Account types.** Standard and unified accounts work. Portfolio margin is refused. Perps of other dexes are not traded,
  and on a standard account their value is not counted.
- **Not covered.** The Propr guard and the journal's trade sync look at Propr only.
- **Testnet.** `HYPERLIQUID_API_URL=https://api.hyperliquid-testnet.xyz`. No other address is accepted.
