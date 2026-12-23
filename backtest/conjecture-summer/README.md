# The summer, replayed through the conjecture code

BTC, 5 June to 22 September 2026, hour by hour. The catalogue, the judge, the upkeep and the trailed stop are the live
code (`src/desk/conjecture.ts`). Run: `bun backtest/conjecture-summer/replay.ts` (writes `results.json`).

**This checks the mechanics. It is not evidence for a strategy, and nothing in the code was set from its results.** A fixed
rule stands in for the model, with its own opinions on which side a reading favours (`VIEWS` in `replay.ts`). Those live only
in that file: the live code has none. The model would have written something else.

## What it showed about the mechanics

- Every part was read at its own date, orders rested, moved, were cancelled and filled, and stops trailed only tighter.
- It found three faults, now fixed: a kill price had already passed was accepted, a kill inside the zone was accepted, and an
  order written at the edge of reach was cancelled an hour later when the ATR wobbled.

## What happened

After 0.14% round-trip costs and funding, in R (1R is the risk to the first stop). **B** enters `at_level`, **A**
`on_confirmation`. Horizon 14 days on 1d, 28 on 1w; every reading over 7 days.

| | Longs written | Filled | Sum | Shorts written | Filled | Sum |
| --- | --- | --- | --- | --- | --- | --- |
| B daily | 6 | 2 | +5.16R | 3 | 1 | -1.00R |
| A daily | 5 | 2 | -2.13R | 3 | 2 | -1.49R |
| B weekly | 2 | 1 | +3.04R | 1 | 0 | 0 |
| A weekly | 1 | 1 | +2.94R | 1 | 0 | 0 |

Eight fills are not a sample. One long, 28 July (+6.21R), is more than all of B daily, both weekly longs were still open at the
end, and BTC rose about 35% over the window. `results.json` has every conjecture, filled or not.

## Where hindsight can leak in

- The model that wrote this code was trained on data that covers the summer, and had seen these prices and earlier versions
  of this replay. The stand-in's opinions were written by it too.
- Earlier versions of this file reported other results under rules that have since been removed: fixed sides and thresholds
  per fact. They are in the git history.
- Bitview and CoinMetrics values are as computed today. Earlier versions were not kept, so revisions were not checked.
- Publication times are assumed: a day's on-chain figure usable 30 hours after that day opened, an ETF session 36 hours.
- ETF flows here are bitcoin-data's, in BTC. The desk reads Farside, in dollars. Earlier versions labelled them dollars.
- The trapped-side map is rebuilt from funding and open interest (Binance's), without liquidations. Hourly bars before 29 May
  are Binance futures, Hyperliquid's after.
- The second source for cost levels is not replayed. Narratives and calendar events are left out: the repo keeps none from
  before late November.
- Fills assume the limit trades in full when the hour's range touches it.

The clean test is forward: dry conjectures are followed on paper from the day this is merged.
