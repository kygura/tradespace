# Hosting: Ample now, Outpost as the fallback

tradespace's always-on pieces (desk loop, radar watch, scan scheduler, journal/API) need a rented computer: a
process that never sleeps, a volume for `state/` and the desk ledger, a shell for owner commands, and cron. Ample
gives that today. [Outpost](https://github.com/kygura/outpost) is a self-hosted stand-in with the same concepts and the same tool names, so the switch
is a change of host, not of code.

## When to switch

- Ample ends the free tier, or the plan we need costs more than a VPS (a 2 vCPU / 4 GB Hetzner box in Falkenstein or
  Helsinki is a few euros a month and gives a non-US IP, which Binance and Bybit need).
- Ample answers `needs_person` with a plan limit we don't want to pay for (app count, jobs, keep-awake holds).
- We want the monolith (PENDING.md) and its loops on one box with no idle pausing.

## What maps to what

| Ample | Outpost |
|---|---|
| `ample_server_create` / `ample_server_exec` | `outpost_server_create` / `outpost_server_exec` (same arguments) |
| `ample_service_start` dir `/srv/tradespace`, `bun run desk` | same call, same arguments |
| `ample up` / `ample_deploy` with `ample.toml` | `outpost up` / `outpost_deploy` with the same `ample.toml` |
| `ample_job_create` + `AMPLE_JOB_TOKEN` | `outpost_job_create`; services get both `AMPLE_JOB_TOKEN` and `OUTPOST_JOB_TOKEN` |
| `<app>.ample.run` | `<app>.<OUTPOST_DOMAIN>` (Caddy terminates TLS), or `<base>/s/<app>/` |
| Idle pausing, `ample-awake`, self-ping via `PUBLIC_URL` | none needed: Outpost never pauses. The desk's self-ping is harmless |
| Upstash, buckets, managed Postgres | Upstash stays as is; buckets are S3-compatible (path style); databases: SQLite native, Postgres/Redis via Docker |

With `OUTPOST_TOOL_PREFIX=ample` the MCP tools are named `ample_*`, so prompts and notes written for Ample work
unchanged.

## One manifest, checked every week

`ample.toml` at the repo root describes the always-on pieces for both hosts. Ample's planner accepts it
(`ample plan --offline`: ready), and `.github/workflows/outpost-drill.yml` brings it up on a throwaway Outpost every
Tuesday (and on PRs that touch it, the desk or the lockfile) with `deploy/outpost-check.sh`:

- `up` without secrets must stop and ask for them;
- with dummy secrets the desk starts, ticks and keeps running, and its ledger lands on the `/data` volume;
- a second `up` changes nothing.

A red drill means the fallback broke; fix it then, not on the day Ample goes away. Run it locally with
`bash deploy/outpost-check.sh` (`OUTPOST_DIR=` to use a local Outpost checkout).

Ample's spelling wins where the two differ: `version = 1`, `project`, `[volumes.<name>] service` + `mount_path`.
`build = "true"` stops Ample building the web UI for the desk. Ample has no `bun` runtime; leave `runtime` unset and it
builds Bun projects under `node`. A volume belongs to one service on Ample, so when the watch moves in it needs its own.

The desk on Ample is deployed from this file (7 Dec 2026), since 23 Dec by `.github/workflows/ample-deploy.yml` on
merges to `main` (docs/server.md, "Ample runbook"); the old hand-started service is deleted. Ample does not
set `PUBLIC_URL`; pass it with the other env on every deploy.

## Switching the desk (the steps in desk.md, on Outpost)

1. Install the daemon on the box: `git clone https://github.com/kygura/outpost && cd outpost && sudo bash deploy/install.sh` (systemd
   unit, token in `/etc/outpost.env`, optional Caddy). Connect Claude Code to it (Outpost's README, "Connect Claude
   Code"). For `outpost up` from a laptop: clone it there too and `bun link` in the clone.
2. Either path works:
   - **Hands-on:** `server_create` name `tradespace`, template `bun-1`, volume `data:/data`;
     `server_exec`: `git clone <repo> /srv/tradespace && cd /srv/tradespace && bun install --frozen-lockfile`;
     `service_start` server `tradespace`, name `desk`, dir `/srv/tradespace`, command `bun run desk`, kind `worker`,
     env `DESK_STATE_DIR=/data/desk` and the three secrets. Ship a change with the same git sync, then
     `service_restart`.
   - **Managed:** `outpost up` in the repo root with `--env KV_REST_API_URL=... --env KV_REST_API_TOKEN=...
     --env ANTHROPIC_API_KEY=...`. It applies `ample.toml`: the `data` volume, the desk, and nothing that is
     commented out.
3. Copy `DESK_STATE_DIR` from the old host first, and delete the old service (`ample_service_delete`, not a stop)
   before the new one starts. Never two desk loops on the same accounts.
4. Set balances: `server_exec` in the release or checkout dir: `bun run desk balance breakout-10k-pro <balance>`.

## Moving the rest, one at a time

Each block in `ample.toml` that is commented out still runs somewhere else. Uncomment it only after the old one
is stopped:

1. Radar watch: it moves to Ample, Hyperliquid first; the Fly app stays as the CEX feed (Binance and Bybit refuse
   US addresses; about $2 a month). Order in docs/radar-watch.md "Cutover to Ample": shadow run, Fly to
   `RADAR_ROLE=cexfeed`, the Ample watch live, `WATCH_HEALTH_URL` to its `/healthz`. Fly's `state/` need not be copied:
   the dedupe marks, breadth and novelty state are reseeded from the store, and the OI history refills (OKX covers
   the gap).
2. Give the watch its own volume (`[volumes.state] service = "watch"`; Ample binds a volume to one service).
3. Crons from GitHub Actions: disable the workflow, then enable the matching `[jobs.*]`.
4. Journal/API: enable `[services.journal]` and move the Vercel crons to jobs; the web UI stays on Vercel (or is
   built and served as a static service) until the monolith serves it.

## Wrapping another app

Any repo works the same way: add an `ample.toml` (Outpost also reads `outpost.toml`) or let detection find a `package.json`, `requirements.txt`,
`Procfile`, `go.mod` or static `index.html`, then `outpost up`. See Outpost's README.
