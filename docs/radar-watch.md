# Radar watch

Code measures; Claude interprets.

- **The watch** (`bun run watch`, `src/watch/`): one Fly machine. Every 5 minutes it measures by fixed code and marks
  what crossed a threshold. Fired signals go to the **signal queue** in the desk's store, and the **tradespace events**
  routine is woken through its API trigger with the whole unreviewed batch (the wake policy below). A quiet tick
  (nothing fired, no open thesis) costs one store command. It never sizes or places a trade and never reads or sets
  any `PROPR_*` variable.
- **The reader** (the tradespace events routine, or Claude in any session): reads the unreviewed signals
  (`GET /api/v1/signals?unreviewed=1`) and the settings, decides, and acks what it reviewed. Risk, sizing and R:R live in the account profiles and the regime, not in the watch.
- **Fallback**: `.github/workflows/watch.yml` checks the watch's `/healthz` every 5 minutes and runs the same tick
  itself only when it doesn't answer.
- **Moving to Ample** (PR 85): the watch runs on Ample with Hyperliquid as its main source; the Fly app stays as the
  **CEX feed**, fetching only Binance and Bybit (they refuse Ample's US address) into the shared store. See Sources and
  Cutover below.

Settings, zones and narratives are files on `main`; the signals live in the desk's store (Upstash in production, the
journal's JSON file locally), the only store. Thresholds are starting values that
`radar/config.json` overrides without a deploy. Every fetcher is in `src/sources/`, the regime is the scan's own
(`src/regime.ts`), and the cluster logic taken from hypertrade lives in `src/watch/clusters.ts`; nothing in the watch reads hypertrade.

## What runs where

| Piece | Where | When |
| --- | --- | --- |
| The watch (`deploy/watch.Dockerfile`) | Fly app `tradespace-radar-watch`, one machine in `fra` | 20 s after every 5-minute boundary |
| Fallback | `.github/workflows/watch.yml` | every 5 minutes; ticks only when the Fly app's `/healthz` doesn't answer 200 |
| Signals | the queue `signals:queue` in the desk's store; with `RADAR_PUBLISH_GIT=1` also `signals/<YYYY-MM-DD>/<HHMMSS>-<COIN>-<kind>.json` on `main` | at most one write per tick |
| Settings | `radar/zones.json`, `config.json`, `desk-accounts.json` on `main` | read each tick |
| Wake | the tradespace events routine's API trigger (the server rings for the urgent kinds itself: "One push per event") | the wake policy below |
| Cooldowns | read from the desk's store (Upstash), never written | on a tick that fired a signal, when `KV_REST_API_URL` is set |

A fired signal is an event at or above `wake.minSeverity` (`RADAR_WAKE_SEVERITY`, default `medium`), plus the breadth
sweep's and the novelty job's items, which are always queued (below).

## Signal queue and wake policy

`src/watch/queue.ts`. One document in the desk's store, written only by compare-and-set (`Kv.setIfVersion`, the
thesis ledger's write): the watch appends, the routine and the desk ack.

```
signals:queue  { items: [newest first, at most 500], regime, profiles, updatedAt, lastWakeAt, fired, breadth }
item           { id: "2026-11-29T190020-BTC-move_2sigma", ts, severity, coin, kind, text, blocked, reviewedAt: null,
                 wakes, wokeAt, payload: { event, generatedAt, snapshot: { mark }, stored: true } }
signals:payloads  hash { <item id>: { event, asset, snapshot, narratives, generatedAt } }
```

The payload is what the signal file held. The whole payload sits beside the queue in the hash `signals:payloads`, one
field per item id; the document keeps a slim copy (the event, the mark, `generatedAt`, `stored: true`), so the document
every writer reads and rewrites is a few hundred KB, not 1.8 MB (Upstash bills bandwidth by the byte, 10 GB a month
free). A payload of 400 bytes or less stays whole on the document. Every write (`writeQueue`) stores a new item's
payload first, then compare-and-sets the document, then drops the payloads of items that left it;
`GET /api/v1/signals` without `brief` puts the whole payloads back on the items it returns (one `HMGET` per 100), and
the daily ledger run prunes any payload left with no item. A document written before the split moves its payloads to
the hash on its next write. The regime and the account profiles, the same for every signal of a tick,
sit once on the queue. The id is the old file name, so a signal appended twice is one item. `lastWakeAt` and each
item's `wakes` (how many wakes carried it) and `wokeAt` are what the wake policy decides from; `fired` is the watch's
dedupe marks as of its last append, `breadth` the breadth sweep's state (below). They live on the queue, not on the
machine's disk, so Fly after a deploy and the Actions fallback decide from the same record.

A reviewed item stays on the document `REVIEWED_KEEP` (6h) after its review, then leaves it with its payload; its id
stays in the queue's `seen` for `SEEN_KEEP` (2d), so a writer that sends the same id again is not queued twice and an
ack of it reads `already`. Each signal's row and facts are already in the private signals history
(`src/history/turso.ts`), written when it is queued. Before this, the 500-item cap held about two days and 499 of the 500
items were reviewed ones: a 476 KB document read and rewritten on every ack and append, most of the store's bandwidth.
Past 500 items, reviewed ones go first (oldest first); only when everything is unreviewed does the oldest medium go,
before any high, and the watch logs how many. A write the store refuses keeps the tick's signals (and its wake record)
in the watch's memory, at most 500 with the high ones kept first (a drop is logged), and the next tick writes them
first.

KV commands per tick (the watch keeps the queue it last read or wrote): one `EVAL` that reads the versions of the queue
and of the thesis index together, every tick (so a write by the fallback or an ack is seen); the full read only when
the queue's moved; one `EVAL` (compare-and-set) carrying all of a tick's signals and the wake it decided; one `GET` of
the stop-out locks only on a tick that fired something. A quiet tick (nothing fired, no open thesis) is that one
command. The thesis pass runs every tick while a thesis is open (its claims are checked against each tick's tape:
about 2 commands plus one per subject and one per open thesis); with none open it runs only when the thesis index moved,
and once an hour. A simulated day of 2026-11-29's 60 signals averages 1.2 commands a tick for the queue
(`test/signal-queue.test.ts`, which also counts an idle tick). The breadth sweep adds no command of its own: its items
and its state go in the tick's one compare-and-set, so it costs one write only on an hour whose sweep flags something
new while nothing else is written (about 16 of the 24 hours on the replay below: ~0.06 commands a tick). The novelty job
reads and writes its own key once a day (below). Each ack is a read and a write on the Vercel side. The
watch logs, once an hour, the store commands it sent, the wakes and the bytes the whole process sent to and read from
Upstash (`budget <hour>: N kv command(s), M wake(s), store X MB out, Y MB in`; the free tier is about 13.7 MB an hour).

Each tick `queueWake` (pure, `src/watch/wake.ts`) wakes the routine when:

1. an unreviewed `high` signal that no wake has carried yet, once `RADAR_WAKE_MIN_GAP_MIN` (60) has passed since the
   last wake; this one also goes in quiet hours, flagged `quiet: true`;

and outside quiet hours only, once the gap has passed:

2. an unreviewed signal has waited `RADAR_DRAIN_MAX_AGE_MIN` (60) × 2 for each wake that already carried it, counted
   from when it fired or from the last wake that carried it (60, 120, 240 minutes); after three carries it is left to
   the idle wake, so a batch the routine never acks does not come back every hour; or
3. a signal fired in quiet hours that no wake carried: the first tick after them drains it; or
4. there has been no wake for `RADAR_IDLE_WAKE_H` (6) hours and anything above `low` is unreviewed or a thesis is
   open (`idle: true`, possibly an empty batch): the liveness check for a quiet market.

Volatility windows (docs/sessions.md): at the start of a session window for the measured edges (US cash open,
London close, CME's Sunday open) and around each high-impact release (T-60m, and T+15m when its blackout ends) the
watch queues one `window` desk item (`src/watch/windows.ts`). A fresh one wakes the routine once 10 minutes have
passed since the last wake, without the gap; in quiet hours only a release's (high) does, and session items are not
queued then. `radar/config.json` `wake.windows` sets which.

`low` signals (the breadth sweep's, and any other low kind when `minSeverity` is `low`) never wake on their own, not
even the idle wake: they wait in the queue and ride with the next wake. A wake carries every unreviewed signal, highest
severity first (newest first within one): one line each with its id, then `{generatedAt, quiet, idle, reason, ids}`.
Quiet hours (`RADAR_QUIET`, 23:00–09:00 Canary): the routine's final message is the phone push, so only a new high
signal wakes it (he places orders while asleep, with stops set); everything else stays queued and goes at the first
tick after. Signals on a coin cooling down after a stop-out ride along in the batch but
never trigger a wake.

The wake is recorded on the queue (in the same write as the tick's signals) before the routine is called. A definite
failure (the routine answers 4xx/5xx, or is never reached) takes the record back, so the next tick decides again; a
call that times out after 15 s counts as sent (it may well have started a session, and a duplicate costs a full run;
anything it missed comes back through the drain and the idle wake). A wake is never retried inside the tick.

Repeats are dropped: when a new unreviewed item has the same coin, kind and severity as older unreviewed ones, and its
kind is in `SUPERSEDE_KINDS` (desk_wake, wire_shock, breadth, funding_extreme, funding_spread, range_break, move_2sigma,
oi_drop, narrative_crowded, crowded_asymmetry, novelty), the newest stands for them: it counts them in `repeats` (the
wake line reads "+N earlier") and keeps the oldest one's time in `since`, so the drain still counts the wait from the
first. The older ones are removed from the queue, payloads included, to keep storage to one item per ongoing condition.
Repeats stored before this existed go on the watch's first sync after the deploy, which logs "signal queue: dropped N
repeat(s), A → B item(s)". Orders, thesis breaks, sweeps, goals, a desk wake about a fill, a
balance jump or a missing stop (`keep`) and other items that each need their own answer are never
dropped, and different severities never fold into each other. Before this, a condition that kept firing (the same news
story every 30 minutes, the hourly thesis reminder) became one more unreviewed item every time.

The wake reads the batch folded by coin (foldByCoin, at read time: storage, acks and the ids in the wake's JSON are
unchanged). A coin's watch signals of one UTC day are one line with its kinds as parts ("high BTC: range_break +
funding_extreme (2 signals)"), every id on the line; lines rank by severity, then number of kinds, then the newest. At
most `RADAR_ATTENTION_CAP` coin rows are listed (default 8; radar/config.json `wake.attentionCap`, 1 to 50) and the rest
are counted on one line ("3 weaker over cap (ETH, SOL, DOGE)"). Orders, thesis breaks, sweeps, every desk event and items
on no coin stand alone and are always listed, never capped. `GET /api/v1/signals?unreviewed=1&byCoin=1` (signals_list
`byCoin`, `cap`) and the desk's Today "Radar signals" panel show the same fold. On the monolith, the same answer carries
`stale`: the loops past their stale threshold as one line ("watch 14m old · scan 5h old", from the supervisor's
LoopStatus), null when all are fresh; the Today panel shows it above the list. Off the monolith there is no line, rather
than a guess. Ported from hypertrade's queue merge and staleness line.

A refusal the next tick would get again parks wakes instead: the routine is paused (400 `routine_paused`), or the token
or the routine is gone (401, 403, 404). The wake is taken back once, then held for `RADAR_WAKE_PARK` (a timeframe,
default 1h), doubling with each refusal in a row up to `RADAR_WAKE_PARK_MAX` (default 4h); the log reads "held: routine
paused, next try HH:MM UTC". A parked tick writes nothing to the queue. Before this, a paused routine made every tick
record the wake and take it back, two whole-queue writes a tick, about 13 MB an hour of Upstash bandwidth. A 5xx, a 429
or a timeout is retried on the next tick as before, and a wake that goes clears the park.

On the 2026-11-29 day with the default 60-minute gap (the routine acking each batch a tick later): as filed (all 60
high), 15 wakes, 5 of them high signals in quiet hours, every daytime signal carried within 50 minutes; with 2-sigma
moves as medium, 13 wakes (4 in quiet hours) within 65 minutes. A routine that never acks: 16 and 14.
`RADAR_WAKE_MIN_GAP_MIN=30` gives 20 wakes within 25 minutes on the as-filed day.

The API, in the desk app: `GET /api/v1/signals?unreviewed=1&limit=50` (newest first; `brief=1` without payloads) and
`POST /api/v1/signals/ack` `{"ids": [...]}` (answers `acked`, `already` and `unknown`; idempotent), for a `tsk_` key
with `journal:read` / `journal:write` or `AGENT_KEY`. The desk's session has the same at `/api/signals` and
`/api/signals/ack`; the Today page lists the queue, unreviewed first.

## Verdicts

The routine answers each signal it reviews with take, watch or pass (rubric in `prompts/routine.md`), sent with the
ack: `{"ids": [...], "verdicts": {"<id>": {"verdict", "side", "kill", "target"?, "reason"}}}` (zod,
`src/verdicts/ack.ts`; `kill` required for take and watch, `reason` one line of at most 200 characters, unknown
fields refused). Before anything is written, code reads the live Hyperliquid mark (`allMids`, or `metaAndAssetCtxs`
for a HIP-3 dex) and refuses a kill that is not below the mark for a long or above it for a short, a target on the
wrong side, an id not in the queue, or a level with no mark: 422 `verdict_refused` with `errors` per id, and nothing
acked or recorded. `AGENT_KEY` writes verdicts this way only; it cannot read them back except as the `verdict`
tag on queue items.

```
signals:verdicts  { items: [newest first, at most 1000], updatedAt }
  item: { id, coin, kind, severity, ts, px, signalSide,          <- the signal it answers
          verdict, side, kill, target, reason, at, mark }        <- the verdict, its time and the live mark then
```

One document beside the queue, written by compare-and-set, once per signal id (a second verdict is reported under
`verdicts.already`, never overwritten). Each record carries its signal, so it outlives the queue's 500 items. Cost: an
ack with verdicts adds a read and a write (two commands); an ack without them adds none. The verdict also goes on the
queue item in the ack's own write. KV rather than a git file under `signals/`: the check against the live mark runs in
the API (Vercel), which has no GitHub write token, and the routine never writes in `signals/`.

Grading (`src/verdicts/grade.ts`, at read time, no LLM, nothing stored): `GET /api/v1/verdicts?graded=1&days=30`
(`brief=1` for the summary only; tool `verdicts_list`, `journal:read`) and the desk's `/api/verdicts`. One Hyperliquid
1h `candleSnapshot` per coin plus BTC, kept in the function's memory for 5 minutes. A verdict is graded from the ack
on its own side (a pass on the side it passed on); every signal in the window, answered or not, is graded from its
own time on the side its kind sets up (zones, sweeps, level sweeps: their side; liquidation bursts: the side flushed;
funding extremes: against the side paying; 2-sigma moves and OI drops: against the move; line closes: the way they
closed; funding spreads and crowded narratives: none, counted only). At 4h, 24h and 72h: the close of the last 1h bar
closed by then, signed by the side, absolute and minus BTC's move. First touch, verdicts with a kill: the first closed
1h bar after the ack, within 72h, reaching the kill or the target (the kill when one bar holds both; a gap fills at the
open). Summary per verdict and per signal kind: n, UTC-day clusters, hit rate, mean over day means and a 95% t
interval, null under 5 clusters. The Today page's Verdicts panel shows the 24h line of each. Limits: the bar holding
the start is not read for touches; gross returns, no fees or funding; raw signals older than the queue's 500 items
are graded only when a verdict answered them.

`RADAR_PUBLISH_GIT=1` also commits each signal as a file to `signals/` as before (one commit per signal on `main`;
Vercel skips builds for commits that only touch `signals/` or `radar/`, `ignoreCommand` in `vercel.json`). It is off
everywhere, and nothing reads those files: the old folder (to 2026-11-29) was removed from `main` on 2026-12-08 and
stays in git history; one day of it (2026-11-29, 60 events) is the fixture `test/fixtures/signals-2026-11-29.json`.

The watch's disk state (`watch.json`, `novelty.json`) lives in `RADAR_STATE_DIR`, default `state/` in the working dir.
On Fly that is a 1 GB volume, `watch_state`, mounted at `/app/state` in fra (`fly.toml` `[mounts]`), so deploys and
restarts keep it. On Ample the server sets `RADAR_STATE_DIR=/data/watch` on its volume (`ample.toml`), since the
release folder is replaced on every deploy; the server also mirrors both files to the store (docs/server.md). A fresh volume, or the fallback's cold
start, has no saved state on disk. Its first tick queues what it measures like any other;
before it, the watch takes the dedupe marks stored with the queue (`fired`), so what is already queued does not fire
again within its cooldown (an edge still near its zone more than 30 minutes after it fired may fire once more). The last wake is on the queue too.
Run one machine: two would write and wake twice.

Read the unreviewed signals:

```bash
curl -sS -H "Authorization: Bearer $KEY" "https://tradespace-projects-8bb1.vercel.app/api/v1/signals?unreviewed=1&brief=1"
```

## Sources

Hyperliquid is the main source. Every other venue fills a reading Hyperliquid can't give, or can't give yet while the
watch's own history fills, tried in a fixed order (`src/watch/collect.ts`). Every value carries its venue and fetch
time in the snapshot's `sources` (`"oi.1h": {"venue": "okx", "at": "…"}`), and each tick's log line ends with which
venue each fallback reading came from.

| Reading | Main | Fallbacks, in order |
| --- | --- | --- |
| Funding | Hyperliquid | OKX, Binance and Bybit beside it for the spread (Binance and Bybit direct, else from the CEX feed) |
| OI, 15m to 24h | the watch's own Hyperliquid samples (`state.hlOi`, 25h) | only until those span 24h: OKX (5m) → Binance (15m) → CEX feed → Bybit |
| OI, hourly 7d (liquidation map, crowding) | the watch's own hourly Hyperliquid samples (`state.hlOi1h`) once they hold 160 hours | OKX (1H) → Binance → CEX feed → Bybit |
| Taker buy share | Hyperliquid's trades stream (`src/watch/hlflow.ts`), once it has run 4h without a break | OKX → Binance → CEX feed |
| Long/short accounts | none on Hyperliquid | OKX's accounts ratio is `longShort.accounts` (`accountsVenue`); Binance (accounts, top traders) and Bybit beside it |
| Liquidations | none published by Hyperliquid | OKX's public feed; the estimated map uses Hyperliquid's hourly OI once it has the week |
| Spot vs perp volume (core coins) | none on Hyperliquid | OKX's public 1h candles, spot `X-USDT` and swap `X-USDT-SWAP` (quote volume), once per coin per hour, in memory; a market OKX does not list reads null |
| Funding and OI now, other venues | | Bitget, Gate, KuCoin, MEXC, BingX, Kraken, dYdX, HTX and Deribit, plus OKX's current OI: `funding.others`, `funding.spreadAll`, `oi.venuesUsd`, `oi.totalUsd`. Informational, no trigger reads them |

**Other venues** (`src/sources/venues.ts`). One per-symbol reading per venue per coin per tick, about 1 to 3 requests
each, far inside every venue's public limit (bulk tickers run to megabytes, so they are not used). Funding is annualized
from each venue's own interval (Kraken and dYdX hourly, HTX read from its settlement times, the rest 8h as each
reports it); OI is in USD at the venue's own contract size and mark, so 1000x and inverse contracts compare.
`funding_spread` keeps reading the four main venues (Hyperliquid, Binance, Bybit, OKX), so a thin venue can't trip it;
`spreadAll` is the spread over all of them. A coin a venue doesn't list is asked again after 6 hours. All nine
answered from Ample's US address on Dec 8 2026, so none needs the Fly feeder; one that starts refusing is parked like
Binance. Not added: Coinbase International (its public API redirected to an unrelated page from Ample).

**A blocked venue.** Binance answers 451 and Bybit 403 to US addresses. The first such refusal parks the venue for
`RADAR_BLOCKED_RETRY` (a timeframe, default `6h`): no request goes to it until then, the venues line says
`blocked (451) until …`, and its readings come from the next fallback or the CEX feed. Any other failure (timeout,
5xx) is noted and tried again next tick. OKX answers from the US, so on Ample it is the first fallback.

**The CEX feed** (`src/watch/cexfeed.ts`): Binance funding, 15m and hourly OI, long/short (accounts and top traders)
and taker flow, and Bybit funding, OI and account ratio, for the assets with CEX perps, fetched on a host both answer
(Fly, Frankfurt) and written as one document, `watch:cexfeed`, to the desk's store, each value stamped with its fetch
time. The hourly OI (168 points a coin, most of the bytes) sits apart under `watch:cexfeed:1h`: the writer sends it
only when it was refetched (once an hour), the document carries `oi1hAt`, and the reader fetches the series only when
`oi1hAt` moved. A document from an older writer, with the series inline, reads as it is. A pass in which every venue
failed is not written, so it never replaces a good document. Relying on Fly is
opt-in on both sides:

- **Writing** (Fly): `RADAR_STANDBY_FEED=1` (set in `fly.toml`). Fly runs the full watch; while the server on Ample
  holds the watch lease it stands down and writes the feed on its tick schedule instead; when the lease goes it ticks
  the whole watch itself, reading Binance and Bybit directly. Its `/healthz` adds `feedAgeSec`. The secret
  `RADAR_ROLE=cexfeed` is the other way: the feed alone, with no fallback watch.
- **Reading** (Ample): `RADAR_CEX_FEED=1` (set in `ample.toml`). The watch reads the feed once a tick and uses a value
  only while it is younger than `RADAR_FEED_MAX_AGE` (default `15m`; the hourly OI for 75 minutes), stamped
  `binance via feed`. Unset, it never reads the feed and logs `CEX feed off` at start.

To stop relying on Fly, remove `RADAR_CEX_FEED` from `ample.toml` (and `RADAR_STANDBY_FEED` from `fly.toml`). The feed
measures and wakes nothing. About 600 store commands a day for both sides.

**Shadow mode** (`RADAR_SHADOW=1`): the watch measures and logs every tick but writes nothing (no queue, wake,
novelty, git or store write; the store is only read for the CEX feed). For running a new host beside the live watch.

## Cutover to Ample

In this order, so the routine is never woken from two places:

1. Run the watch on Ample in shadow (`RADAR_SHADOW=1`) beside Fly and compare the logs.
2. Switch Fly to the feed: set its secret `RADAR_ROLE=cexfeed` (the machine restarts as the feed; its `/healthz`
   stays green).
3. Restart the Ample watch without `RADAR_SHADOW`, its state on its volume.
4. Set the repo variable `WATCH_HEALTH_URL` to the Ample watch's `/healthz`, so the Actions fallback watches it.

Steps 2 and 3 back to back; between them nothing wakes the routine. To go back: unset `RADAR_ROLE` on Fly and stop the
Ample watch.

## What it measures (per coin)

Universe: `CORE` in `src/config.ts` (BTC, ETH, HYPE, SOL, LIT, ZEC, XPL); `RADAR_COINS` or `--coins` to change it.

- **Price**: Hyperliquid mark, change over 15m, 1h, 4h, 24h; the last 15m and 1h bar as a robust z-score; ATR(14) as
  % of price on 1h and daily bars. Equities (`class: "equity"` in `radar/assets.json`) are read by US session, below.
- **Session read for equities** (`measure.ts` `sessionBarZ`): HIP-3 equity perps trade around the clock but barely
  move outside US hours (weekend 15m bars of a few bp), so a sigma over every bar is tiny and each open reads as a huge
  z. For them a bar's z (own and residual) is judged only against comparable bars. In New York time, Mon–Fri: an
  **opening** bar (the 9:30 and 9:45 15m bars, the 9:00 1h bar) is its gap from the prior 16:00 close against the gaps
  of earlier openings (from 1h bars, to 10:00; `gapPct` on the snapshot and the event); any other bar, in session
  (10:00–16:00) or off it (nights, weekends, earnings after the close), is its return against the regular-session bars
  before it, flat and zero-volume bars left out. A baseline needs 20 bars or gaps (`SESSION_MIN`), else that z is
  null (a 15m read the Monday after a Friday holiday; the 1h read still runs). DST is handled; US holidays and half
  days are not modelled (their flat bars fall to the flat-bar filter). Crypto is read as before.
- **Moves vs the market** (`moves`, hypertrade's `price_dislocation` math on the closed 1h bars the watch already
  holds): the 4h/24h/72h log return as a robust z of the coin's own same-length returns over 30 days; the 30-day beta
  of its 4h returns to its market (BTC for crypto, the Nasdaq-100 perp `XYZ100` for equities, `vs`); the residual
  (return − beta × the market's) in % and as a z of its own residual history; and the residual z of the last 15m and
  1h bar, which gates `move_2sigma`. BTC and `XYZ100` are the markets and carry no residual.
- **Crowding** (`crowd`): Hyperliquid funding now as a percentile and robust z of its last 7 days of hourly rates
  (one `fundingHistory` call per coin per hour), hourly OI in coins (Hyperliquid's own, else a CEX's; Sources) as a
  percentile of its last 7 days,
  and the 24h move's z. Null under 40 hours of either.
- **Regime**: the scan's higher-timeframe read (`src/regime.ts`) from daily bars, refreshed hourly: label (range,
  uptrend, downtrend, stress, rebuilding), where price sits in the range, change risk, and its limits (risk scale and
  leverage ceiling, the same for longs and shorts).
- **Funding**: APR on Hyperliquid, Binance, Bybit, OKX, and the spread between them.
- **Open interest**: Hyperliquid OI in coins (its own 25-hour ring, so a price move does not look like OI), with 1h,
  4h, 24h change; a CEX series (Sources) only until the ring spans 24h.
- **Positioning**: the accounts long/short ratio (OKX first), Binance top-trader ratio and Bybit account ratio beside
  it, and the taker buy share (Hyperliquid's own trades once the stream has run 4h).
- **Liquidations**: OKX liquidations over 1h and 4h, long and short.
- **Liquidation clusters**: nearest long and short cluster with its dollar size, and the biggest on each side.
  *Estimated* is computed here from public data: each hour's OI increase is placed at that hour's price, half long
  and half short, across a leverage mix at each leverage's liquidation price; cells price has since traded through
  are cleared; OI that leaves shrinks every cell. A map of where stops probably rest, not a count.
- **Zones**: distance from mark to each zone in `radar/zones.json`, 0 inside.
- **Sweep machine** per zone, both sides: **a** a 15m bar that opened on the near side trades through the far edge
  (extreme and overshoot kept); **b** OI falls from its peak before a by `sweep.resetZ` of the coin's
  own 4h OI changes, with funding within `sweep.flatFundingLean` of resting; **c** a
  closed 15m or 1h bar back across the near edge. A zone drawn while price is already past it does not arm until a
  fresh cross; an unfinished sweep expires.
- **Level sweeps**: the scan's `sweepRead` on closed bars.
- **Trap score** (`trap`, `src/watch/trap.ts`): hypertrade's `flow_diagnostics` "bull trap or real flow" score over
  the last 24h, 0-100, with its components: funding heat (the window's mean funding as a z of the 6 days before it, 25
  points), perp premium (the same on the premium HL settled funding on, 15), OI vs price (the flow regime: covering or
  liquidation 20, crowded build 15, fresh positioning 7; OI in coins, HL ring else CEX), volume trend (24h notional
  against the 24h before, 15 when it thins), bar participation (share of the volume on bars closing with the move, 15)
  and extension (the move in sigmas of its own realized vol, 10). Under half the coin's daily ATR it is `no move` (0). Labels: elevated at
  55, mixed at 30. Informational only: it fires nothing and changes no severity. It sits on every snapshot and, as
  `facts.trap` (score, label, regime, the components that scored as reasons), on `move_2sigma` and `crowded_asymmetry`
  events. Same numbers as hypertrade's `rallyDiagnostics` on the same inputs (`test/breadth.test.ts`); its funding and
  premium bases are the 7 days the watch holds, not 30.
- **Funding and OI build** (`fundingOiBuild`, `src/watch/trap.ts`): hypertrade's `negative_funding_oi_build` flow
  detector and its mirror. Shorts: HL funding below zero, OI's 24h change at least 1 robust z of its 24h changes over
  the 7 hourly days (coins), the 24h move z at least −0.5: shorts paying and adding while price will not fall, the
  squeeze precondition. Longs, symmetric around HL's interest leg (10.95% APR): funding above twice it, the same OI
  build, the 24h move z at most +0.5 (`positive_funding_oi_build`, flush fuel; hypertrade has no mirror). `crowd` is
  the side paying and adding; `degraded` when the OI or price leg could not be read. A snapshot fact only: it fires
  nothing.
- **Spot-led vs perp-led flow** (`spotPerp`, `src/watch/spot-perp.ts`): hypertrade's `spot_led` / `perp_led` flow
  detectors. Hypertrade read spot volume from Coinalyze; here both legs are OKX's public 1h candles (spot `X-USDT`,
  swap `X-USDT-SWAP`, quote volume), fetched once per coin per hour for the core coins and kept in memory only (no key,
  no Hyperliquid weight, nothing stored). Each leg's z is the last 6 closed hours' volume, as log(1 + USD), against the
  non-overlapping 6h sums of the 7 days before it (median, MAD × 1.4826 floored at 0.5, at least 20 windows, 5 nonzero;
  a window missing an hour is not read). The gap is spot z minus perp z. With the 6h price move at least 2 robust sigmas
  (the watch's own price z on HL's 1h bars, as `moves.z`), a gap of 1 or more is `spot_led`, −1 or less `perp_led`,
  whichever way price moved. A condition false: `flow` null; a leg unread and none false: `degraded` (unknown, never
  quiet). The snapshot carries the numbers, `source: "okx spot/swap 1h volume"` and the fetch time; `move_2sigma` facts
  carry `flow` when there is a lead. When OKX lists only one of the two markets it is null. A fact only: it fires
  nothing. The trap score's `spot_led_rally` / `spot_led_selloff` (price moved without an OI build) is a proxy: when
  the measured flow has a lead (not degraded) in the same direction it replaces the label (`spot_led_*` kept, or
  `perp_led_rally` / `perp_led_selloff`) and `trap.regimeBasis` reads `measured`; otherwise the proxy stays, `proxy`
  (`oi` for the regimes read from price vs OI). The score itself is unchanged.
- **Trapped-side map** (`forced`, `src/watch/forced.ts`, spec in `docs/timing-spec.md`): who is crowded and what
  forces them out. `trappedSide` (long, short or none) and `crowding` 0-1 come from a weighted mean of HL funding
  over its resting rate (10.95% APR, what a quiet market pays) as a share of the coin's daily ATR against `forced.fundingExtremeLean`, its 7-day percentile
  (hours equal to the current rate count half, so a flat week reads 50), the trap score's flow regime, the account L/S as a z of its own last week on that venue
  (half weight, left out until two days are in) and OI built in coins with price over `forced.oiBuildWindow`; a side is trapped from `forced.crowdedAt`.
  `pressure`, nearest first, each with the side forced out, level, distance in 1h ATR and size when known:
  `liq_cluster` (the measured map from the stops loop's crawled positions when this process runs it, the map is at
  most `forced.liqMeasuredMaxAge` old and its coverage is at least `forced.liqMeasuredMinCoverage`; otherwise the
  estimated map; the snapshot's `clusters.use` and `clusters.source` say which, `docs/stops.md`), `stop_pool` (the obvious levels of `src/levels.ts`: equal highs/lows, prior day
  and week, range edges, round numbers; highs are shorts' stops, lows longs'), `funding_cost` (the side paying past
  `forced.fundingCrowdLean` or a 2-sigma funding), `oi_build_at_level` (OI up `forced.oiBuildZ` of its own changes while price moved one
  way and the mark is still near the extreme), `expiry` and `unlock` (radar/events.json entries of those kinds; an
  unlock needs its `coin`, an expiry without one is market-wide). `breaking` is set, with one `evidence` line per fact,
  when inside the last `forced.window` the trapped side shows a one-sided liquidation flush with OI falling and price
  no longer extending, funding flipping or resetting from an extreme, a stop pool swept and closed back inside (a
  zone's sweep at c, or a reclaimed level sweep), or a level lost (trapped longs) or reclaimed (trapped shorts) on
  above-median volume of `forced.volumeTf` bars. A source that did not answer gives no item and no path. Every reading
  carries its provenance (`src/provenance.ts`: source, venue, time, raw value): `crowdingSrc`, each pressure item's
  `src`, and `proof` (one per evidence line, with the numbers behind it); the map's `at` is the tick it was read on.
  It fires no event and changes no severity, but code gates on it: src/gates.ts (docs/decider.md, "Code decides"). It sits on every snapshot (trimmed to the top three pressure items in the
  queue's payloads), in the desk store under `watch:forced` (written when a coin's side, breaking state or pressure
  kinds move, else hourly), on `GET /api/v1/coins/:coin/forced` and as the MCP tool `forced_flow`. A setup's
  `forced: true` trigger reads `breaking` (`src/desk/timing.ts`).

## Breadth sweep

`src/watch/breadth.ts`, hypertrade's radar scan cut down to what should get a look at a market the watch does not
track. Once per UTC hour, on the `metaAndAssetCtxs` answers the tick already fetched: the main perps and each HIP-3
dex an asset in `radar/assets.json` trades on (today `xyz`), about 300 markets. The only added requests are one
`perpsAtOpenInterestCap` per dex per hour (2 requests, weight 20 each, 40 an hour against Hyperliquid's 1,200 a
minute). Every live perp outside `radar/assets.json` is flagged when it is:

| Flag | When (defaults, `BREADTH` in `breadth.ts`) |
| --- | --- |
| `mover` | its 24h change (mark vs `prevDayPx`) is 3 robust sigmas from its dex's median (sigma floored at 1 point; at least 8 liquid markets on the dex), so a market-wide move is no mover |
| `volume` | 24h volume at 3x the median of its own past days (at least 2 of the last 7) |
| `oi_cap` | Hyperliquid lists it at its open-interest cap, with at least $1M OI |
| `listing` | a market not seen before on a dex already known (a dex read for the first time is learnt silently) |
| `rank` | it entered the top 30 by 24h volume against the day before's last read |

Movers, volume and ranks count markets with at least $1M of 24h volume; the tracked assets count in the
cross-section and ranks but are never flagged (their own triggers cover them). One `breadth` event per market per
sweep carries every flag it newly raised, with the market's mark, 24h change and z, volume and its multiple, OI,
funding and premium in `facts`; each flag goes at most once per market per UTC day (dedupe keys
`<coin>|breadth|<flag>|<date>` in `fired`). The coin is the Hyperliquid name (`xyz:SNXX`), which the verdict check
reads marks for. Severity `low`: always queued, whatever `minSeverity` is, never a wake by itself.

State: the daily volume table (each market's last 24h-volume read on each of the last 8 UTC days), the markets and
dexes seen, and when it last ran. The watch keeps it in memory and writes it as `breadth` on the queue document with
the tick's signals (no command of its own); a fresh process (a deploy, the Actions fallback) takes it from the queue
before its first tick, so a restart neither re-flags the book as new listings nor loses the volume history beyond the
hours since the last write. A dex that fails a tick is neither read nor learnt that hour.

Replay (14 days to 2026-11-29 of hourly sweeps over HL 1h candles for the 304 live main and `xyz` perps, OI caps not
replayable): 44 items a day on average (29 to 53): 27 movers, 15 volume, 4 rank entrants, a listing every few days;
about 16 of the 24 hourly sweeps flag something. The live cold start on 2026-11-29 flagged 11 movers and 1 market at
its OI cap.

## Sectors

`src/watch/sectors.ts`, hypertrade's narrative flow (`src/server/intel/narratives.ts`) and the stage-commit half of its
narrative watch (`narrativeWatch.ts`); the LLM contrast stays behind. Not the narratives below (binary outcomes): a
sector is a basket of coins read as one composite, which is how rotation into privacy (ZEC) or perp DEXes (HYPE) shows.

- **Taxonomy**: `radar/sectors.json` (sector id, label, Hyperliquid coin names), read with the other settings files, so
  an edit on the control branch is live within the hour. Meant to be edited, not code. Seeded from hypertrade's
  `data/sectors` (2 Nov) with LIT and XPL added; a coin the perps do not list shows under `missing`.
- **Rows**: each breadth sweep (once per UTC hour) stores one row per basket coin and BTC from the `metaAndAssetCtxs`
  answers it already holds (mark, OI in contracts, hourly funding) in SQLite on the watch's disk: `SECTORS_DB`, default
  `sectors.db` in `RADAR_STATE_DIR` (`/data/watch/sectors.db` on Ample). WAL, rows older than `SECTORS_RETENTION`
  (default `90d`, what the 24h z-score reads) dropped every run, the file held under `SECTORS_MAX_MB` (50). No store command, no new weight.
  `SECTORS=off` turns it off. Not mirrored: a fresh host starts empty.
- **Composite**: chained hour to hour over the coins present at both hours: price equal-weight, OI as the change in
  contracts at constant price (a rally on flat positioning is flat OI; hypertrade chained USD notional), funding
  OI-weighted.
- **Stage** (7d/30d, deterministic): `unknown` under 7 days of rows; `crowded` funding level z ≥ 2 against its 30 days
  with 7d OI up; `emerging` beating BTC over 7d by more than 1 pp with OI up more than 1%, not over 30d; `expanding`
  over both; `fading` beat BTC over 30d, now lagging over 7d or 7d OI down; `quiet` otherwise. A crowded or fading
  stage is as much a read as an emerging one. LTF: 1h/6h/24h price and OI z against their own non-overlapping
  history, the quadrant (long_build, short_build, short_cover, long_unwind) and its alignment with the 7d move.
- **Commits**: once per sweep. A different known stage must hold two runs and `2h`; the first sight is silent;
  `unknown` changes nothing. A committed change queues one `sector_stage` item (low, coin "", never a wake by itself;
  id `sector|<id>|<stage>|<since>`), silent when the sector queued one within `12h` or returns to the stage it left
  within `24h` (`SECTORS` in `sectors.ts`). The stage state sits in the same SQLite file and is written only once the
  items are queued.
- **Read**: `GET /api/sectors` (signed in), `GET /api/v1/sectors` and the MCP tool `sectors_read` (AGENT_KEY
  too), computed at read time as of the latest run, with `committed` per sector and `stale` past `3h`. Where the watch
  does not run they answer that the rows live on the watch's server.

## Novelty

`src/watch/novelty.ts`, hypertrade's novelty detector (`src/server/platform/novelty.ts`, FEATURES.md §4) cut down to
what Hyperliquid can feed: has this market ever been here? Once per closed UTC daily bar, every asset of
`radar/assets.json` plus the 20 other markets with the most 24h volume (at least $1M, among the contexts the tick
already read: main perps and the HIP-3 dexes the assets trade on) is read against its own whole daily history on
Hyperliquid, the bar itself excluded. A market needs 365 closed daily bars; a feature needs 90 past values.

| Family | Feature |
| --- | --- |
| price/activity | `ret(7)` 7-bar return; `rv5to60` 5-bar over 60-bar realised vol; `vol_x` the bar's volume over the mean of the prior 20 |
| funding | `funding_apr(7)` mean hourly funding of the last 7 days as % APR (all 7 known); `funding_z90` the day's mean funding in sample sigmas of the prior 90 days (at least 60 known) |

No OI family: Hyperliquid serves no OI history. A feature strictly beyond its all-history min or max (equal is not
beyond) is a novelty, on either side. hypertrade's joint extreme (two families past their 1st/99th percentile) is not
carried: only new extremes go out.

One `novelty` item per market and bar: `low` with one feature beyond its history (queued, never a wake, like the
breadth sweep's), `medium` with two or more (a joint extreme: it follows the drain rules like any medium). At most 3 a
day, most features first, then the most 24h volume; a market that went out in the last 3 days is held back (the held
ones are named in the tick's log, not queued). The item's time is the bar's close (00:00 UTC), so the same item queued
twice is one. `facts`: `bar`, `hl`, `source` (`watch` or `breadth`), `features` (each with its value, the history's min
and max and how many bars it was judged against), `families`. Facts only, never a direction.

The job (`noveltyStep`) runs inside the tick. Each day it reads every market's daily candles (one `candleSnapshot`:
Hyperliquid serves every daily bar in one call) and pages `fundingHistory` forward from where that market's cache ends:
one page a market a day once warm, so about 35 calls a day. A market under 365 bars pages no funding. It spends at most
6 Hyperliquid calls a tick (about 300 weight of the 1,200 a minute) and resumes the next tick; a refused read stops the
tick and is tried 3 ticks before the market is skipped (candles) or judged on price (funding). A watch that was down for
days judges only the newest closed bar.

State: each market's daily mean funding since listing (rate × 1e9, one integer a day), the last bar done and the
markets cooling down, under one store key, `watch:novelty` (about 84 KB for today's universe). It is read once per process, only when a pass
is owed, and written once a day, when the pass ends (a failed write is retried next tick): 1 to 2 commands a day. The
pass in progress lives in memory and in `novelty.json` in `RADAR_STATE_DIR` (rewritten every tick it works), so a restart resumes it
but a deploy, which brings a fresh disk, starts it again from the store's copy. A cold cache (a new store, or after
`watch:novelty` is deleted) pages each market's whole funding history: 683 `fundingHistory` pages for today's 20 markets with a year of bars (62 for BTC), about 10 hours at 6 calls a tick. A market out of the universe for 30
days is dropped from the cache.

`bun run watch novelty [--days 365] [--coins BTC,ETH] [--gap-ms 1500]` replays the detector and the admission over the
last days of Hyperliquid history for today's universe, paced under the weight budget, and prints items a day, by
severity, market and feature. Today's top 20 stands in for every day's (survivorship). Replay of the 365 bars to 2026-11-28 (34 markets, 20 with
365 bars by the last day): 100 hits (0.27 a day), 69 items queued (0.19 a day: 67 low, 2 medium), 31 held back by the
cooldown or the cap, an item on 60 of 365 days, never more than 3 in a day. By feature: `funding_z90` 29,
`funding_apr(7)` 12, `vol_x` 14, `ret(7)` 9, `rv5to60` 8; busiest XMR 14, ZEC 10, HYPE 7. The last 90 days: 0.22 a
day. hypertrade measured about 0.4 to 0.8 pushes a day on a wider universe with OI features; here it is lower, with
fewer markets old enough to judge and no OI family.

## What fires an event

Each event has a kind, a severity, a one-line text of facts and the numbers behind it. Repeats are held back by key
and cooldown; the log keeps 7 days. The numbers below are the defaults; `config.json` changes any of them.

Funding cuts are in one unit, the *lean* (`src/watch/units.ts`): a day of funding away from the 10.95% APR resting rate,
as a share of the coin's daily ATR. 0.03 is 33 points of APR over or under resting for a coin that moves 3% a day.

| Kind | Fires when (default) | Severity | Repeats (default) |
| --- | --- | --- | --- |
| `edge` | mark within `edgeAtr` (2) × 1h ATR of a zone; `edgePct` (1%) only while the ATR is unknown | medium | once per approach; re-armed at twice the distance |
| `sweep_a`, `sweep_b` | that step | medium | once per sweep |
| `sweep_c` | step c | high if b is in | once per sweep |
| `sweep_abc` | all three | high | once per sweep |
| `oi_drop` | OI down `oiDropZ` (3σ of the coin's own changes of that length) in 1h or 4h. `facts.flushed` (hypertrade's `oi_flush` side): price down over the window = longs flushed, up = shorts flushed, null when the move is under 0.5 × 1h ATR × √hours (`facts.flatBelowPct`) or unknown; `facts.pricePct` is the move used | high at `oiDropHighZ` (5σ) | 2 h |
| `funding_extreme` | funding lean at `fundingLean` (0.03) either way | high at `fundingHighLean` (0.09) | 4 h |
| `funding_spread` | venues `fundingSpreadLean` (0.025) apart | low | 8 h |
| `move_2sigma` | last 15m or 1h bar at `moveZ` (3σ) of its own recent moves (equities by session, above) | high at `moveHighZ` (5σ) **and**, for every coin but BTC and `XYZ100`, the same bar's residual vs its market at `moveResidHighZ` (4σ, same sign); medium needs `moveResidZ` (2.4σ); below it the move is low (the market carried it: one BTC event, not one per coin); without a residual, medium at most. Cuts set from the replay below | 1 h |
| `crowded_asymmetry` | HL funding at the `crowdFundingPctile` (99th) of its 7 days and `crowdFundingZ` (5σ), at least `crowdMinLean` (0.06) from resting; CEX OI at the `crowdOiPctile` (95th) of its 7 days; the 24h move in the crowd's direction at most `crowdMaxFollowZ` (0.5σ). Side against the crowd. hypertrade read 30 days of both | medium | 24 h |
| `liq_burst` | OKX liquidations in 1h of `liqOiShare` (0.1%) of the coin's Hyperliquid OI, never under $100K, `liqOneSided` (80%) one side | medium | 2 h |
| `line_close` | a closed 1h/4h/1d bar beyond a line in zones.json | high | once per bar |
| `level_sweep` | the scan's level sweep on a closed bar. Facts also carry what it cleared (below) | medium | once per bar |
| `range_break` | a closed 1h bar closes outside the high or low of the 24 closed 1h bars before it (ported from propr-desk's volatility wake; its other half, a bar's range in ATRs, is `move_2sigma`). Side: the break's direction | medium | once per bar |
| `breadth` | the hourly breadth sweep flagged a market outside `radar/assets.json` (above) | low (never wakes) | each flag once per market per UTC day |
| `sector_stage` | a sector basket's stage changed, confirmed over two hourly runs (above) | low (never wakes) | 12h per sector; no return to the stage left within 24h |
| `novelty` | a closed daily bar set a price or funding feature beyond the market's whole history (above) | low with one feature (never wakes), medium with two or more | once per market per bar; 3 days per market; 3 a day |
| `narrative_crowded` | an open narrative on the asset is nearing resolution and positioning is crowded the other way (below) | high when it's within 2 days or flagged and both funding and long/short agree, else medium | 6 h per narrative |

A `level_sweep` that fires gets its fuel attached after the tick (`src/watch/sweep-fuel.ts`, ported from hypertrade
PR #190): `clearedLiqUsd` and `stopsUsd` (the stop map's measured liquidations and resting stops between the level and
the wick, from the snapshots before the bar; `docs/stops.md`), their `coverage`, `oiChgPct` (Hyperliquid OI in coins
over the bar from the watch's own samples) and `walls` (book levels at least 3× the median level within 0.25 ATR of the
swept level, from one `l2Book` read, weight 2, aggregated so its 20 levels a side span about ±2 ATR). The book is read
only when a sweep fires; a wall is a snapshot and can be pulled. The known figures are appended to the event's text.
Null is unknown (no snapshot, coin not crawled, coverage absent, book not read), never 0. Facts only, never a gate.

Events with a numeric cut carry `pastCut`, how far past the cut of their severity they are (1 = at it; hypertrade's
ratio): the tick lists events by severity, then by `pastCut`.

Every event also carries `narratives` (the open ones on its asset, each with its odds, the move it expects and the
event's `alignment` to it) and an overall `alignment`: `with` or `against` when every narrative with a view agrees,
else `none`. Edges, sweeps, level sweeps, lines and 2σ moves have a direction; funding, OI and liquidation readings
are positioning and get `none` (that's what `narrative_crowded` is for). Each tag also carries `firstSeen` (the
narrative's earliest history line) and `pricedIn` (`src/watch/priced-in.ts`, hypertrade's priced-in check):
`{pricePct, oiPct, since}`, price and Hyperliquid OI in coins on the event's coin from the open of the 1h bar that
contains first-seen (`since`) to now. Null when the 45 days of 1h bars do not reach back that far; `oiPct` null when no
OI sample (the 25h ring, then the hourly 7 days) sits within 20 minutes of `since`.

## Replay and fire rates

`bun run watch replay [--days 60] [--coins BTC,ETH]` replays the watch's price and funding triggers over Hyperliquid
history and prints how often each kind fires and what followed. It reads `radar/assets.json` and `radar/config.json`
(defaults when absent), fetches 1h candles (the days plus 30 for the z baselines), 15m candles (HL serves about 52
days) and `fundingHistory` for each asset, applies nothing and wakes nothing. About 3 minutes for 60 days.

It does not re-implement a trigger. Each step builds the `CoinRaw` the live `collect` builds (closed bars only, the
live windows of 72h of 15m, 45 days of 1h, 7 days of hourly funding, the mark at the last close, the funding rate in
force) and calls the real `tick` from `src/watch/run.ts`: `measure.ts`, `coinCandidates`, `dedupe` with the config's
cooldowns and the state they keep between ticks. Ticks run every 15 minutes where 15m bars exist and hourly before
that (nothing the triggers read changes between bar closes), 20 s after the close as the live watch does.
`test/watch-replay.test.ts` holds the parity: a fixture tick through the replay and the same bars through `tick`
by hand give identical events, bars after the tick do not change them, and the cooldowns are the live ones.

What it prints: events per week per kind and severity; the busiest coins (overall and per kind); and the gross return
at 4h, 24h and 72h from the mark at the event, riding the event's own direction and fading it, as the mean of day
clusters with its 95% interval (`src/stats.ts` `clusterStats`; null under 5 days) and n events / days. The direction is
the bar's for `move_2sigma`, the paying side's for `funding_extreme` and the reclaim's for `level_sweep`. No fees or
funding; 72h windows of adjacent days overlap, so read that column as looser than its interval says.

What it cannot replay, and says so: `oi_drop` and `crowded_asymmetry` (HL has no OI history), `funding_spread` and
`liq_burst` (CEX data), the zone kinds (`edge`, sweeps, `line_close`: zones.json is today's view) and
`narrative_crowded`. A kind missing from the table is therefore not a quiet kind.

**Move cuts, 30 days to 29 Nov 2026** (7 crypto, 7 equity perps; events per week). With 2σ/3σ cuts (residual
1.6/2.4) and every bar in the baseline, `move_2sigma` fired ~430 high a week, 304 of them on equities, mostly at the
US open after near-flat nights and weekends. Robust z of 15m and 1h returns is fat-tailed, so the cuts moved too:

| read, cuts (own medium/high, residual medium/high) | crypto high | crypto medium | equity high | equity medium |
|---|---|---|---|---|
| every bar, 2/3, 1.6/2.4 (before) | 124.6 | 218.4 | 304.0 | 264.4 |
| equities by session, 2/3, 1.6/2.4 | 124.6 | 218.4 | 60.2 | 101.5 |
| every bar, 3/5, 2.4/4 | 32.4 | 101.5 | 131.1 | 199.5 |
| equities by session, 3/5, 2.4/4 (defaults) | 32.4 | 101.5 | 13.1 | 49.9 |

High is then ~45 a week (BTC 15, the rest 0–4 each). Every crypto move whose residual was past 6σ is still high or
medium; the equity ones that fell away were opening and in-session bars that only looked large against the weekend.
What remains high rode -0.14% at 4h [-0.49, 0.21] and -1.14% at 24h [-1.86, -0.42] (crypto -1.05% [-1.98, -0.12],
equities -0.73% [-1.90, 0.44]): no edge riding it, some reversion at 24h on crypto. Cuts change in `radar/config.json`
(`moveZ`, `moveHighZ`, `moveResidZ`, `moveResidHighZ`).

`.github/workflows/watch-replay.yml` runs it weekly (Monday 05:17 UTC) and by hand, writing the report to the step
summary. It prints facts; thresholds still change only by a commit to `radar/config.json`, and nothing applies itself.

## Calm rules

From `docs/calm-desk-spec.md`:

- **Cooldown** (§3): with the desk's store set (`KV_REST_API_URL`, `KV_REST_API_TOKEN`), each tick reads the desk's
  stop-out locks (`journal:cooldown`). Events on a locked coin, or on any coin after two stop-outs in a day, stay in
  the queue with `blockedBy` (the desk's wording, with the time left) and never wake. No override.
- **One soft notice** (§4): one wake per gap at most, and one push from it, the routine's summary: a wake that did not
  go leaves its items unreviewed for the next tick. The server itself rings only for the urgent kinds ("One push per
  event"). In quiet hours only a new
  high item wakes the routine, flagged `quiet`.
- **Facts, not urgency** (§5): event texts state what was measured. No countdowns, no "act now".

## Assets and narratives

**`radar/assets.json`** is what the watch tracks: crypto and equities, one entry each. `hl` is the Hyperliquid market
the backbone data comes from (mark, funding, OI, candles). Equities are HIP-3 markets named with their deployer's
prefix (`xyz:NVDA`), and the watch asks each prefix's dex once per tick (`metaAndAssetCtxs` with `dex`). `cex` turns
the Binance, Bybit and OKX sources on (default: crypto on the main perps); equities have it off, so their funding is
Hyperliquid's only and long/short is unknown. `venues` is where you can trade it, passed to the reader. Without the
file the watch tracks the CORE crypto list. `--coins BTC,NVDA` narrows it for a local run.

Where stocks trade (checked 23 Nov 2026):
- **Propr** lists 140+ crypto, stock, index, commodity and forex perps priced from Hyperliquid, including NVDA, TSLA,
  AAPL, META, GOOG, SP500 and the Nasdaq-100. Its site doesn't name the HIP-3 dex; the tickers match trade.xyz's.
- **Breakout** has no single stocks: crypto (liquidity from Bybit) plus the Nasdaq-100 (XYZ100), S&P 500 (SP500) and
  commodities.
- **trade.xyz** (dex `xyz`) is the main HIP-3 deployer for equities, with about 109 markets. Bybit, OKX and Binance
  list stock perps too; the watch doesn't read them yet.

**`narratives/<slug>.json`** is one pending outcome tied to assets. Research and the routine write and update these;
the watch only reads them (re-reading a file only when it changes). `odds` is the chance `outcome` happens, `ifYes` is
where each asset goes if it does, so the expected move is `ifYes` when odds are above 50% and the opposite below.
`nearing: true` marks that a tell has shown. Append to `history` on every update; set `status` to `resolved` (with
`resolvedAt` and `resolution`) or `dropped` when it's over.

```json
{
  "slug": "fed-cut-dec",
  "title": "Fed cuts 25bp in December",
  "status": "open",
  "outcome": "The Fed cuts 25bp at the December meeting",
  "odds": 0.96,
  "assets": [{ "symbol": "BTC", "ifYes": "up" }, { "symbol": "XYZ100", "ifYes": "up" }],
  "expectedBy": "2026-12-10",
  "tells": ["Fed speakers pre-committing", "CME FedWatch"],
  "history": [{ "at": "2026-11-23", "note": "CME 96-97% for 25bp", "odds": 0.96 }]
}
```

`narrative_crowded` fires when an open narrative is within `nearDays` (7) of `expectedBy`, past it, or flagged
`nearing`, and positioning on the asset leans against the move it expects: Hyperliquid funding
`crowdLean` (0.015) from resting on the other side, or the accounts long/short ratio `crowdLsZ` (2σ) from its own week on
the other side. The same distance for an expected rise and an expected fall. All three live under
`narratives` in `radar/config.json`.

**The scanner reads them too.** Each scan (`src/scan.ts`, the Vercel cron and the CLI) tags every idea with the open
narratives on its coin (`tagIdea`): for each, whether the idea's side goes `with` or `against` the move it expects, its
odds and date, and `crowd`, where Hyperliquid funding leans against that move (`with` when the crowd is already
positioned for it, `against` when it leans the other way; the `crowdLean` default above). The
Today page shows the stance as a column and one line per narrative on the selected idea. It is a bias on the setup and
nothing more: it changes no score, stop, size or selection. The scan reads `narratives/` from GitHub when
`RADAR_GITHUB_TOKEN` is set (fresh every run) or, without a token, when `RADAR_PUBLIC_READ=1` (within the read cache,
Settings below); otherwise, or when GitHub fails, from the copy deployed with the code; a commit to `narratives/`
redeploys the Vercel project so that copy stays current. `venues.narratives` says which it read.

## Settings

Four files in `radar/` on `main`, all optional (`assets.json` above). A bad entry is dropped and named in the tick's log; a file that is
not JSON keeps the last good copy. Changing a setting is a commit, from GitHub's web editor, a checkout, or `gh` (what
the routine uses). The commit history is the change log, and a revert undoes a change. In use within 5 minutes.

How the watch (and the scan, the desk's narratives and calendar, the onchain listener and the API's asset list) reads
`radar/` and `narratives/` (`src/watch/publish.ts`):

- With `RADAR_GITHUB_TOKEN`: through GitHub's API with the token, every tick, as before.
- Without it and with `RADAR_PUBLIC_READ=1` (set on Ample in `ample.toml`; the repo is public): no token. The head
  commit of `main` is asked of the API at most once per `RADAR_PUBLIC_READ_CACHE` (a timeframe, default `5m`, between
  1m and 1h), each file is read from raw.githubusercontent.com at that commit and a folder's listing from the API once
  per commit, all cached by commit. So a commit is in use within about 5 minutes plus a tick, and the process stays far
  under the 60 unauthenticated API calls an hour GitHub allows an address. Until the first read works (GitHub down or
  rate-limited at start) the readers use the deployed copy; after it, the last good copy is kept, as with the token.
- With neither: the copy deployed with the code (`RADAR_CONTROL_DIR`, `RADAR_NARRATIVES_DIR`), which only a redeploy
  changes. Local runs and tests stay here.

Writes (signal files with `RADAR_PUBLISH_GIT=1`) always need the token.

```bash
F=radar/zones.json   # or config.json, desk-accounts.json, assets.json, or narratives/<slug>.json
SHA=$(gh api "repos/kygura/tradespace/contents/$F" --jq .sha 2>/dev/null)   # empty when the file is new
gh api -X PUT "repos/kygura/tradespace/contents/$F" -f message="radar: <why>" \
  -f content="$(base64 -w0 zones.json)" ${SHA:+-f sha=$SHA}
```

**`radar/zones.json`**: what to measure distance and sweeps against. `side` is the trade a zone is for. `order`,
`sweepOdds`, `overshoot` and `note` are carried to the reader untouched; the watch uses `lo`, `hi`, `side`.
A zone or line is a view of one market on one day: it lapses at its `validUntil` (ISO time), or 7 days after the file's
`updatedAt` when it has none, and a file with neither date has no live zones (`liveZones`).

```json
{
  "updatedAt": "2026-11-22T16:30:00Z",
  "zones": [
    { "id": "btc-outer-top", "coin": "BTC", "label": "outer top", "lo": 64700, "hi": 66200, "side": "short" },
    { "id": "btc-inner-top", "coin": "BTC", "label": "inner top", "lo": 62200, "hi": 63400, "side": "short" },
    { "id": "btc-floor", "coin": "BTC", "label": "range floor", "lo": 55100, "hi": 55800, "side": "long" }
  ],
  "lines": [
    { "id": "btc-bull", "coin": "BTC", "label": "range break up", "px": 66000, "when": "close_above", "tf": "1d" },
    { "id": "btc-bear", "coin": "BTC", "label": "range break down", "px": 53700, "when": "close_below", "tf": "1d" }
  ]
}
```

**`radar/config.json`**: any key left out keeps its default; values outside a sane range are dropped and named.

```json
{
  "updatedAt": "2026-11-22T18:00:00Z",
  "triggers": { "edgeAtr": 1.5, "oiDropZ": 3, "moveZ": 2.5, "cooldownMin": { "oi_drop": 90 } },
  "sweep": { "resetZ": 2, "flatFundingLean": 0.015, "expireHours": 12, "peakLookbackHours": 4 },
  "wake": { "minSeverity": "medium", "quiet": "23:00-09:00", "minGapMin": 30 },
  "narratives": { "nearDays": 7, "crowdLean": 0.015, "crowdLsZ": 2 },
  "forced": { "window": "4h", "volumeTf": "1h", "oiBuildWindow": "1d", "eventHorizon": "7d", "crowdedAt": 0.25,
              "fundingCrowdLean": 0.015, "fundingExtremeLean": 0.045, "fundingResetFrac": 0.5, "oiBuildZ": 1,
              "oiBuildNearAtr": 3, "flushOiShare": 0.001, "flushOneSided": 0.8, "poolsPerSide": 2,
              "liqMeasuredMinCoverage": 0.25, "liqMeasuredMaxAge": "1h" }
}
```

**Account profiles** (`profiles` on the queue): built from the one account list, `radar/desk-accounts.json`, by
`src/desk/roster.ts`. Only accounts with `"status": "active"` are in it; a breached account is never shown to the reader.
The desk writes its live list (the file plus the Propr accounts its API lists) to the store as `desk:roster` at start
and after each hourly Propr read; the watch carries that while it is under 3 hours old, else the file's active accounts
alone. Each entry has the account's id, platform, label, status, size, stage, broker, target, floor, daily loss, risk
per trade (% and $), max open trades, min R:R and leverage, and the top-level `plan` names the account plan
(`docs/account-plan.md`: each account's role and payout cadence). `radar/profiles.json`, the hand-kept copy this
replaced, is gone (21 Dec 2026).

## Set up

One command, from a fresh clone:

```bash
git clone https://github.com/kygura/tradespace.git ~/tradespace-watch && ~/tradespace-watch/deploy/fly-watch.sh
```

It asks for two tokens (Enter keeps what Fly already has), stages them as Fly secrets and deploys one machine. Then it
smoke-tests: it waits for `/healthz` to turn 200 (the first market tick ran), then runs `--smoke` on the machine, which
fires the tradespace events routine once with a text marked as a test (and, with `RADAR_PUBLISH_GIT=1`, writes
`signals/<date>/<time>-SMOKE-smoke.json` on main). It exits nonzero if either fails. By
hand it's `fly deploy --ha=false` from the repo root: `fly.toml` sits there and names `deploy/watch.Dockerfile`.

- `RADAR_GITHUB_TOKEN`: a fine-grained GitHub token for `kygura/tradespace` only, *Contents: read and write*.
- `CLAUDE_ROUTINE_TOKEN`: the tradespace events routine's API token, the same name and value as on the Vercel project
  and in the repo secrets. It used to be `RADAR_ROUTINE_TOKEN` here; the watch still reads that name as a fallback.
  Generating a new token revokes the old one, so set the new one in all three places at once: claude.ai, the routine,
  its API trigger, **Generate token**; then this script (or `fly secrets set CLAUDE_ROUTINE_TOKEN=...`), Vercel's
  `CLAUDE_ROUTINE_TOKEN` plus a redeploy, and the repo secret `CLAUDE_ROUTINE_TOKEN`.

The fallback workflow uses the repo secret `CLAUDE_ROUTINE_TOKEN` and the workflow's own `GITHUB_TOKEN`; nothing to
set beyond that. Fly secrets `KV_REST_API_URL` and `KV_REST_API_TOKEN` (the desk's store: the signal queue, the
cooldowns, the thesis ledger) are needed for any wake. Locally: `bun run watch --dry` prints one tick and writes
nothing.

## One push per event

Every event that should reach the owner, and how. The rule: one list, and each event is announced once. Every event
becomes an item on the signal queue (`signals:queue`, `src/watch/queue.ts`). From there it reaches the phone one of two
ways:

- **The server rings** for what can't wait: `order_proposed` (until the order expires, 4h at most), `manual_order` (15m),
  `limit_breach`, `order_failed`, `guard_upkeep` and `server_loop` (1h). Its `push` loop (`src/push/`, docs/server.md,
  "Phone alerts") sends a short line to every phone with alerts on, within seconds. The words are written for a lock
  screen: never the item's own text, no size, price, balance or account.
- **The routine's summary** carries everything else. The watch's wake policy above wakes the tradespace events routine
  with the unreviewed batch, and its final summary is a phone push. It still reads and acks the items the server rang
  for. `GET /api/v1/signals` marks each with `rang` (when it went), and the routine doesn't announce those again. An
  item without `rang` (no phone has alerts on, or the send failed) it announces as before, so nothing is lost.

Writers outside the watch
(the Vercel scan, the agent API, the server scan's `--routine`) append with the queue's own compare-and-set
(`appendItems`); the watch's per-tick version check sees their write, so a high item wakes the routine on the next tick
(at most 5 minutes) once `RADAR_WAKE_MIN_GAP_MIN` has passed since the last wake, quiet hours included. The urgent
kinds (`thesis_break`, `order_proposed`, `order_failed`, `executor_halted`, `manual_order`, `limit_breach`; `URGENT_KINDS` in `src/watch/wake.ts`)
bypass that gap: they wake on the next tick once 10 minutes have passed since the last wake (`URGENT_FLOOR_MS`, a floor
against loops); once carried and left unacked they back off like any item. A wake that
did not go (no token, refused) leaves its items unreviewed and uncarried: the next tick wakes again by the same
policy.

| Event | Queue item (`kind`, severity) | Written by |
|---|---|---|
| Watch signal | its own kind, `medium` or `high` (breadth: `low`) | the watch (`src/watch/desk.ts`) |
| Thesis claim broke, invalidation triggered | `thesis_break`, high: thesis, claim, check and level, observed value | the watch's thesis pass (`src/thesis/recheck.ts`, `queueBreaks`), once per break |
| Order awaiting approval (executor or agent ladder) | `order_proposed`, high: coin, side, levels, expiry, approve on the Today page | the scan (`src/exec/format.ts`, `executionItems`) or the agent API (`src/core/propr.ts`) |
| Breakout order ticket to place by hand (no API) | `manual_order`, high: account, coin, side, price, qty, stop, targets, risk, ticket id | the desk loop (`src/desk/alerts.ts`, `queueSink`) |
| Breakout daily limit, floor or target reached | `limit_breach`, high | the desk loop |
| Executor order failed | `order_failed`, high | the scan |
| Executor halted, or due and not run (settings unreadable, an error) | `executor_halted`, high, one a UTC day per reason | the scan (`haltItem`) |
| Executor order sent | `order_placed`, medium | the scan |
| Scan idea at or above `ROUTINE_MIN_SCORE`, not a repeat | `idea`, high | the scan (`src/routine.ts`, `scanItems`) |
| Scan idea below the bar, not a repeat | `idea_below_bar`, low: never wakes alone, rides with the next wake (and is on the Today page) | the scan |
| Scan state not saved | `scan_unsaved`, medium | the scan (`src/scan-job.ts`, `src/cli.ts`) |
| Idea the owner asked about from the desk | none: the desk's button fires the routine at once (`/api/routine`) | the desk |
| Idle liveness wake | none: the watch's idle wake | the watch |

A dry run's "would send" is not an event: the run summary and the Today page carry it, and the idea's item carries the
executor's decision on it. The hand-off to Duet was removed on Dec 24 2026;
other routines read `GET /api/public/relay` (docs/routine.md, "The relay").

Expected routine runs: the watch's own signals keep their budget (13 to 16 wakes on the busiest filed day, the
simulated day in `test/signal-queue.test.ts`). The scan no longer fires the routine on its own (up to 8 runs a day
before), so its ideas join the watch's batches; desk events add a run only when no wake is due within the gap anyway:
thesis breaks (at most one per claim per 6 hours), approvals and failed orders, a few a week. Test coverage:
`test/signal-queue.test.ts` ("desk events: one channel to the owner"), `test/thesis.test.ts`, `test/scan-job.test.ts`,
`test/routine.test.ts`, `test/agent-approvals.test.ts`.

## The routine's prompt

The full prompt for **tradespace events** lives in [`prompts/routine.md`](../prompts/routine.md). The routine
reads that file on each run, so it is the one copy: edit there to change what the routine does. It covers the
watcher's wakes (its signals and the desk events) and the desk's Ask button; long references are in `prompts/routine/`; it has no schedule of its own. The brief's prompt sits beside it (`prompts/brief.md`).

## Code

`src/watch/assets.ts` (what it tracks), `narratives.ts` (confluence and `narrative_crowded`), `collect.ts` (fetches), `measure.ts` (snapshot), `clusters.ts` (estimated map), `sweep.ts` (state
machine), `trap.ts` (trap score), `spot-perp.ts` (spot-led vs perp-led flow), `forced.ts` and `forced-store.ts` (trapped-side map), `breadth.ts` (breadth sweep), `sectors.ts`, `sectors-run.ts` and `sector-store.ts` (sector rotation), `novelty.ts` and `novelty-cli.ts` (novelty job, `bun run watch novelty`), `triggers.ts` (events and dedupe), `config.ts` (settings), `run.ts` (`tick`, pure), `queue.ts` (signal queue), `desk.ts` (a tick's store side: cooldown, queue, wake, thesis pass), `publish.ts` (signal
files and settings reads), `wake.ts` (wake policy and routine trigger), `src/watch-cli.ts` (service), `replay.ts` and `replay-cli.ts` (`bun run watch replay`). Deploy: `deploy/fly-watch.sh`,
`fly.toml`, `deploy/watch.Dockerfile`. Fallback: `.github/workflows/watch.yml`. Tests:
`test/watch.test.ts`, `test/watch-replay.test.ts`, `test/signal-queue.test.ts`, `test/breadth.test.ts`, `test/sectors.test.ts`, `test/novelty.test.ts`, `test/assets.test.ts`, `test/narratives.test.ts`, `test/spot-perp.test.ts`.

## Wire shocks

`src/watch/wire.ts`, ported from propr-desk's `agent/src/rss.ts` and retuned for crypto. Every 5 minutes the watch
reads a few public RSS feeds (CNBC, MarketWatch, CoinDesk, two Google News searches; `RADAR_WIRE_FEEDS` overrides them,
`off` turns them off) and matches each title against a fixed list of shock words: hack, exploit, drained, depeg,
insolvency, bankruptcy, withdrawals halted, trading halt, circuit breaker, emergency meeting, default, sanctions,
invasion, missile strike, blockade, embargo, delisting, seized, outage, and quantum only together with encryption,
cryptography or bitcoin. Words that headline every day ("crash", "plunges", "tariffs") are left out. A new shock title
under 45 minutes old queues one high `wire_shock` desk item (its headlines in `detail`), at most one per 30 minutes;
the first read after a restart only learns what is already out. Each headline carries `pricedIn` by coin: BTC, plus
any watched coin the title names by symbol (up to 4), measured as on narrative tags from the headline's own time. Like a high `desk_wake`, it wakes the routine past the
10-minute floor instead of the hour gap, quiet hours included. No model reads the feeds.
