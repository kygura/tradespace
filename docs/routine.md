# Claude routine trigger

The scan runs on a clock and decides by fixed rules. A Claude routine reads, searches and writes. `src/routine.ts`
joins them: after a run, code checks for an event, and only then fires the routine through its API trigger. A quiet
market fires nothing and costs no runs.

## What fires it

`routineEvents()` is pure: the same report gives the same events.

| Event | Rule |
|---|---|
| `executor_halted` | The Propr executor stopped before looking at ideas (daily floor, account unreadable) |
| `order_failed` | Propr refused an order |
| `order_placed` | A live order went out |
| `idea` | A fresh idea (not a 12h repeat) with score at or above `ROUTINE_MIN_SCORE` (default 4) |

Executor events come first, then ideas by score. At most `ROUTINE_MAX_EVENTS` (default 5) per run. All events of a
run go out in one POST, so one run is at most one routine session. Dry-run `would_place` decisions do not fire.

## Payload

The routine receives one `text` field: a header line, a blank line, then JSON.

```
tradespace 2026-11-17T09:13:00.000Z: placed HYPE long, idea BTC long score 6.3

{"generatedAt":"...","events":[...],"regime":{...},"features":{"BTC":{...}},"execution":{"mode":"live",...}}
```

`features` holds only the coins named in the events. Text is capped at 60,000 characters (the endpoint's limit is
65,536); over that the context is dropped first, then everything but the header.

## The routine

Created on claude.ai as **tradespace events**, id `trig_01XYmgZ4MZWToa4JgpNrBtFn`. Two things start it: the scan's
API fire on fresh ideas and the Fly watcher's API fire on live moves. It has no schedule. Each run starts a fresh
cloud session, weighs the signals against the narratives, and its end summary goes to the owner's phone as a push.
It then hands the summary to the **tradespace duet relay** routine (`trig_01NAHi1ytPbwvkB7Yce87KGz`) with
`fire_trigger`, which posts it on Claude Duet in English. Duet is the post archive, not a phone push
(docs/radar-watch.md, "One push per event").

Both routines keep their instructions in this repo: the events routine's stored prompt is only "Read prompts/routine.md
and follow it", and the relay reads `prompts/duet-relay.md`. Edit the files, not the routines. The old scheduled Duet
radar (`trig_01RwAKjQis6KFE1tkRg14Xt9`) is deleted: setups under the score bar
reach the phone by ntfy and the Today page, and the watch's breadth items reach the routine through the signal queue.

Fire URL:

```
https://api.anthropic.com/v1/claude_code/routines/trig_01XYmgZ4MZWToa4JgpNrBtFn/fire
```

## Set up

Three steps happen in the claude.ai web UI, because the API trigger and its token cannot be managed from the CLI or
from a cloud session:

1. Open claude.ai/code/routines, edit **tradespace events**, and under Advanced settings add the repository
   `kygura/tradespace` (cloned from its default branch at the start of every run).
2. In the Trigger row, click **+**, choose **API**, and click **Generate token**. The token is shown once.
   Regenerating it revokes the old one; deleting it removes the API trigger.
3. Repo variable `CLAUDE_ROUTINE_URL` = the fire URL above. Repo secret `CLAUDE_ROUTINE_TOKEN` = the token.
   Optional repo variable `ROUTINE_MIN_SCORE`. On the Coolify box, the same names as environment variables.

The scheduled scan on the desk server fires the routine itself (below); the hand-run scan workflow and the server
scheduler pass `--routine`. Without both settings it logs
`Claude routine: skipped` and does nothing else.

Locally: `CLAUDE_ROUTINE_URL=... CLAUDE_ROUTINE_TOKEN=... bun run scan --routine`. To test the routine without a
scan, use **Run now** on claude.ai and paste a payload as the run's text.

## On the desk server (Vercel)

The scan does not need GitHub Actions. The journal's Vercel function runs it on a Vercel schedule
(`vercel.json`, `schedules.scan`: 01:05, 03:05, 05:05, 07:05, 09:05, 13:05, 17:05 and 21:05 UTC) at `GET /api/cron/scan`, the same run as
`--notify --publish --routine`. The scan's state lives in the desk's Upstash store (`scan:state`), next to the feed
the Today tab reads.

Timing: every 2 hours overnight and every 4 hours by day. The scan sits at :05 because Vercel's Hobby plan starts a schedule anywhere up to 15 minutes late (its jitter
cannot be lowered there) and the function is stopped at 300 s, so even the latest scan has finished by :25.
Keep any routine that reads the scan at :25 or later.

The desk also has an **Ask Claude** button on a selected idea (Today, Scan ideas). It posts to `POST /api/routine`,
which needs a signed-in session, finds the idea in the feed's recent runs and fires the routine on that one idea,
marked `asked` (score and repeat are not checked). One ask per minute. The button is hidden while the routine is
not set on the server.

The token stays on the server in both cases. The browser never sees it.

Vercel project environment variables:

| Variable | Needed for |
|---|---|
| `CRON_SECRET` | The schedule. Vercel sends it as `Authorization: Bearer`; without it the route answers 503. |
| `CLAUDE_ROUTINE_URL`, `CLAUDE_ROUTINE_TOKEN` | Firing the routine, from the schedule or the button. |
| `NTFY_TOPIC` | Pushes (optional): fresh ideas the routine was not woken for, the executor's orders and approvals, thesis breaks, and a fallback when a routine wake fails. See docs/radar-watch.md, "One push per event". |
| `CYCLE` | `off` skips the regime's cycle overlay (optional). The overlay is computed locally once a UTC day. |
| `BGEOMETRICS_TOKEN` | A bitcoin-data.com key for the overlay (optional, sent as `?token=`). |
| `CRON_EXECUTE` | `true` runs the Propr executor in the scheduled scan, by its own rules (dry run unless `PROPR_LIVE=true`). Unset: no orders from the server. If the desk's saved settings cannot be read, the executor does not run that run and a push says so. |
| `ROUTINE_MIN_SCORE` | The score bar for idea events (optional, default 4). |

Run the scan in one place only. `.github/workflows/scan.yml` has no `schedule:` trigger (it runs by hand), and the
server scheduler (`src/scheduler.ts`, README) is not deployed next to this. Each keeps its own repeat state, so if a
second schedule comes back, remove `schedules.scan` from `vercel.json` in the same change, or every slot alerts twice,
fires the routine twice and, with the executor live, could place the same idea twice.

## How routines run

- Triggers: Schedule, API and GitHub event. One routine can hold several, so a daily schedule can be added next to
  the API trigger later. Cron is five fields in UTC (a `CRON_TZ=` prefix sets a zone), at most once an hour. Runs
  set on the hour can start several minutes late, so pick an off minute such as :07.
- Each run is a full Claude Code cloud session under the owner's account, in auto permission mode, with the
  routine's chosen model, effort, cloud environment (network, variables, setup script) and connectors. Pushes go
  to a `claude/` branch unless the prompt names another. This routine's prompt names main, for narratives and zones only.
- Runs draw on the subscription's usage like interactive sessions. Past the subscription limit, runs are rejected
  until the window resets (or go to metered overage where the organization has usage credits).

## Routine prompt

The stored prompt only says to read [`prompts/routine.md`](../prompts/routine.md) and follow it, so that file is the
one copy. The fire payload arrives as a `<routine-fire-payload>` block labeled untrusted; prompts/routine.md tells
the watcher's and the scan's runs apart by it.

## Limits

| Action | Limit | Over the limit |
|---|---|---|
| API fires, Run now, one-off re-runs | 30 per hour per routine, shared | The fire fails |
| API fires | 100 per hour per account | The fire fails |
| Scheduled runs | 100 per hour per account | The run waits for the reset |

- Four scans a day, one POST each at most, stay far below every limit.
- No idempotency key, so `fireRoutine` never retries: a retry would open a second session.
- The `text` field is capped at 65,536 characters; the scan caps its payload at 60,000.
- The endpoint is experimental (`experimental-cc-routine-2026-04-01` beta). The docs say the two most recent beta
  header versions keep working, so a header change gives time to update `ROUTINE_BETA` in `src/routine.ts`.
