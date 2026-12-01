# The 2025 flip inside prop drawdown rules

Companion to `docs/five-year-plan.md`. It replays the PR 66 calendar (short Jan to Mar, long from the April bottom,
out Jul to Sep) on a $100K prop account under each firm's rules, to see what survives a 3-5% daily limit and a
3-8% max loss.

## Run

```
bun run src/plan/prop-flip.ts     # 288 variants -> results.json, prints the table (saved in table.txt)
bun run src/plan/dry-powder.ts    # payouts stacked as cash before the bull (saved in dry-powder.txt)
```

## Data

`candles_4h_2025.csv`: BTC, ETH, SOL USDT perpetuals on Binance, 4h, 25 Dec 2024 to 6 Oct 2025 (1,710 bars), taken
from the project's candle store. HYPE is left out: no 4h history here, Propr caps it at 2x / $150K and Breakout fixes
it at 3x. Weights rescaled from PR 66: BTC 47%, ETH 29%, SOL 24%.

Note: PR 66's own input (`backtest/data/daily_2025.csv`) sits under a gitignored `data/` path, so PR 66 can't be rerun
from the repo as it stands. This folder avoids `data/` for that reason.

## Rule sets

| Name | Daily loss | Max loss | Costs |
|---|---|---|---|
| `propr-2step` | 5% of start-of-day balance, checked on equity | 8% trailing equity high, capped at start | 0.045% taker, funding 12%/yr (longs pay, shorts receive) |
| `propr-classic` | 3% | 6% static | same |
| `kraken-starter` (= Breakout Classic) | 3% | 6% static | 0.04% taker, swap 0.033%/day both sides |

## Method

- Calendar: shorts in thirds on Jan 3 / 10 / 17 (00:00 UTC open), covered Apr 1. Longs in thirds Apr 2 / 9 / 16, or
  `ladder`: bids 10 / 20 / 30% under the Mar 31 close through April, unfilled rest bought May 1. Exits 1/3 Aug 1,
  1/2 of the rest Sep 1, the rest Oct 1.
- Size: each add is sized so the loss at all stops stays within 80% of min(daily limit x day balance, room to the
  max-loss floor). Same rule as `docs/account-plan.md`.
- `reentry`: a stopped coin re-enters next bar under the same sizing rule while its phase is open.
- `pyramid`: every Monday after the third tranche and before the first exit, trail stops to price x (1 -/+ stop) and
  add up to the budget the open profit allows.
- Breach test on every 4h bar: worst-case equity (lows for longs, highs for shorts) against the daily line and the
  floor. Any touch ends the account.

## Limits

- One year, one calendar, a strongly trending year. 4h bars: intrabar order of stops and breaches is assumed worst case.
- Stops fill at the stop unless the bar opens through it (then at the open). No slippage beyond that, no partial fills.
- Funding on Propr is a flat 12%/yr, not the 2025 hourly series.
- The farming / "large unrealised swings" clause and the Breakout strategy-change ban aren't modelled; the table
  reports the worst one-day swing so the risk can be judged.
