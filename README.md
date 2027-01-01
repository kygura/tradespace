# tradespace

A proactive radar for crypto perps. Every run it reads public market data, looks for the dislocations that make an asymmetric trade, and proposes every idea that qualifies, best first, each with an entry, a structural invalidation, a target and the R:R between them. The scanner itself never places orders and needs no keys. Around it are a journal, a trading desk and an execution engine that can send orders to prop accounts, each account in its own mode (dry until you switch it); they run on one server (`docs/server.md`) with a web page in front.

The scanner began as that half of [hypertrade](https://github.com/kygura/hypertrade): the same Hyperliquid calls, robust statistics (median, MAD sigma) and score shape (surprise × confluence).

## Trading switches

Three variables decide whether anything reaches a prop firm. On the Ample server they live in `ample.toml`
(`[services.desk.env]`), which every deploy builds the env from, so a deploy never changes them.

| Variable | Values | What it does |
|---|---|---|
| `TRADING_ENABLED` | `true` / `false` (unset = `false`) | The one live switch for every path: the desk, the agent API and MCP, the engine's entries from every caller, the session-end sweep. `true`: orders, cancels and closes may go to Propr (with `PROPR_API_KEY`; every active account it lists is traded by its own id), each only as far as its mode allows: dry sends no order and no close, and only withdraws resting entries this system placed (switching an account to dry withdraws them all); approve lets the system withdraw orders; auto sends all three. `false`: everything is a dry run, setups go to the setups log only, nothing is sent and resting orders are never touched. Replaces `PROPR_LIVE` and `DESK_DRY`, which are no longer read. |
| `PROPR_GUARD` | `dry` (default) / `live` / `off` | The account guard (`src/guard/propr-guard.ts`): checks each Propr account against his limits every minute. `dry` records what it would close, `live` closes trades that break them (reduce-only) and makes the engine apply the same limits before it opens one, `off` stops it. Independent of `TRADING_ENABLED`. |
| `PROPR_KILL` | `true` / unset | Emergency stop (the desk's pause sets it too): refuses every new entry, dry runs included. With `TRADING_ENABLED=true` cancels and closes still go out on an account in auto mode, so a halt never traps a position. |

## What it looks for

| Signal | Reading | Threshold (`src/config.ts`) |
|---|---|---|
| Price deviation | 24h and 4h return as a robust z against the coin's own 45 days; distance from the 72h median as a z against the same distance over those days | \|z\| ≥ 2 on a return, ≥ 2.5 on the range |
| OI collapse | Open interest in coins (so price alone can't move it) over 4h and 24h, as a z against the coin's own changes over 7 days | z ≤ −2 |
| Funding extreme | Hyperliquid hourly funding as a z against 7 days, either way | \|z\| ≥ 2.5 |
| Funding divergence | Spread of funding across Hyperliquid, Binance, Bybit and OKX, in sigmas of the coin's own funding | ≥ 2.5 |
| Squeeze loading | One side adds (OI z ≥ 2 over 24h) and pays unusual funding (z ≥ 2.5) while price does not go its way | same for longs and shorts |
| Liquidation flush | OKX's public liquidation feed, one-sided | ≥ 0.1% of the coin's Hyperliquid OI, ≥ 80% one side |
| Climax | The coin's largest hour in 30 days, up or down, on top-1% volume with OI not leaving | see `src/flow-events.ts` |
| Liquidity sweep | The last closed 4h or 1d bar (built from the 1h history) wicked through an obvious level and closed back inside: 20-bar 4h range, previous day and week high/low, the extremes of the daily history (up to 12 weeks), equal highs/lows (≥ 2 zigzag pivots within max(0.1 ATR(1d), 15 bp) in 30 days, no close beyond since) and the nearest round numbers. Levels within 0.1 ATR(1d) merge into the stronger one. z is the depth in ATR, counted as flow. The text adds OKX liquidations on the swept side inside that bar | depth ≥ 0.25 ATR, ≥ 25% of the bar's range beyond the level, bar closed against the sweep |

## Timeframes

Ideas are read by chart, each on its own: 1h, 4h, daily and weekly to start. `radar/timeframes.json` is the settings file: which charts are on, which setups each looks for, how far back it measures, how long its ideas run, when its reader runs and who owns the exit. The scan reads it from the default branch, so switching a chart off, changing it or adding one is a commit and no code. A broken entry is left out and named in the scan's log.

- **Closed bars only.** 4h, daily and weekly ideas come from that chart's closed bars and its own ATR (`src/charts/read.ts`), so an hour's spike changes nothing on them. Funding, OI, liquidations and long/short belong to 1h: they reach back about a week.
- **Ranked within the chart.** A coin keeps its best idea on each chart. The list shows every chart's best first, slowest chart first, then every chart's second. An idea is a repeat for 12h or one bar of its chart, whichever is longer.
- **Exits.** On daily and weekly the target is only the first level on the way; the exit is the owner's.
- **Readers.** The routine starts one agent per chart that is due (docs/routine.md, "Timeframes").

## Setups

Signals become ideas only through a setup with a structural stop:

- **fade_extension** (1h; weekly on its own range): an extreme move that the crowd chased (funding hot or OI built into it) or that is already rejecting. Stop beyond the 24h extreme + 0.5 ATR, target the 72h midpoint.
- **flush_reversion**: price down and OI collapsing against the coin's own history. Long, stop under the flush low, target half the day's range back. It pays only if the forced selling is spent, which the trade tests.
- **squeeze_exhaustion**: price up and OI collapsing, shorts squeezed out. Short, stop over the high, target half the range back.
- **short_squeeze_loading / long_squeeze_loading**: one side keeps adding and paying funding while price holds. Trade toward the other edge of the 72h range, stop beyond the opposite edge.
- **sweep_reclaim** (4h, daily): a liquidity sweep. Long after a low sweep, short after a high one; stop beyond the wick + 0.25 ATR, target the midpoint of the chart's range if that clears 2:1, else its far edge. Not in the Propr executor's setup list.

Stops are never tighter than 0.75 ATR on 1h and one ATR of the chart on the slower ones, so a tight stop can't inflate R:R. There is no hard R:R line: an idea's rank is its score weighed by its R:R, at full weight from 2:1 and shrinking smoothly below it (a 1.8 to 1 still ranks, a little lower); only an idea with no reward after its stop goes to the watchlist for its R:R.

**Volatility**: every idea says how its stop compares with a normal day's range for that coin, and what size follows. The same daily read (ATR 14, realized volatility over 7d, 14d and 30d, DVOL, each ranked on the coin's own past year) is in the desk snapshot, the relay, the desk agent's context and Today (`docs/volatility.md`). It informs only.

**Score** = largest |z| among the coin's signals × confluence (1 + 0.25 per extra independent class among price, positioning and flow, capped at 1.5, as in hypertrade's `intel/diff.ts`). It measures how unusual the reading is, not how good the trade is. R:R is not in it: stop and target both come off the stretch, so the quoted R:R grows with the same move that makes the z, and in the replay the ideas quoted at the highest R:R reached their target least often. R:R is still shown, and it weighs the rank without a hard line: rank = score × min(1, (R:R / 2)²). Best idea per coin on each chart (the highest rank); every one is reported, with no limit on how many. An idea already sent in the last 12h (one bar of its chart, if longer) at a similar entry is marked `repeat` and not pushed again.

### Replay

`bun run replay` walks about 200 days of Hyperliquid 1h candles forward and reports what the scanner's own ideas did next. At each scan hour (9, 13, 17, 21 UTC) every coin is cut to what the scan would have seen (bars closed before that hour plus the hour's open as the mark), run through the same `computeFeatures`, `detectSignals`, `buildIdeas` and the scan's own ranking and 12h repeat rule, and each fresh idea is graded on 1h bars: first touch of stop or target (the stop when one bar holds both), else the close at the end of its hold (72h on 1h, `hold_bars` on the others), net of a 0.15% round-trip fee. Per chart, setup and side it prints n, UTC-day clusters, hit rate, the breakeven hit rate at the mean quoted R:R, and the mean net R with a 95% interval that resamples whole days. Under 30 day clusters a row is marked insufficient. It prints numbers, not a verdict.

```bash
bun run replay                 # default list: the core coins plus nine liquid perps
bun run replay --coins BTC,ETH --days 120 --fee 0.15 --horizon 72
bun run replay --write         # also rewrite src/replay-summary.json
```

`src/replay-summary.json` is the last committed run. Every idea in the table and in the push carries one line from it (`replay: n=…, hit …% vs …% breakeven, net …R […, …], … day clusters, price-only, window`), `replay: no evidence` for a setup the replay cannot fire, or `replay: not run` if the file is empty. Regenerate it after changing a setup, a threshold or the score.

Limits, also printed with every run: it is price-only (funding flat, no OI, no liquidations), so only `fade_extension` (through "already off the extreme") and `sweep_reclaim` fire and the other setups have no evidence; no regime weighting; a fixed coin list instead of the day's emerging picks; one window; 72h outcomes overlap, so day clusters are not fully independent; entry at the hour's open with no slippage or funding.

## Universe

BTC, ETH, HYPE, SOL, LIT, ZEC, XPL, plus five slots for the day's emerging perps: Hyperliquid markets with ≥ $25M of 24h volume, ranked by the size of their 24h move or their funding. `--coins` overrides it.

## Data sources

All public, read-only:

- **Hyperliquid** (the backbone): marks, OI, funding, 45 days of 1h candles, 7 days of funding history.
- **Binance, Bybit, OKX**: funding for the cross-venue spread; OI history from the first that answers (Binance, then Bybit, then OKX Rubik); OKX's liquidation feed.

A venue that fails (Binance and Bybit refuse US IPs, for one) is listed in the report and the scan carries on. With no CEX OI history at all, OI change falls back to Hyperliquid's OI diffed against the previous run (`state/state.json`).

## Run it

```bash
bun install
bun run scan         # table + ideas; writes out/latest.json and a timestamped copy
bun run scan --json  # the report as JSON
bun run scan --coins BTC,ETH,HYPE
bun test
```

`src/scan.ts` has no filesystem access, so the same code runs in a browser or a serverless function (`bun run build:browser`).

## Claude routine on events

The server rings the owner's phone for what can't wait (`docs/radar-watch.md`, "One push per event"). Everything else reaches the owner through the "tradespace events" routine, whose final summary is a phone push. `--routine` writes what the run has to say to the signal queue in the desk's store (`signals:queue`): a fresh idea at or above `ROUTINE_MIN_SCORE` (default 4) as a high item, one below it as a low item, and the Propr executor's orders, approvals and halts. The rules are fixed code (`src/routine.ts`, `scanItems`); the radar watch below wakes the routine with the queue, and the routine does the reading and writing. The desk's Vercel function runs the same scan on a Vercel schedule (`GET /api/cron/scan`) and has an Ask Claude button on each idea (`CLAUDE_ROUTINE_URL` and `CLAUDE_ROUTINE_TOKEN`; the token stays on the server). Setup, the event map and the routine's prompt: `docs/routine.md` and `docs/radar-watch.md`, "One push per event".

## Radar watch (every 5 minutes)

The radar watch is an always-on loop (the `watch` loop of `bun run server` on Ample; `bun run watch` runs it alone) that measures each coin every 5 minutes by fixed code (price and volatility, the scan's regime, funding per venue, OI change, long/short, taker flow, liquidations, nearest liquidation clusters, distance to zones, an a/b/c sweep machine per zone). Fired signals go to one capped queue in the desk's store (the store's key `signals:queue`, at most one write per tick), and the "tradespace events" routine is woken with the whole unreviewed batch: on a new high signal (at most once per `RADAR_WAKE_MIN_GAP_MIN`), when a signal has waited `RADAR_DRAIN_MAX_AGE_MIN`, or after `RADAR_IDLE_WAKE_H` without a wake; a batch never acked backs off (60, 120, 240 min, then only the idle wake), and in quiet hours only a high signal wakes. The routine acks what it reviewed. Thresholds, zones and account profiles are files in `radar/`, changed by commit without a deploy. `.github/workflows/watch.yml` runs the same tick when Fly is down. It never trades and never reads `PROPR_*`. Setup (one command), file formats and the routine prompt: `docs/radar-watch.md`.

| Variable (Fly) | What it sets |
|---|---|
| `RADAR_WAKE_SEVERITY` | the lowest severity queued and so reviewed (default `medium`); `high` signals wake as soon as the gap allows |
| `RADAR_WAKE_MIN_GAP_MIN` | minutes between two wakes (default 60) |
| `RADAR_DRAIN_MAX_AGE_MIN` | longest a queued signal waits before it wakes the routine on its own (default 60), doubled for each wake that already carried it unacked |
| `RADAR_IDLE_WAKE_H` | hours without a wake after which one is sent anyway, if anything is unreviewed or a thesis is open (default 6) |
| `RADAR_QUIET` | the owner's night (default `23:00-09:00`, `RADAR_TZ` Atlantic/Canary): only a new high signal wakes the routine (flagged `quiet`); everything else waits for the first tick after |
| `RADAR_PUBLISH_GIT` | `1` also commits each signal as a file to `signals/` on main, as before the queue (off by default: each is a commit) |

## Alerts every 4–8 hours

Five ways, cheapest first:

1. **The Claude routine** that already runs at 9:13, 13:13, 17:13 and 21:13 (Canary time) can run this scan and post what it finds.
2. **Your own machine**: cron `13 */6 * * * cd perp-radar && bun run scan --routine` (with the desk's store set).
3. **The server** (on): the `scan` loop of `bun run server` on Ample (`docs/server.md`), eight times a day: every 2 hours overnight (01:05, 03:05, 05:05, 07:05 UTC) and every 4 hours by day (09:05, 13:05, 17:05, 21:05 UTC), the same run as `--publish --routine`; the scan places no order. A slot missed by a restart is run when the server is back.
4. **GitHub Actions** (by hand only): `.github/workflows/scan.yml` has no schedule; start it with Run workflow. The run's table is in its summary and its JSON in its artifact. It keeps its own repeat state, so a hand run can repeat an alert the server already sent.
5. **A server (optional)**: `src/scheduler.ts` in a small container, same eight UTC slots. See the next section.

Schedule the scan in one place only. Each of these keeps its own repeat state (the desk's store, the Actions cache, the server's `state/` folder), so two schedules on the same slots queue every idea twice, and with the executor live could place the same idea twice.

## Scan on the Hetzner box (Coolify), optional

The server's `scan` loop runs the scan today. Deploy this only in its place, and take `scan` out of `SERVER_LOOPS` in the same change. Its results reach the desk only through a store both can open.

`bun run scheduler` stays up and runs `bun run src/cli.ts --publish --routine` at the same eight UTC slots as the server (01:05, 03:05, 05:05, 07:05, 09:05, 13:05, 17:05, 21:05), the same run as the Actions workflow: state in `state/`, the Today feed and the signal queue to the store the box is given. Runs never overlap and are stopped after 5 minutes. It uses next to nothing between runs, so it fits on a small box next to other services.

In Coolify:

1. **New resource → Private repository (GitHub App)**, repo `kygura/perp-radar`, branch `main`, build pack **Dockerfile**, Dockerfile location `/deploy/scan.Dockerfile`, base directory `/`.
2. No domain and no port: it serves nothing. Turn Coolify's HTTP health check off; the image has its own (the scheduler's heartbeat in `state/scheduler.json`).
3. **Persistent storage**: a volume mounted at `/app/state`, so cooldowns and seen ideas survive redeploys.
4. **Environment variables**: copy them from the repo's Actions secrets and variables. `KV_REST_API_URL` and `KV_REST_API_TOKEN` (a shared remote store for the Today feed and the signal queue; the server itself uses `KV_SQLITE`), `CYCLE` and `BGEOMETRICS_TOKEN` (both optional, see Cycle overlay below), `ROUTINE_MIN_SCORE` (optional, see docs/routine.md), and `PROPR_API_KEY`.
5. For the first deploy add `SCAN_ON_START=1` to see a run at once in the logs (`scan: exit 0`), then remove it.

Optional: `SCAN_TIMES` (UTC, comma-separated, default `01:05,03:05,05:05,07:05,09:05,13:05,17:05,21:05`), `SCAN_ARGS` (default `--publish --routine`), `SCAN_TIMEOUT_SECONDS` (300), `SCAN_KEEP_REPORTS` (timestamped files kept in `out/`, 56).

## Regime

Every run also reads the higher-timeframe regime (`src/regime.ts`), so ideas are judged by where the market sits, not only by what moved today.

- **Structure, per core coin**, from about 14 months of Hyperliquid daily candles: zigzag swing pivots (threshold from the coin's own volatility, 12–30%), the current range (grown back from the two latest pivots while each older one lands inside the band or within 20% of its height, never taller than 2.2×), where the close sits in it (lower 40% "low", upper 40% "high", 3% beyond a bound "below"/"above"), and the open leg against the median leg size and duration.
- **Label**: `stress` (a run to a fresh 365-day extreme beyond the range, either way, at the coin's own extreme speed), `rebuilding` (the base after it), `range`, `trend_up`, `trend_down`, or `unclear`. Every size is in the coin's own swing threshold and in log terms, so a chart and its mirror get the mirrored label. The market label reads BTC and ETH and takes the tighter limits of the two.
- **Change risk** (0–100, with a lean): range age, closeness to a bound, days spent testing it, lower lows or higher highs inside the range, how mature the leg into the bound is, volatility compression, and the Vector regime of the cycle overlay when it is available.
- **Cycle overlay**: the Vector state, Wall-of-Cost phase and HTF phase, computed in `src/cycle/` (a port of the hl-cycles model, with no runtime dependency). It reads three public sources: CoinMetrics community API (BTC daily price and realized cap), bitcoin-data.com (STH realized price, True Market Mean, STH-SOPR and ETF flow, four calls; the keyless quota is 15 a day, and `BGEOMETRICS_TOKEN` is sent as `?token=` when set) and DefiLlama (total stablecoin supply). The result is fetched once per UTC day and kept in the scan state (`state/state.json`, or the store key `scan:state`) and in the journal's regime record, so the page does not spend the quota. `CYCLE=off` skips it. A failure keeps the last overlay and records the error under `venues.cycle`. The Compass score is not computed.

What it changes (`LIMITS` in `src/regime.ts`), the same for longs and shorts:

| Regime | Risk | Leverage cap |
|---|---|---|
| Range, near an edge | ×0.75 | 3x |
| Range, near an edge that is giving way | ×0.56 | 3x |
| Range, middle | ×0.9 | 2x |
| Uptrend or downtrend | ×0.56 | 3x |
| Uptrend or downtrend, stretched | ×0.37 | 2x |
| Stress | ×0.37 | 2x |
| Rebuilding | ×0.56 | 2x |
| Unclear | ×0.75 | 2x |

It never touches an idea's side, score or rank. Each limit is the tighter of what longs and shorts had before 23 Dec 2026, and it can only make a trade smaller.

The report, the queued ideas and the Trading Desk feed (`report.regime`) carry the read; each idea gets a `regime` note.

## Execution engine (dry unless an account is set otherwise)

One engine (`src/engine/run.ts`) sizes and sends every entry. The desk (its decider, the routine's takes, the rules-only
setups, the setups inbox, a chase's re-price) and the agent API (`propr_place_ladder`, REST and MCP) each make one
intent and hand it over; nothing else sizes or sends an entry (`test/gateway.test.ts` checks that in the source). It
runs on every active account unless the idea names accounts, reading each account's own figures, firm rules and risk
profile, and acts per account as that account's stored mode says: **dry** (the default for an account with no stored
mode) sizes and checks and sends nothing, **approve** queues the sized order for the owner (Today, Orders to approve),
**auto** sends it. Only the owner sets a mode (`src/engine/modes.ts`, kv `desk:modes`) or approves a trade. No count or
time limits apply by default, only total-risk limits: a stop is always required, limit entries are preferred and market
entries are allowed. A requested risk (`total_risk_usd` or `risk_pct`) is a cap **per account**: a smaller account
gets a smaller size, never more. If Propr accepts an entry but refuses its stop, the engine undoes that entry (cancels
the order, or closes exactly the filled quantity). Unfilled limit entries rest until cancelled (`propr_cancel`); nothing
ages them out.

The scan (`bun run scan`, the scheduled scan, the GitHub workflow) reports ideas only and places no order. Runs stored
before that carry an `execution` block, which the Today page still reads.

**Trade mode** (per account, one store: `src/engine/modes.ts`, kv `desk:modes`; any account not listed is **dry**):
set on Today → Account modes, by the owner's signed-in session only (`APP_PASSWORD` set). An account on **approve**
asks first: each sized order is saved as a pending proposal. Approving one evaluates its intent again on that account
read fresh and against every other active account (the hedge and same-coin rules), and sends only if it still passes; an
account whose read fails is named as not checked. Proposals queued by the scan's executor or the agent's old ladder
before the engine took over are never sent: approving one answers "resubmit".

Your own Hyperliquid account can be traded too, with an API wallet's key: see
[Hyperliquid](docs/server.md#hyperliquid).

Add or replace the key on the site's **Exchange keys** page (under Accounts): paste it, see which provider it is from and
what it reaches, then save. A `PROPR_API_KEY` set on the host wins over a saved one. The key is read from the environment, sent only in the `X-API-Key` header to `api.propr.xyz` or
`api.beta.propr.xyz`, and scrubbed from every message. What the engine did goes to the engine log (`engine:log`) and
the signal queue.

### Going live

1. Propr app → Settings → generate the API key. Set it as `PROPR_API_KEY` on the server (the desk's `ample.toml`
   environment, or the repo's secrets for a hand-run workflow).
2. Leave `TRADING_ENABLED` unset for a while: every account is dry and the answers show the exact orders each would send.
3. Set `TRADING_ENABLED` to `true`, then set an account to approve (or auto) on the desk. Turn it off again by setting it
   to `false`, or stop entries with `PROPR_KILL` set to `true`.

## Trading Desk web app (Today, journal and pre-trade gate, accounts)

The desk is a password-protected API (`src/journal/app.ts`, `/api/*`) and a React app in `web/` (Vite, React 19,
Tailwind 4, lightweight-charts and Recharts), ported from hypertrade's UI: its tokens, themes and components, plus a
`Desk` theme that keeps the old page's warm look and follows the system's light or dark setting. The API runs in the
one backend process on Ample (`bun run server`, below) with everything kept in a SQLite file on its volume
(`KV_SQLITE`); Vercel serves the page that `bun run build:web` builds into `vercel-static/` and forwards `/api/*` to
Ample (`vercel.json`). Sign-in is one password (`POST /api/login`, a 30-day session cookie); scripts can still send
Basic auth.

Locally, in two terminals:

```bash
bun run journal
```

```bash
bun run dev:web
```

The first serves the API on http://127.0.0.1:8787 from JSON files in `data/`; the second serves the app on
http://localhost:5173 and proxies `/api` to it. `bun run build:web` typechecks and builds; `bun test` runs the backend
tests and the app's pure helpers (`web/src/lib/*.test.ts`).

Market data comes straight from Hyperliquid's public info API in the browser (`web/src/lib/hl.ts`: markets, mids,
candles, funding), with no key and no call to any other project of ours; the newest candle streams over Hyperliquid's
websocket, which closes while the tab is hidden. With Propr unset, the scan feed empty and screenshot reading off, every
screen still loads. What the desk covers:

- **Journal:** the closed trades in R: six figures, the curve, a calendar, what each coin, setup, time frame and weekday
  made, more figures (expectancy, deepest drop, longest losing streak, how many trades landed in each range of R) and the
  weekly review. Worked out in the browser (`web/src/lib/perf.ts`); setup and time frame come from the trade record.
- **Today:** the regime, a markets table for his coins (price, 24 h change, funding, open interest, volume; any
  Hyperliquid coin can be added and is kept in the browser), the selected coin's price chart with a funding strip, the
  last 24 hours of scan ideas (by chart, one per coin, side and setup on each, newest kept) with the ladder the executor would build for
  each and whether it would take it, drawn on the chart when selected, and the auto-trader settings. "Gate it" puts an idea in
  the journal's form and runs the gate. It reads only what the scan stored (see Trading Desk feed below): one store read
  when the tab opens or on Refresh, nothing in the background.
- **Journal:** the gate, open and planned trades as cards with their price chart and entry, stop and target lines,
  closed trades and the gate log, as below.
- **Accounts:** where each account stands (evaluation, passed with funding pending, funded), the $10K to $100K plan on
  both firms with the current stage and the payouts the next rung needs, the budget route and cheaper ways to buy, plus payouts and the limits. Each account's size, plan, split, stage and the firm's own rules (profit target,
  max-loss floor, daily loss limit) are edited on its card; empty rule fields use the plan's usual figures.

- **Gate:** every trade gets GO or BLOCK before it can be logged, with the size, units and leverage for both accounts.
  A blocked trade can only be recorded as an attempt; one already on the exchange can be logged with "I already entered
  it" (two taps) and is marked as against the gate. Limits sit on Accounts: tighter values apply at once, looser ones
  24 hours later. Defaults: R:R ≥ 2 (1.95 passes), 0.5% risk on Breakout and 0.75% on Propr for BTC/ETH/SOL (0.7× other
  majors, 0.5× alts, halved below −4%), open risk ≤ 1% per account, one alt at a time, day stop −1.5% or 2 losses, week
  stop −3%, 30 minutes after a loss, each firm's daily limit, floor, leverage and size caps, the regime's risk and
  Propr leverage caps, and no position offsetting one on the other firm.
- **Propr:** with `PROPR_API_KEY` set, opening or refreshing the page reads the account when the last read is over a
  minute old (balance, equity, positions, their stops and targets, fills) and mirrors positions into the journal: new
  ones are added and gated, rows he logged first are linked, closed ones are closed from their fills. "Sync Propr" reads
  it at once. It uses only Propr's read endpoints; the journal never places, changes or cancels an order. Room to the
  daily limit and the floor comes from Propr's own equity. There is no background poller: a position opened and closed
  while the page is shut is picked up from its fills on the next load.
- **Breakout:** typed by hand (one line or the fields), or from a screenshot: drop, paste or pick it, Claude reads the
  position into the fields (over the API, or the routine in a few minutes), he checks them, and the gate runs as for a typed trade. Screenshots
  over 2000 px are scaled down in the browser (the function takes up to 4 MB).
- **Regime:** the scanner's own read (Hyperliquid daily candles plus the cycle overlay), read hourly on page load and kept with
  the journal. It can only lower risk and cap Propr leverage.

### Calm desk

An order is only ever a written plan (`docs/calm-desk-spec.md`): coin, side, a ladder of entries, stop and target.
`POST /api/plans/check` runs the calm checks (a stop, the stop's loss at most `planRiskPct` of the account, default 1%,
the day's possible loss inside the own day stop and the firm's daily limit, no cooldown) and then the gate;
`POST /api/plans` saves every plan, placed or not, and a placed one becomes a `planned` (or `open`) journal trade with
its ladder. The old trade form goes through the same checks, and "I already entered it" still needs a stop. A trade that
closes at a loss, by hand or from a Propr sync, locks that coin for `coinCooldownHours` (default 4); a second stop-out
in one UTC day locks every new entry until the next daily reset (00:30 UTC). The locks live in KV (`journal:cooldown`),
so a reload or a cold instance keeps them, and there is no override. Code: `src/journal/plan.ts`,
`src/journal/plan-math.ts`, `src/journal/cooldown.ts`.

### Who Claude is

Every note, review, plan research, regime thesis, goal and Simulate answer, screenshot reading and journal edit goes to
the Anthropic API when `ANTHROPIC_API_KEY` is set. With no key, or when the API refuses because the account has no credits
left, the Claude routine does it instead: the server writes the question down and starts the routine once, the routine reads it, answers over `/api/v1/asks/:id` with `AGENT_KEY`, and the page shows running, then the answer, or
that it failed or was never answered (`src/ask`, docs/routine.md "Questions from the desk"). Any
other API error stays an error. That is the default; Agents, "How Claude
answers", can also keep it to the routine only or the API only. It is stored on the server (`ai:choice`, `/api/ai-settings`)
and holds from the next request, with no redeploy.

### Research

Research informs a plan; it never places one (`docs/research-spec.md`). He writes a thesis per coin (bias, text,
invalidation, review-by; `PUT`/`DELETE /api/theses/:coin`), and the plan check adds a `thesis` line (with, against,
neutral, none, or stale past its review-by date): advice, never a block. A **desk note** (daily, on its schedule
only: there is no button, since an on-demand market read invites the impulse the desk slows down) has Claude
read the regime, Hyperliquid funding / OI / 24 h move, the scan's latest
ideas, open trades and theses, search the web (up to 8 searches) and write a calm note per coin with its sources. A
**weekly review** (Mondays, and from its button) computes the week's numbers in code (`src/research/numbers.ts`,
including `by_research`: closed trades grouped by their plan's research stance) and has Claude write findings with
evidence from those numbers and the trades only. Both are saved to KV (`research:note(s)`, `research:review(s)`), one
at a time (409 while one runs); the review button waits 30 minutes between runs (429). Without `ANTHROPIC_API_KEY` and without the routine (`CLAUDE_ROUTINE_TOKEN` and `AGENT_KEY`)
research is off (503).

**Plan research** (`src/research/plan.ts`). After a plan is saved, the desk calls `POST /api/plans/:id/research`:
Claude researches that one coin and side (web search, up to 5; the regime, the coin's funding / OI / 24 h move, his
thesis, the plan's ladder, stop, target and note) and answers with a summary, what changed since the thesis, up to 4
things that would prove the plan wrong beyond the stop, positioning, a stance (`supports`, `challenges`, `mixed`,
relative to his own reasons) and sources (only URLs the search returned). Stored on the plan (`research`,
`research_status` none / running / done / failed, `research_error`). Once per plan: 409 while running or done, 200 with the research from the API, 202 when
the routine started, 404 for an unknown plan, 503 when Claude is off, 502 when it couldn't start (status `failed`; one retry, two
attempts in all, a start that was refused not counted). One not done in 6 minutes (20 for the routine) counts as failed. Advice only: never a block, never changes the checks.

- The server asks for the note daily after its 09:05 UTC scan and for the review on Mondays (`src/ask/schedule.ts`; `AI_SCHEDULE=off` stops both).
- `bun run research note` / `bun run research review` writes one from the command line, over the API only.
- With the API: rough cost at Opus 5.5 prices ($4 / $20 per million tokens in / out, plus $10 per 1,000 searches): a note is about
  $0.30–0.60, a review about $0.05–0.25, a plan's research about $0.15–0.40.
- **Daily LLM caps** (`src/llm-guard.ts`), shared by every Claude call (research, plan research, intel, Simulate chat,
  the screenshot read, the agent edit pass): `LLM_DAILY_CALLS` (default 40) and `LLM_DAILY_USD` (default 5). One KV
  `INCR` per call on a per-UTC-day key; the estimated cost of each answer is added to a second counter, and the next
  call is refused once it passes the cap. They fail closed: over a cap, or with the KV unreachable, the call is not made
  and the caller shows "daily LLM cap reached" (HTTP 429 on the journal routes). Output that is not the JSON asked for is
  retried once (a counted call), then fails.

Code: `src/research/`, `src/journal/thesis.ts`.

### Thesis ledger

One living thesis per asset or theme (`docs/THESIS.md`, the same contract as hypertrade's): append-only revisions by
the research routine (`agent`), the desk (`operator`) or code (`system`), claims that each carry a machine check, and
evidence (web sources, tape flips, watch signals and narrative tags). The Fly watch rechecks every open thesis each
tick against its own tape, invalidates a thesis when a "wrong if" claim triggers and pushes each break once. The
per-coin theses above now live in it: they migrate on first read (`bun run thesis migrate` by hand) and the plan line,
desk note, plan research and weekly review read the ledger. Desk routes `/api/thesis*` (session), agent routes
`/api/v1/thesis*` and MCP tools `thesis_list`, `thesis_read`, `thesis_revise` (keys with `journal:read` /
`journal:write`); closing is the desk's only. Code: `src/thesis/`.

### Regime thesis (intel)

A living regime thesis (`docs/intel-spec.md`): one document about where the market sits, rewritten when new
intelligence arrives, with a changelog of how each piece of intel moved it. Glassnode's weekly report is the
reference; every other open source counts beside it (on-chain research, ETF and fund flows, stablecoin supply,
options and funding, macro, desks and analysts, news, and his Weekly Tape when shared). The collectors pull the
metrics those reports quote (cost basis, SOPR, NUPL, MVRV, ETF and exchange flows, funding, OI, liquidations, skew,
book depth, yields, the calendar), so the model checks report figures against live data. Each source gets a read
(lean −2..+2 with its claim) and a weight from the catalog; the field's consensus is computed in code. Read only on the
**Regime** screen (`GET /api/intel`), and the desk note reads it too.

- `bun run macro [--json|--gate]` prints the keyless macro block (`src/macro.ts`: FRED rates, curve, net liquidity, dollar, HY/VIX/MOVE, Treasury DTS, Polymarket FOMC odds, DefiLlama stablecoins, ECB/BoJ/M2, last CPI/NFP, risk-off tells, and the macro gate of `docs/five-year-plan.md` section 4, which `--gate` prints condition by condition; a dead source is a `macro gaps` entry). The routine and the brief read it at `GET /api/v1/macro` (30-minute in-process cache) instead of searching the web for those numbers.
- `GET /api/public/briefing` (no key, no session) is the macro and news briefing the hourly trading brief reads first (`src/news/briefing.ts`): headlines from the last 24 h (`?hours=1..48`) off the RSS feeds of the Fed, BLS, Treasury, CNBC, MarketWatch, Yahoo Finance, Investing.com, FT, WSJ, investingLive, Reuters and Bloomberg (via Google News), CoinDesk, The Block, Cointelegraph and Decrypt, each tagged with its group and `shock`; the macro block above; and the release calendar from 24 h back to 7 days on. `?format=text` returns one item a line. Every part is public data; nothing is read from the store. A dead feed is listed under `feeds` with `ok: false`. `NEWS_FEEDS` (`id|group|https-url`, group one of policy, markets, crypto; comma separated) replaces the catalog, `off` turns headlines off. Headlines are cached in-process for 5 minutes and the response at the edge for 5 minutes.
- `GET /api/public/relay` (no key, no session) is the one read for other routines: the execution routine's last run summaries and the desk's live setups, each with an id and when it was saved, only newer ones with `?after=<id>`, and with `?market=1` the data of the public snapshot, tape and briefing routes plus a `missing` list. Setups and levels only: the server leaves out accounts, sizes, balances, ids and keys (`src/relay/`; shape in docs/routine.md "The relay").
- Goals (`src/goals`): any goal as a live tree on three horizons (long, mid, short) of objectives, milestones, theses and actions. It holds no orders or price levels (a revision with one is refused, and old ones are kept as dated history): a trade is a setup in the inbox. A goal that is a plan has steps the desk carries out on the paper account for weeks, with every level read live (`docs/plans.md`), and shows on **Research, Plans** with everything else that follows from the HTF and LTF views (`docs/setups.md`). Each node has a review cycle, machine checks (tape kinds from the thesis ledger, plus `gate_open`, `gate_condition`, `gate_phase`) and the options still open. The **Goals** page shows the tree and a chat with each goal: Claude answers and revises the tree itself (`POST /api/goals/:id/chat`); every change is a logged revision. The Fly watch rechecks tape checks every 15 minutes; the daily goals job (the server's `goals` loop, 12:10 UTC) stores the weekly macro gate read (a `gate_change` desk event on a flip, `GATE_EVERY_WEEKS=2` for every two weeks), rechecks gate checks and queues due reviews. A check flipping queues a `goal_check` desk event; nodes due queue one `goal_review` a day, which the routine reviews. The five-year plan is the first goal, seeded once (id `five-year`). `bun run goals [show <id>|pass]` lists goals, prints one, or runs the gate pass against the local store.
- `bun run intel update [--if-new]` rewrites it over the API; `show`, `collect` and `seed` are the other commands.
- The server has it rewritten daily after its 21:05 UTC scan. Optional on the server: `NOTION_TOKEN`, `INTEL_NOTION_PAGE_ID`
  and `INTEL_FEEDS`.

Code: `src/intel/` (`core/` is shared with Hypertrade).

### Deploy on Vercel (static page, free plan)

1. Vercel → Add New → Project → import `kygura/tradespace`. Leave the framework as Other; `vercel.json` sets the build
   (`bun run build:web`), the SPA route and the `/api/*` forward to the Ample server
   (`https://pedqpq3xjnzx.ample.run`). No storage, no cron and no secrets are needed on Vercel.
2. On the Ample service, `APP_ORIGINS` lists the Vercel site's origin, so sign-in and writes from the page are accepted
   there (ample.toml).

## One backend (`bun run server`)

`bun run server` is the whole backend in one Bun process, meant for one Ample app: the journal app, the agent API and MCP,
the desk's owner commands (`/api/desk/fill`, `skip`, `close`, `balance`, `status`, behind the journal password) and
`/healthz`, plus the watch, the scan slots, the session-end sweep, the goals job and the desk loop as supervised loops,
each switched on by `SERVER_LOOPS`. State lives on the Ample volume: the store is one SQLite file (`KV_SQLITE`), beside the
desk's ledger and the watch's files; Fly is scaled to 0 and Vercel runs no cron. Runbook: `docs/server.md`.

## Desk loop (manual tickets, Propr read from its API)

`bun run desk` is an always-on loop for the owner's evaluation accounts: every active Propr account from Propr's API,
plus the hand-listed accounts with no API (`radar/desk-accounts.json` `accounts`, `active` or `breached`; empty today).
`GET /api/public/accounts` serves the combined active list with balances. It reads the radar (this repo's scan and the watch's signals), wakes on price, levels,
fills and the clock, asks a cheap screener and then the decider (Claude, within a daily budget; rules-only without a key),
and turns decisions into sized, rule-checked tickets: Breakout has no API, so each ticket goes to the signal queue (the
owner's phone push) and the owner reports back (`bun run desk fill T7K2 --price ...`, `skip`, `close`, `balance`,
`status`, `path`); a Propr account goes through the Propr agent path, dry run by default. `bun run desk --once` is one dry
tick. Architecture, guards, environment and the Ample service: `docs/desk.md`. Fallback host if Ample stops fitting the
budget: [Outpost](https://github.com/kygura/outpost) (self-hosted, same tools), switch-over in `docs/hosting.md`.

## Agent API (journal and Propr execution)

One API for agents, served by the same server (Vercel forwards `/api/*` to it): REST under `/api/v1/*` and an MCP server (Streamable HTTP,
stateless, JSON responses) at `/api/mcp`. Both call the same tools (`src/agent/tools.ts`), which hand off to
`src/core/`: `journal.ts` (entries, duplicate check, search), `editor.ts` (the edit pass), `propr.ts` (Propr through the
repo's client) and `risk.ts` (the guards, pure functions).

**Keys.** Bearer keys `tsk_...`, stored as SHA-256 hashes in the store with scopes `journal:read`, `journal:write`,
`trade:read`, `trade:execute`. A key with `trade:execute` holds trade scopes only, so it is always a separate key.
A key that can trade is tied to one account: a call that names none uses it, one that names another is refused
(`src/agent/reach.ts`, `docs/setups-mcp.md`).
The owner can pause a key, or every agent at once, and set limits on a key: its coins, the most it may risk on one
trade (% of the account), its entries a day (UTC), the last day it may open anything and how much its
trades may lose in all. Past that day or that loss its entries are refused, and closing, cancelling and reading still work. Limits only refuse a call or lower its risk
(`src/agent/key-limits.ts`); the account's own checks run after them. A pause stops calls, not orders already out. Revoking a key,
its last day passing or its loss being used up also stands down what it left waiting to open (`docs/algos.md`); orders at the exchange and open
positions stay.
`GET /api/agent-activity?agent=&refused=1&cursor=` (owner's session) reads the log as plain sentences, 50 a page.
Every call (key, tool, args, time) goes to the audit log (`agent:audit`), with its full answer unless it was a plain read that worked: rows older than `AUDIT_KEEP` (a timeframe, default `30d`) leave once a day, and the newest 20,000 is the hard cap.

```bash
bun run agent key create claude journal:read,journal:write
bun run agent key create trader trade:read,trade:execute propr-nung1btt   # or paper
bun run agent key account <id> <account>                                  # ties a key that has none, for good
bun run agent key list | revoke <id>
bun run agent audit 20
```

They act on the store the environment names, so run them on the server for production. In Claude, add the MCP server
`https://<your deployment>/api/mcp` with the header `Authorization: Bearer tsk_...`.

| Variable | What it sets |
|---|---|
| `AGENT_KEY` | (old name `THESIS_AGENT_KEY`, still read when only that is set) an env-held bearer secret for the research routine (`prompts/routine.md`), supplied by a network secret on its cloud environment, else read from the Vercel project (docs/routine.md, "The key"). `Authorization: Bearer <AGENT_KEY>` lists, reads and revises theses (`GET /api/v1/thesis`, `GET /api/v1/thesis/:kind/:key`, `POST /api/v1/thesis/:kind/:key/revise`) as author `agent`, lists and acks radar signals (`GET /api/v1/signals`, `POST /api/v1/signals/ack`, verdicts included) reads the macro block (`GET /api/v1/macro`) and the volatility windows (`GET /api/v1/windows`) and lists, reads, creates and revises goals (`GET /api/v1/goals`, `GET /api/v1/goals/:id`, `POST /api/v1/goals`, `POST /api/v1/goals/:id/revise`), and nothing else: close, every other `/api/v1` route and `/api/mcp` answer 403. Off when unset or shorter than 32 characters (`openssl rand -hex 32`). `tsk_` keys are unaffected |

| MCP tool | REST | scope |
|---|---|---|
| `journal_add_entry` | `POST /api/v1/journal` | journal:write |
| `journal_update_entry` | `PATCH /api/v1/journal/:id` | journal:write |
| `journal_search` | `GET /api/v1/journal?q=&tags=&assets=&kind=&status=` | journal:read |
| `journal_get_entry` | `GET /api/v1/journal/:id` | journal:read |
| `journal_link_trade` | `POST /api/v1/journal/:id/trades` | journal:write |
| `thesis_list` | `GET /api/v1/thesis?status=&limit=` | journal:read |
| `thesis_read` | `GET /api/v1/thesis/:kind/:key` | journal:read |
| `thesis_revise` | `POST /api/v1/thesis/:kind/:key/revise` | journal:write |
| `signals_list` | `GET /api/v1/signals?unreviewed=1&limit=&brief=1` | journal:read |
| `signals_ack` | `POST /api/v1/signals/ack` `{ids:[...], verdicts?:{<id>:{verdict,side,kill,target?,reason}}}` | journal:write |
| `relay_save` | `POST /api/v1/relay` `{summary}` | journal:write |
| `macro_read` | `GET /api/v1/macro?fresh=1` | journal:read |
| `lines_list` | `GET /api/v1/lines` | journal:read |
| `line_add` | `POST /api/v1/lines` `{coin, price, when: close_above\|close_below, timeframe: 1h\|4h\|1d, label?, expires_in_days?}` | journal:write |
| `line_remove` | `DELETE /api/v1/lines/:id` | journal:write |
| `goals_list` | `GET /api/v1/goals` | journal:read |
| `goal_read` | `GET /api/v1/goals/:id` | journal:read |
| `goal_create` | `POST /api/v1/goals` `{title, statement?}` | journal:write |
| `goal_revise` | `POST /api/v1/goals/:id/revise` `{reason, ops:[...]}` | journal:write |
| `verdicts_list` | `GET /api/v1/verdicts?graded=1&days=&brief=1` | journal:read |
| `setups_board` | `GET /api/v1/board?coin=BTC`: every coin's views, narratives, setups and plans | journal:read |
| `setups_inbox`, `setup_get` | `GET /api/v1/inbox?state=live`, `GET /api/v1/inbox/:id` | journal:read |
| `setup_submit`, `setup_update` | `POST /api/v1/inbox`, `PATCH /api/v1/inbox/:id` | journal:write |
| `plan_checks`, `checker_score` | `GET /api/v1/inbox/checks`, `GET /api/v1/inbox/checker` | journal:read |
| `plan_check` | `POST /api/v1/inbox/:id/check` | journal:write |
| `setup_annotate`, `setup_read` | `POST /api/v1/inbox/:id/annotate`, `/read` | journal:write |
| `setup_hold`, `setup_release`, `setup_arm`, `setup_cancel` | `POST /api/v1/inbox/:id/hold` (`release`, `arm`, `cancel`) | journal:write |
| `conjecture_catalog`, `conjecture_submit`, `conjecture_different`, `conjecture_request` (docs/conjecture.md) | `GET /api/v1/conjectures/:coin`, `POST /api/v1/conjectures`, `POST /api/v1/conjectures/:id/different`, `POST /api/v1/conjectures/:id/request` | journal:read, journal:write |
| `cases_list`, `case_review` (docs/desk.md "The trade record") | `GET /api/v1/cases`, `POST /api/v1/cases/:id/review` | journal:read, journal:write |
| `trade_fill`, `trade_close`, `trade_log` | `POST /api/v1/inbox/:id/fill` (`close`), `POST /api/v1/trades/log` | journal:write |
| `desk_mode_set` (dry or approve; auto only from the signed-in page; writes the per-account mode store, `desk:modes`) | `PUT /api/v1/desk-modes` `{account, mode}` | trade:execute |
| `propr_account` | `GET /api/v1/propr/account` | trade:read |
| `propr_positions`, `propr_orders` | `GET /api/v1/propr/positions`, `/orders?symbol=` | trade:read |
| `propr_read_order` (docs/say.md) | `POST /api/v1/propr/read-order` `{text, account?}` | trade:read |
| `propr_standing_list`; `propr_standing_add`, `propr_standing_remove` (docs/say.md) | `GET /api/v1/propr/standing`; `POST /standing`, `/standing/:id/remove` | trade:read; trade:execute |
| `plan_write`, `plan_revise` (docs/plans.md; paper account only) | `POST /api/v1/plans`, `/plans/:id/revise` `{reason, ops:[...]}` | trade:execute |
| `propr_place_ladder`, `propr_place_order` | `POST /api/v1/propr/ladder`, `/order` | trade:execute |
| `propr_place_algo` | `POST /api/v1/propr/algos` | trade:execute |
| `propr_algos` | `GET /api/v1/propr/algos`, `/algos/:id` (`?account=paper` for paper) | trade:read |
| `propr_algo_action` | `POST /api/v1/propr/algos/:id/pause`, `/resume`, `/cancel` | trade:execute |
| `propr_set_exits`, `propr_trailing_stop` | `POST /api/v1/propr/exits`, `/trailing-stop` | trade:execute |
| `propr_paper_reset` | `POST /api/v1/propr/paper/reset` `{balance?}` | trade:execute |
| `propr_cancel`, `propr_close` | `POST /api/v1/propr/cancel`, `/close` | trade:execute |

`GET /api/v1/tools` lists them with their input schemas. The setups inbox (connector setup, the decider and the guards) is in `docs/setups-mcp.md` and `docs/decider.md`.

**Journal.** Entries (`lesson`, `market_note`, `trade_review`, `thesis`) keep the notes as sent in `raw`; Claude's
edit pass writes `title` and `body` in his voice under the style rules in `src/core/editor.ts` (no dashes, no "isn't X, it's
Y", no invented skeptic, no closing kicker, one idea, concrete levels and periods), with one retry if a lint still finds
a banned pattern. `edit: false` skips it; without the API the raw text is saved at once and the routine's edit replaces it
when it comes (`edit` on the entry says running, done or failed; an entry changed meanwhile is left alone).
Before saving, entries are compared word by word; a near-duplicate comes back as `status: "duplicate"`, and the caller
repeats the call with `on_duplicate` `append`, `merge` or `create` and `duplicate_of`. Seed the first lessons with
`bun run agent seed` (into the store) or `bun run agent seed --url https://... --key tsk_...` (over REST).

**Execution.** `propr_place_ladder` takes `symbol, side, range_low, range_high, orders, total_risk_usd | risk_pct,
stop, targets[], leverage, dry_run, reason` and, optionally, `accounts` (desk account ids). It spreads N post-only limits
evenly across the range, or takes `rungs: [{price, weight}]` in place of the range and `orders`, and hands it to the
execution engine as one intent. The call **fans out to every active account** unless `accounts` names some, and
`total_risk_usd` / `risk_pct` is a **cap per account**: each account is sized to at most that on its own equity and
firm rules, so a smaller account gets a smaller quantity. Each rung is one request with its reduce-only stop and a
reduce-only take-profit per target, so a filled rung is protected at once; if Propr refuses a stop, that entry is undone.
`dry_run` defaults to **true**: a preview with the exact numbers and requests per account, nothing logged, queued or
sent. `dry_run: false` runs each account's stored mode (dry, approve or auto). The answer keeps the single-account
fields of the account that was accepted (`plan`, `order_ids`, `status`, `reasons`, `requests`) and adds `accounts`, one
entry per account with its own status, plan, decision, order ids and journal id. `status` is `placed` when every
account placed, `partial` when some did, `proposed` when an account is waiting on the owner (HTTP 202), `refused` (422)
when none accepted it. A live call writes one `trade_review` draft per account that placed orders, linked to its order
ids, with `reason` as its raw notes. `propr_cancel` keeps the stops of an open position; `propr_close` is a reduce-only
market close. All three are dry runs unless `dry_run` is exactly `false` (or the string `"false"`); any other value that
is not `true` is a 400, never a live order. Live calls on one account run one at a time inside one server instance, and
an MCP batch runs in the order sent. If a journal draft cannot be written after the orders went out, the answer is
still the placed ladder, with `order_ids` and `journal_error`: do not send it again.

`propr_place_order` is the same path for one entry: `type` `market` or `limit` (with `price`) in place of the range. Name
`paper` in `account` or `accounts` on any `propr_*` tool to run it on the paper account: live prices, nothing sent
(`docs/algos.md`).

`propr_place_algo` works an order over time: TWAP, chase TWAP, VWAP, POV, chase, iceberg, swarm, or an order that waits for a
price. The whole size passes every check before the first clip and each clip is checked again. The server's `algos` loop works
it (`docs/algos.md`). `propr_place_ladder` takes `skew` to weight one end of the range. `request_id` on a place or a close makes
a resend within 24 hours safe.

The desk's own agent uses the same tools from Find, "Ask the desk": on paper it acts, on a real account it plans steps the owner
presses (`POST /api/desk-agent`, `docs/say.md`).

`propr_read_order` turns an order in words into one of these calls, with a preview (`docs/say.md`). `max_quantity` on an order or an
algo is the most coins to buy or sell: it only ever lowers the size. `trigger_when` (`above`, `below`) says which way a
`trigger_price` is waited for, and one that is already past is refused.

**Approval mode.** An order is sent at once only when the owner switched that account to auto on the desk (see Trade
mode above). Otherwise, the default, an order that passes every check is not sent: that account's entry is HTTP 202
`{status: "proposed", proposalId, expiresAt, accounts, plan, reasons}` and waits under Orders to approve. A second one on
the same coin and side while one waits answers that one (`existing: true`) and is not queued. The owner's approval
evaluates the intent again at the live price, against every other account, before anything is sent; the agent learns the
outcome from `propr_orders`. Callers that read `status: "placed"` and `order_ids` from a live call must handle
`proposed` (no orders yet).

Guards (server side, env only, nothing the caller sends loosens them):

| Guard | Rule |
|---|---|
| Stop | required; under `range_low` for a long, over `range_high` for a short |
| Risk | at most `MAX_RISK_PCT` of the lower of balance and equity (default 1%) |
| Executor's guards | the same ones the scan's executor runs, from the same `PROPR_*` settings and the desk's: stop 0.3% to 8% from the farthest rung, 2 entries a UTC day (a ladder counts once) and 2 open positions, no new trade once half the daily limit is used, no second trade on a coin with a position or resting entries |
| Leverage | at most `MAX_LEVERAGE` (default 5) and Propr's cap for the coin; a size that needs more than the `leverage` asked is refused |
| Order types | entries are post-only limits; rungs that would cross the current price are refused; market orders only for stops and closes |
| Prop rules | refused when open risk, resting entries and this ladder (its stop slipping 1.5x, fees both ways) would leave less than `RULE_BUFFER_PCT` (default 1%) above the daily-loss or max-drawdown floor; any position or entry without a stop blocks new risk |
| Session | after `SESSION_END` (Atlantic/Canary) no new entries; the hourly cron (`/api/cron/session-end`, `CRON_SECRET`; a run in the first two hours after local midnight catches up a day that was not swept, so a late `SESSION_END` is not missed; the catch-up only cancels entries created before midnight, leaves one with no creation time, and does not run when `SESSION_END` is itself before 02:00) cancels unfilled entries once that day and writes a `market_note` draft listing open positions |
| Trading state | One state for every order path (`src/orders/state.ts`), see "Trading switches". **live**: `TRADING_ENABLED=true`. **halt_entries**: `TRADING_ENABLED=true` with `PROPR_KILL=true` or the desk's pause (a desk settings store that cannot be read also refuses entries): every new entry is refused, dry runs included, and the executor stops, but cancel, the reduce-only close (agent, MCP and desk tickets) and the session-end sweep still go out live. **off**: `TRADING_ENABLED` false or unset: entries, cancels, closes and the sweep are dry runs, nothing reaches the firm (the kill switch on top refuses even dry entries). The guard's closes answer to `PROPR_GUARD` only |
| Dry run | the default for every execute tool |
| R:R | reported, never a reason to refuse |

Without `PROPR_API_KEY`, dry runs size against a simulated $25,000 account (`PROPR_SIM_BALANCE`). Agent orders carry
`AGT` in their intentId, so the scan's executor (`PRX`) never sweeps them and they never sweep the executor's.

## Branches (portfolio what-ifs)

Part of the desk API, folded in from hypertrade's Assets & Branches; its screen is in `docs/frontend-spec.md`. A branch
is a named allocation you could have held: coins and weights, a rebalance rule (never, weekly, monthly, or when a
weight drifts 5 points), optional shorts and leverage per leg, optional DCA from the stablecoin sleeve, and an optional
forward projection. A run replays it on daily candles from its start date and returns the equity curve against holding
BTC and holding USDC, final value, CAGR, deepest fall, volatility, Sharpe, Sortino, Calmar, the longest stretch under
water, calendar-month returns and the gap to both benchmarks. A branch can also carry dated moves (`schedule`): sit in
cash, buy on a date or on the lowest close in a window (hindsight timing, flagged as such), scale out on later dates;
`endDate` stops the replay. Optional `costs` charge a fee on every traded notional and a flat funding rate on perp
legs; the run reports both. An optional `cashflow` adds or withdraws money every week or month, and rolling starts
replay the same branch from every week of its history to show how much the start date mattered. Nothing is traded.

- **Engine** (`src/branches/sim.ts`): hypertrade's `sim/engine.ts` and `sim/montecarlo.ts` unchanged, with their tests
  (`test/branches.test.ts`). Daily grid from BTC's candles; USDC and USDT are a constant $1; perp legs liquidate at a
  100% margin loss on the day's low (long) or high (short); DCA is self-financing, so CAGR stays honest. Costs, when
  set: `feeBps` on the entry, on the turnover back to target at a rebalance, on each DCA buy and on what a scheduled
  move changes (keeping a position costs nothing); `fundingAprPct` accrues daily on each perp leg's notional out of
  its margin (longs pay a positive rate, shorts receive). One flat rate, not Hyperliquid's funding history, and no
  slippage. The BTC and USDC benchmarks pay the same fee rate, so "vs BTC" compares like with like. Same arithmetic
  and fixtures as hypertrade's engine.
- **Cash flows**: `cashflow: { amountUsd, every }` on the rebalance bucket boundaries. A deposit is invested at the
  target weights (perp legs realize and re-enter); a withdrawal sells the same fraction of every holding and stops
  when the pot is empty. The benchmarks get the same flows. Growth stats then come from a time-weighted index (flows
  taken out): `twrPct`, CAGR, max drawdown, vol, Sharpe, Sortino, longest drawdown and the monthly returns, plus
  `twr` (that index in dollars) and `netFlowUsd`. The projection keeps the flows going (no fees forward).
- **Rolling starts**: the branch re-run from every 7th day of the grid (wider past 260 starts), each held
  `rollingWindowDays` (default the longest of 365/90/30 that fits twice; 0 turns it off). Per start the time-weighted
  return, vs BTC and max drawdown; a summary with the median, p10/p90, worst, best, share positive and share beating
  BTC. Windows overlap, so starts are not independent. Off for a branch with scheduled moves (their dates are fixed).
- **Projection**: from the end of the replay, two ways (hypertrade's `montecarlo.ts` as it is). `gbm` (default) is one blended asset from your return and volatility per coin (no
  correlation) and fits unlevered long-only branches only, so a short or levered branch skips it and the run says so.
  `bootstrap` strings together random `blockDays` blocks (default 10) of the branch's own simulated daily returns, so
  perp legs, fees, funding and fat tails carry over as they happened; it needs 60 days of history and can only replay
  what the history contains. Both continue the cash flow, draw 500 paths at most, are seeded so a re-run gives the same
  fan, and report a summary: what has been put in by the horizon, p10 / median / p90 end values, the share ending below
  what was put in, the share at or above `targetUsd`, and the share that ran out (withdrawals). The Simulate page draws
  it as a fan (p10–p90 and p25–p75 bands, median) with those odds.
- **Config** (`src/branches/config.ts`): the same shape and limits as hypertrade's `BranchConfigSchema`, checked by
  hand, so a branch exported from hypertrade loads here as it is.
- **Candles** (`src/branches/candles.ts`): Hyperliquid daily bars, then Binance spot `<COIN>USDT` from
  `data-api.binance.vision` below a coin's Hyperliquid history (kPEPE-style coins scaled by 1000). The replay card says
  where Binance filled in. Completed days are kept per coin in the desk's store (`cachedCandles`), so a later run only
  fetches the days since the last one kept: one small Hyperliquid call per coin instead of the whole history (about
  0.4 s instead of 3 s for four coins back to 2017). Today's bar is still forming, so it is fetched each time and never
  kept; a start earlier than what is kept refetches that coin's whole range; a store that fails falls back to fetching.
  One request reads each coin from the store once, however many paths it runs.
- **Storage**: the desk's own store (SQLite on the server, `data/` locally): `branches` for the list, `branch-result-<id>`
  for each branch's last run, `candles:1d:<COIN>` for each coin's completed daily bars (`[ts, close, low, high, volume]`).
  Editing a branch's config drops its last run. Candles take about 120 KB per coin with
  history back to 2017 (25 KB for a coin listed in 2024): one read per coin per question, at most one write per coin per
  day.
- **API** (same session and same-origin rule as the rest of the desk): `GET/POST /api/branches`,
  `GET/PUT/DELETE /api/branches/:id`, `POST /api/branches/:id/run`. A coin with no candles on either venue is a 422
  naming it.
- **Simulate chat** (`src/branches/chat.ts`, the **Simulate** screen): he describes a portfolio or a positioning in
  words ("start with $2.5M in cash in 2025, buy the April bottom with 2-3x on BTC, ETH and HYPE, be out by October")
  and Claude turns it into 1-4 branches through one tool, `simulate_paths`, the same contract as hypertrade's SIMULATE
  mode. Claude includes costs by default (4.5 bps taker fee; 10% a year funding on perp legs unless he gives a rate)
  and lists them in the assumptions. The tool input is Claude's output, so it is checked by hand like a saved config before anything runs; a bad
  input goes back to Claude as a tool error. Per branch the adapter normalizes weights, sorts moves, moves a start or a
  move to a coin's first candle and says so, and adds the perp and hindsight warnings. Claude gets the numbers, never
  the curves; the page gets the full runs. Follow-ups edit the last paths (the page sends them back with the thread).
  `POST /api/branches/chat` `{ messages: [{ role, text, paths? }] }` → `{ reply, runs }` from the API, or from the routine 202 `{ ask }`, polled at
  `GET /api/asks/:id` until its `result` is `{ reply, runs }`; at most 12 tool calls per question; 503 when Claude is off, 502 when it couldn't start.
  Nothing is saved unless he presses SAVE AS BRANCH on a path. The thread lives in his browser only.
- **Cash out** (`src/branches/liquidity.ts`, the **Cash out** tab of Simulate): one long perp trade at several position
  sizes and leverages, each run valued twice. *On paper* is the branch engine's number: in at the start day's close,
  marked at the last close, no costs. *Cashed out* sends every fill through the day's volume:
  - Entry: at most `sharePct` of each day's volume, at the day's average price ((high + low + close) / 3), until full.
  - Exit: the same limit, planned backwards from the last day, so its first day is when selling had to start.
  - Slippage: `slippageX` x daily volatility (30 days) x sqrt(share of the day's volume). An estimate, and fresh each
    day, so a long exit is understated. Fees: the venue's taker rate. Funding: Hyperliquid's real history, by day.
  - Isolated margin, liquidated on the day's low at the venue's maintenance margin (Hyperliquid: half the initial margin
    at the coin's top leverage). The gap between the two numbers is split into time, slippage, funding, fees and what could not be sold.
  - Venue: Hyperliquid up to its leverage cap for the coin; above it (or when it doesn't list the coin) Bitget's perp,
    with its own price and volume. Binance's perp is far larger, but its futures API refuses US servers, so it is not read.
  - Leverage limits are the venue's own tiers by position size, as they are today (Bitget: `query-position-lever`). A run
    over its tier, or that ends larger than the venue's whole open interest, is struck through: nobody could hold it.
    Only today's tiers and open interest are known, so a run that ends in the past has no open-interest check.
  - Each run reports the account's max drawdown and every price fall of 20% or more with the profit it took back.
    `levels` repeats each size at 1, 2, 3, 4, 5, 10 and 20x (as far as a venue goes) with profit, drawdown, the fall that
    liquidates it and `survivalPct`: the share of the window's days it could have been opened on and held to the end.
  - `sizeIs` says what a size means: `margin` (a branch's weight: $100k at 3x holds $300k) or `notional`.
  - `POST /api/branches/liquidity` `{ coin, accountUsd, positionsUsd, leverages, sizeIs?, startDate, endDate?, sharePct,
    slippageX? }`. Nothing is saved except candles and `funding:1d:<COIN>` (completed days). 422 when no venue has the
    coin on the start date.

Different from hypertrade by design: the candle cache keeps completed daily bars per coin in the desk's own store, filled
when a run asks for them, instead of hypertrade's Postgres candle tables (every timeframe, kept warm by a cron backfill).

## Trading Desk feed

The Trading Desk page opens on **Today**: every idea of today's runs with the ladder the executor would build for it (rungs, size, stop, target, R:R, Propr leverage, risk in dollars), marked **Auto** when it passes the long-shot filter and would be sent in agentic mode. Its settings (risk, leverage, rungs, ladder leverage, TTL, entries a day, pause) are saved by the page and read by the executor at the start of each run, over the repo variables.

The page retunes or pauses the engine's profile, and retuning goes both ways: its values replace the repo variables whether they are tighter or looser. Inside the fixed ranges (`src/feed.ts`, the same ones the repo variables are clamped to) it can raise leverage from the default 3x up to 10x, risk per trade from 0.5% up to 1% as well as lower them. What it cannot do: it never sees or sets `TRADING_ENABLED` or `PROPR_API_KEY`, and its pause can turn the kill switch on, never off.

The engine reads them from the desk's own store, the one the page saves to and the agent API reads: the SQLite file at `KV_SQLITE` on the server, or the journal's files (`JOURNAL_DATA`) on a local run, so the desk, the agent API and the approval must see the same variables or files. With a file store, a Supabase page's row is read too, under the desk's values, and a pause on either one pauses.

If settings are kept on the desk but cannot be read at the start of a run (the store is down or answers with an error, or what is saved is not the settings object the desk writes), no new entry is sent: on the repo variables alone the pause and every tightened value would be lost. The scan, the feed and the idea alerts go ahead; the engine refuses every entry with the reason. Nothing saved yet is not a failure: the repo variables apply. The settings are read on every engine run.

The server's scan writes each run to the desk's own store. The last 28 runs are kept (`feed:runs`), and the settings
saved on the Today tab (`desk:settings`) are read first.

Each run then logs `Trading Desk feed: sent`.

## Output

`out/latest.json` is a `Report` (`src/types.ts`): `ideas`, `watch`, per-coin `signals` and `features`, a `venues` line saying which sources answered. `samples/` holds the first live run (13 Nov 2026, from GitHub Actions: Binance and Bybit refused the US runner, Hyperliquid and OKX answered).
