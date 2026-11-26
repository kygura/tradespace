# Account plan: Breakout and Propr

Written 25 Nov 2026 from the owner's own words that night. The scan, the "tradespace events" routine, the hourly radar
and the daily brief read this file next to `radar/profiles.json`. It describes what each account is for. It sets no
fixed risk numbers: size from the profile, the regime and the setup (his words, Nov 22: "you should not hard code any
specific risk rules"). Longs and shorts get the same rigour on both accounts.

## Why these accounts at all

His words (Nov 25): "Our plans for making money basically revolve around the business and crypto cycle. You know,
the fact that Bitcoin will likely rise again, and so will the broader crypto market, Ethereum, Hive, Solana, etc."

The core is crypto swings, weekly to monthly, entered at dislocations (thin liquidity, extreme euphoria or fear),
on BTC, ETH, SOL, HYPE and the rest of `radar/assets.json`.

## Roles

His words (Nov 25): "Breakout remains the larger player for those insane swings, while Proper is probably the more it
is more sophisticated and allows for greater flexibility. By sophisticated, I mean you can choose the leverage of your
position, so it at least lets you win, which is why I like it more than Breakout. And its thin reserves make it riskier
too. It's a double bind really, but it's what we have, so we'll have to run with it."

| | Breakout | Propr |
|---|---|---|
| Role | The big swings. Where profit is left to stay and compound. | Control trades: leverage chosen per position, laddered entries at dislocations. |
| Leverage | Fixed by the firm per coin (BTC 10x, ETH and SOL 5x, HYPE, ZEC, XPL 3x, LIT 2x) | Chosen per position, 1x up to Propr's cap (BTC, ETH, SOL 10x; S&P and Nasdaq 10x; gold 8x) |
| Payouts | Left to build; taken when the plan's next rung or a need calls for them | Taken early and often, never left to build up |
| Counterparty | Kraken-owned, deep book | Thin, unpublished reserve (see below) |

The payout split, in his words when it was put to him (Nov 25): "That's part of my plan too, to strain them a little
bit."

What that means for a setup (summary, not his words):
- A setup that needs room and time (a range-low or range-high swing held for days) leans to Breakout.
- A setup that wants an exact leverage, a ladder, or a mix of low and high leverage in one book leans to Propr.
- Both firms ban opposite or offsetting positions across accounts and against outside venues, correlated assets
  included. Same-direction trades on both are allowed. Never frame one account's trade as a hedge of the other's.
- Propr payouts need every position closed and sweep all profit. Plan Propr trades so the account is flat often
  enough to take the payout.

## Propr reserve risk

Read 25 Nov 2026 from DefiLlama (summary):
- Fees about $1.3M a month, $5.9M since launch.
- Revenue after payouts $1.7M since launch, a small loss in October, about $34K over the last 30 days.
- Propr publishes no total reserve. Backing: a $1.5M seed round and SwissBorg as a backer.
- Earlier reads in this project: $262.5K on 14 Nov (payoutjunction), $48K in the 22 Nov range note.

How it is used: a reason to take Propr payouts early and to keep profit on Breakout, never a fixed size cap. When a
fresh read shows payouts capped, delayed or the margin turning negative again, say so with the setup.

## Propr Max: verdict

From "Propr Max vs the crypto cycle plan" (claude.ai doc, 25 Nov). He agreed it is probably not in his interest and
asked for it to be folded into the plan (his words: "I still want it folded in and explored in depth. Just comparing
against our crypto plans.").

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

## Current accounts

Live numbers and open orders are in `radar/profiles.json`. Check them against the owner's latest word before sizing;
he places every order himself.

## Cycle-hold accounts: passed before the dip, held into the bull (added 26 Nov 2026)

His words (Nov 26): "Get a high value account on proper or breakout or multiple ones, so that by the time we buy the
dip, we have accounts that have passed an evaluation and we can hold positions for the upcoming bull cycle."
This is the 14 Nov plan (10K → 100K per firm, evaluations passed before the capitulation) with the hold rules added.
Leg-down odds and zones: `docs/theses/btc-next-leg-2026-11-26.md`.

### Rules that decide whether a funded account can hold for months
Propr read on propr.xyz/rules and /facts (26 Nov, rulebook v1.0.5). Breakout's own pages blocked the browser; its rules
here come from breakoutprop.com/how-it-works plus three review sites (rules checked Sep 1 to Oct 28). The Breakout
Funded Trader Agreement was not readable, so a hold or inactivity clause there is unverified.

| | Breakout | Propr |
|---|---|---|
| Max hold time | None found; weekends allowed | None ("Hold positions over weekends") |
| Inactivity closure | None found (agreement unread) | None; no inactivity fees |
| Floor on funded | Static from start (Classic 6%, Pro 5%, Turbo 3%); profit stays as cushion | 1-Step static (6/5/3%) but back to start after every payout; 2-Step trails 8% from the high, capped at start |
| Daily loss | 3% of the 00:30 UTC balance, on equity | 3% (1-Step) or 5% (2-Step) of the 00:00 UTC balance, on equity |
| Holding cost | Financing 0.033% a day per open position (reviews; base not stated, ~12% a year if on notional) | Funding deducted from balance, uncapped |
| Payout | Positions must be closed (two reviews); profit can stay | All positions closed; full profit sweep |
| Cap | $200K combined (reviews; how-it-works says $100K) | $200K in challenges, $300K funded |
| Grey areas | "Switching strategy after you're funded" banned (copygram, unverified) | "Exceedingly large swings in unrealized P&L" listed as farming; rules can change |

### What that means (speculation, from the rules above)
- The daily limit, not the floor, sets how big a hold can be. At the bottom BTC can move 10–15% in a day, so a hold
  starts near 0.2–0.3x notional on a 6% Classic account (a 7–11% stop at 0.25x costs about 2–3%). Turbo (3% floor)
  holds about 0.1x and is a trading account, not a hold account.
- Account size is what makes the hold worth it. On a 200K Classic, 0.25x is about $50K of BTC; BTC from 48K to 120K
  adds about $75K, roughly 37% of the account, before adding as the cushion grows.
- Breakout is the hold account: static floor, profit stays and becomes cushion, so exposure can be added as the
  position gains. Propr sweeps profit and resets the floor on every payout, so it stays the trading account whose
  payouts buy the next evaluations (matches "Roles" above).
- Propr Classic 2-Step ($200K for $1,499) is the widest funded room on Propr (8% trailing, 5% daily), but takes two
  phases and still sweeps on payout.
- Closing to take a payout ends the hold. Plan holds on Breakout so payouts come from the trading accounts.

### Sequence (his orders, his purchases)
1. Now, during the leg down: pass the running Propr 25K Turbo and trade Breakout 10K Turbo. The leg itself is the
   evaluation trade: shorts into 61.7–66K, longs only at the zones in the thesis.
2. Each payout buys the next Classic rung, never Turbo, toward a Breakout Classic 100K (×2 to the $200K cap) and
   Propr Classic 100K–200K. List prices (Propr page 26 Nov; Breakout from how-it-works and reviews, which disagree):
   Breakout Classic 50K $400–495, 100K $800–999 (90/10 split +20%); Propr Classic 50K $495, 100K $999, 200K $1,998;
   Propr 2-Step 200K $1,499.
3. Evaluations have no time limit on either firm, so a passed or half-passed account can wait for the dip.
4. At 53K, 51.5K and 48K: open the cycle longs on the funded Classic accounts at 0.2–0.3x, stop in the gap near
   44.6–45K, and add only as unrealized profit widens the room.
5. Confirm the Breakout agreement has no hold, inactivity or strategy-change clause before the first cycle long.
