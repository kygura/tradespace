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
yet running (`src/desk/`), and propr-desk's agent (retired 7 Dec). Target: one Bun process, one Ample app, one state volume,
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
desk loops at once. The desk is on Ample now (below); `propr-agent` is retired.

## Desk loop: live on Ample, dry until balances are set (7 Dec 2026)

The desk runs as the Ample app `tradespace` (https://pedqpq3xjnzx.ample.run), deployed from `ample.toml`; the old
`propr-agent` app is deleted. Its state is backed up at `/root/propr-agent-backup-20261207/data.tgz` on the old server
`srv_00956470`, which is kept until the owner says it can go. Now: Upstash KV set, no Anthropic key (rules-only),
`DESK_DRY=1` (tickets are built and logged, nothing is recorded or sent). To go live:

1. Set the real balances: `bun run desk balance breakout-10k-pro <balance>` and the same for `breakout-25k-pro`
   (docs/desk.md, "Ample"). Both files hold the default 10000 today.
2. Redeploy with `DESK_DRY` unset and every other env value passed again.
3. Add `ANTHROPIC_API_KEY` when there are credits.
4. Consolidation to weigh: the radar watch still runs on Fly (`tradespace-radar-watch`, about $2.34 / month with its
   volume). Moving it to Ample needs its own volume (docs/hosting.md).

Never run two desk loops on the same accounts: each would send every ticket.
