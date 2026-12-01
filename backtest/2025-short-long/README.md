# 2025 flip: short Jan to Mar, long the April bottom, out by summer

$2.5M on Jan 1, 2025. BTC, ETH, SOL and HYPE perps on Hyperliquid. Shorts from early January, covered at the end of March, longs from the April bottom, closed in thirds on Jul 31, Aug 31 and Sep 30.

Run it again with `bun run backtest:flip`. The engine is `src/backtest/flip.ts`, the runner `src/backtest/flip-cli.ts`, the tests `test/backtest-flip.test.ts`.

## Headline (base case: shorts 2x, longs 3x, calendar timing)

| | Isolated margin | Cross margin |
|---|---|---|
| Final equity (Sep 30) | $10.98M | $15.45M |
| P&L | +$8.48M (+339%) | +$12.95M (+518%) |
| Short legs / long legs | +$0.77M / +$7.71M | +$1.66M / +$11.29M |
| Max drawdown, daily closes | 33.8% (Jan 9 to Jan 31, -$1.03M) | 26.4% (Jun 10 to Jun 22, -$4.54M) |
| Max drawdown, worst intraday wicks | 39.1% | 35.0% |
| Liquidations | SOL short on Jan 19 (-$504K), HYPE long on Apr 7 (-$162K) | none |
| Closest to liquidation | HYPE long 6% away, Apr 6 | every leg 34% against you at once, Apr 15 |
| Funding paid, net | $707K | $1.08M |
| Fees + slippage | $31K | $41K |

Spot buy and hold at the same weights: $3.15M (+26%), with a 44% drawdown. USDC: $2.50M.

Charts: [equity](charts/equity.svg), [drawdown](charts/drawdown.svg), [margin](charts/margin.svg), [distance to liquidation](charts/liq-distance.svg), [prices](charts/prices.svg). Every variant: [RESULTS.md](RESULTS.md).

## The two moments that decide it

1. **SOL squeeze, Jan 18-19.** SOL ran from 185 (Jan 9) to a 295 wick on Jan 19. The 2x isolated SOL short averaged 200.8 and was liquidated, losing its $500K margin. That one leg turned the short phase from +$1.66M (cross) into +$0.77M (isolated). Shorts in January had to sit through BTC at 112K on Jan 20 and HYPE at 28 on Jan 31 before the trend paid.
2. **April 7 tariff crash.** The first long tranche went on Apr 1, before the bottom. HYPE wicked to 9.31 on Apr 7 (-28% from the Mar 31 close) and liquidated the 3x isolated HYPE tranche. At 5x, ETH and SOL went too.

Cross margin survives both because the winning legs fund the losing one. Its worst day (Apr 15, after all three long tranches were on) still had a 34% buffer on every leg moving against you together.

## Collateral per position (base case)

Posted = initial margin at entry. Needed = the smallest margin that would have kept the leg above maintenance at its worst wick, funding included.

| Leg | Avg entry → exit | Peak notional | Posted (isolated) | Needed | Worst unrealised | Net P&L (cross) |
|---|---|---|---|---|---|---|
| BTC short 2x | 96,426 → 82,520 | $2.20M | $1.00M | $341K | -$324K, Jan 20 | +$328K |
| ETH short 2x | 3,325 → 1,821 | $1.31M | $625K | $100K | -$76K, Jan 17 | +$579K |
| SOL short 2x | 200.8 → 124.5 | $1.31M | $500K | $505K | -$472K, Jan 19 | +$386K |
| HYPE short 2x | 22.24 → 13.01 | $0.92M | $375K | $228K | -$213K, Feb 14 | +$364K |
| BTC long 3x | 81,487 → 112,662 | $7.35M | $1.66M | $285K | -$243K, Apr 9 | +$1.57M |
| ETH long 3x | 1,636 → 4,077 | $7.39M | $1.04M | $381K | -$349K, Apr 9 | +$4.38M |
| SOL long 3x | 118.4 → 193.8 | $4.33M | $831K | $233K | -$206K, Apr 7 | +$1.43M |
| HYPE long 3x | 13.00 → 43.45 | $7.03M | $624K | $212K | -$189K, Apr 7 | +$3.91M |

Posted and needed for the longs are the cross run's (its long book is bigger because it kept the SOL short). In isolated, the HYPE long's first tranche had $162K posted and needed $167K on Apr 7, so it died by about 3%. The SOL short needed $505K against $500K posted.

Margin pressure across the book: initial margin in use peaked at 134% of equity on Jan 21 in cross (no free collateral, so nothing new could be opened), while maintenance over worst-wick equity never went above 7.5%. The long legs' peak notionals add up to about $26M; equity peaked at $17.0M on Aug 13.

## Leverage variants (calendar timing)

| Short / long | Isolated final | Isolated intrabar DD | Cross final | Cross intrabar DD | Cross worst liq distance |
|---|---|---|---|---|---|
| 1x / 2x | $9.35M | 30.1% | $9.36M | 30.2% | 50.6% |
| 1x / 3x | $11.17M | 35.1% | $12.37M | 35.0% | 34.2% |
| 2x / 2x | $9.18M | 39.1% | $11.69M | 33.8% | 34.4% |
| **2x / 3x** | **$10.98M** | **39.1%** | **$15.45M** | **35.0%** | **34.2%** |
| 2x / 5x | $13.74M | 39.1% | $22.98M | 43.1% | 21.1% |
| 3x / 3x | $13.10M | 47.9% | $18.53M | 49.4% | 19.6% |
| 3x / 5x | $16.40M | 47.9% | $27.56M | 49.4% | 19.6% |

Isolated 1x/5x and 2x/5x lose the HYPE, ETH and SOL longs in the first week of April. 3x shorts add 9 to 14 points of intrabar drawdown for +$0.8M on the short phase.

## Timing variants (2x / 3x)

- **Calendar** (base): shorts Jan 2, 9, 16; cover Mar 31; longs Apr 1, 8, 15. Final $10.98M isolated, $15.45M cross.
- **Ladder longs**: bids 10%, 20% and 30% under each coin's Mar 31 close, live Apr 1-30, anything unfilled bought at the Apr 30 close. ETH, SOL and HYPE filled two rungs, BTC none (its April low was 9.8% down). No HYPE liquidation. Final $11.58M isolated, $14.74M cross.
- **Hindsight** (upper bound, not tradable): short each coin's highest January close, cover and go long at its lowest Mar-Apr close, sell its highest Jul-Sep close. Final $29.4M, 33.6% intrabar drawdown, no liquidations.

## Defaults and assumptions

- Weights BTC 40%, ETH 25%, SOL 20%, HYPE 15%. Each phase sizes off the equity at its first entry; three equal tranches per phase.
- Fills at the daily close (UTC). Taker fee 4.5 bp. Slippage per side: BTC 2, ETH 3, SOL 5, HYPE 10 bp.
- Maintenance margin: BTC 1.25%, ETH 2%, SOL 2.5%, HYPE 5% (half the initial margin at Hyperliquid's max leverage; HYPE's is an assumption).
- Funding: Hyperliquid's hourly rates summed per day, applied to the day's notional. Positive pays from longs to shorts. The weighted average over Jan-Sep was about 12% a year, so the shorts collected a little and the longs paid most of the $0.7M to $1.1M.
- Liquidation is tested on each day's adverse extreme (low for longs, high for shorts). Isolated loses the leg's whole margin. Cross checks every leg at its own worst wick on the same day, which is stricter than reality.
- Long exits: a third of what's open on Jul 31, half of the rest on Aug 31, the rest on Sep 30.

## Data

`backtest/data/daily_2025.csv`: Hyperliquid perp prices (4h candles rolled up to daily) and funding, Dec 2024 to Oct 2025.

- BTC, ETH and SOL closes match OKX within a median of 4 to 5 bp (max 23 bp, one SOL day at 190 bp).
- HYPE has no OKX market, so it was checked against CoinGecko on Jan 3, Apr 8 and Sep 1 (within 0.3%).
- Wicks are Hyperliquid's own perp prints, which can run past spot.

## What this doesn't capture

- Daily bars. A 1h or tick path could liquidate an isolated leg the daily high and low didn't show, or the reverse.
- Hyperliquid's partial liquidations and the insurance fund's backstop. The engine liquidates a whole leg at once.
- Depth. $7M of HYPE notional at 3x is a large share of its 2025 book; 10 bp of slippage is a guess.
- Cross-margin liquidation losses are split across legs by weight, so per-leg numbers in a cross liquidation are approximate (none happened at 2x/3x).

## In Tradespace

`branch-calendar.json` and `branch-hindsight.json` load in Branches. The Branches model is thinner: one entry per step, a flat 12% funding charge, no liquidation. It gives $12.7M for the calendar plan (49% drawdown) and $20.6M for hindsight, which times every coin off BTC's dates.

## Trade-offs to decide

- **Cross vs isolated.** Cross made $4.5M more and never got within 34% of liquidation. The cost: one bad leg can take the whole $2.5M with it, which isolated rules out.
- **Leverage on longs.** 3x to 5x adds $7.5M in cross and moves the worst-case buffer from 34% to 21%. In isolated, 5x loses three legs in the April crash.
- **Short leverage.** 1x shorts give up about $0.8M in cross but no short gets liquidated in either mode.
- **Entry timing.** Starting longs on Apr 1 caught the crash. Laddered bids under the Mar 31 close did as well or better and kept every isolated long alive.

My read, for you to weigh: cross 2x/3x with laddered longs keeps most of the return with a 34% buffer at the worst moment. If you'd rather keep each coin's risk walled off, isolated 1x shorts with laddered 3x longs had no liquidations ($11.79M final, 36.6% intrabar drawdown, worst leg 24% from liquidation). Post at least the "needed" column above, plus a buffer.
