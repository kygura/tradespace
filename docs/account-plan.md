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
