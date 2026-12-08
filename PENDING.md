# Pending

Open work carried between sessions. Newest first. Remove an item when it is done.

## Timing layer: what is left (8 Dec 2026)

docs/timing-spec.md sections 1 to 5 are in (PR stacked on PR 84). Not done, or done thinner than the spec:

1. Calibration scores verdicts only. A manual setup now falls back to its side's group, but setups have no graded
   outcome of their own yet.
2. Nothing will show for weeks: calibration needs 30 UTC days with a scored call per group, and only verdicts with
   `p_target` count (required from version 3).
3. Still the model's, by design: the llm decider's take or hold inside the gates, how it weighs narratives, the
   free-text evidence lines and `p_target`. Evidence lines and `sources` on a setup read are the model's text; they
   carry no venue or raw value and are not checked. The model's `consensus` is checked against the map only.
4. The trapped-side map is written by the watch only (Ample); a desk or API without it holds every setup against an
   unknown crowd and records every take as a watch. That is the intended failure, but watch the map's age.
5. The routine's key (THESIS_AGENT_KEY) cannot read `GET /api/v1/calibration`, like the verdicts read. Lessons that cite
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

## Desk loop: live on Ample (7 Dec 2026)

The desk runs live as the Ample app "Tradespace desk" (`tradespace`, https://pedqpq3xjnzx.ample.run), deployed from
`ample.toml`; `propr-agent` and its server are gone. Balances set 7 Dec from the Breakout dashboard (10K $9,773.96,
25K $24,496.65). Rules-only. Left:

1. Add `ANTHROPIC_API_KEY` when there are credits (redeploy with it).
2. Consolidation to weigh: the radar watch still runs on Fly (`tradespace-radar-watch`, about $2.34 / month with its
   volume). Moving it to Ample needs its own volume (docs/hosting.md).

Never run two desk loops on the same accounts: each would send every ticket.
