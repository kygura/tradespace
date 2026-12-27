# RETIRED 27 Dec 2026: the account plan's levels and figures of November 2026

Not a plan, and no job reads it. Taken out of `docs/account-plan.md` on 27 Dec 2026 in its own words;
only the headings and the first two bullets under Cycle hold were trimmed. Everything here is from 25 and 26 Nov 2026 unless a line names another day. BTC wicked to 40.8K on
5 Dec 2026, through every rung and the stop below, and the ladder in the five-year goal was replaced on 7 Dec (PR 73).
What stands now is in the goal, the setups inbox, the frames and `radar/zones.json`.

## Propr's reserve

Read 25 Nov 2026 from DefiLlama (summary):
- Fees about $1.3M a month, $5.9M since launch.
- Revenue after payouts $1.7M since launch, a small loss in October, about $34K over the last 30 days.
- Propr publishes no total reserve. Backing: a $1.5M seed round and SwissBorg as a backer.
- Earlier reads in this project: $262.5K on 14 Nov (payoutjunction), $48K in the 22 Nov range note.

## Propr Max, the figures behind the verdict

- No core slot. Max trades indices, gold and oil only; for multi-day holds the 3% daily limit caps leverage near 0.5x
  on Nasdaq and 0.75x on the S&P while volatility is this high, so the 40x is never used and the 10% target needs a
  cycle-sized move.
- The regular Propr challenges already trade S&P and Nasdaq at 10x and gold at 8x next to crypto, so Max adds no reach.
- Max cannot hedge the crypto book: Propr bans hedges across Propr accounts and against outside accounts.
- The only fit: a small weekend-dislocation account. Index and gold perps price off the Hyperliquid book over the
  weekend and snap back to the real market at Sunday 23:00 UTC. Fading a weekend overshoot back toward Friday's close
  fits his dislocation style. Only after a Propr reserve check, and only if he wants a separate weekend playbook.
- Signal use without Max: a Nasdaq capitulation, or the 30-session BTC and Nasdaq correlation dropping under 0.3, as
  a sign BTC is setting its own pace. These are read for the crypto book whether or not Max is held.

## Cycle hold: sizing and levels

Leg-down odds and zones: `docs/theses/btc-next-leg-2026-11-26.md`.

- A hold at 0.2-0.4x of the account with leverage set at 2-3x keeps liquidation far past the stop.
- Funding in a hot bull can run well above 10% a year, which at 0.3x is about 3%+ of the account a year against the
  static floor.

### Worst days, for sizing (BTCUSDT 4h candles Jan 2024 to Sep 2026, project file `trading/velas`)
Worst open-to-low days: -16.5% (10 Oct 2025), -15.9% (5 Aug 2024), -14.9% (5 Feb 2026). 1 day in 100 is worse than
-8.6%. A hold sized for a 17% day survives every day in that set; a stop does the same job if it fills.

### Size per account (speculation)
Open loss at the stop kept to 80% of the limit, for slippage. Stop in the gap near 44.6K, about 12.7% under the
average of the three bottom tranches (53.3K, 51.3K, 48.0K, average about 51.1K).
| Account | Open-loss limit | Hold at the stop | On 100K | On 200K |
|---|---|---|---|---|
| 1-Step Classic or Turbo | 3% | ~0.19x | ~$19K BTC | ~$38K BTC |
| 2-Step (funded) | 5% | ~0.31x | ~$31K BTC | ~$62K BTC |
Turbo holds the same as Classic (same 3% daily); its 3% static floor only bites on realized losses and funding.
2-Step is the hold account: 5% daily, cheaper (200K $1,499 vs Classic $1,998), but two phases (5% then 10%), and on
the funded stage the 8% max loss trails the equity high until it reaches the start balance.

### Adding as it works
Each add must keep the open P&L at the stop above -80% of the limit. Raise the stop on higher lows, then add.
Example, Classic 100K: 0.19x at 51.1K. At a 66K reclaim the gain is about +$5.5K. Stop raised to 58K leaves +$2.6K
locked at the stop, so an add at 66K with the same 58K stop can be about $40K. Total about 0.6x, all from open profit.

## Playbook (his orders, his purchases)
1. **Now, the leg down (updated 21 Dec):** pass the active evaluations (`GET /api/public/accounts`), trading in both
   directions, the same direction on every account. Shorts into 61.7-66K, bounce longs only as trades. Once funded,
   payouts in USDC buy the next evaluations (14 Nov rule: every rung paid from payouts). The Breakout 10K and 25K
   evaluations this step was first written for are breached.
2. **Evaluations to buy, in order:** Propr 2-Step 100K ($749), then 2-Step 200K ($1,499). Caps: $200K in Propr
   challenges at once, $300K funded. No time limit, so a half-passed 2-Step can wait for the dip. `bun run desk path`
   shows how many the payouts cover.
3. **Before the first hold tranche:** close every crypto short on every account.
4. **Bottom build on the funded Propr accounts:** 53.3K (40%), 51.3K (30%), 48.0K (30%), stop 44.6K, sized from the
   table. Leverage set 2-3x. If only the first tranche fills and price turns, keep it and add on higher lows.
5. **Recovery:** leave gains open, raise the stop, add only within the open-P&L check. Trim when funding runs hot.
6. **Payouts:** the hold account pays out only at a cycle checkpoint (a daily close over 66K, then the prior highs)
   or at once if the Propr reserve read turns bad (reserve falling for a month, payouts capped or delayed). After a
   payout it restarts at base size. The Propr trading account and Breakout keep paying out often.
