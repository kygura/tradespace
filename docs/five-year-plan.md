# Five-year plan: prop payouts now, dry powder for the next bull season

Written 1 Dec 2026, BTC about 60.7K. Review on 15 Jan 2027 (same date as `docs/theses/btc-cycle-bottom-2026-11.md`)
and at every milestone below.

His words (1 Dec 2026): "Through trading accounts and platforms like Kraken Prop, Breakout, and Proper.xyz, we need to
reach comparable levels of wealth that those 2.5 million could have, and its consequent trades could have afforded me
back in 2025." Then, the same evening: "The idea for me is to generate enough dry powder and liquid capital so that
when we enter a bull season, like in 2021 and 2024, where we can speculate with meme coins or more high leverage bets
in that sense that don't directly tie to perpetuals, we have enough money to play. And so the idea is to make enough
money in the meantime by speculating through these prop firms."

So the plan has two phases:
1. **Now to the bull season:** trade the bottom and the recovery on prop accounts, withdraw the payouts, stack them as
   liquid cash off the firms.
2. **The bull season:** deploy that cash as a speculation bankroll (memecoins, spot, convex bets outside perps), and
   keep the prop accounts feeding it.

Tags: **fact** = read on a source with a date; **model** = computed in this repo; **speculation** = the read.
He places every order. Nothing here is a standing level, an alert or a fixed risk rule.

## The answer in one table

`bun run plan:dry-powder` (**model**): cash in his own wallets after evaluation costs, all payouts withdrawn.

| Ramp | Prop return a year | By Q4 2027 (his breakout timing) | By Q2 2028 | By Q4 2028 (historical meme timing) |
|---|---|---|---|---|
| Full ($500K funded by mid-2027) | 15% (flat, cautious) | $39K | $69K | $99K |
| Full | 25% (flat, 2025-like) | $70K | $120K | $170K |
| Full | 40% (adding to winners) | $116K | $196K | $276K |
| Slow (half the caps through 2027) | 25% | $26K | $76K | $126K |

Payouts keep coming during the bull: about $25K a quarter at 25%, $40K at 40%, on the full ramp.

The 2025 benchmark stays as the yardstick for how well the bottom is played: PR 66 turned $2.5M into $15.45M (cross
2x shorts / 3x longs, 26-35% drawdown). Prop rules keep 3% to 10% of that return per dollar (section 2), so the
bankroll is built by consistency over two years, and the bull season is where it can multiply.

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

### Payouts into dry powder

**How the money leaves each firm** (fact, read 1 Dec 2026):

| | Breakout / Kraken Prop | Propr |
|---|---|---|
| When | On demand, funded accounts only; no open positions or orders | On demand, funded only; all positions closed |
| How much | Any part of the available profit (slider) | **All of it**: every request sweeps the whole profit and resets the account to its start |
| Where it lands | Kraken Prop: your main Kraken wallet, in USD or USDG, as an internal transfer; then Kraken's normal withdrawal rules. Breakout terminal: USDC or USD | USDC on Ethereum to your own wallet, from Propr's published payout wallet; KYC before the first payout |
| Time | Review under 12h, guaranteed within 24h | Within 24h; median about 3h over the last 7 days (Propr's /facts) |
| Minimum / fees | Kraken Prop none stated; Breakout $50 | $20; no payout fee |
| Split | 80/20, or 90/10 bought with the evaluation for +20% of its price | 80/20 |
| What a payout does to the account | Balance and risk limits drop by the amount paid | 1-Step: drawdown resets; 2-Step: high-water mark drops by the payout |

Propr doesn't withhold taxes; payouts may be income where he lives. **fact**

**Keep profit inside prop, or withdraw?** **model**
- Propr gives no choice: every payout takes all the profit.
- Kraken lets profit stay, and its limits are % of balance, so retained profit compounds. Over two years it barely
  matters: at 25% a year, keeping half on Kraken ends 2028 with $136K in his wallets plus $42K still on Kraken
  ($178K), against $170K all withdrawn. About $8K more, held for two years on a B-book counterparty, and whether
  balance above $200K counts against the cap is unconfirmed.
- One reason to keep some: a cushion above the max-loss floor lets a hold ride a deeper pullback without breaching.
  A cushion of one daily limit (3%, $6K on $200K) does that.
- The bigger lever is the prop return itself: 25% to 40% a year adds about $100K by the end of 2028 (adding to
  winners, with the swing-clause risk in section 2).

**Where the cash sits until the bull** (choices, see decisions): Propr payouts arrive in his own wallet as USDC;
Kraken payouts arrive on the exchange in USD or USDG and stay there until he withdraws them.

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
6. **Payouts become dry powder:** they leave the firms and wait as cash for the bull season (section 4). If any of it
   trades before then, never opposite a prop position.

## 4. The bull season: deploying the dry powder

General terms only. No coins are picked here; that happens when the season starts.

### When
- His timing: BTC breaks out early to mid 2027 (speculation, his).
- The last two cycles (approximate, from memory of the record): the 2018 low (Dec 2018) led to the big memecoin waves
  of Jan-May and Oct-Nov 2021; the 2022 low (Nov 2022) to the waves of Mar 2024 and Nov-Dec 2024. That is 16 to 29
  months from the low, and each wave ran roughly 2 to 4 months. From a low now, that points to mid-2028 into 2029.
- Signs that the season has started, to check when it comes: BTC weekly closes above the 200-week average (~68K now)
  and then above prior highs, ETF inflows back, stablecoin supply growing, memecoin and new-launch volume on the
  chains where the last waves ran (Solana and Base in 2024).

The bankroll sizes in the opening table cover both timings: Q4 2027 for his, Q4 2028 for the historical one.

### How to structure the bankroll
Splits are his to set (decisions). The shape that fits what he described:

| Sleeve | What | Behaviour |
|---|---|---|
| Base | Spot in the majors (BTC, ETH, SOL, HYPE) | The bull's beta; held through the season, sold in thirds into strength |
| High beta | Spot in mid caps and new launches | Larger moves, many fade after the first wave |
| Memecoins | Small, many bets | Most go to zero; a few pay the sleeve many times over |
| Convex | Options and other bets with capped loss and open upside, outside perps | Loss limited to the premium |

Sizing principles, not fixed rules:
- Size each memecoin bet so that a full loss is a normal outcome: the sleeve should survive a long run of zeros.
- Decide the number of bets with the size: a sleeve spread over many small bets catches the outliers; a few large
  ones depend on picking right.
- The prop accounts keep paying through the season, so the bankroll is topped up, not spent once.

### Taking profits
- Take the initial stake out of a winner once it has multiplied (a free ride on the rest).
- Sell in thirds into strength, like the 2025 exits, and move profit back to stables and off the exchange each week.
- Decide a sleeve-level stop: if a sleeve drops past a set share of its peak, pause it.
- Past waves ended fast. Funding and open interest at extremes, record memecoin launch counts and retail app rankings
  marked the tops in 2021 and 2024 (speculation as signals, not tested here).

### Conflicts with the prop accounts
- Propr bans hedging against any outside venue, and Breakout bans hedging across accounts, correlated assets
  included. A big long memecoin or spot book while a prop account is short BTC at the top could be read that way.
  Shorts at the top go on accounts with no opposite exposure, or after the spot book is cut.
- Kraken/Breakout suspend after 90 days without a trade: keep trading each account through the season.

## 5. Milestones, 2026-2029

Speculation built on the 4-year cycle (ATH Oct 2025, low due about now, halving around April 2028) and his own
expectation of a breakout early to mid 2027. Cash figures are the full ramp at 25% a year.

| When | Prop accounts | Dry powder (his wallets) | Market check |
|---|---|---|---|
| **Dec 2026-Mar 2027** | Pass Propr 25K Turbo (running). Buy Propr 2-Step 100K, then 200K. Fill Breakout/Kraken toward $200K. **$300K funded by end Q1 2027** | Evaluation costs paid back | Scenario A, B or C resolved; hold tranches open on funded 2-Step accounts |
| **Mid 2027** | $500K funded | ~$20K | First payout checkpoint |
| **End 2027** | Holds paid out at checkpoints | ~$70K | Weekly close over 68K with ETF inflows: his breakout. First deployment possible |
| **2028** | $500K funded, ~$25K a quarter in payouts | ~$120K by Q2, ~$170K by Q4 | Halving; the historical window for the memecoin waves opens |
| **2029** | Keep running, pay out often | Bankroll in play, profits swept to stables | Cycle peak window; exits planned before it, shorts at the top with the same rigor |

## 6. Risks

| Risk | What it looks like | What the plan does |
|---|---|---|
| Propr insolvency | Reserve ~$0.55M against ~$16M funded; hedge wallet emptied; founder's payout cap trigger at <20% margin two months running (Oct 19%) | Withdraw often (Propr forces it anyway); keep the large open gains on Breakout/Kraken; reread the reserve before every add and every month |
| Rule changes | Propr rewrote its rulebook twice in Oct-Nov without a changelog entry; Kraken's agreement lets it change drawdown levels without notice; Kraken removed fixed funded leverage on 11 Nov | Reread both rulebooks before each new account and each hold tranche |
| Farming / swing clause | Pyramided books swing 10-30% of balance in a day | Cap exposure and day swing (section 3, step 4) |
| Strategy switch (Breakout) | "Changing strategy after passing" is banned | Pass Breakout evaluations with the same swing style the funded account will trade |
| Inactivity (Kraken/Breakout) | 90 days without a trade suspends the account | Trade at least once in every 90 days on each account, without breaking the hold |
| Hedging ban | A short anywhere while a long hold is open, own wallets included; in the bull, prop shorts against his spot book | Shorts close before holds open; top shorts only without opposite exposure |
| Cycle timing wrong | Glassnode: a weekly close under 54K "could start a multi-year downtrend"; scenario C; or the bull starts later than 2027 | Dry powder waits in stables; payouts keep growing it |
| Cash custody | Kraken payouts sit on the exchange until withdrawn; memecoin trading means hot wallets and approvals | Decide where the cash waits (decisions); a separate hot wallet for the speculation sleeve |
| Bull-season losses | Most memecoins go to zero; waves end fast | Many small bets, free rides, weekly sweeps to stables, sleeve stops |
| Taxes | Payouts not withheld; gains taxed where he lives | Set aside tax from each payout |
| Fees and carry | Swap 0.033% a day (~12% a year) on Kraken; Propr funding ran ~12% a year in 2025 | Trim holds when funding runs hot |

## 7. Decisions that are his

1. **Bankroll target and deployment date.** His breakout timing (end 2027: $40-115K) or the historical one (end 2028:
   $100-275K), on the full ramp.
2. **Adding to winners on prop.** 25% to 40% a year is roughly +$100K of bankroll by the end of 2028, with 13-20%
   giveback and the swing-clause risk.
3. **Evaluation mix to fill the $500K.** Cheapest: Kraken/Breakout Turbo 200K ($660, 3% static floor) plus Propr
   2-Step 200K and 100K ($2,248). Most hold room: Kraken Classic 100K x2 ($1,600, 6% floor) plus the same Propr pair.
4. **Keep profit on Kraken or withdraw.** About +$8K by 2028 for keeping half, against more counterparty exposure.
5. **Where the cash waits.** Kraken USD/USDG on the exchange, or USDC in his own wallet.
6. **Bankroll split across the four sleeves, and per-bet size** when the season comes.
7. **How much of the $300K Propr allowance to use** given its reserve.
8. **Scenario weights.** 35 / 45 / 20 here against 25 / 55 / 20 on Nov 26.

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
