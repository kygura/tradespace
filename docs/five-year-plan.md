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

What moves the plan from one phase to the next is a macro gate (section 4): seven conditions (Fed path, real rates,
net liquidity, the dollar, global liquidity, credit, equity risk appetite) plus ETF and stablecoin flows. On 1 Dec 2026
none of the seven is open. Tradespace scores it live, logs it weekly and alerts when it changes; the plan itself is the first goal on the Goals page.

The gate times the build-up and the deployment of the dry powder. It never decides whether the prop accounts trade
now. A shut gate doesn't stop trading what's in front of us: phase 1 trades the current tape on the prop accounts,
shorts weighed as seriously as longs, flat sizing. The gate's reading is context for bias and size, not a stop.

Tags: **fact** = read on a source with a date; **model** = computed in this repo; **speculation** = the read.
He places every order. Nothing here is a standing level, an alert or a fixed risk rule.

## The answer in one table

`bun run plan:dry-powder` (**model**): cash in his own wallets after evaluation costs, all payouts withdrawn.

Read at the midpoint of each bull-start scenario in section 4 (early 30%, base 45%, late 25%):

| Ramp | Prop return a year | Early start, Q3 2027 | Base, Q2 2028 | Late, Q2 2029 | Odds-weighted |
|---|---|---|---|---|---|
| Full ($500K funded by mid-2027) | 15% (flat, cautious) | $24K | $69K | $129K | $70K |
| Full | **25% (flat, 2025-like): the plan line** | **$45K** | **$120K** | **$220K** | **$122K** |
| Slow (half the caps through 2027) | 25% | $14K | $76K | $176K | $82K |

Sizing is flat (his call, 1 Dec 2026): no adding to winners on the prop accounts. Adding would have given about $196K
at a 2028 start instead of $120K, with bigger day swings against the firms' swing rule.

Payouts keep coming during the bull: about $25K a quarter at 25% on the full ramp. An early start
finds the bankroll thin, so in that case the funded accounts themselves carry the first leg (section 4, "What the
timing changes").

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
  He chose flat sizing on 1 Dec 2026, so the plan runs on the no-adding results.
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
- With flat sizing chosen, the lever left is consistency: 25% against 15% a year is about $50K more by Q2 2028.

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
| A. The band holds | 35% | Base between 54K and 68K, weekly close over the 200-week average (~68K) with ETF inflows by Q1-Q2 2027 | Holds open on the higher low; stops trailed on the 68K reclaim |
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
4. **Flat sizing (his call, 1 Dec 2026):** size each hold once, at the rung, and don't add from open profit. Each
   week the trend holds, trail the stop. The day swing stays near the flat 2025 runs, well inside the firms' swing
   clause.
5. **Payouts:** hold accounts pay out at cycle checkpoints (68K reclaim, prior highs) or at once if Propr's reserve
   read turns bad. Breakout lets profit stay, so it can hold through a payout of part of the gain; Propr cannot.
6. **Payouts become dry powder:** they leave the firms and wait as cash for the bull season (section 4). If any of it
   trades before then, never opposite a prop position.

## 4. The bull season: deploying the dry powder

General terms only. No coins are picked here; that happens when the season starts.

### The macro gate: what decides when

His read (1 Dec 2026): the halving date is a weaker trigger each cycle, but the belief that Bitcoin eventually rises,
and the narratives around it, will likely fuel the next bull anyway. What decides *when* is whether macro conditions
let that belief turn into buying, and that sets the schedule for the whole plan. So the plan's phases key off this
gate firing, not off dates. The dates in the scenarios below are only when each condition is likely to flip.

**What the record shows** (approximate, from memory of the record; to be checked against the series in Tradespace
before thresholds are fixed): the 2019 rally came weeks after the Fed's January 2019 pause, with high-yield spreads
tightening from their December 2018 peak; the 2020-21 bull came after the March 2020 liquidity flood, with the dollar
falling from its March 2020 top; the 2023-24 run came after the Fed's last hike (July 2023), the dollar's top
(September 2022), net liquidity rising as the reverse repo drained, and the 10-year real yield peaking (October 2023).
The common thread: crypto turned within months of the Fed's last hike, the dollar's top and the peak in credit stress,
and the mania phases ran while liquidity and real rates stayed supportive.

**The gate, read 1 Dec 2026.** Seven macro conditions and two crypto-flow confirmations. Thresholds are proposals, his
to set.

| # | Condition | Opens when (proposed) | Reading now | State |
|---|---|---|---|---|
| 1 | Fed path | Futures price no hike at the next two meetings and at least one cut within 12 months | Dec 9 hike fully priced; two hikes by March and ~90% for a third by mid-2027 (CME, 27 Nov); first-cut odds by Nov 2027 18%. Headline PCE 3.8% y/y in Oct (Pictet) | Closed |
| 2 | Real rates | 10y TIPS yield below its 26-week average and 40bp under its cycle peak | 2.78% (30 Nov, Treasury), peak 2.92% on 16 Nov, 1.79% a year ago | Closed |
| 3 | Net liquidity | Fed net liquidity (assets - TGA - RRP) up over 13 weeks by more than $100bn, reserve-management bill buying running, standing repo use near zero | $5.83T, +$50bn over 13 weeks; bills +$44bn over 13 weeks while MBS runs off, total assets flat at $6.73T; reserves $2.93-2.96T (under 9% of GDP); $22.8bn standing repo on 27 Nov (H.4.1 25 Nov, fedmoneyflow) | Neutral |
| 4 | Dollar | DXY below its 200-day average and 3% under its cycle high | 104.0-104.4, a 20-month high, third monthly gain (+1.9% in Nov) | Closed |
| 5 | Global M2 in dollars | 13-week change positive | $123.9T, +6.6% y/y, -0.1% over 13 weeks (Tailwind Macro, 23 Nov). About 85% of its monthly moves are exchange rates (TradeWize), so it mostly repeats the dollar | Closed |
| 6 | Credit | US high-yield OAS 50bp under its peak and falling for 4 weeks | 401bp, +30bp on the week (Pictet, 30 Nov) | Closed |
| 7 | Equity risk appetite | Nasdaq 100 back above its 200-day average with VIX under 20 | Nasdaq 100 briefly in a bear market in late Nov, then +6.7% on the week; VIX 23.8 from 35.9 (Pictet) | Closed, improving |
| C1 | ETF flows | 4-week net inflows into US spot BTC ETFs | -$6.2bn in Nov, the worst month on record, nine straight outflow days (SoSoValue, 1 Dec) | Closed |
| C2 | Stablecoin supply | 30-day change positive | ~$308-313bn, down ~$11bn in 18 days in Nov | Closed |

**State today: 0 of 7 open, 1 neutral; 0 of 2 confirmations.** The gate is shut. That fits the bottom being built now
and the bull starting later.

**What the gate does not do.** It does not switch trading off. Whatever it reads, the prop accounts trade the setups in
front of them, long or short, at flat size. A shut gate leans the bias toward shorts into rallies and bids at deep
levels rather than long holds, and keeps the dry powder in stables; an opening gate leans toward longer holds. The
call on each trade stays his.

**The plan's phases, keyed to the gate** (rules proposed, his to set):

| Phase | Gate | Prop accounts | Dry powder |
|---|---|---|---|
| 1. Bottom and accumulation | 0-2 of 7 open | Trade the tape in front of you, longs and shorts weighed the same, flat sizing: shorts into rallies, ladder bids at the base (section 3); fill the accounts toward the $500K caps | Every payout withdrawn to stables; nothing deployed |
| 2. Ramp | 3-4 of 7 open | Long holds on the funded accounts carry the first leg; no shorts against them | Still in stables; sleeve plans and wallets set up |
| 3. Deploy | 5+ of 7 open for 4 straight weeks, plus both confirmations | Holds pay out at checkpoints; keep trading each account through the season | Deploy into the sleeves in tranches (section 4) |
| 4. Late season and exit | Conditions start closing again: hikes back in futures, spreads widening, dollar turning up, ETF outflows | Top shorts only without opposite exposure | Profit swept to stables weekly; sleeves cut as the gate closes |

**When each condition is likely to flip, by scenario** (speculation):

| Condition | Early (Q2-Q4 2027) | Base (2028) | Late (2029+) |
|---|---|---|---|
| Fed path | Last hike Q1 2027, cuts priced by mid-2027 | Last hike H2 2027, cuts in 2028 as the AI capex drag hits earnings | Fed hikes through 2027, then cuts hard into a credit event |
| Real rates | Peak Q1 2027 | Peak H2 2027 | Fall late, after a growth scare |
| Net liquidity | Bill buying grows from Dec 2026 | Bill buying plus cuts in 2028 | Emergency liquidity after the event |
| Dollar | Tops Q1 2027 | Tops late 2027 | Spikes in the event, then falls |
| Global M2 | Follows the dollar | Follows the dollar | Follows the dollar |
| Credit | Peaked Nov-Dec 2026 | Widens into 2027, tightens 2028 | Blows out 2027-28 (AI credit), peaks before the 2029 start |
| Equities | Nasdaq back over its 200-day in H1 2027 | Choppy 2027, up into the 2028 election | Bear market 2027-28 |

**What to monitor, and how often:**

| Indicator | Source | Cadence |
|---|---|---|
| Fed funds futures, FOMC odds | CME FedWatch, Polymarket | Daily in FOMC weeks, weekly otherwise |
| 10y TIPS yield, 2y and 10y | Treasury daily curve, FRED DFII10 | Weekly |
| Fed net liquidity, reserves, standing repo | H.4.1 (Thursdays), Treasury Daily Statement for the TGA | Weekly |
| DXY | Yahoo DX-Y.NYB | Weekly close |
| Global M2 | Central-bank M2, monthly | Monthly (adds little beyond DXY) |
| HY OAS | FRED BAMLH0A0HYM2 | Weekly |
| Nasdaq 100 vs 200-day, VIX | Yahoo | Weekly close |
| Spot BTC ETF flows | Farside, SoSoValue | Weekly sum |
| Stablecoin supply | DefiLlama | Weekly |
| Core PCE, CPI | BEA, BLS | Monthly prints |

**How Tradespace tracks it** (built 1 Dec 2026, his call). `macroGate()` in `src/macro.ts` scores the gate from the
series the macro block already fetches, plus the Nasdaq 100, EUR and JPY rates (Yahoo), Fed bill holdings and standing
repo (FRED WSHOBL, RPONTSYD) and spot BTC ETF flows (bitcoin-data.com, fetched twice a day at most for its quota).

- `bun run macro` prints a `gate` line: open count, partly-open conditions, confirmations, phase and the count 4 weeks
  ago. `bun run macro --gate` prints each condition with its tests, and the weekly reads for the last 12 weeks.
- `/api/v1/macro` (and the `macro_read` tool) returns the same as `gate`.
- The plan is the first goal in the app's goal system (src/goals, rebuilt 1 Dec 2026 on his call: the architecture
  tracks any goal, this plan included, and is never a page hard-coded to it). The **Goals** page shows it as a live tree
  on three horizons, down to trade proposals, with the checks code verifies, the options still open and a chat: what he
  and Claude settle there revises the tree in the same turn, as a logged revision. `GET /api/v1/goals/five-year` (and
  the `goal_read` tool) serves the same to Claude in Duet.
- The daily goals job (`GET /api/cron/goals`, Vercel schedule 12:10 UTC) stores one gate read a week
  (`GATE_EVERY_WEEKS=2` for every two weeks) and compares it with the last stored one. When a condition or a
  confirmation flips, the open count crosses 3/7 or 5/7, or the phase changes, it queues one `gate_change` desk event
  (high for a phase change, medium otherwise). It then rechecks every goal's gate checks (`goal_check` on a flip) and
  queues one `goal_review` a day per goal with nodes due on their review cycle. Tape checks run on the Fly watch every
  15 minutes. No change, no message; a source going missing is not a flip. `bun run goals show five-year` prints it.
- The routine that reviews the queue cross-checks a `gate_change` with what the code can't read keylessly: the Fed
  funds futures curve, global M2 and a second source for ETF flows, and reviews due goal nodes against live data
  (`prompts/routine/events.md`, `gate_change`, `goal_check` and `goal_review`).
- Thresholds and phase rules live in `MACRO.gate`, changed only in a commit.
- Where the scorer differs from the table above: the Fed path uses the next FOMC's hike odds (Polymarket) and the 2-year
  yield under the funds floor as "cuts priced", since no keyless source gives the futures curve; condition 5 uses the
  Fed, ECB and BoJ balance sheets in dollars in place of global M2, which has no keyless weekly series; "cycle peak"
  and "cycle high" are the 1-year peak and high. A past weekly read has no FOMC odds, so its Fed path uses the 2-year
  alone.
- Phase 4 is read as: phase 3 held at some point in the last 12 weeks and the open count now under 5.

### When: dated scenarios for the start of the next bull run

Research 1 Dec 2026. His framework, which the scenarios build on: the halving matters less as a narrative each cycle;
2021 started after the halving; 2024 front-ran it, kicked off by the spot ETFs (a one-off binary event) and extended
by the election, with the AI narrative feeding risk appetite; markets now run more on narratives, retail mania and
reflexivity than on the calendar, so the catalysts to watch are the ones not yet priced.

"Start" here means the point where the bull-season playbook switches on, not a new ATH: BTC weekly closes back above
the 200-week average (~68K) with ETF net inflows, stablecoin supply growing month over month, and speculative volume
(memecoin launchpads, new tokens) rising again.

**The cycle record** (approximate, from memory of the record): the Dec 2018 low led to memecoin waves in Jan-May and
Oct-Nov 2021; the Nov 2022 low to waves in Mar 2024 and Nov-Dec 2024. 16 to 29 months from the low, each wave 2 to 4
months. From a low around now, that alone points to mid-2028 into 2029. Reflexivity and binary catalysts are what can
shorten that lag, as the ETFs did in 2024.

**Scenarios** (speculation, weights mine; set his own in decisions):

| Scenario | Start window | Odds | What gets it there |
|---|---|---|---|
| Early | Q2-Q4 2027 | 30% | Fed's peak hawkishness passes in H1 2027 (hikes priced for Jan and Mar, then a pause), reserve-management T-bill buying adds liquidity, a binary access catalyst lands (rulemaking, a new ETF-style rail), and the band from scenario A holds. The Dec 2018 "peak hawkishness" analogy: a rally from Mar-Jun 2027 if no new low. His own breakout timing sits here |
| Base | 2028 | 45% | First cuts come in 2028, the AI capex cycle turns into an earnings drag and the Fed eases into it, and the Nov 2028 US election gives a reflexive narrative like 2024's. The halving (around Apr 2028) helps at the margin. Matches the 16-29 month record |
| Late | 2029 or later | 25% | An AI credit event or recession takes crypto down with equities first (scenario C, 37-45K), treasury companies sell coins, or a quantum headline lands. The easing that follows seeds a 2029 bull, like the 2020 crash did for 2021 |

What analysts say (fact, dated): Cowen (Nov 2026) sees a 4-7 week window for the low, possibly high $30Ks, and a rally
Mar-Jun 2027 if no new lows. Standard Chartered's Kendrick: base case mid-high $50Ks, with 2027 catalysts in the end of
Fed tightening, regulatory clarity, stablecoins and tokenization. 21Shares: new ATH in 2027, cycle peak later. Put/call
extremes match June 2022, when the low came five months later.

**Catalysts beyond what's priced** (status is fact, 1 Dec 2026; "pulls earlier / delays" is speculation):

| Catalyst | Status now | Pulls the start earlier if | Delays it if | Leading indicators |
|---|---|---|---|---|
| Fed: peak hawkishness | Chair Warsh. Hiked in Sep to 3.75-4.00%; 25bp on Dec 8-9 almost fully priced; Jan hike 68-100%, Mar 75%, ~4.7% by late 2027; first-cut odds by Nov 2027 only 18%. Core PCE 3.3% y/y (Oct), 10y 4.96%. Banks split: BofA, DB, JPM two hikes in 2027; Citi three cuts from Jun 2027 | Hikes priced out in H1 2027 and cuts priced for 2027 | Core PCE stays above 3%, 10y back over 5.1% | 2y yield rolling over; fed funds futures for Mar and Jun 2027; core PCE prints; 10y |
| Liquidity | Fed's Oct 28 note on reserve-management T-bill purchases; SMBC expects them from Dec at ~$25bn a month, ~$45bn Jan-Mar. Stablecoin supply ~$308-313bn and fell ~$11bn in 18 days in Nov | Purchases start and grow; stablecoin supply turns up | Purchases delayed or small; stablecoin supply keeps shrinking | Fed balance sheet weekly (H.4.1); stablecoin market cap month over month; ETF net flows |
| Regulation and access (binary) | CLARITY Act failed cloture 49-50 on Sep 15. Democrats take Congress in Jan 2027 (Senate 56-44). Kalshi: 6% for a market-structure law before Apr 2027, 21% before 2028. Sen. Moreno: regulators can do ~80% by rulemaking. SEC gave a temporary exemption for on-chain trading of tokenized NMS stocks in Sep | A rule or approval that opens a new pool of buyers in one step, like the 2024 ETFs: rulemaking on market structure, bank custody, retirement-plan or wealth-platform access, US perps | Democratic Congress turns hostile; enforcement returns | SEC/CFTC rule proposals and dockets; prediction-market odds on a law; ETF filings for new products |
| Corporate and sovereign buyers | 8 of 14 pure treasury companies trade under their BTC (24 Nov); Strategy ~0.68x on market cap, buying 457-1,195 BTC a week, most new money buying back its preferred. Strategy sold 6,948 BTC Jun-Aug 2026 | mNAV back above 1 switches the issue-and-buy machine on again; a government buys | Discounts persist and companies sell coins to meet obligations | Strategy weekly 8-K (BTC bought or sold, how it was funded); mNAV of the top treasuries |
| New retail rails | Prediction markets ~$503bn notional Jan-Oct, 16x 2025 (Kalshi 67%); tokenized stocks 5.2x in 2026 (Robinhood the largest venue); ICE agreed to build a US perps market and clearing on Hyperliquid (trade[XYZ], needs approval). No memecoin launched in 2026 reached $1bn | Retail speculation that now goes to prediction markets and tokenized stocks rotates back into spot and memecoins; US perps approved | It stays where it is | Pump.fun and launchpad volume; memecoin share of Solana DEX volume (16% H1 2026, 40% a year earlier); app-store ranks of Coinbase, Robinhood, Phantom |
| Election and halving | US presidential election Nov 2028; halving around Apr 2028 | The election gives a 2024-style narrative wave | Midterm-style policy risk; halving front-run fizzles | Polls and prediction markets on crypto-friendly candidates from mid 2028 |
| Tail: quantum | 7.12M BTC (35.4% of supply) behind exposed public keys (Glassnode, Nov 10). BIP-360 and BIP-361 still drafts. Jefferies' Wood cut a 10% BTC allocation over it | A post-quantum soft fork gets consensus and the overhang lifts | A credible breakthrough headline before migration | BIP-360 activation talk; Glassnode exposed-supply share; big-lab quantum announcements |
| Tail: exchange failure | Binance lost $6.3bn on Oct 29 and covered it; BTC fell ~5.7% over five days, no contagion | n/a | A hack or failure that a venue can't cover | Exchange net outflows (DefiLlama); proof-of-reserves |

**How long the AI capex narrative can last** (facts dated Nov 2026; read is speculation): hyperscaler free cash flow is
already negative; capex consensus is $1.1-1.4tn for 2027 with growth slowing to ~14% in 2028 (JPM); Goldman has the
net earnings impulse turning into a -5pp drag in 2028; in BofA's November fund-manager survey 52% expect a hyperscaler
capex cut within six months; AI-linked debt passed $500bn in 2026 and issuance is slowing; Jefferies flags AI credit
spreads as the thing to watch. That fits his read: the narrative most likely peaks in 2027 and turns into a drag in
2028, well short of three to four more years.

What a fade does to crypto, in two steps:
1. **Risk-off first.** Crypto trades with the Nasdaq on the way down (BTC fell with the Nasdaq on Alphabet's drop on
   Oct 29-30). A disorderly fade, through AI credit, is the main path to the late scenario.
2. **Then liquidity.** A capex bust that hits earnings and credit pushes the Fed to cut, and speculative money that
   chased AI needs a new narrative. That is the base case's route to a 2028 start. An orderly fade (capex growth
   slowing without a credit event) mostly lowers the Fed's hike path and fits the early or base case.

Indicators for the fade: hyperscaler capex guidance each earnings season (late Jan, late Apr, late Jul, late Oct); AI
credit spreads and new AI-linked bond issuance; the BofA survey's capex question; Nvidia's guidance.

**What the timing changes in the plan** (model, `bun run plan:dry-powder`):
- The bankroll at each scenario's midpoint is in the opening table: about $45K early, $120K base, $220K late at 25% a
  year on the full ramp; about $122K weighted by the odds.
- Early start: the cash is thin, so the first leg is carried by long holds on the funded prop accounts (section 3,
  steps 3-4), with the payouts from that leg feeding the speculation sleeves as they arrive.
- Base: the end-2028 figures in section 2 apply as written.
- Late: the bankroll keeps growing while it waits; the risk is scenario C taking prop accounts through their floors,
  so the max-loss cushions matter more than the cash.

Check the scenario weights at each review date against the indicators above, and move them when two or more
indicators for a scenario turn at the same time.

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

Each phase starts when the macro gate says (section 4), not on a date. The dates below are the base-case expectation
from the timing scenarios (early Q2-Q4 2027 30%, base 2028 45%, late 2029+ 25%); his own breakout timing sits on the
early side. Cash figures are the full ramp at 25% a year, flat sizing.

| Expected (base) | Gate | Prop accounts | Dry powder (his wallets) | Market check |
|---|---|---|---|---|
| **Dec 2026-Mar 2027** | Phase 1 (0/7 open now) | Pass the Propr 10K Pro evaluation (the one live account since the Breakout 10K and 25K were breached; no Propr 25K bought, 21 Dec). Buy Propr 2-Step 100K, then 200K. Fill Breakout/Kraken toward $200K. **$300K funded by end Q1 2027** | Evaluation costs paid back | Scenario A, B or C resolved; hold tranches open on funded 2-Step accounts |
| **Mid 2027** | Phase 1; Phase 2 if the early scenario runs | $500K funded | ~$20K | First payout checkpoint. Early check: hikes priced out, real yields off their peak, a binary catalyst |
| **End 2027** | Phase 2 if 3-4 of 7 open | Holds paid out at checkpoints | ~$70K | Weekly close over 68K with ETF inflows: his breakout. If the gate opens early, holds on prop carry the first leg and payouts go straight to the sleeves |
| **2028** | Phase 3 once 5+ of 7 hold for 4 weeks with both confirmations | $500K funded, ~$25K a quarter in payouts | ~$120K by Q2, ~$170K by Q4 | Base scenario: cuts, AI capex drag, halving in Apr, election in Nov |
| **2029** | Phase 3, or Phase 4 as conditions close | Keep running, pay out often | ~$220K by Q2 if still waiting; otherwise in play, profits swept to stables | Late scenario start, or the base case's late season; exits as the gate closes, shorts at the top with the same rigor |

## 6. Risks

| Risk | What it looks like | What the plan does |
|---|---|---|
| Propr insolvency | Reserve ~$0.55M against ~$16M funded; hedge wallet emptied; founder's payout cap trigger at <20% margin two months running (Oct 19%) | Withdraw often (Propr forces it anyway); keep the large open gains on Breakout/Kraken; reread the reserve before every add and every month |
| Rule changes | Propr rewrote its rulebook twice in Oct-Nov without a changelog entry; Kraken's agreement lets it change drawdown levels without notice; Kraken removed fixed funded leverage on 11 Nov | Reread both rulebooks before each new account and each hold tranche |
| Farming / swing clause | Pyramided books swing 10-30% of balance in a day | Flat sizing, no adds from open profit (section 3, step 4) |
| Strategy switch (Breakout) | "Changing strategy after passing" is banned | Pass Breakout evaluations with the same swing style the funded account will trade |
| Inactivity (Kraken/Breakout) | 90 days without a trade suspends the account | Trade at least once in every 90 days on each account, without breaking the hold |
| Hedging ban | A short anywhere while a long hold is open, own wallets included; in the bull, prop shorts against his spot book | Shorts close before holds open; top shorts only without opposite exposure |
| Cycle timing wrong | Glassnode: a weekly close under 54K "could start a multi-year downtrend"; scenario C; an AI credit event; the late timing scenario | Dry powder waits in stables and keeps growing; scenario weights rechecked against the catalyst indicators at each review |
| Cash custody | Kraken payouts sit on the exchange until withdrawn; memecoin trading means hot wallets and approvals | Decide where the cash waits (decisions); a separate hot wallet for the speculation sleeve |
| Bull-season losses | Most memecoins go to zero; waves end fast | Many small bets, free rides, weekly sweeps to stables, sleeve stops |
| Taxes | Payouts not withheld; gains taxed where he lives | Set aside tax from each payout |
| Fees and carry | Swap 0.033% a day (~12% a year) on Kraken; Propr funding ran ~12% a year in 2025 | Trim holds when funding runs hot |

## 7. Decisions that are his

Decided (1 Dec 2026): flat sizing on the prop accounts, no adding to winners; the gate is built into Tradespace and
scored weekly; a shut gate never stops trading the tape.

1. **Gate thresholds and phase rules** (section 4, `MACRO.gate`): the proposed thresholds, and 3 of 7 for the ramp,
   5 of 7 for 4 weeks plus both confirmations to deploy.
2. **Timing weights and bankroll target.** Early 2027 / 2028 / 2029+ at 30 / 45 / 25 here; his own breakout timing
   puts more on early. Flat, on the full ramp, the bankroll at the start is $24-45K early, $69-120K base, $129-220K
   late.
3. **Evaluation mix to fill the $500K.** Cheapest: Kraken/Breakout Turbo 200K ($660, 3% static floor) plus Propr
   2-Step 200K and 100K ($2,248). Most hold room: Kraken Classic 100K x2 ($1,600, 6% floor) plus the same Propr pair.
4. **Keep profit on Kraken or withdraw.** About +$8K by 2028 for keeping half, against more counterparty exposure.
5. **Where the cash waits.** Kraken USD/USDG on the exchange, or USDC in his own wallet.
6. **Bankroll split across the four sleeves, and per-bet size** when the season comes.
7. **How much of the $300K Propr allowance to use** given its reserve.
8. **Bottom scenario weights (A / B / C).** 35 / 45 / 20 here against 25 / 55 / 20 on Nov 26.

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
Timing research (Nov-1 Dec 2026): Reuters (Fed futures and bank forecasts), CME FedWatch, Fed note of 28 Oct on
reserve management, SMBC; Kalshi; JPM, Goldman, BofA fund-manager survey (Nov), Jefferies on AI capex and credit;
Cowen, Standard Chartered (Kendrick), 21Shares; CoinDesk (22 Nov, quantum; 6 Oct, stablecoins and tokenization),
Investing.com (1 Dec, Glassnode exposed supply), Galaxy Research (19 Mar), Coinbase (13 Oct), BIP-360/361;
Macro gate readings (27 Nov-1 Dec 2026): Fed H.4.1 (25 Nov), fedmoneyflow (29 Nov), MacroDial, Treasury daily real
yield curve (30 Nov), Pictet (30 Nov), T. Rowe Price (30 Nov), BNP Paribas (30 Nov), TreasuryBonds.com (27 and 30 Nov),
Stocktwits/CME (27 Nov), Tailwind Macro (30 Nov), TradeWize (25 Nov), Cointelegraph, The Block, TFTC (1 Dec, ETF
flows).
Cointelegraph (9 Nov), CNBC (30 Oct, 2 Nov), Reuters (30 Oct), CF Benchmarks (2 Nov) on the Binance hack; Strategy
8-Ks (16, 23, 30 Nov), SatsIntel (24 Nov), DefiLlama treasuries; Cryptonomist (30 Nov, DWF Labs report), EDAILY
(25 Nov, Populous), Crypto Briefing (13 Nov, 21Shares), IMF Crypto Assets Monitor.
Repo: PR 66 `backtest/2025-short-long/`, `docs/account-plan.md`, `docs/theses/btc-cycle-bottom-2026-11.md`,
`docs/theses/week-map-2026-11-30.md`, `backtest/prop-2025/`.
