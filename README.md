# perp-radar

A proactive radar for crypto perps. Every run it reads public market data, looks for the dislocations that make an asymmetric trade, and proposes at most three ideas, each with an entry, a structural invalidation, a target and the R:R between them. It never places orders and needs no keys.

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

Three ways, cheapest first:

1. **The Claude routine** that already runs at 9:13, 13:13, 17:13 and 21:13 (Canary time) can run this scan and post what it finds.
2. **Your own machine**: cron `13 */6 * * * cd perp-radar && bun run scan --notify`.
3. **GitHub Actions** (on): `.github/workflows/scan.yml` runs at 09:13, 13:13, 17:13 and 21:13 UTC, about 120 Actions minutes a month, and can also be started by hand. Each run's table is in the run's summary and its JSON in the run's artifact. Add `NTFY_TOPIC` as a repo secret to get pushes.

## Output

`out/latest.json` is a `Report` (`src/types.ts`): `ideas`, `watch`, per-coin `signals` and `features`, and a `venues` line saying which sources answered. `samples/` holds the first live run (13 Nov 2026, from GitHub Actions: Binance and Bybit refused the US runner, Hyperliquid and OKX answered).
