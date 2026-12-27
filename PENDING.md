# Pending

Open work carried between sessions. Newest first. Remove an item when it is done.

## Conjectures: what is left (23 Dec 2026)

1. Everything is dry until the owner says otherwise. Paper fills and exits are tracked, so a forward record builds from
   the first accepted conjecture; the summer replay (backtest/conjecture-summer) is too small to size on.
2. Code has no view on which side a fact favours, so it cannot refuse a bad argument; only outcomes will show those.
   The size of the confirming flow is not compared with its own past yet. ETF history has not been read from Farside by
   this code against the live page (it answers 403 from the build container).
3. BTC and ETH only. ETH has realized price, exchange flows and ETF flows; no holder split is free.
4. On accounts not set to `auto`, a trailed stop or a reduce is a ping to do by hand.

## Timing layer: what is left (8 Dec 2026)

docs/timing-spec.md sections 1 to 5 are in (PR stacked on PR 84). Not done, or done thinner than the spec:

1. Calibration scores verdicts only. A manual setup now falls back to its side's group, but setups have no graded
   outcome of their own yet.
2. Calibration is a report only and needs verdicts with a `p_target`, which the prompt no longer asks for.
3. Still the model's, by design: the llm decider's take or hold inside the gates, how it weighs narratives, the
   free-text evidence lines. Evidence lines and `sources` on a setup read are the model's text; they
   carry no venue or raw value and are not checked. The model's `consensus` is checked against the map only.
4. The trapped-side map is written by the watch only (Ample); a desk or API without it holds every setup against an
   unknown crowd and records every take as a watch. That is the intended failure, but watch the map's age.
5. The routine's key (AGENT_KEY) cannot read `GET /api/v1/calibration`, like the verdicts read. Lessons that cite
   calibration rows need that key widened or the routine to read it another way.
6. `replay` does not read the trigger states.
7. The new desk panels are built and typecheck, but have not been seen on the deployed desk.

## Outpost: self-hosted fallback for Ample (7 Dec 2026)

Outpost ([kygura/outpost](https://github.com/kygura/outpost)) is built and tested locally (71 tests; `outpost up` runs the desk from `ample.toml` end to end, weekly in CI via `outpost-drill.yml`, state on
the volume). Not yet run on a real VPS. Before it can take over (docs/hosting.md):

1. Pick a non-US box (Hetzner fra/hel), clone kygura/outpost and run `deploy/install.sh`, point `*.<domain>` and `api.<domain>` at it.
2. Try the docker driver and the Caddy on-demand TLS there; neither has run against a real Docker daemon or Caddy.
3. Gaps: buckets bound to a service don't inject `AWS_*`/`S3_BUCKET` yet; S3 has no multipart; no MJML compiler;
   `size` is recorded, not enforced; the local driver is not a sandbox.

## One backend: the monolith is built, the cut-over is the owner's (3 Dec 2026)

His words: "one dedicated monolith backend app that all these apps hook to. This is all the same thing, just wired for
different risk profiles and situations."

Built (`docs/server.md`): `bun run server` (`src/server/main.ts`) runs the journal app, the agent API and MCP, the desk's
owner commands (`/api/desk/*`, behind `APP_PASSWORD`) and `GET /healthz` in one Bun process, with the watch, the scan
slots, the session-end sweep, the goals job and the desk loop as supervised loops (crash isolated and restarted, per-loop
heartbeat), each switched on by `SERVER_LOOPS`. State is in Upstash (files mirrored and restored at boot), so the
process can move hosts. Leases (`server:lease:<loop>`) make the Fly watch, the Actions fallback, `src/scheduler.ts` and
Vercel's cron routes stand down while the server runs that loop. Accounts are risk profiles in
`radar/desk-accounts.json` (`breakout-eval`, `funded`). Checked locally: all loops ticked, a scan at
boot, balance and status over HTTP.

Left, in order (each in `docs/server.md`, "Cut-over"):

1. Merged (this PR). The watch on Ample (`radar-watch`, its own service on the `tradespace` server) and the Fly watch
   are lease-aware: either stands down while `bun run server` holds `server:lease:watch`.
2. Owner: add `CLAUDE_ROUTINE_TOKEN` to the Ample `radar-watch` service. It is the one secret the watch lacks there (the
   KV keys are copied from the desk service); no tool can read it from Fly, Vercel or the repo secret.
3. Then take `radar-watch` out of shadow, check a tick queues and wakes, scale Fly to 0 (`fly-scale.yml`, count 0) and
   set the repo variable `WATCH_HEALTH_URL` to the Ample watch's `/healthz`.
4. Later, `bun run server` on Ample with `SERVER_LOOPS=none`, then move loops into it one at a time: desk (stop the
   `bun run desk` service first, never two desk loops), watch (stop `radar-watch`), scan (then drop `schedules.scan` from
   `vercel.json` and `test/schedule.test.ts`), session-end and goals.
5. Optional: serve the frontend from the server (`bun run build:web`) and pause the Vercel project.

## Desk loop: live on Ample (7 Dec 2026)

The desk runs live as the Ample app "Tradespace desk" (`tradespace`, https://pedqpq3xjnzx.ample.run), deployed from
`ample.toml`; `propr-agent` and its server are gone. Balances set 7 Dec from the Breakout dashboard (10K $9,773.96,
25K $24,496.65). Rules-only. Left:

1. Add `ANTHROPIC_API_KEY` when there are credits (redeploy with it). Until then the routine answers (README, "Who Claude is").
2. The radar watch runs on Ample too (`radar-watch`, in shadow until the routine token is in, see above); Fly stays the
   live waker until then.

Never run two desk loops on the same accounts: each would send every ticket.

## Desk follow-ups

- A ticket that expires before its fill is reported cannot be revived with `desk fill`; the position has to be entered
  by hand. Fix in `src/desk/ledger.ts` (fill from history).
- The server's `/api/desk/*` has no page yet: buttons on the web frontend (status, fill, skip) would beat a Shortcut.
- Minimum stop is 1.0 × the ATR of the setup's timeframe, 1h when it names none (`DESK_MIN_STOP_ATR`). Consider 1.5 for hand-placed tickets, at the cost of fewer
  tickets.
- Risk limits are the eval-safe defaults in `radar/desk-accounts.json` (0.5% per trade, 2 open, 3 entries a
  day, R:R ≥ 2). Adjust there, not in code. propr-desk's competition settings are not used and propr-desk stays as is.
