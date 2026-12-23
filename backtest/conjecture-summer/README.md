# The summer, replayed through the conjecture code

BTC, 5 June to 22 September 2026, hour by hour. The catalogue, the judge, the upkeep and the trailed stop are the live
code (`src/desk/conjecture.ts`). Run: `bun backtest/conjecture-summer/replay.ts` (writes `results.json`).

A fixed rule stands in for the model: opposite the crowd, the first fact that speaks for that side, the nearest on-chain
level the order can rest at, the nearest level past it that clears the stop rules as the kill, no take-profit. It is not
what the model would have written. It shows what the code lets through and what happens next.

**B** rests at the on-chain level at once. This is what the desk does. **A** waits for the confirmation, then rests at the
level that confirmed. Results in R (1R is the risk to the first stop), after 0.14% round-trip costs and funding.

| | Written | Filled | Positive | Sum |
| --- | --- | --- | --- | --- |
| B, daily | 5 | 3 | 3 | +9.42R |
| B, weekly | 4 | 2 | 1 | +1.40R |
| A, daily | 13 | 2 | 0 | -1.47R |
| A, weekly | 7 | 1 | 0 | -0.76R |

## Every trade that filled

| Plan | Side | Filled | Entry | Kill | Not priced in | How it ended | Best reached | R |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B 1d | short | 15 Jun | 66,420 | 70,000 | 8.7% under recent buyers' cost | trailed stop 64,881, 14 Jul | 2.4R | +0.51 |
| B 1d | long | 28 Jul | 63,070 | 61,000 | ETF inflow over 5 sessions | trailed stop 76,519, 1 Sep | 8.9R | +6.21 |
| B 1d | long | 11 Sep | 76,439 | 73,000 | ETF inflow over 5 sessions | open at the end, 86,043 | 3.2R | +2.70 |
| B 1w | short | 15 Jun | 66,420 | 73,000 | as the daily one | trailed stop 67,446, 19 Aug | 1.3R | -0.04 |
| B 1w | long | 11 Sep | 76,439 | 70,000 | as the daily one | open at the end, 86,043 | 1.7R | +1.44 |
| A 1d | long | 23 Jul | 65,587 | 61,000 | ETF inflow over 5 sessions | trailed stop 63,576, 28 Jul | 0.1R | -0.47 |
| A 1d | short | 10 Aug | 64,170 | 69,000 | 4.6% under recent buyers' cost | kill, 19 Aug | 0.3R | -1.00 |
| A 1w | short | 29 Jun | 60,000 | 69,000 | 13.7% under recent buyers' cost | trailed stop 67,446, 19 Aug | 0.3R | -0.76 |

The rest never filled: the crowd flipped, the fact stopped being true, the stop would have been too wide, or the order
expired. `results.json` has each one.

## What this does and does not show

- Three daily fills are not a sample. One long, 28 July, is two thirds of B's daily total. BTC rose about 35% over the
  window, which helps any long left without a take-profit. The weekly rows are mostly the daily ones again.
- The stop alone gave back a lot: the best trade reached 8.9R and the stop paid 6.2R; the June short reached 2.4R and paid
  0.5R. That gap is what the owner's own exit is for.
- Every daily B trade reached 2R, so a fixed 2R target would have made about 6R where the trailed stop made 9.4R. The
  difference is the July long.
- A lost here because by the time price and open interest confirmed, the entry was several percent worse, or the stop too
  wide to take.

## Where hindsight can leak in

- The model that wrote this code was trained on data that covers the summer, and it had seen these prices and an earlier
  version of this replay before the rule was final.
- One rule changed after a first run of this replay: an ETF figure now counts for 144 hours, not 120. A Friday figure
  before a Monday holiday has no successor for about 132 hours, so 120 cancelled an order over Labor Day. Before the change:
  B daily +10.31R, B weekly +1.36R, A daily +1.44R, A weekly +0.49R. A changing sign on one setting is how thin this is.
- Bitview values are as computed today. The series are derived from the chain and should not change much, but earlier
  versions were not kept, so that was not checked.
- Publication times are assumed: a day's on-chain figure usable 30 hours after that day opened, an ETF session 36 hours.
- Open interest is Binance's. Hourly bars before 29 May are Binance futures, Hyperliquid's after. There is no liquidation
  history, so the crowd is read without it.
- Narratives and calendar events are left out: the repo keeps none from before late November.
- Fills assume the limit trades in full when the hour's range touches it.

The clean test is forward: dry conjectures are followed on paper from the day this is merged.
