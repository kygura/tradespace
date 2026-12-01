# Five-year plan: from the bear-market bottom to the 2025 benchmark through prop accounts

Written 1 Dec 2026, BTC about 60.7K. Review on 15 Jan 2027 (same date as `docs/theses/btc-cycle-bottom-2026-11.md`)
and at every milestone below.

His words (1 Dec 2026): "Our goal for the next 5 years is simple. Through trading accounts and platforms like Kraken
Prop, Breakout, and Proper.xyz, we need to reach comparable levels of wealth that those 2.5 million could have, and its
consequent trades could have afforded me back in 2025." And: "position by the bottom that's forming now in this, what
I will call the final stages in the bear market, and make good money for the upcoming year and subsequent year for
2027, 2028, and 2029." This is the top priority and the reason Tradespace and the Propr Desk exist.

Tags: **fact** = read on a source with a date; **model** = computed in this repo; **speculation** = the read.
He places every order. Nothing here is a standing level, an alert or a fixed risk rule.

## The benchmark

PR 66 (`backtest/2025-short-long/`, not merged): $2.5M on 1 Jan 2025, short BTC/ETH/SOL/HYPE Jan to Mar, long from
the April bottom, out Jul to Sep. **model**

| | Final, 30 Sep 2025 | Max DD (closes / wicks) |
|---|---|---|
| Cross 2x shorts / 3x longs | $15.45M | 26.4% / 35.0% |
| Isolated 2x / 3x | $10.98M | 33.8% / 39.1% |
| Cross 1x / 2x | $9.36M | 30.2% (wicks) |
| Spot hold, same weights | $3.15M | 44% |

The target in this plan is **$15.45M**, with $9-11M as the "comparable" band. Reaching it took a 26-35% drawdown,
peak long notional of about $26M and $2.5M of starting capital. A prop account allows none of those three.

## 1. The platforms today

All read 1 Dec 2026 on the firms' own pages unless noted. Full source list at the end.

### Kraken Prop and Breakout are one programme
Kraken Prop launched 27 May 2026 inside Kraken Pro and is Breakout's programme under Kraken's name, both run by
Payward Oceanic Ltd. Kraken's funded agreement still refers to the "Breakout Terminal". **fact**

| | Breakout / Kraken Prop | Propr |
|---|---|---|
| Evaluations | 1-Step only. Breakout Classic / Pro / Turbo = Kraken Starter / Intermediate / Advanced. 2-Step no longer sold | Classic, Turbo, Pro (1-Step); Classic 2-Step; Max (indices, gold, oil) |
| Price, $100K | Classic $800, Pro $545, Turbo $330 (+20% for the 90% split) | Classic 1-Step $999, 2-Step $749 |
| Price, $200K | Pro $1,090, Turbo $660 (Classic stops at $100K) | 2-Step $1,499, Classic 1-Step $1,998 |
| Target | Classic 10%, Pro 12%, Turbo 9% | Classic 10%, Turbo 9%, Pro 12%, 2-Step 5% then 10% |
| Daily loss | 3% of the 00:30 UTC balance (open positions excluded), checked on equity; fees and funding count | 3% (1-Step) or 5% (2-Step) of the 00:00 UTC balance, checked on equity, no grace |
| Max loss | Static from start: 6% / 5% / 3% | Static 6% / 5% / 3%; 2-Step funded trails 8% from the equity high, capped at start, resets after a payout |
| Leverage | Fixed per market: BTC 10x (since 18 Aug), ETH and SOL 5x, HYPE 3x. Kraken caps notional: BTC $1M, SOL $500K, HYPE $200K | You choose per position up to: BTC/ETH/SOL 10x, **HYPE and other crypto 2x**, S&P/Nasdaq 10x. Max size: BTC/ETH $1M, large caps $150K |
| Allocation cap | **$200K combined**, evaluations and funded together | **$200K in challenges, $300K funded** |
| Scaling plan | None | None published (homepage: "no scaling tiers") |
| Payout | 80/20 (90/10 bought at purchase), on demand, $50 min, all positions closed, **profit can stay in the account** | 80/20, on demand, $20 min, all positions closed, **every payout sweeps all profit and resets the balance** |
| Holding | No time limit, weekends allowed; **90 days without a trade suspends the account** (agreement, via two review sites) | No time limit, no inactivity rule; Hyperliquid funding charged |
| Carry | Swap 0.033% a day on notional | Hyperliquid funding (2025 average about 12% a year, longs pay) |
| Banned | Hedging across accounts or against others (correlated assets included); **changing strategy after passing**; sizing that risks ADL or "very large unrealised P&L swings"; copying signals | Hedging across own accounts or against any outside venue (long ETH / short SOL counts); "exceedingly large swings in unrealized P&L"; positions that would trigger ADL; account cycling |
| API | None | REST and WebSocket, Python and JS SDKs |
| Execution | B-book allowed; funding notional; terms can change without notice | Every account simulated; Propr picks A-book or B-book per trade |

**Unconfirmed:** whether one person can hold $200K at Breakout and another $200K at Kraken Prop. Both are one
programme under one company, so this plan assumes **$200K total**. Kraken's plan cards still say "Up to 5x" while the
August blog says BTC 10x; Propr's homepage says "5x on major crypto" while the rulebook says 10x. Check the order
window before sizing.

### Propr's reserve (fact, then read)
- Reserve published by Propr: $547K (/facts, reviewed 11 Nov), $558K (homepage, 1 Dec). Funded AUM is not published;
  third parties put it at about $16-17M.
- Third-party snapshots: above $1M on 3 Oct; $39,167 on 23 Nov; $431K on 24 Nov after a new $300K wallet; $529K on 28 Nov.
- The hedge wallet lost about $1.6M over 30 days and now holds $0. Hedging is paused until "early 2027", so the book
  is fully internalised (alexfirdaus.com, 26 Nov; thepropjournalist.com, 24 Nov).
- DefiLlama: fees $1.29M in the last 30 days, $6.95M since launch. Revenue after payouts: October -$24.6K, November
  +$289K. The page shows two different revenue totals.
- The founder's own trigger (5 Nov review, via kagels-trading.com): if gross margin stays under 20% for two months,
  Propr cuts position limits and leverage, restricts trading around events and **caps payouts**. October was 19%.
- Payouts paused 24 Nov after a third-party app leaked users' API keys; resumed 25 Nov. Median payout time over the
  last 7 days: about 3 hours.

Read (speculation): Propr can pay a $10-30K payout today. A $100K+ payout from a single account at the top of a bull
leg is a fifth of the published reserve, and the firm's own rule says payouts get capped first when margins thin.
Propr is the better instrument (leverage per position, 5% daily on 2-Step, API) and the weaker counterparty.

## 2. How far prop capital scales

### The ceiling
| | Cap | Cost to fill, cheapest route |
|---|---|---|
| Breakout / Kraken Prop | $200K | Turbo 200K $660, Pro 200K $1,090, or 2 x Classic 100K $1,600 |
| Propr | $300K funded ($200K in challenges at once) | 2-Step 200K $1,499 + 2-Step 100K $749, bought in sequence |
| **Total** | **$500K** | **$2.4K-3.8K per attempt**, before failed attempts |

$500K is 20% of the benchmark's starting capital and about 2% of its peak notional. No published scaling plan raises
it at either firm. **fact / model**

### What the flip earns inside prop rules
`bun run src/plan/prop-flip.ts` replays the same 2025 calendar on BTC/ETH/SOL 4h candles (Binance perps; HYPE left
out: no 4h history here, and Propr caps it at 2x). Every add is sized so the loss at the stops stays within 80% of the
tighter of the daily limit and the room to the max-loss floor, which is how `docs/account-plan.md` sizes a hold.
Variants: stop distance, entry by calendar or by ladder (bids 10/20/30% under the Mar 31 close), re-entry after a
stop, and pyramiding (every Monday, trail the stop and add from open profit). 288 runs; full table in
`backtest/prop-2025/table.txt`. **model**

Selected runs, re-entry on, per $100K account:

| Rules | Longs | Stop | Pyramid | Result | Short / long legs | Max DD | Peak exposure | Worst day swing |
|---|---|---|---|---|---|---|---|---|
| Propr 2-Step | calendar | 16% | no | +25.2% | +4.0 / +21.2 | 7.5% | 0.28x | 4.3% |
| Propr 2-Step | calendar | 20% | yes | +43.2% | +14.1 / +29.3 | 14.9% | 1.58x | 12.6% |
| Propr 2-Step | ladder | 20% | yes | +54.2% | +14.1 / +40.3 | 19.6% | 2.0x | 15.9% |
| Propr 2-Step | ladder | 12% | yes | +38.9% | +30.5 / +9.0 | 42.7% | 5.25x | 31.5% |
| Propr 2-Step | any | 8% | yes | **breached** (max loss, 5 Jun) | | | | |
| Propr Classic (3%) | calendar | 16% | no | +15.0% | +2.4 / +12.6 | 4.8% | 0.17x | 2.6% |
| Propr Classic | ladder | 20% | yes | +34.4% | +10.9 / +23.6 | 12.8% | 1.18x | 9.8% |
| Kraken Starter / Breakout Classic | calendar | 16% | no | +14.3% | +1.8 / +12.5 | 4.8% | 0.17x | 2.6% |
| Kraken Starter / Breakout Classic | ladder | 20% | yes | +32.2% | +9.1 / +23.2 | 12.8% | 1.18x | 9.8% |

What it shows:
- **The same calendar earns +14% to +25% a year without adding, +30% to +55% with pyramiding.** The free account made
  +518%. Per dollar, prop rules keep 3% to 10% of the benchmark's return.
- **Stops decide it.** 8% stops die in the January squeezes and the April 7 crash (ETH fell 24% in a week from the Apr 1
  fill); pyramiding on 8% stops breaches every rule set in June. 16-20% stops and ladder bids under the Mar 31 close
  are what kept 2025's longs alive, which matches PR 66's ladder result.
- **Re-entry matters more than entry.** Without re-entry, a stopped coin stays out and the long phase earns +3% to +9%.
  With it, +12% to +21% on the calendar. Both firms allow it; what they watch is the size of the swings.
- **Pyramiding is where the money is, and where the farming clause bites.** The pyramided books swing 10-16% of
  balance in a day at 20% stops and 30%+ at 12% stops. Both firms list "very large unrealised P&L swings" as banned
  without a number. The 2.0x-exposure ladder run is near the edge; the 5x run is over it. **speculation**
- **2-Step beats 1-Step for holds.** Its 5% daily limit roughly doubles what the stops can carry, and it is cheaper.
  Its trailing 8% max loss resets after a payout.
- Shorts earn little under prop rules (+2% to +14% with pyramiding up to +30%). SOL's 47% January squeeze stops the
  SOL short in every variant. The money in 2025 was in the April-to-August long.

Limits: 2025 only, one calendar, Binance prices, stops fill at the stop unless the bar gaps through it, no partial
fills, funding at a flat 12% a year on Propr, the farming clause not modelled. 2025 was a strongly trending year.

### Payouts into an own account
`bun run src/plan/five-year.ts`: funded capital $300K through 2027 and $500K in 2028 and 2029, 80% split, payouts
compounding in his own account at a yearly multiple m. **model**

| Prop return a year | Own account m a year | Payouts 2027-29 | Own account end-2029 | Share of $15.45M | Own seed needed on 1 Jan 2027 |
|---|---|---|---|---|---|
| 25% | 1.0 (cash) | $260K | $260K | 1.7% | $15.2M |
| 25% | 2.0 | $260K | $0.81M | 5.2% | $1.83M |
| 25% | 3.0 | $260K | $1.88M | 12.2% | $503K |
| 25% | 3.7 (2025 flip at 1x/2x) | $260K | $3.03M | 19.6% | $245K |
| 50% | 3.0 | $520K | $3.76M | 24.3% | $433K |
| 50% | 3.7 | $520K | $6.07M | 39.3% | $185K |

The arithmetic:
- **Prop accounts alone reach $0.1M to $0.5M of payouts by 2029.** The caps, not skill, set that ceiling.
- **The benchmark is reachable only through an own account that compounds the payouts with leverage**, and then
  only if that account has $185K to $500K by early 2027 and compounds about 3x to 3.7x a year for three years. That is
  a 2025-quality year three times in a row. More realistic (speculation): one exceptional year in 2028 or 2029, giving
  $1M to $5M by 2029 from a $250K seed.
- Prop does two jobs in this plan: it pays for itself and feeds the own account, and it trains the exact execution
  (laddered bids, stops past the overshoot, adds from open profit) under hard limits before real size goes on.
- More funded capital means more firms. This plan only covers the three he named.

## 3. Accumulating at the bottom under prop drawdown rules

### The regime now
Tape, 1 Dec 2026: **fact**
- BTC 60,748, ETH 1,690.76, SOL 73.83, HYPE 69.28 (CoinGecko, ~19:10 UTC). BTC 61,291 at 15:50 UTC (OKX via
  kryptoliczby). Overnight low near 57,800 (CoinDesk).
- November -23%, worst month since June 2022. Spot ETFs: ninth straight outflow day (-$423.5M on Nov 30), November
  -$6.2B, a record (Farside via CoinDesk).
- OI +5.4% to +7.2% in 24h on a +3% day; funding back to +0.0075-0.0084% per 8h (~9-11% a year) after nearly turning
  negative. Leverage is returning faster than price (Coinalyze via CoinDesk; Blockmetric).
- Fear & Greed 12. The Dec 4 $58K put, the largest open interest on Deribit, lost more than half its open interest.
- Glassnode, "Fear at the Floor" (1 Dec, data 11:00 UTC): BTC is testing the $54K-$59K band that has held every
  sell-off since 2024, and Glassnode "leans bullish while it holds". Eight lower weekly closes in a row, the
  second-longest run on record. Average ETF holder about 25% under water. 4 of 9 bottom signals at past-low levels in
  November (8-9 at the 2018 and 2022 lows); MVRV and Puell are not there. 200-week average about $68K. A weekly close
  under $54K brings the realized price near $53K into view "and could start a multi-year downtrend".
- Macro: JOLTS today, payrolls Friday, Fed Dec 8-9 with a 25bp hike nearly fully priced.

Scenarios to the end of Q1 2027 (**speculation**; the Nov 26 read had 25% / 55% / 20%):

| | Probability | Path | What it means for the plan |
|---|---|---|---|
| A. The band holds | 35% | Base between 54K and 68K, weekly close over the 200-week average (~68K) with ETF inflows by Q1-Q2 2027 | Holds open on the higher low; adds on the 68K reclaim |
| B. One leg to the realized price | 45% | Weekly close under 54K, 48K-53K, a base under the realized price for weeks | The main accumulation window. The ladder in `account-plan.md` (53.3K / 51.3K / 48.0K, stop 44.6K) sits here |
| C. Deep capitulation | 20% | 2018 or 2022 depth under the realized price: 37K-45K, months below it | Stops at 44.6K fill. Holds rebuild from 41-45K with fresh stops; shorts into the breakdown pay |

The band holding since Nov 21 and Glassnode's lean move A up from 25%; record ETF outflows, funding back above 9% a
year with OI rising into a bounce, and a priced Fed hike keep B the larger branch. Shorts get the same weight:
- Rallies into 61.7K-66K stay short setups until a daily close over 66K (`week-map-2026-11-30.md`); 68K is the weekly
  line above which shorting the range stops.
- A weekly close under 54K is a short trigger into 53K and a long trigger at 48K-53K, in that order.
- ETH (1,690) and SOL (73.8) are 60-70% under their 2025 highs; HYPE (69.3) is the outlier that held up. On Propr,
  HYPE is capped at 2x and $150K; on Breakout it is fixed at 3x.

### How the flip translates under tight drawdown
The 2025 flip in one sentence: short the distribution, cover into the crash, buy the crash with conviction, hold into
summer. Under prop rules, with the 2026-27 cycle:

1. **Leg down (now to the base):** shorts on Breakout and the Propr trading account into 61.7K-66K, stops past the
   overshoot. Sized by stop distance against the daily limit, 16-20% stops on alts, 8-12% on BTC structure trades.
   Payouts taken often; each pays for the next evaluation.
2. **Before the first hold tranche: close every crypto short on every account,** his own account included. Both firms
   ban opposite positions across accounts and venues, correlated assets included.
3. **Bottom build on funded 2-Step accounts:** ladder bids, not calendar buys. Rungs scaled under the latest base
   (today: 53.3K / 51.3K / 48.0K) and stops past the expected overshoot. Each rung sized so the loss at the stop stays
   under 80% of the 5% daily limit. Re-enter after a stop at the next rung or higher low; don't chase.
4. **Pyramid from open profit, capped:** each week the trend holds, trail the stop and add only within the open-P&L
   check. Cap the book near 1.5-2x exposure and a one-day swing near 10-15% of balance (2025's 20%-stop runs).
   Past that, the farming clause is the risk, not the market.
5. **Payouts:** hold accounts pay out at cycle checkpoints (68K reclaim, prior highs) or at once if Propr's reserve
   read turns bad. Breakout lets profit stay, so it can hold through a payout of part of the gain; Propr cannot.
6. **Own account:** every payout goes in. It runs the free version of the flip (1x-2x shorts, 2x-3x longs, cross)
   when a setup has room the prop rules don't give, never opposite a prop position.

## 4. Milestones and yearly targets, 2026-2029

Speculation built on the 4-year cycle (ATH Oct 2025, low due about now, halving around April 2028, next peak late
2029) and his own expectation of a breakout early to mid 2027. Prop targets use 25% a year on funded capital (the
no-pyramid 2025 runs gave 14-25%, pyramided 30-55%).

| When | Prop accounts | Own account | Market check |
|---|---|---|---|
| **Dec 2026-Mar 2027** | Pass Propr 25K Turbo (running). Buy Propr 2-Step 100K, then 200K. Fill Breakout/Kraken toward $200K. Target: **$300K funded by end Q1 2027** | All payouts in | Scenario A, B or C resolved; hold tranches open on the funded 2-Step accounts |
| **2027** | $300K-500K funded; ~$60K in payouts at 25% | **$120K by year-end** (m=3) to $1M (with a $250K seed at m=3.7) | Weekly close over 68K and ETF inflows confirm the turn; first payout checkpoint |
| **2028** | $500K funded; ~$100K in payouts | $0.56M (no seed) to $4.2M (seed) | Halving; prior-high retest (~87K, then 109K-125K) as checkpoints |
| **2029** | $500K funded; ~$100K in payouts; scale out like 2025 (thirds into strength) and short the top with the same rigor | **$1.9M (no seed) to $15.7M (seed $250K, 3.7x a year)** | Cycle peak window; exits planned before it |

The $15.45M line needs both the seed and three strong years. The $1.9M line needs neither. The gap between them is
the decision list below.

## 5. Risks

| Risk | What it looks like | What the plan does |
|---|---|---|
| Propr insolvency | Reserve ~$0.55M against ~$16M funded; hedge wallet emptied; founder's payout cap trigger at <20% margin two months running (Oct 19%) | Take Propr payouts early; keep the large open gains on Breakout/Kraken; reread the reserve before every add and every month |
| Rule changes | Propr rewrote its rulebook twice in Oct-Nov without a changelog entry; Kraken's agreement lets it change drawdown levels without notice; Kraken removed fixed funded leverage on 11 Nov | Reread both rulebooks before each new account and each hold tranche; prefer rules locked at account opening (Kraken keeps terms for accounts opened earlier) |
| Farming / swing clause | Pyramided books swing 10-30% of balance in a day | Cap exposure and day swing (section 3, step 4) |
| Strategy switch (Breakout) | "Changing strategy after passing" is banned; passing with short trades and then holding for months could be read as one | Pass Breakout evaluations with the same swing style the funded account will trade |
| Inactivity (Kraken/Breakout) | 90 days without a trade suspends the account | Trade at least once in every 90 days on each account, without breaking the hold |
| Hedging ban | A short anywhere while a long hold is open, own account included | Shorts close before holds open (section 3, step 2) |
| Cycle timing wrong | Glassnode: a weekly close under 54K "could start a multi-year downtrend"; scenario C | Stops past the overshoot; rebuild from 41-45K; shorts pay in the breakdown |
| Payout reliability, Kraken | B-book, notional funding, no payout audit; Trustpilot 4.7 | Lower risk than Propr; still take payouts at checkpoints |
| Fees and carry | Swap 0.033% a day (~12% a year) on Kraken; Propr funding ran ~12% a year in 2025 | Trim holds when funding runs hot |

## 6. Decisions that are his

1. **Evaluation mix to fill the $500K.** Cheapest: Kraken/Breakout Turbo 200K ($660, 3% static floor) plus Propr
   2-Step 200K and 100K ($2,248). Most hold room: Kraken Classic 100K x2 ($1,600, 6% floor) plus the same Propr pair.
2. **Pyramiding.** +30% to +55% a year with 13-20% giveback and the swing-clause risk, or +14% to +25% without.
3. **The own-account seed.** The single biggest lever in the model: $185K-500K by Jan 2027 is the difference between
   about $2M and about $15M by 2029.
4. **Own-account leverage in the bull.** m of 2 versus 3.7 a year is $0.8M versus $3M on payouts alone.
5. **How much of the $300K Propr allowance to use** given the reserve, versus keeping more of the hold on Kraken.
6. **Scenario weights.** 35 / 45 / 20 here against 25 / 55 / 20 on Nov 26.
7. **Whether to add firms beyond these three** to lift the cap.

## Sources

Firms (read 1 Dec 2026): breakoutprop.com/program-rules (updated 29 Oct 2026), breakoutprop.com/how-it-works,
breakoutprop.com/join/trade-like-a-pro, Breakout help center payout articles, kraken.com/pro/prop, support.kraken.com
(Kraken Prop FAQ, evaluations, maximum daily loss, dashboard, funded activation, Kraken Funded vs Kraken Prop),
blog.kraken.com/product/prop/10x-leverage (18 Aug 2026), propr.xyz/rules (rulebook v1.0.5), propr.xyz/facts,
propr.xyz homepage, propr.xyz/faq, propr.xyz/max, propr.xyz/developers, defillama.com/protocol/propr.
Third parties: cryptoslate (Oct 2026), h2tfunding (Mar 2026), propradar.tech (18 and 28 Nov), web3wagmi (1 Oct),
breachless.dev (8 and 16 Nov), bestprops.com (26 Nov), responsibletrading.com, joinprop.com, alexfirdaus.com
(26 Nov), thepropjournalist.com (24 Nov), damnpropfirms.com (28 Nov), kagels-trading.com (6 Nov), cypherhunter.com.
Market: CoinGecko (1 Dec ~19:10 UTC), CoinDesk (1 Dec 11:43 UTC), kryptoliczby.com (1 Dec 15:50 UTC), Blockmetric
(1 Dec 13:02 UTC), Glassnode Week On-chain 47 and 48 2026, Cointelegraph (25 Nov 2026).
Repo: PR 66 `backtest/2025-short-long/`, `docs/account-plan.md`, `docs/theses/btc-cycle-bottom-2026-11.md`,
`docs/theses/week-map-2026-11-30.md`, `backtest/prop-2025/`.
