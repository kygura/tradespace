# tradespace

A proactive radar for crypto perps. Every run it reads public market data, looks for the dislocations that make an asymmetric trade, and proposes at most three ideas, each with an entry, a structural invalidation, a target and the R:R between them. The scanner itself never places orders and needs no keys. An optional executor (below) can send the most extreme ideas to a Propr account; it is a dry run until you switch it on.

It is the scanner half of [hypertrade](https://github.com/kygura/hypertrade) pulled out on its own: the same Hyperliquid calls, robust statistics (median, MAD sigma) and score shape (surprise × confluence), without the server, database or UI.

## What it looks for

| Signal | Reading | Threshold (`src/config.ts`) |
|---|---|---|
| Price deviation | 24h and 4h return as a robust z against the coin's own 45 days; distance from the 72h median as a z against the same distance over those days | \|z\| ≥ 2 on a return, ≥ 2.5 on the range |
| OI collapse | Open interest in coins (so price alone can't move it) over 4h and 24h | −6% in 4h or −10% in 24h |
| Funding extreme | Hyperliquid hourly funding, annualized, and its z against 7 days | ≥ 40% APR or \|z\| ≥ 2.5 |
| Funding divergence | Spread of annualized funding across Hyperliquid, Binance, Bybit and OKX | ≥ 25% APR |
| Squeeze loading | OI building ≥ 5% in 24h while the side adding pays funding and price refuses to move their way | funding ≤ −10% APR (shorts) or extreme positive (longs) |
| Liquidation flush | OKX's public liquidation feed, one-sided | ≥ $1M, ≥ 80% one side |

## Setups

Signals become ideas only through a setup with a structural stop:

- **fade_extension**: an extreme move that the crowd chased (funding hot or OI built into it) or that is already rejecting. Stop beyond the 24h extreme + 0.5 ATR, target the 72h midpoint.
- **flush_reversion**: price down and OI collapsing, so forced selling is spent. Long, stop under the flush low, target half the day's range back.
- **squeeze_exhaustion**: price up and OI collapsing, shorts squeezed out. Short, stop over the high, target half the range back.
- **short_squeeze_loading / long_squeeze_loading**: one side keeps adding and paying funding while price holds. Trade toward the other edge of the 72h range, stop beyond the opposite edge.

Stops are never tighter than 0.75 ATR (1h), so a tight stop can't inflate R:R. Ideas under 2:1 go to the watchlist.

**Score** = largest |z| among the coin's signals × confluence (1 + 0.25 per extra independent class among price, positioning and flow, capped at 1.5, as in hypertrade's `intel/diff.ts`) × R:R weight (rr / 2, capped at 1.5). Best idea per coin, top three per run. An idea already sent in the last 12h at a similar entry is marked `repeat` and not pushed again.

## Universe

BTC, ETH, HYPE, SOL, LIT, ZEC, XPL, plus five slots for the day's emerging perps: Hyperliquid markets with ≥ $25M of 24h volume, ranked by the size of their 24h move or their funding. `--coins` overrides it.

## Data sources

All public, read-only:

- **Hyperliquid** (the backbone): marks, OI, funding, 45 days of 1h candles, 7 days of funding history.
- **Binance, Bybit, OKX**: funding for the cross-venue spread; OI history from the first that answers (Binance, then Bybit, then OKX Rubik); OKX's liquidation feed.

A venue that fails (Binance and Bybit refuse US IPs, for one) is listed in the report and the scan carries on. With no CEX OI history at all, OI change falls back to Hyperliquid's OI diffed against the previous run (`state/state.json`).

## Run it

```bash
bun install          # dev types only; the scanner has no runtime dependencies
bun run scan         # table + ideas; writes out/latest.json and a timestamped copy
bun run scan --json  # the report as JSON
bun run scan --coins BTC,ETH,HYPE
bun run scan --notify  # push fresh ideas to ntfy (set NTFY_TOPIC)
bun test
```

`src/scan.ts` has no filesystem access, so the same code runs in a browser or a serverless function (`bun run build:browser`).

## Alerts every 4–8 hours

Five ways, cheapest first:

1. **The Claude routine** that already runs at 9:13, 13:13, 17:13 and 21:13 (Canary time) can run this scan and post what it finds.
2. **Your own machine**: cron `13 */6 * * * cd tradespace && bun run scan --notify`.
3. **GitHub Actions** (default): `.github/workflows/scan.yml` runs the four UTC slots unless the repository variable `SCAN_RUNNER` is `fly`. Its **Run workflow** button always works. Each run's table is in the run's summary and its JSON in the run's artifact. From GitHub's US runners Binance and Bybit refuse the requests, so a run reads Hyperliquid and OKX only.
4. **Fly.io** (fallback): `src/scheduler.ts` on one small Fly Machine runs the same slots from Frankfurt, all four venues. It covers the scan while Actions minutes are used up (until they reset on 1 December) or Actions is down. See "Scan on Fly.io" and "Switching runners".
5. **A server**: the same scheduler in a container next to other services (Hetzner section below). Run the scheduler in one place only, or every slot runs twice and sends duplicate alerts.

## Scan on Fly.io

`fly.toml` and `deploy/fly.Dockerfile` run `src/scheduler.ts` on one Machine in Frankfurt (shared-cpu-1x, 256 MB, about $2.34 a month with the 1 GB volume). It serves nothing and has no ports; the scan's state lives on the `scan_state` volume at `/app/state`. From Frankfurt Binance and Bybit answer, so a run reads all four venues. The Trading Desk web app stays on Vercel.

First deploy, from the repo root:

1. `fly auth login` (or `fly auth signup`).
2. `fly apps create tradespace-scan` (if the name is taken, pick another and change `app` in `fly.toml`).
3. `fly volumes create scan_state --size 1 --region fra`
4. `fly secrets set` with the scan's settings (the values the Actions secrets and variables had): `KV_REST_API_URL`, `KV_REST_API_TOKEN`, `NTFY_TOPIC`, `PROPR_API_KEY`, `PROPR_ACCOUNT_ID`, any `PROPR_*` tuning, `HL_CYCLES_URL` if set, and `SCAN_ON_START=1` for the first check.
5. `fly deploy`
6. `fly logs`: expect `scan: exit 0` and `Trading Desk feed: sent`, then `fly secrets unset SCAN_ON_START`.
7. `gh variable set SCAN_RUNNER --body fly --repo kygura/tradespace`, so the Actions schedule stands down while Fly runs.

If the Machine runs out of memory (`Out of memory` in `fly logs`), `fly scale memory 512` (about $3.69 a month).

## Switching runners

GitHub Actions and Fly.io run the same scan on the same four slots. Only one of them should be on, or each slot runs twice and sends duplicate alerts. `SCAN_RUNNER` decides for Actions; `fly scale count` decides for Fly.

Hand the scan to Fly.io (Actions minutes used up, or Actions down):

```
gh variable set SCAN_RUNNER --body fly --repo kygura/tradespace
fly scale count 1 --app tradespace-scan
```

Hand it back to Actions (the default, for example when the minutes reset on 1 December):

```
fly scale count 0 --app tradespace-scan
gh variable delete SCAN_RUNNER --repo kygura/tradespace
```

A stopped Fly app keeps its volume (about $0.15 a month) and starts again with `fly scale count 1`. Actions needs the scan's settings as repository secrets and variables (README "Trading Desk feed" and the env block in `scan.yml`). Each Actions run bills at least one minute, so four a day is about 120 of the 2,000 free minutes a month. The scan state does not move between the two: each keeps its own (`state/` on the Fly volume, the Actions cache), so the first run after a switch may resend an alert the other already sent.

## Scan on the Hetzner box (Coolify), optional

Deploy this only if you move the scan here, and in the same step stop the other runner (`fly scale count 0`, or `SCAN_RUNNER=fly` with Fly stopped, so Actions stands down).

`bun run scheduler` stays up and runs `bun run src/cli.ts --notify --execute --publish` at 09:13, 13:13, 17:13 and 21:13 UTC, the same run Actions made: state in `state/`, the Today feed to Upstash, pushes to ntfy, the Propr executor (dry run unless `PROPR_LIVE` says otherwise). Runs never overlap and are stopped after 5 minutes. It uses next to nothing between runs, so it fits on a small box next to other services.

In Coolify:

1. **New resource → Private repository (GitHub App)**, repo `kygura/tradespace`, branch `main`, build pack **Dockerfile**, Dockerfile location `/deploy/scan.Dockerfile`, base directory `/`.
2. No domain and no port: it serves nothing. Turn Coolify's HTTP health check off; the image has its own (the scheduler's heartbeat in `state/scheduler.json`).
3. **Persistent storage**: a volume mounted at `/app/state`, so cooldowns and seen ideas survive redeploys.
4. **Environment variables**: copy them from the repo's Actions secrets and variables. `KV_REST_API_URL` and `KV_REST_API_TOKEN` (the Today feed), `NTFY_TOPIC`, `HL_CYCLES_URL`, `PROPR_API_KEY`, `PROPR_ACCOUNT_ID` and any `PROPR_*` tuning you set (`PROPR_LIVE`, `PROPR_KILL`, `PROPR_RISK_PCT`, `PROPR_LEVERAGE`, the `PROPR_LADDER_*` and `PROPR_HIGH_CONVICTION_*` ones). `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` only if you still feed the claude.ai artifact.
5. For the first deploy add `SCAN_ON_START=1` to see a run at once in the logs (`scan: exit 0`), then remove it.

Optional: `SCAN_TIMES` (UTC, comma-separated, default `09:13,13:13,17:13,21:13`), `SCAN_ARGS` (default `--notify --execute --publish`), `SCAN_TIMEOUT_SECONDS` (300), `SCAN_KEEP_REPORTS` (timestamped files kept in `out/`, 56).

## Regime

Every run also reads the higher-timeframe regime (`src/regime.ts`), so ideas are judged by where the market sits, not only by what moved today.

- **Structure, per core coin**, from about 14 months of Hyperliquid daily candles: zigzag swing pivots (threshold from the coin's own volatility, 12–30%), the current range (grown back from the two latest pivots while each older one lands inside the band or within 20% of its height, never taller than 2.2×), where the close sits in it (lower 40% "low", upper 40% "high", 3% beyond a bound "below"/"above"), and the open leg against the median leg size and duration.
- **Label**: `capitulation` (a fresh 365-day low below the range with forced selling: 30-day drop ≥ 20%, volatility in its top 20%, or a 50% drawdown), `bottoming` (the base after it), `range`, `trend_up`, `trend_down`, or `unclear`. The market label reads BTC and ETH and takes the more cautious of the two.
- **Change risk** (0–100, with a lean): range age, closeness to a bound, days spent testing it, lower lows inside the range, how mature the leg into the bound is, volatility compression, and hl-cycles' Vector regime when its site answers.
- **Cycle overlay**: hl-cycles' `api/vector.json` and `api/overview.json` (Vector state, Wall-of-Cost phase, HTF phase, Compass). Repo variable `HL_CYCLES_URL` points at the site (default the GitHub Pages one; `off` skips it). A failure only drops the overlay.

What it changes:

| Regime | Longs | Shorts | Risk | Propr leverage cap |
|---|---|---|---|---|
| Range, low | ×1.25 | ×0.75 | ×1 (×0.75 if the low is under pressure) | 10x (5x under pressure) |
| Range, middle | ×1 | ×1 | ×0.9 | 5x |
| Range, high | ×0.8 | ×1.2 | ×1 | 5x |
| Capitulation | ×0.9 | ×1 | ×0.5 | 2x |
| Bottoming | ×1.2 | ×0.8 | ×0.75 | 2x |
| Uptrend / downtrend | ×1.2 / ×0.7 | ×0.7 / ×1.2 | ×1 / ×0.75 | 5x / 3x |

The multipliers weight each idea's score (mean-reversion setups get another ×1.1 in a range), so location can change which idea a coin offers and which three make the cut. The leverage cap is for ideas with the regime; neutral ideas get half of it and ideas against it 3x at most, always under the firm's own cap. The executor applies the risk scale and the leverage cap and can only make a trade smaller. Breakout's leverage is fixed per coin, so there the regime works through size alone.

The report, the ntfy alert and the Trading Desk feed (`report.regime`) carry the read; each idea gets a `regime` note.

## Propr executor (dry run by default)

`bun run scan --execute` hands the run's ideas to `src/exec/`. It keeps only long shots, sizes them against your Propr account and ladders the entry across the zone where price should stall (Propr API docs: propr.xyz/developers). Until you switch it on, it only writes the exact requests it would send.

**Ladder** (`cfg.ladder`): equal rungs (5 by default), evenly spaced from the live price to the setup's level (the 24h low or high, or the 72h range edge for the squeeze setups), with the one stop beyond that level. The first rung goes in at market so a move that never comes back isn't missed; the rest rest as GTC limits. Each rung is its own request: the entry plus a reduce-only stop and take-profit for that rung's size, in one `orderGroupId`, so every rung is protected the moment it fills. All rungs share the stop and the target. The quantity per rung is the risk budget divided by the sum of every rung's distance to the stop, so if all five fill and the stop is hit you lose the same 0.5% a single entry would; if only the first fills you lose about a fifth of it. The last rung keeps at least 20% of the entry-to-stop distance (and 0.25 ATR) before the stop. A zone narrower than 0.25 ATR is one entry; rungs drop until each clears the $11 order minimum. Settings (repo variables):

| Variable | What it sets |
|---|---|
| `PROPR_LADDER_RUNGS` | rungs for every coin, 1 to 20 (default 5; 1 = a single entry) |
| `PROPR_LADDER_RUNGS_BY_COIN` | rungs for some coins, over the general one: `BTC:8,LIT:3` |
| `PROPR_LADDER_LEVERAGE` | optional leverage cap, 0.05 to 3 (unset = sized by risk only) |
| `PROPR_LADDER_LEVERAGE_MODE` | `total` (default): the cap is for the whole ladder filled; `per_rung`: the cap is each rung's own, so the ladder can reach rungs × x |
| `PROPR_LADDER_LEVERAGE_BY_COIN` | leverage for some coins, same mode: `BTC:2,SOL:1` |
| `PROPR_LEVERAGE` (or `PROPR_MAX_LEVERAGE`) | the default leverage, 1 to 10 (default 3): the size ceiling and the leverage set on Propr at the lowest conviction; Propr's own cap per coin still applies |
| `PROPR_HIGH_CONVICTION_SIGMA`, `PROPR_HIGH_CONVICTION_RR` | where conviction is full: this extreme (default 6σ) and this R:R (default 5) |
| `PROPR_HIGH_CONVICTION_RISK_PCT` | risk at full conviction, up to 1% (unset = the base risk) |
| `PROPR_HIGH_CONVICTION_LEVERAGE` | leverage at full conviction, 1 to 10 (unset = the default leverage) |
| `PROPR_LADDER_TTL_HOURS` | hours before unfilled rungs are cancelled, default 8, max 24 |
| `PROPR_LADDER_FIRST_AT_MARKET` | `false` for limits only |

**Conviction.** Every idea gets a score from 0 to 1: half from how extreme its signal is (from the filter's 3σ up to `PROPR_HIGH_CONVICTION_SIGMA`) and half from its R:R (from 2.5 up to `PROPR_HIGH_CONVICTION_RR`). Risk and leverage slide in a straight line from the default (score 0) to the full-conviction values (score 1), and a ladder leverage you set is lifted toward the full-conviction leverage the same way. A 5σ signal at R:R 2.5 scores 0.33, so with 0.5% base risk, 1% full risk, 3x default and 10x full leverage it trades at 0.67% risk and about 5x. The size is still capped by the risk budget, so more leverage only matters on tight stops; the leverage the plan chooses is what the executor sets on Propr for the coin.

**Leverage on Propr.** Propr lets you set leverage per coin from 1x up to its cap (the app, or `PUT /margin-config`). With a stop on every trade, exposure is risk ÷ stop distance (0.5% ÷ 1.5% = 0.33x), so the ceiling only binds on tight stops or higher risk: 10x means a 0.1% stop at 1% risk. Before each live ladder the executor sets the coin's margin to cross at the leverage the plan chose from its conviction (never under what the ladder needs, never over the firm's cap); on cross margin that setting decides how much margin the position locks, and the small size keeps liquidation far past the stop.

The size is always the smallest of three: the risk budget (0.5%), your leverage setting, and the 3x / firm ceiling. Leverage can only shrink a ladder, never push it past the risk budget; the run log says which one set the size (`sized by risk | leverage | ceiling`). At 0.5% risk a typical 1.5% stop works out to about 0.33x, so a leverage setting above that changes nothing unless `PROPR_RISK_PCT` goes up.

**Housekeeping** (live only, every run, before any new idea): once a ladder's trade is over (a rung filled and the position is gone), its resting rungs and leftover stops and targets are cancelled; once a ladder is older than its TTL, its unfilled rungs are cancelled and the stops of filled ones stay. Only the executor's own orders are touched: their intent ids carry the tag `PRX` after the timestamp. Between runs (up to about 4 hours) resting rungs can still fill, each with its own stop.

**Long-shot filter** (`src/exec/config.ts`): an idea from the radar's list, not a repeat, with a signal at |z| ≥ 3 (the radar starts at 2), R:R ≥ 2.5 at the live price, and ≥ $20M open interest and $25M daily volume on Hyperliquid. One order per run at most.

**Guards**, all checked again on every run; any one failing means no order:

| Guard | Default |
|---|---|
| Risk per trade | 0.5% of balance if every rung fills (`PROPR_RISK_PCT`, capped at 1%) |
| New entries per UTC day, manual ones included | 2 (hard max 3); a whole ladder counts as one |
| Open positions on the account | 2 (hard max 4) |
| Leverage | 3x by default, settable up to 10x (`PROPR_LEVERAGE`), rising with conviction up to `PROPR_HIGH_CONVICTION_LEVERAGE`, and never above what Propr's `/leverage-limits/effective` allows for the coin; a cap shrinks the size |
| Stop distance | 0.3% to 8% of price; stop and take-profit always attached, reduce-only |
| Daily loss (3% of the 00:00 UTC balance, on equity) | the worst case (every open stop, every resting rung of other ladders, plus this whole ladder filled, stop slipping 1.5x, fees both ways) must leave 1% of the day-start balance above the floor |
| Static drawdown (6% of the starting balance, on equity) | the same worst case must leave 1.5% of the starting balance above the floor |
| Daily halt | no new trade once half the daily limit is used |
| Other positions | any open position without a full stop blocks all trading; no second trade on a coin already open or with entry orders resting (no merging, no hedging) |
| Stale signal | skipped if the live price moved more than 0.3 ATR from the scan's entry |
| Refused stop | if Propr fills the market rung but refuses its stop, the position is closed at market at once; a resting rung whose stop is refused is cancelled |
| Idempotency | intent ids are derived from the scan, so a re-run can't send the same order twice |

**Modes**: `KILLED` if repo variable `PROPR_KILL` is `true` (no Propr call at all). `LIVE` only when repo variable `PROPR_LIVE` is exactly `true` **and** secret `PROPR_API_KEY` **and** repo variable `PROPR_ACCOUNT_ID` are all set, and that account is an active one. Anything else is `DRY RUN`: with the key it reads the account (GET only), without it it simulates a $25,000 account (`PROPR_SIM_BALANCE`).

The key is read only from the environment, sent only in the `X-API-Key` header to `api.propr.xyz` or `api.beta.propr.xyz`, and scrubbed from every message. What the executor did or would do goes into the run summary, `out/latest.json` (`execution`) and the ntfy push.

### Going live

1. Propr app → Settings → generate the API key. GitHub → this repo → Settings → Secrets and variables → Actions → **New repository secret** `PROPR_API_KEY`.
2. Same page, Variables tab: `PROPR_ACCOUNT_ID` (the `urn:prp-account:...` of the account to trade, from the Propr dashboard or `GET /challenge-attempts?status=active`) and `PROPR_STARTING_BALANCE` (e.g. `25000`; used if Propr's answer doesn't carry it).
3. Leave `PROPR_LIVE` unset for a run or two: the summary then shows your real account and the exact orders it would send.
4. Set variable `PROPR_LIVE` to `true`. Turn it off again by deleting it or setting `PROPR_KILL` to `true`.

## Trading Desk web app (Today, journal and pre-trade gate, accounts)

A small password-protected web app with three tabs. It runs on Vercel as one function (`api/server.ts`, Bun runtime),
with everything kept in Upstash Redis; locally, `bun run journal` serves it on http://127.0.0.1:8787 from JSON files in
`data/`.

- **Today:** the regime, the last 24 hours of scan ideas (one per coin, side and setup, newest kept) with the ladder the
  executor would build for each and whether it would take it, and the auto-trader settings. "Gate it" puts an idea in
  the journal's form and runs the gate. It reads only what the scan stored (see Trading Desk feed below): one Redis read
  when the tab opens or on Refresh, nothing in the background.
- **Journal:** the gate, open and closed trades and the gate log, as below.
- **Accounts:** where each account stands (evaluation, passed with funding pending, funded), the $10K to $100K plan on
  both firms with the current stage and the payouts the next rung needs, the regime pace table with the current regime
  highlighted, the budget route and cheaper ways to buy, plus account settings and payouts.

- **Gate:** every trade gets GO or BLOCK before it can be logged, with the size, units and leverage for both accounts.
  A blocked trade can only be recorded as an attempt; one already on the exchange can be logged with "I already entered
  it" (two taps) and is marked as against the gate. Limits sit under "Limits": tighter values apply at once, looser ones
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
  position into the fields (`ANTHROPIC_API_KEY`), he checks them, and the gate runs as for a typed trade. Screenshots
  over 2000 px are scaled down in the browser (the function takes up to 4 MB).
- **Regime:** the scanner's own read (Hyperliquid daily candles plus hl-cycles), read hourly on page load and kept with
  the journal. It can only lower risk and cap Propr leverage.

### Deploy on Vercel (free plan)

1. Vercel → Add New → Project → import `kygura/tradespace`. Leave the framework as Other; `vercel.json` sets the Bun
   runtime, the single function and the routes.
2. In the new project, Storage → Upstash for Redis → create the free database and connect it. That sets
   `KV_REST_API_URL` and `KV_REST_API_TOKEN`.
3. Settings → Environment Variables: `JOURNAL_PASSWORD` (the page asks for it; any user name), `PROPR_API_KEY`,
   `ANTHROPIC_API_KEY`, and `PROPR_ACCOUNT_ID` if there is more than one Propr account. Redeploy.
4. Open the production URL. Without `JOURNAL_PASSWORD` or Redis the function answers with what's missing and serves
   nothing else.

Free-tier fit: one function call per page load (once a minute while the tab is in front, none while it's hidden) and a
few Redis commands each, well under Upstash's free monthly allowance.

## Trading Desk feed

The Trading Desk page opens on **Today**: every idea of today's runs with the ladder the executor would build for it (rungs, size, stop, target, R:R, Propr leverage, risk in dollars), marked **Auto** when it passes the long-shot filter and would be sent in agentic mode. Its settings (risk, leverage, rungs, ladder leverage, TTL, entries a day, pause) are saved by the page and read by the executor at the start of each run, over the repo variables.

The page can only retune or pause the executor. It never sees or sets `PROPR_LIVE`, `PROPR_API_KEY` or `PROPR_ACCOUNT_ID`; its pause can turn the kill switch on, never off; every value is clamped to the same ranges as the repo variables.

The scan sends each run to every target that's set:

- **Upstash Redis (the web app):** repo variable `KV_REST_API_URL` (`https://<name>.upstash.io`; nothing else is
  accepted) and repo secret `KV_REST_API_TOKEN`, the same values as the Vercel project's Upstash store. The last 28 runs
  are kept (`perp-radar:feed:runs`), and the settings saved on the Today tab (`perp-radar:desk:settings`) are read first.
- **Supabase (the claude.ai Trading Desk artifact):** off until both are set:

1. Run `sql/trading-desk-feed.sql` once in the Supabase project the page reads (hypertrade's). Two tables, RLS on with no policies, so only the service role and the SQL editor reach them; runs older than 14 days are pruned.
2. Repo variable `SUPABASE_URL` (`https://<ref>.supabase.co`; nothing else is accepted) and repo secret `SUPABASE_SERVICE_ROLE_KEY`.

Each run then logs `Trading Desk feed: sent` and `Executor settings: page settings (saved ...)` or `repo variables (...)`. With `--execute`, `execution.previews` holds the ladder for every idea, filtered or not, against the account as it stood before the run's own orders; `execution.decisions` is still what the executor did. Previews read only public prices and Propr's public leverage limits (plus the account, read-only, when a key is set); they send nothing.

## Output

`out/latest.json` is a `Report` (`src/types.ts`): `ideas`, `watch`, per-coin `signals` and `features`, a `venues` line saying which sources answered, and with `--execute` the executor's `execution` block. `samples/` holds the first live run (13 Nov 2026, from GitHub Actions: Binance and Bybit refused the US runner, Hyperliquid and OKX answered).
