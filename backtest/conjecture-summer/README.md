# The summer, replayed through the conjecture code

BTC, 5 June to 22 September 2026, hour by hour. The catalogue, the judge, the upkeep and the trailed stop are the live
code (`src/desk/conjecture.ts`). Run: `bun backtest/conjecture-summer/replay.ts` (writes `results.json`).

A fixed rule stands in for the model: opposite the crowd, the first fact that speaks for that side, the nearest on-chain
level the order can rest at, the nearest level past it that clears the stop rules as the kill, no take-profit. It is not
what the model would have written. It shows what the code lets through and what happens next.

**B** rests at the on-chain level at once, except a short that needs its timing (below). This is what the desk does. **A**
always waits for the confirmation, then rests at the level that confirmed. Results in R (1R is the risk to the first stop),
after 0.14% round-trip costs and funding.

| | Written | Filled | Positive | Sum |
| --- | --- | --- | --- | --- |
| B daily, longs | 4 | 2 | 2 | +8.91R |
| B daily, shorts | 4 | 1 | 0 | -1.00R |
| B weekly, longs | 3 | 1 | 1 | +1.44R |
| B weekly, shorts | 4 | 1 | 0 | -0.91R |
| A daily, longs | 6 | 1 | 0 | -0.47R |
| A daily, shorts | 4 | 1 | 0 | -1.00R |
| A weekly, longs | 3 | 0 | | 0 |
| A weekly, shorts | 4 | 1 | 0 | -0.91R |

## Every trade that filled

| Plan | Side | Filled | Entry | Kill | Not priced in | How it ended | Best reached | R |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B 1d | long | 28 Jul | 63,070 | 61,000 | ETF inflow over 5 sessions | trailed stop 76,519, 1 Sep | 8.9R | +6.21 |
| B 1d | long | 11 Sep | 76,439 | 73,000 | ETF inflow over 5 sessions | open at the end, 86,043 | 3.2R | +2.70 |
| A and B 1d | short | 29 Jun | 60,000 | 63,000 | 13.7% under recent buyers' cost, and ETF outflow | kill | 0.7R | -1.00 |
| B 1w | long | 11 Sep | 76,439 | 70,000 | ETF inflow over 5 sessions | open at the end, 86,043 | 1.7R | +1.44 |
| A and B 1w | short | 29 Jun | 60,000 | 67,000 | as the daily one | kill | 0.3R | -0.91 |
| A 1d | long | 23 Jul | 65,587 | 61,000 | ETF inflow over 5 sessions | trailed stop 63,576, 28 Jul | 0.1R | -0.47 |

The rest never filled: the crowd flipped, a fact stopped being true, or the order expired. `results.json` has each one.

## What the second reason changed

Price under recent buyers' cost can no longer carry a short alone. Before and after, same rule and data:

| Shorts | Before | After |
| --- | --- | --- |
| B daily | 1 filled, +0.51R | 1 filled, -1.00R |
| B weekly | 1 filled, -0.04R | 1 filled, -0.91R |
| A daily | 1 filled, -1.00R | 1 filled, -1.00R |
| A weekly | 1 filled, -0.76R | 1 filled, -0.91R |

- Filled longs are the same in every plan, with the same results.
- That fact leaned short in 1,816 of 2,629 hours (69%). With a second reason, 1,212 (46%): a third fewer, and in all of them the
  second reason was another fact.
- Requiring the second reason alone would have left the B trades as they were. What changed them is that a short away from
  the range top now waits for its confirmation. The 15 June short, which rested and filled at 66,420, was cancelled while it waited; the
  29 June one confirmed at 60,000 and was stopped.
- **The range-top half was never tested.** Price was not once within a daily ATR of an unbroken 12-week high.

## What this does and does not show

- Two or three daily fills are not a sample. One long, 28 July, is most of B's total. BTC rose about 35% over the window,
  which helps any long left without a take-profit and hurts shorts. The weekly rows are mostly the daily ones again.
- The stop alone gave back a lot: the best trade reached 8.9R and the stop paid 6.2R. That gap is what the owner's own exit
  is for.

## Where hindsight can leak in

- The model that wrote this code was trained on data that covers the summer, and it had seen these prices and an earlier
  version of this replay before the rule was final.
- Two rules changed after a first run of this replay. The second reason for shorts came from the owner, before its result was
  known. The other: an ETF figure now counts for 144 hours, not 120. A Friday figure
  before a Monday holiday has no successor for about 132 hours, so 120 cancelled an order over Labor Day. Before the change:
  B daily +10.31R, B weekly +1.36R, A daily +1.44R, A weekly +0.49R; right after it: +9.42R, +1.40R, -1.47R and -0.76R. A changing sign on one
  setting is how thin this is.
- Bitview values are as computed today. The series are derived from the chain and should not change much, but earlier
  versions were not kept, so that was not checked.
- Publication times are assumed: a day's on-chain figure usable 30 hours after that day opened, an ETF session 36 hours.
- Open interest is Binance's. Hourly bars before 29 May are Binance futures, Hyperliquid's after. There is no liquidation
  history, so the crowd is read without it.
- Narratives and calendar events are left out: the repo keeps none from before late November.
- Fills assume the limit trades in full when the hour's range touches it.

The clean test is forward: dry conjectures are followed on paper from the day this is merged.
