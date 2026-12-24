# Account plan: Breakout and Propr

Written 25 Nov 2026 from the owner's own words that night. The scan, the "tradespace events" routine, the hourly radar
and the daily brief read this file next to the live account list (`GET /api/public/accounts`). It describes what each firm's accounts are for. It sets no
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

## Current accounts (updated 21 Dec 2026)

The account list has one home: `radar/desk-accounts.json`. Each account there is `"status": "active"` (setups and
sizing) or `"breached"` (kept for its ledger and setups history, never sized for); Propr accounts come from Propr's API
(`propr.fromApi`), and one the API stops listing drops out by itself. The desk, the setups log, the routine's account
profiles on the signal queue and the daily brief all read that list. Size only for active accounts, never for one that
is breached or not bought yet.

No account is named in this file or in any prompt. The owner's rule (21 Dec 2026): "for the Propr accounts, we just
fetch them directly using the API key. And additional accounts are inputted manually through here when I tell you to,
like Breakout accounts which have no APIs." So:

- **Propr**: every active challenge or funded account Propr's API lists for `PROPR_API_KEY`, with its live status and
  balance. A new one shows up by itself; a breached or closed one drops out.
- **Hand-listed** (no API, Breakout): the `accounts` array of `radar/desk-accounts.json`, added or marked breached
  only when the owner says so. Empty today: the Breakout 10K Pro and 25K Pro evaluations are breached and removed.

The combined active list, with each account's balance, target, floor, daily-limit equity and risk per trade, is served
at `GET /api/public/accounts` (balances only with the read key); the routine and the hourly brief read it there. The desk (`src/desk/`,
`docs/desk.md`) sends a ticket for each order and he places it by hand; its eval-safe limits are the profiles and the
`propr` policy in `radar/desk-accounts.json` (0.5% risk per trade, 2 open, full size from R:R 2, smaller inside 2% of
the target).

Live balances have one home, the desk ledger (`bun run desk status`, the Accounts page, `docs/desk.md` "Where a balance
lives"). Check them against the owner's latest word before sizing; he places every order himself.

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
| Daily loss | 3% of the 00:30 UTC balance, on equity | 3% (1-Step) or 5% (2-Step) of the 00:00 UTC balance; balance is realized P&L only, the breach uses equity (rules v1.0.5) |
| Holding cost | Financing 0.033% a day per open position (reviews; base not stated, ~12% a year if on notional) | Funding deducted from balance, uncapped |
| Payout | Positions must be closed (two reviews); profit can stay | All positions closed; full profit sweep |
| Cap | $200K funded across all accounts (breakoutprop.com, verified 3 Dec) | $200K in challenges, $300K funded |
| Grey areas | "Switching strategy after you're funded" banned (copygram, unverified) | "Exceedingly large swings in unrealized P&L" listed as farming; rules can change |

### Propr is the hold vehicle (updated 26 Nov 2026)
His words (Nov 26): "Proper is a great option in this scenario because the leverage is adjustable. You can configure
the leverage for each position, while breakout enforces high leverage. And so really, if you want to survive volatile
regimes, we'll probably need proper."

#### How a Propr hold survives (from propr.xyz/rules v1.0.5, read 26 Nov)
- The daily limit is set from the realized balance at 00:00 UTC, and the breach is checked on equity. So an open
  position's loss can never exceed 3% of balance (1-Step) or 5% (2-Step), however many days it builds over. That,
  not the 6% or 8% max loss, is what sizes a hold.
- Unrealized profit is room. Equity includes it and the balance doesn't, so a position up $20K on a $100K account can
  give back about $23K before a breach (Propr's own worked example logic).
- Realizing profit shrinks that room from the next 00:00 UTC on: the day then starts from the higher balance, so the
  daily floor rises with it (it does not move during the day). Keep gains open while the
  hold needs room to add; realized profit only protects against the static floor and funding.
- Skipping payouts keeps everything. The floor only resets on a payout, and a payout needs every position closed and
  sweeps all profit. No time limit, no inactivity rule, no position-size rule beyond leverage.
- Leverage is a margin setting, cross margin in our executor (`src/exec`). Exposure is the notional, so a hold at
  0.2-0.4x of the account with leverage set at 2-3x keeps liquidation far past the stop.
- Funding (Hyperliquid perps) is deducted from balance with no cap. Near the bottom it is often negative and pays the
  long; in a hot bull it can run well above 10% a year, which at 0.3x is about 3%+ of the account a year against the
  static floor. Trim when funding runs hot.
- Grey area, Section 16 item 12: "exceedingly large swings in unrealized P&L" and trades that "would trigger
  auto-deleveraging" count as farming. No number is given. Low leverage, gradual adds and no single outsized
  position keep a hold on the right side of it.

#### Worst days, for sizing (BTCUSDT 4h candles Jan 2024 to Sep 2026, project file `trading/velas`)
Worst open-to-low days: -16.5% (10 Oct 2025), -15.9% (5 Aug 2024), -14.9% (5 Feb 2026). 1 day in 100 is worse than
-8.6%. A hold sized for a 17% day survives every day in that set; a stop does the same job if it fills.

#### Size per account (speculation)
Open loss at the stop kept to 80% of the limit, for slippage. Stop in the gap near 44.6K, about 12.7% under the
average of the three bottom tranches (53.3K, 51.3K, 48.0K, average about 51.1K).
| Account | Open-loss limit | Hold at the stop | On 100K | On 200K |
|---|---|---|---|---|
| 1-Step Classic or Turbo | 3% | ~0.19x | ~$19K BTC | ~$38K BTC |
| 2-Step (funded) | 5% | ~0.31x | ~$31K BTC | ~$62K BTC |
Turbo holds the same as Classic (same 3% daily); its 3% static floor only bites on realized losses and funding.
2-Step is the hold account: 5% daily, cheaper (200K $1,499 vs Classic $1,998), but two phases (5% then 10%), and on
the funded stage the 8% max loss trails the equity high until it reaches the start balance.

#### Adding as it works
Each add must keep the open P&L at the stop above -80% of the limit. Raise the stop on higher lows, then add.
Example, Classic 100K: 0.19x at 51.1K. At a 66K reclaim the gain is about +$5.5K. Stop raised to 58K leaves +$2.6K
locked at the stop, so an add at 66K with the same 58K stop can be about $40K. Total about 0.6x, all from open profit.

#### Shorts and hedges
Both firms ban opposite positions across accounts and against other venues, correlated assets included. While a
Propr hold is open, no crypto short anywhere, Breakout included. Shorts belong to the leg down, before the hold opens.

### Playbook (his orders, his purchases)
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

### What Breakout keeps (speculation)
- Swings and quick wins, both directions before the hold, long-only once a Propr hold is open.
- The reliable payer: Kraken-owned, deep book. Its payouts fund the Propr evaluations and offset the Propr reserve
  risk of a large open gain.
- Not a hold account: leverage is fixed by the firm (BTC 10x). Whether a fixed-leverage position can be liquidated
  before the equity floor is unverified (the Funded Trader Agreement didn't load).
- Before the first cycle long, confirm Breakout's reported "no strategy switch once funded" rule.
