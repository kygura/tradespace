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
| `ample_deploy` from a workspace, `ample.toml` | `outpost_deploy`, `outpost.toml` (also reads `ample.toml`) |
| `ample_job_create` + `AMPLE_JOB_TOKEN` | `outpost_job_create`; services get both `AMPLE_JOB_TOKEN` and `OUTPOST_JOB_TOKEN` |
| `<app>.ample.run` | `<app>.<OUTPOST_DOMAIN>` (Caddy terminates TLS), or `<base>/s/<app>/` |
| Idle pausing, `ample-awake`, self-ping via `PUBLIC_URL` | none needed: Outpost never pauses. The desk's self-ping is harmless; leave `PUBLIC_URL` unset |
| Upstash, buckets, managed Postgres | Upstash stays as is; buckets are S3-compatible (path style); databases: SQLite native, Postgres/Redis via Docker |

With `OUTPOST_TOOL_PREFIX=ample` the MCP tools are named `ample_*`, so prompts and notes written for Ample work
unchanged.

## Switching the desk (the steps in desk.md, on Outpost)

1. Install the daemon on the box: `git clone https://github.com/kygura/outpost && cd outpost && sudo bash deploy/install.sh` (systemd
   unit, token in `/etc/outpost.env`, optional Caddy). Connect Claude Code to it (Outpost's README, "Connect Claude
   Code"). For `outpost up` from a laptop: clone it there too and `bun link` in the clone.
2. Either path works:
   - **Hands-on (as on Ample today):** `server_create` name `tradespace`, template `bun-1`, volume `data:/data`;
     `server_exec`: `git clone <repo> /srv/tradespace && cd /srv/tradespace && bun install --frozen-lockfile`;
     `service_start` server `tradespace`, name `desk`, dir `/srv/tradespace`, command `bun run desk`, kind `worker`,
     env `DESK_STATE_DIR=/data/desk` and the three secrets. Ship a change with the same git sync, then
     `service_restart`.
   - **Managed:** `outpost up` in the repo root with `--env KV_REST_API_URL=... --env KV_REST_API_TOKEN=...
     --env ANTHROPIC_API_KEY=...`. It applies `outpost.toml`: the `data` volume, the desk worker, and nothing that
     is commented out.
3. Copy `DESK_STATE_DIR` from the old host first, and delete the old service (`ample_service_delete`, not a stop)
   before the new one starts. Never two desk loops on the same accounts.
4. Set balances: `server_exec` in the release or checkout dir: `bun run desk balance breakout-10k-pro <balance>`.

## Moving the rest, one at a time

Each block in `outpost.toml` that is commented out still runs somewhere else. Uncomment it only after the old one
is stopped:

1. Radar watch: stop the Fly app (`fly scale count 0 -a tradespace-radar-watch`), copy its volume's `state/`, then
   enable `[services.watch]`. Point `.github/workflows/watch.yml`'s health check at the new URL or retire it.
2. Crons from GitHub Actions: disable the workflow, then enable the matching `[jobs.*]`.
3. Journal/API: enable `[services.journal]` and move the Vercel crons to jobs; the web UI stays on Vercel (or is
   built and served as a static service) until the monolith serves it.

## Wrapping another app

Any repo works the same way: add an `outpost.toml` (or let detection find a `package.json`, `requirements.txt`,
`Procfile`, `go.mod` or static `index.html`), then `outpost up`. See Outpost's README.
