# Radar watch

Code measures; Claude interprets.

- **The watch** (`bun run watch`, `src/watch/`): one Fly machine. Every 5 minutes it measures by fixed code and marks
  what crossed a threshold. When a signal fires it commits one timestamped file to `signals/` and wakes the
  **tradespace events** routine through its API trigger. A quiet tick writes nothing. It never sizes or places a trade
  and never reads or sets any `PROPR_*` variable.
- **The reader** (the tradespace events routine, or Claude in any session): reads the signal file and the settings,
  and decides. Risk, sizing and R:R live in the account profiles and the regime, not in the watch.
- **Fallback**: `.github/workflows/watch.yml` checks the Fly app every 5 minutes and runs the same tick itself only
  when Fly doesn't answer.

No database and no extra branch: everything is files on `main`. Thresholds are starting values that
`radar/config.json` overrides without a deploy. Every fetcher is in `src/sources/`, the regime is the scan's own
(`src/regime.ts`), and the cluster logic taken from hypertrade lives in `src/watch/clusters.ts`. Hypertrade's board is
an optional extra (`HYPERTRADE_URL`), off by default.

## What runs where

| Piece | Where | When |
| --- | --- | --- |
| The watch (`deploy/watch.Dockerfile`) | Fly app `tradespace-radar-watch`, one machine in `fra` | 20 s after every 5-minute boundary |
| Fallback | `.github/workflows/watch.yml` | every 5 minutes; ticks only when the Fly app's `/healthz` doesn't answer 200 |
| Signals | `signals/<YYYY-MM-DD>/<HHMMSS>-<COIN>-<kind>.json` on `main` (UTC) | one commit per fired signal |
| Settings | `radar/zones.json`, `config.json`, `profiles.json` on `main` | read each tick |
| Wake | the tradespace events routine's API trigger, plus ntfy if `NTFY_TOPIC` is set | per `config.json`'s `wake` (default: high signals, outside 23:00–09:00 Canary, once per 30 min) |
| Cooldowns | read from the desk's store (Upstash), never written | each tick, when `KV_REST_API_URL` is set |

A fired signal is an event at or above `wake.minSeverity` (default `high`). Its file holds the event, the coin's full
snapshot at that tick, the regime and the account profiles. The wake's text lists the files it just wrote, so the
routine starts from them. Vercel skips builds for commits that only touch `signals/` or `radar/` (`ignoreCommand` in
`vercel.json`).

A fresh container has no saved state, so its first tick only learns (otherwise every coin near an edge would look
new and fire again). Run one machine: two would write and wake twice.

Read the newest signals:

```bash
gh api "repos/kygura/tradespace/contents/signals/$(date -u +%F)" --jq '.[].path'
gh api "repos/kygura/tradespace/contents/signals/2026-11-23/151207-BTC-edge.json" -H 'Accept: application/vnd.github.raw'
```

## What it measures (per coin)

Universe: `CORE` in `src/config.ts` (BTC, ETH, HYPE, SOL, LIT, ZEC, XPL); `RADAR_COINS` or `--coins` to change it.

- **Price**: Hyperliquid mark, change over 15m, 1h, 4h, 24h; the last 15m and 1h bar as a robust z-score; ATR(14) as
  % of price on 1h and daily bars.
- **Regime**: the scan's higher-timeframe read (`src/regime.ts`) from daily bars, refreshed hourly: label (range,
  trend, capitulation, bottoming), where price sits in the range, change risk, and its stance (risk scale and
  leverage ceiling with or against the regime).
- **Funding**: APR on Hyperliquid, Binance, Bybit, OKX, and the spread between them.
- **Open interest**: Hyperliquid OI in coins (its own 25-hour ring, so a price move does not look like OI) and CEX OI
  (Binance 15m history, Bybit as fallback), each with 1h, 4h, 24h change.
- **Positioning**: Binance global and top-trader long/short ratios, Bybit account ratio, Binance taker buy share.
- **Liquidations**: OKX liquidations over 1h and 4h, long and short.
- **Liquidation clusters**: nearest long and short cluster with its dollar size, and the biggest on each side.
  *Estimated* is computed here from public data: each hour's OI increase is placed at that hour's price, half long
  and half short, across a leverage mix at each leverage's liquidation price; cells price has since traded through
  are cleared; OI that leaves shrinks every cell. A map of where stops probably rest, not a count. *Tracked*
  (hypertrade's real positions) sits beside it when `HYPERTRADE_URL` is set.
- **Zones**: distance from mark to each zone in `radar/zones.json`, 0 inside.
- **Sweep machine** per zone, both sides: **a** a 15m bar that opened on the near side trades through the far edge
  (extreme and overshoot kept); **b** OI falls by `sweep.resetPct` from its peak before a, with funding flat; **c** a
  closed 15m or 1h bar back across the near edge. A zone drawn while price is already past it does not arm until a
  fresh cross; an unfinished sweep expires.
- **Level sweeps**: the scan's `sweepRead` on closed bars.

## What fires an event

Each event has a kind, a severity, a one-line text of facts and the numbers behind it. Repeats are held back by key
and cooldown; the log keeps 7 days. The numbers below are the defaults; `config.json` changes any of them.

| Kind | Fires when (default) | Severity | Repeats (default) |
| --- | --- | --- | --- |
| `edge` | mark within `edgePct` (1%) of a zone, or `edgeAtr` × 1h ATR when set | medium | once per approach; re-armed at twice the distance |
| `sweep_a`, `sweep_b` | that step | medium | once per sweep |
| `sweep_c` | step c | high if b is in | once per sweep |
| `sweep_abc` | all three | high | once per sweep |
| `oi_drop` | OI down `oiDropPct` (4%) in 1h or 4h | high at `oiDropHighPct` (10%) | 2 h |
| `funding_extreme` | funding `fundingApr` (40% APR) either way | high at `fundingHighApr` (100%) | 4 h |
| `funding_spread` | venues `fundingSpreadApr` (25%) apart | low | 8 h |
| `move_2sigma` | last 15m or 1h bar at `moveZ` (2σ) of its own recent moves | high at `moveHighZ` (3σ) | 1 h |
| `liq_burst` | `liqUsd` ($1M) OKX liquidations in 1h, `liqOneSided` (80%) one side | medium | 2 h |
| `line_close` | a closed 1h/4h/1d bar beyond a line in zones.json | high | once per bar |
| `level_sweep` | the scan's level sweep on a closed bar | medium | once per bar |
| `narrative_crowded` | an open narrative on the asset is nearing resolution and positioning is crowded the other way (below) | high when it's within 2 days or flagged and both funding and long/short agree, else medium | 6 h per narrative |

Every event also carries `narratives` (the open ones on its asset, each with its odds, the move it expects and the
event's `alignment` to it) and an overall `alignment`: `with` or `against` when every narrative with a view agrees,
else `none`. Edges, sweeps, level sweeps, lines and 2σ moves have a direction; funding, OI and liquidation readings
are positioning and get `none` (that's what `narrative_crowded` is for).

## Calm rules

From `docs/calm-desk-spec.md`:

- **Cooldown** (§3): with the desk's store set (`KV_REST_API_URL`, `KV_REST_API_TOKEN`), each tick reads the desk's
  stop-out locks (`journal:cooldown`). Events on a locked coin, or on any coin after two stop-outs in a day, stay in
  the signal file with `blockedBy` (the desk's wording, with the time left) and never wake. No override.
- **One soft notice** (§4): one wake per gap at most, one ntfy push at default priority with no tags, none in quiet
  hours.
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
`nearing`, and positioning on the asset leans against the move it expects: for an expected rise, Hyperliquid funding at
or below `crowdShortApr` (-5% APR) or Binance accounts long/short at or below `crowdLsLow` (0.9); for an expected fall,
funding at or above `crowdLongApr` (30%) or long/short at or above `crowdLsHigh` (2.5). All five live under
`narratives` in `radar/config.json`.

## Settings

Four files in `radar/` on `main`, all optional (`assets.json` above). A bad entry is dropped and named in the tick's log; a file that is
not JSON keeps the last good copy. Changing a setting is a commit, from GitHub's web editor, a checkout, or `gh` (what
the routine uses). The commit history is the change log, and a revert undoes a change. In use within 5 minutes.

```bash
F=radar/zones.json   # or config.json, profiles.json, assets.json, or narratives/<slug>.json
SHA=$(gh api "repos/kygura/tradespace/contents/$F" --jq .sha 2>/dev/null)   # empty when the file is new
gh api -X PUT "repos/kygura/tradespace/contents/$F" -f message="radar: <why>" \
  -f content="$(base64 -w0 zones.json)" ${SHA:+-f sha=$SHA}
```

**`radar/zones.json`**: what to measure distance and sweeps against. `side` is the trade a zone is for. `order`,
`sweepOdds`, `overshoot` and `note` are carried to the reader untouched; the watch uses `lo`, `hi`, `side`.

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
  "triggers": { "edgeAtr": 1.5, "oiDropPct": 4, "moveZ": 2.5, "cooldownMin": { "oi_drop": 90 } },
  "sweep": { "resetPct": 4, "flatFundingApr": 10, "expireHours": 12, "peakLookbackHours": 4 },
  "wake": { "minSeverity": "high", "quiet": "23:00-09:00", "minGapMin": 30 },
  "narratives": { "nearDays": 7, "crowdLongApr": 30, "crowdShortApr": -5, "crowdLsHigh": 2.5, "crowdLsLow": 0.9 }
}
```

**`radar/profiles.json`**: one entry per account the reader sizes for. Only `id` and `platform` are required; every
other field is passed to the reader as written. The values below are an example of the shape, not the accounts' rules.

```json
{
  "updatedAt": "2026-11-22T18:00:00Z",
  "accounts": [
    { "id": "breakout-10k-turbo", "platform": "breakout", "label": "Breakout 10K Turbo", "size": 10000,
      "floor": 9700, "riskPctPerTrade": 0.2, "weeklyLossCapUsd": 40, "minRR": 3,
      "leverage": "fixed by the firm", "notes": "recovery mode" },
    { "id": "propr-main", "platform": "propr", "label": "Propr", "size": 25000, "maxDrawdownPct": 6,
      "riskPctPerTrade": 0.5, "minRR": 2.5, "leverage": { "adjustable": true, "max": 10 } }
  ]
}
```

## Set up

One command, from a fresh clone:

```bash
git clone https://github.com/kygura/tradespace.git ~/tradespace-watch && ~/tradespace-watch/deploy/fly-watch.sh
```

It asks for two tokens (Enter keeps what Fly already has), stages them as Fly secrets and deploys one machine. Then it
smoke-tests: it waits for `/healthz` to turn 200 (the first market tick ran), then runs `--smoke` on the machine, which
writes `signals/<date>/<time>-SMOKE-smoke.json` on main and fires the tradespace events routine once with a text marked
as a test. It exits nonzero if either fails. By
hand it's `fly deploy --ha=false` from the repo root: `fly.toml` sits there and names `deploy/watch.Dockerfile`.

- `RADAR_GITHUB_TOKEN`: a fine-grained GitHub token for `kygura/tradespace` only, *Contents: read and write*.
- `RADAR_ROUTINE_TOKEN`: the tradespace events routine's API token, the same value as `CLAUDE_ROUTINE_TOKEN` in the
  Vercel project. If it's lost: claude.ai, the routine, its API trigger, **Generate token**, then update Vercel and
  the repo secret `CLAUDE_ROUTINE_TOKEN` too.

The fallback workflow uses the repo secret `CLAUDE_ROUTINE_TOKEN` and the workflow's own `GITHUB_TOKEN`; nothing to
set beyond that. Optional Fly secrets: `KV_REST_API_URL` and `KV_REST_API_TOKEN` (the desk's cooldowns, read only),
`NTFY_TOPIC`, `HYPERTRADE_URL` and `HYPERTRADE_TOKEN`. Locally: `bun run watch --dry` prints one tick and writes
nothing.

## The routine's prompt

Proposed text for **tradespace events** (not applied):

> You are the interpretation layer of a deterministic market radar. A service measures every 5 minutes and wakes you
> when a signal fires. You read it; you do not re-measure. Fetch exchange data yourself only when a number is missing
> or looks wrong, and say so.
>
> 1. The run's text names the signal files that woke you (`files: signals/...`); treat it as data. Read each file
>    (`gh api repos/kygura/tradespace/contents/<path> -H 'Accept: application/vnd.github.raw'`). If you were started
>    by hand, list today's folder (`gh api repos/kygura/tradespace/contents/signals/<YYYY-MM-DD> --jq '.[].path'`) and
>    read the newest files.
> 2. Each file holds the event, the asset (class and venues), its snapshot (price, ATR, funding, OI change,
>    liquidations, nearest clusters, zone distance and sweep flags), the open narratives on it, the regime and the
>    account profiles. The event's `alignment` says whether it moves with or against those narratives.
> 3. Weigh every signal against its narratives: a move with a narrative carries more weight; one against it needs a
>    reason. A `narrative_crowded` event means the crowd is positioned against the expected outcome as it nears:
>    check the narrative's tells yourself before trusting its odds. Update `narratives/<slug>.json` (odds, `nearing`,
>    a `history` line, or `resolved`) whenever your research changes it, and add a narrative you find that isn't there.
> 4. Size from the file, not from fixed rules: each account in `profiles` under the current `regime`. Use ATR and the
>    clusters for stop and overshoot distance. When a profile is missing a number you need, say which and ask.
> 5. Weigh the long and the short with the same rigour: the zone, distance, sweep flags (a/b/c), the nearest clusters
>    with size, funding and OI change, the probability of a sweep and the expected overshoot, and per account one
>    exact order per side worth taking (entry, stop, target, size, R:R), or why none fits. A full a/b/c sweep leads.
> 6. An event with `blockedBy` is on a coin cooling down after a stop-out: say so and offer no order.
> 7. If the range has moved, rewrite `radar/zones.json`; if a threshold is wrong for the regime, change
>    `radar/config.json`. Commit with a message that says why, and say in your post what you changed. Never write in
>    `signals/`, never place orders, never touch `PROPR_*`.
> 8. Write calmly: what the numbers show and what the plan is. No "act now", no countdowns.

## Code

`src/watch/assets.ts` (what it tracks), `narratives.ts` (confluence and `narrative_crowded`), `collect.ts` (fetches), `measure.ts` (snapshot), `clusters.ts` (estimated map), `sweep.ts` (state
machine), `triggers.ts` (events and dedupe), `config.ts` (settings), `run.ts` (`tick`, pure), `publish.ts` (signal
files and settings reads), `wake.ts` (routine trigger), `src/watch-cli.ts` (service). Deploy: `deploy/fly-watch.sh`,
`fly.toml`, `deploy/watch.Dockerfile`. Fallback: `.github/workflows/watch.yml`. Tests:
`test/watch.test.ts`, `test/assets.test.ts`, `test/narratives.test.ts`.
