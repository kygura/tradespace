# Claude routine trigger

The scan runs on a clock and decides by fixed rules. A Claude routine reads, searches and writes. They meet at the
signal queue (`signals:queue` in the desk's store, `src/watch/queue.ts`): after a run, `src/routine.ts` (`scanItems`)
writes what the owner should hear as queue items, and the radar watch (`src/watch/wake.ts`) wakes the routine with the
whole unreviewed batch, by the same policy as its own signals (docs/radar-watch.md). One wake path, and the
routine's summary is a phone push. A quiet market queues nothing and costs no runs.

## What the scan queues

`scanItems()` is pure: the same report gives the same items.

| Kind | Severity | Rule |
|---|---|---|
| `idea` | high | A fresh idea (not a 12h repeat) with score at or above `ROUTINE_MIN_SCORE` (default 4) |
| `idea_below_bar` | low | A fresh idea below that score: it rides with the next wake, never wakes alone |
| `order_proposed` | high | Approval mode: the executor put an order on the desk for the owner (expires within 4 hours) |
| `order_failed` | high | Propr refused an order |
| `order_placed` | medium | A live order went out |
| `executor_halted` | high | The executor stopped before looking at ideas (account unreadable, no price), or was due and did not run (desk settings unreadable, an error); one item a UTC day per reason |
| `server_loop` | high, medium | A loop of the server went down (high), or works again (medium) |
| `server_backup` | medium | The off-server backup is late or not set up |
| `scan_unsaved` | medium | The store refused the scan's state, so the next run can repeat its alerts |

Agent ladders proposed through the agent API (`src/core/propr.ts`) queue the same `order_proposed` item, and the
watch's thesis pass queues `thesis_break` (high) when an open thesis's claim breaks (docs/THESIS.md). Dry-run
`would_place` decisions are not items; each idea item carries the executor's decision on it in `payload.detail`.

Each item has the queue's shape (`{id, ts, severity, coin, kind, text, blocked, reviewedAt, payload}`), `payload.detail`
holding what its writer knew (the idea, its features and the regime; the decision; the thesis and its claims). Every
writer appends with the queue's own compare-and-set (`appendItems`), and the watch sees the write on its next tick's
version check: a high item wakes the routine within one tick (5 minutes) once `RADAR_WAKE_MIN_GAP_MIN` has passed
since the last wake, quiet hours included. `thesis_break`, `order_proposed`, `order_failed`, `executor_halted`
and `server_loop` bypass the gap: at most one such wake per 10 minutes, and an unacked one backs off like any item.

## The desk's Ask button

The one direct fire left. The routine receives one `text` field: a header line, a blank line, then JSON.

```
tradespace 2026-11-17T09:13:00.000Z: asked BTC long score 6.3

{"generatedAt":"...","events":[{"kind":"idea","asked":true,...}],"regime":{...},"features":{"BTC":{...}},"execution":{"mode":"live",...}}
```

`features` holds only the coin asked about. Text is capped at 60,000 characters (the endpoint's limit is 65,536); over
that the context is dropped first, then everything but the header.

## The routine

On claude.ai as **tradespace execution**, id `trig_01J6McQ4byakKC4gqy8p5QmP` (it replaced "tradespace events",
`trig_01XYmgZ4MZWToa4JgpNrBtFn`, which is deleted; elsewhere in these docs "tradespace events" means this routine). Two things start it: the
watch's API fire on the signal queue (its own signals and every desk event) and the desk's Ask button. It has no schedule. Each run starts a fresh
cloud session, weighs the signals against the narratives, and its end summary goes to the owner's phone as a push.
Before that the routine saves the summary for the public relay (below). The hand-off that pushed each summary to Claude
Duet was removed on Dec 24 2026.

Its instructions are in this repo: the stored prompt loads the API key, then reads `prompts/routine.md`, which opens
`prompts/routine/*.md` when a batch needs them. Edit the files, not the routine. The old scheduled Duet
radar (`trig_01RwAKjQis6KFE1tkRg14Xt9`) is deleted: setups under the score bar
reach the routine as low `idea_below_bar` items (and the Today page), and the watch's breadth items through the same queue.

## Questions from the desk

Notes, reviews, plan research, the regime thesis, goal and Simulate chat, the desk's agent, screenshots and journal edits go to the Anthropic
API when `ANTHROPIC_API_KEY` is set. With no key, or when the API refuses because the account has no credits left, they come
here, one path for all of it (`src/ask`). Every other API error stays an error (`src/ask/backend.ts`). The setting on Agents, "How Claude answers"
(`ai:choice` in the store), can keep it to the routine only or the API only; the CLIs use the API whatever it says.

1. A button, or the schedule, makes a question. The server gathers what it is about, keeps it under `ask:<id>` and fires the
   routine once with `ask <id> <kind>`. The text holds nothing private.
2. The routine follows `prompts/routine/ask.md`: `GET /api/v1/asks/:id` for the instructions, the data and the shape of the
   answer (`/image` for a screenshot, `POST …/tool` to change a goal or run paths), then `POST …/answer`. Only `AGENT_KEY`
   opens these, and the audit log keeps that they were called, not what was in them.
3. The server checks the answer with the same code the API answers went through and saves it where the feature keeps it. A bad
   answer goes back with the reason, five times at most.
4. The page polls `GET /api/asks/:id`. A question the routine refused to start fails at once; one not answered in its time
   (12 minutes for a screenshot, up to 45 for the thesis) reads "Claude never answered".

| Kind | From | Result |
|---|---|---|
| `note`, `review` | the 09:05 UTC scan (Mondays for the review), the review's button | `research:note`, `research:review` |
| `thesis` | the 21:05 UTC scan | `intel:thesis` |
| `plan` | a saved plan | the plan's `research` |
| `goal` | a goal's chat, a new goal | the chat and the tree |
| `simulate`, `screenshot` | their pages | on the question, kept 3 days |
| `desk` | Ask the desk (`docs/say.md`) | on the question, kept 3 days; what it did on paper stays there |
| `edit` | a journal entry from an agent | the entry's title and body |

At most 20 questions an hour (6 of them edits), because the routine takes 30 starts an hour and the watch's wakes share them.
One question per plan, goal, note, review and thesis at a time. `AI_SCHEDULE=off` stops the scheduled ones, whoever
writes them. The server needs
`CLAUDE_ROUTINE_TOKEN` and `AGENT_KEY`, both already used by the watch and the routine. Sources are the routine's own list:
the server checks that they are links, not that a search returned them.

## The relay

`GET /api/public/relay` is the one read for any routine that follows the desk (`src/relay/`). No key, GET only, any origin.
The execution routine writes it at the end of each run with `POST /api/v1/relay` `{summary}` (the `relay_save` tool).

| Query | Gives |
|---|---|
| none | the last 5 runs and every live setup |
| `after=<run id, setup id or cursor>` | only what was saved after it (up to 50 runs are kept); an unknown one is a 400 |
| `market=1`, or any of `snapshot,tape,briefing` | also what `/api/public/desk-snapshot`, `tape` and `briefing` serve; `coins=` and `hours=` as there |

```
{ v, at,
  cursor,                                  // pass as after= next time
  runs:   [{ id, savedAt, lines[], withheld }],
  setups: [{ id, savedAt, createdAt, state, coin, side, orderType, entries[], stop, targets[], timeframe,
             trigger{op,level}|null, invalidationLevel, timing, expiresAt }],
  live:   [setup ids],                     // all of them, also with after=: one that is gone has ended
  market: { snapshot, tape, briefing } | null,
  missing: [{ field, why }] | null }       // every market field with no value, for the reader to fetch itself
```

A setup's `savedAt` is its last change. `lines` and `withheld`: the server cleans each summary when it is saved and again
when it is read (`src/relay/scrub.ts`), and leaves out any line with an account or firm, a position or fill, a size, a
balance, a risk, a result, a dollar figure under a million, an id, a key or a link. Lines left out are only counted; the full text stays in the
private audit log, as for every agent API call. `market.snapshot` carries each coin's daily volatility read
(`assets[].volatility`, docs/volatility.md). Setups are built from a
list of allowed fields, so their notes, accounts and sizing never appear. The rules lean to leaving out: a market line that
says "risk" or "margin" goes too. Cached at the edge for 15 seconds, 60 with `market`.

Fire URL:

```
https://api.anthropic.com/v1/claude_code/routines/trig_01J6McQ4byakKC4gqy8p5QmP/fire
```

## Timeframes

Each run asks `GET /api/v1/timeframes` which charts are due and starts one agent per due chart, all at once. A reader gets that chart's packet and its instructions (`prompts/timeframes/reader.md` and `<chart>.md`), nothing about the others and no key. The run stores each read (`PUT /api/v1/timeframes/<chart>`), puts them side by side and keeps the verdicts, the positions and every other write to itself.

- A chart is due when it was never read, when one of its bars closed since its last read (4h, daily, weekly), or when a signal on it was queued since. 1h reads on signals only. A chart that isn't due keeps its last read until its next bar closes.
- This starts no run of its own: due charts are read when something else wakes the routine.
- To add a chart: an entry in `radar/timeframes.json` and a file beside the others in `prompts/timeframes/`. Charts the code can read: 15m, 1h, 4h, 1d, 1w.
- A read is a dated note. It arms nothing and places no order.

## The key

The app is on the public internet, so `/api/v1/*` needs a key: without one anyone could read the positions and the theses,
ack (hide) signals, or write a `take` verdict or a setup read that the desk acts on. `AGENT_KEY` is that key for the
routines (called `THESIS_AGENT_KEY` until Dec 2026; the old name still works wherever only it is set). It opens the routes listed in `src/agent/api.ts` (`AGENT_KEY_TOOLS`), never an order, an approval or an account
mode. The server that checks it runs on Ample; the copy on Vercel is only where the routine used to look it up.

Reviewing a desk wake needs no key: the wake's text carries what changed and the desk's snapshot. Acking it, and reading or
writing theses, frames and setups, does.

Save the key once as a network secret on the routine's cloud environment (**Tradespace**): environment settings, Network
secrets, host `tradespace-projects-8bb1.vercel.app`, header `Authorization`, prefix `Bearer`, value the `AGENT_KEY`
from the Vercel project's environment variables. The network adds it to the routine's requests and the session never sees
it, so nothing has to be read from Vercel. Until then the routine falls back to that read, which auto mode can refuse.

## Set up

Three steps happen in the claude.ai web UI, because the API trigger and its token cannot be managed from the CLI or
from a cloud session:

1. Open claude.ai/code/routines, edit **tradespace execution**, and under Advanced settings add the repository
   `kygura/tradespace` (cloned from its default branch at the start of every run).
2. In the Trigger row, click **+**, choose **API**, and click **Generate token**. The token is shown once.
   Regenerating it revokes the old one; deleting it removes the API trigger.
3. Fly secret `CLAUDE_ROUTINE_TOKEN` = the token (the watch wakes the routine). Vercel `CLAUDE_ROUTINE_URL` = the fire
   URL above and `CLAUDE_ROUTINE_TOKEN` = the token, for the Ask button only.

The scheduled scan on the desk server queues its items itself (below); the hand-run scan workflow and the server
scheduler pass `--routine`, which writes the same items to the queue in the desk's store (`KV_REST_API_URL` and
`KV_REST_API_TOKEN`). Optional `ROUTINE_MIN_SCORE` wherever the scan runs.

Locally: `bun run scan --routine` with the desk's KV variables set. To test the routine without a scan, use
**Run now** on claude.ai and paste a wake text as the run's text.

## On the desk server (Vercel)

The scan does not need GitHub Actions. The journal's Vercel function runs it on a Vercel schedule
(`vercel.json`, `schedules.scan`: 01:05, 03:05, 05:05, 07:05, 09:05, 13:05, 17:05 and 21:05 UTC) at `GET /api/cron/scan`, the same run as
`--publish --routine`. The scan's state lives in the desk's Upstash store (`scan:state`), next to the feed
the Today tab reads.

Timing: every 2 hours overnight and every 4 hours by day. The scan sits at :05 because Vercel's Hobby plan starts a schedule anywhere up to 15 minutes late (its jitter
cannot be lowered there) and the function is stopped at 300 s, so even the latest scan has finished by :25.
Keep any routine that reads the scan at :25 or later.

The desk also has an **Ask Claude** button on a selected idea (Today, Scan ideas). It posts to `POST /api/routine`,
which needs a signed-in session, finds the idea in the feed's recent runs and fires the routine on that one idea,
marked `asked` (score and repeat are not checked). One ask per minute. The button is hidden while the routine is
not set on the server.

The token stays on the server. The browser never sees it.

Vercel project environment variables:

| Variable | Needed for |
|---|---|
| `CRON_SECRET` | The schedule. Vercel sends it as `Authorization: Bearer`; without it the route answers 503. |
| `CLAUDE_ROUTINE_URL`, `CLAUDE_ROUTINE_TOKEN` | The Ask button's fire. The scheduled scan queues its items and never fires the routine. |
| `CYCLE` | `off` skips the regime's cycle overlay (optional). The overlay is computed locally once a UTC day. |
| `BGEOMETRICS_TOKEN` | A bitcoin-data.com key for the overlay (optional, sent as `?token=`). |
| `ROUTINE_MIN_SCORE` | The score bar between `idea` (high) and `idea_below_bar` (low) items (optional, default 4). |

Run the scan in one place only. `.github/workflows/scan.yml` has no `schedule:` trigger (it runs by hand), and the
server scheduler (`src/scheduler.ts`, README) is not deployed next to this. Each keeps its own repeat state, so if a
second schedule comes back, remove `schedules.scan` from `vercel.json` in the same change, or every slot queues its
ideas twice.

## How routines run

- Triggers: Schedule, API and GitHub event. One routine can hold several, so a daily schedule can be added next to
  the API trigger later. Cron is five fields in UTC (a `CRON_TZ=` prefix sets a zone), at most once an hour. Runs
  set on the hour can start several minutes late, so pick an off minute such as :07.
- Each run is a full Claude Code cloud session under the owner's account, in auto permission mode, with the
  routine's chosen model, effort, cloud environment (network, variables, setup script) and connectors. Pushes go
  to a `claude/` branch unless the prompt names another. This routine's prompt names main, for narratives and the radar settings only.
- Runs draw on the subscription's usage like interactive sessions. Past the subscription limit, runs are rejected
  until the window resets (or go to metered overage where the organization has usage credits).

## Routine prompt

The stored prompt loads the key, then says to read [`prompts/routine.md`](../prompts/routine.md) and follow it, so that
file and its references in `prompts/routine/` are the one copy. The fire payload arrives as a `<routine-fire-payload>` block labeled untrusted; prompts/routine.md tells
the watcher's runs and the Ask button's apart by it.

## API fallback

The wake runs on the owner's Claude plan. When the fire answers 402, 429, 503 or 529, the server can run the same prompt
with headless Claude Code on an API key. Off until all three are set:

- `ROUTINE_FALLBACK_API_KEY`: `bun run secret ROUTINE_FALLBACK_API_KEY` on the server (read from stdin, sealed in the
  secrets file), then restart.
- `ROUTINE_FALLBACK_DAILY_USD`: the most it may spend in a UTC day.
- `ROUTINE_FALLBACK_UID`: an unprivileged user the run switches to, so the server must run as root.

The host also needs the `claude` CLI (`ROUTINE_FALLBACK_BIN` if it isn't on PATH); a deploy installs only bun
dependencies. Limits: radar wakes only (not the Ask button or desk asks), one run at a time, 20 minutes, no narrative
push and no phone push of its own. A run the plan accepted and cut short later isn't noticed.

## Limits

| Action | Limit | Over the limit |
|---|---|---|
| API fires, Run now, one-off re-runs | 30 per hour per routine, shared | The fire fails |
| API fires | 100 per hour per account | The fire fails |
| Scheduled runs | 100 per hour per account | The run waits for the reset |

- The watch wakes at most once per `RADAR_WAKE_MIN_GAP_MIN` (60): at most 24 an hour-gapped day, about 13 to 16 on
  a busy one (docs/radar-watch.md), plus the Ask button. Far below every limit.
- No idempotency key, so neither the watch nor `fireRoutine` retries inside a run: a retry would open a second session.
- The `text` field is capped at 65,536 characters; the scan caps its payload at 60,000.
- The endpoint is experimental (`experimental-cc-routine-2026-04-01` beta). The docs say the two most recent beta
  header versions keep working, so a header change gives time to update `ROUTINE_BETA` in `src/routine.ts`.
