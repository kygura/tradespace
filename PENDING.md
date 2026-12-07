# Pending

Open work carried between sessions. Newest first. Remove an item when it is done.

## Outpost: self-hosted fallback for Ample (7 Dec 2026)

Outpost ([kygura/outpost](https://github.com/kygura/outpost)) is built and tested locally (71 tests; `outpost up` runs the desk from `ample.toml` end to end, weekly in CI via `outpost-drill.yml`, state on
the volume). Not yet run on a real VPS. Before it can take over (docs/hosting.md):

1. Pick a non-US box (Hetzner fra/hel), clone kygura/outpost and run `deploy/install.sh`, point `*.<domain>` and `api.<domain>` at it.
2. Try the docker driver and the Caddy on-demand TLS there; neither has run against a real Docker daemon or Caddy.
3. Gaps: buckets bound to a service don't inject `AWS_*`/`S3_BUCKET` yet; S3 has no multipart; no MJML compiler;
   `size` is recorded, not enforced; the local driver is not a sandbox.

## One backend: a monolith on Ample (owner, 3 Dec 2026)

His words: "one dedicated monolith backend app that all these apps hook to. This is all the same thing, just wired for
different risk profiles and situations."

Today the same service is spread over five hosts: the radar watch on Fly (`src/watch-cli.ts`), the scan on Vercel cron
or `src/scheduler.ts`, the journal and agent API on Vercel (`api/server.ts`, `src/journal/app.ts`), the desk loop not
yet running (`src/desk/`), and propr-desk's agent on Ample. Target: one Bun process, one Ample app, one state volume,
one set of secrets:

- HTTP: the journal app, the agent API and MCP, the desk's owner commands (`fill`, `skip`, `ack`, `close`, `balance`,
  so no shell is needed from the phone), `GET /healthz`.
- Loops in the same process, each restartable on its own: the watch tick (5 min), the scan slots (`SCAN_TIMES`), the
  desk loop.
- Accounts as risk profiles, not code paths: Breakout evals (manual tickets, eval-safe limits), Propr evals (API),
  funded accounts, and, after the competition ends (~7 Dec), the propr-desk competition profile, if it is kept.
- One store (Upstash) for the signal queue, the ledger, the journal and the repeat state, so the process can move hosts
  with nothing on disk that matters.

Then retire the Fly app, the Vercel cron and the Ample `propr-agent` service one by one, never two schedulers or two
desk loops at once. Until then the item below (desk on Ample) is the stopgap.

## Desk loop: deploy on Ample (3 Dec 2026)

Host: Ample, on cost. Prices read 3 Dec 2026 (ample.computer/pricing, fly.io/pricing-update):

| | Ample | Fly.io |
|---|---|---|
| Pricing unit | per app: Free 2 apps, Pro $20 / 10 apps, Scale $99 / 50 apps; storage, traffic, scheduled tasks included | per machine-second: shared-cpu-1x 256MB $2.19 / month, extra RAM $6 / GB / month, volumes $0.15 / GB / month |
| The desk loop | one more app on the existing server (`srv_00956470`, next to `propr-agent`): no extra cost while the plan has room | a 512MB machine + 1GB volume: about $3.84 / month on top of the watch |

A dry `--once` tick worked on the Ample server (3 Dec 2026); that test checkout (`/srv/tradespace`, `/data/desk`) was
then removed, so the next deploy starts from a fresh checkout. To finish:

1. Set the three values on the Ample service: `KV_REST_API_URL`, `KV_REST_API_TOKEN` (Upstash `tradespace-kv`, REST
   tab; without them tickets only reach the log) and `ANTHROPIC_API_KEY` (optional; without it the desk runs
   rules-only). They cannot be copied by a tool: Vercel stores them as sensitive and Fly secrets are write-only too.
2. Clone the repo (branch or main) to `/srv/tradespace`, `bun install`, then start it: `ample_service_start`, dir `/srv/tradespace`, command
   `bun run desk`, env `DESK_STATE_DIR=/data/desk`, `PUBLIC_URL` (self-ping keeps the server awake), public.
3. Set the real balances before the first ticket: `bun run desk balance breakout-10k-pro <balance>` and the same for
   `breakout-25k-pro`, in `/srv/tradespace` with the same `DESK_STATE_DIR`.
4. Consolidation to weigh: the radar watch still runs on Fly (`tradespace-radar-watch`, about $2.34 / month with its
   volume). Moving it to Ample makes three apps there (`propr-agent`, desk, watch); check the plan's app limit first.

Never run two desk loops on the same accounts: each would send every ticket.

## Desk follow-ups

- A ticket that expires before its fill is reported cannot be revived with `desk fill`; the position has to be entered
  by hand. Fix in `src/desk/ledger.ts` (fill from history).
- Propr: one account per process (`PROPR_ACCOUNT_ID`), and only balance and equity are synced, not positions.
- Minimum stop is 1.0 × 1h ATR (`DESK_MIN_STOP_ATR`). Consider 1.5 for hand-placed tickets, at the cost of fewer
  tickets.
- Risk limits are the eval-safe defaults in `radar/desk-accounts.json` (0.5% / 0.75% per trade, 2 open, 3 entries a
  day, R:R ≥ 2). Adjust there, not in code. propr-desk's competition settings are not used and propr-desk stays as is.
- Add a Propr entry to `radar/profiles.json` and `docs/account-plan.md` (Current accounts) when one is bought.
