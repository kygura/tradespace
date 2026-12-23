# Reading perps beyond funding and OI: research and test

Dec 23 2026. Code, plan and raw output: `backtest/perps-framework/`. The three fixes below and the agent
version were approved and built the same day (`docs/perps-tape.md`, `docs/stops.md`, `prompts/routine.md`); the numbers
here describe the code before them.
Companions: [read-a-perp.md](read-a-perp.md) (plain words), [agent.md](agent.md) (for the agent).

## Result

**No new measure is worth adding.** 11 measures, 35 tests, 12 coins, Jan 2023 to Dec 2026. Four reached the holdout and
all four lost money after costs. None improved a volatility forecast enough to change a stop.

Three changes to what already exists are worth more than any of them:

1. **Count tape OI in coins.** `src/tape/read.ts` compares the price change with the change in *dollar* OI, which contains
   the price change. A 3% drop with nobody closing reads as "Longs unwinding". Of the BTC and ETH hours labelled "Longs
   adding" or "Longs unwinding" this way, 35-46% get another label in coins (Binance OI, 2023-2026). `trap.ts` already
   uses coins for this reason. The same dollar series feeds the liquidation estimate and the 30-day OI percentile.
2. **Stop calling high OI "fade context".** Fading the last 24h move while OI was at or over its 80th percentile lost 7 to
   24 bp gross and did worse than fading at other times. On ETH with coin OI the gap is clear (95% range -55 to -10 bp);
   on BTC it includes zero. Report "OI high for the month" and leave the side out.
3. **Keep the measured liquidation map longer, then grade it.** The crawled Hyperliquid positions are the only direct
   answer here to "who has to trade", and nobody publishes free history to test on. `STOPS_RETENTION_DAYS` defaults to 90.
   Set it to 365, and raise `STOPS_MAX_MB` (200) if the file would hit it first, and grade it once there are enough sweeps. `docs/stops.md` already plans that.

## 1. What Tradespace reads today

| Reading | Raw data | What we make of it | Weak point |
|---|---|---|---|
| Tape label (`tape/read.ts`) | price, OKX and Binance OI in USD | "Longs adding", "Shorts covering"... | dollar OI (above); OI never says which side is new |
| Fade context (`tape/read.ts`) | 30 days of OKX OI in USD | crowded, so fade | points the wrong way, if anywhere |
| Weighted funding (`tape/read.ts`) | funding and OI on 3 venues | what holding a long costs | a price; past tests found fading it flat |
| Liquidation estimates (`tape/read.ts`, `clusters.ts`) | OI change, taker share, price | levels where forced orders sit | leverage mix is a guess, sides split by assumption |
| Measured liquidations (`stops/`, used in `forced.ts`) | crawled Hyperliquid positions | the same levels, seen | BTC and ETH only, one venue, partial coverage |
| Options and DVOL (`tape/read.ts`) | Deribit book | pinning levels, expected range | wall and pin effects not tested here |
| Coinbase premium (`tape/read.ts`) | two spot prices | US spot demand | USDT moves against USD sit inside it |
| Forced map (`forced.ts`) | funding, OI, account ratio, liquidation fills, levels | trapped side, and whether it is breaking | sums correlated inputs; weights are judgement |
| Trap score (`trap.ts`) | price, OI in coins, funding, premium, volume | 0-100, how much a move leans on leverage | points are judgement, never graded for return |
| Sweep fuel (`sweep-fuel.ts`) | position map before the sweep, one book read | liquidations and stops cleared | lower bound; needs the crawl running |
| Spot vs perp (`spot-perp.ts`) | OKX hourly volume on both | who led | volume has no side: heavy spot *selling* also counts as a lead |
| Taker flow (`hlflow.ts`) | Hyperliquid trades | share of aggressive buying, 4h | one venue, and Binance leads it [1] |
| Moves (`measure.ts`) | price | move against own volatility and against BTC | none: this is the right yardstick |

**Missing before this study:** how price responded to flow, book depth over time, OI split by who was aggressive, entry
prices of open positions, and any grade of whether these readings lead anywhere. All of them are now tested below.

The four price-vs-OI labels, even in coins, were followed by 24h returns within two standard errors of zero in both periods.
They describe.

## 2. The framework, and where yours needed changing

Your start: aggressive flow meets liquidity, on top of positions that can be forced out. Three corrections from the data.

- **Quotes move without flow.** Taker flow explains 14-31% of the same 4h move. The rest is quotes being moved: news, BTC,
  other venues. BTC explains 68% of ETH's 4h moves and 39-55% of most large alts (HYPE 32%, ZEC 23%). So the first
  question is what else moved.
- **Liquidity is a reaction as much as an obstacle.** After a 3 sigma hour the typical book is 4-12% thinner and mostly back
  within 8 to 24 hours. The rare case is the dangerous one: a study of Oct 10 2025 found spreads back near normal in weeks
  while depth on four of five contracts was still at 66-79% [2].
- **Explaining and predicting are separate jobs.** Flow explains a lot of now and nothing of next.

The chain: **cause outside the market → quotes and flow → book → price → positions under water → forced flow**, which loops
back into flow. Tradespace sees the middle well. It sees the last step only on Hyperliquid.

## 3. The measures

All from free data. Binance archive = data.binance.vision, no key. "Added" is over price, volatility and volume.

| Measure | What it could tell us | Source, history | Timeframe | How it fools you | Added? |
|---|---|---|---|---|---|
| Price response to flow (`absorb`) | a large passive seller or buyer | Binance archive, 2020+ | 1h-1d | news moves quotes and looks like absorption | no |
| Impact per dollar (`impact`) | a thin, fragile market | same | 1d | rises whenever volatility does | search only |
| Book depth (`depth`) | how far an order pushes price | same, 2023+ | minutes-1d | quotes get pulled; the feed breaks | no |
| Bid/ask imbalance (`depthimb`) | who is waiting | same | seconds-1d | resting orders fade the last move | search only |
| Depth refill (`refill`) | do makers trust the new price | same | 1h-1d | few events | no |
| Spot flow minus perp flow (`spotperp`) | cash buying against leverage | same, spot and perp | 4h-1d | arbitrage ties them within seconds | no |
| Coinbase premium (`cbprem`) | US demand | Coinbase API, years | 4h-1d | USDT/USD; the premium follows price | tiny: 2-6 bp gross, under cost |
| Opening vs closing flow (`opening`) | new bets or exits | Binance archive, OI from 2021 | 4h-1d | OI nets out opens against closes | no |
| Under-water positions (`underwater`) | who feels pain | same, modelled | 1d-1w | entry prices are guessed; close to plain momentum | no |
| Forced exits (`forced`) | liquidations feeding each other | same, proxy | 1h-1d | a proxy; the few big days decide the average | search only |
| Quarter-hour flow (`quarter`) | scheduled algorithms [3] | same, 1m bars | 4h-12h | paper used 10-second data and tested no costs | no |
| Move vs expected (DVOL) | is this move large | Deribit API, 2021+ | 1d-1w | BTC and ETH only; usually set too high | not beyond realized volatility |
| Which venue moves first | who sets price | literature | under 10 s | gone before a 5m tick | not tested |

On the last row: Binance led Hyperliquid in every window of a May-June 2026 study, though a minority of Hyperliquid wallets
persistently trade *before* Binance moves [1]. Tradespace can't act in seconds, but following those wallets is a separate idea.

## 4. The test

Rules were committed before any result (`PLAN.md`; the git history shows the order). Search Jan 2023 to Jun 2025, holdout
Jul 2025 to Dec 22 2026. Hourly readings, entry 5 minutes later, 14 bp per round trip plus real funding, against 1,000
random entries with the same coin, side, month and volatility. Passing the search took |t| of 3 because there were 33 tests.

| Trade | Search, net | Beat random | Holdout, net (95% range) | Beat random |
|---|---|---|---|---|
| Follow the Coinbase premium, 4h | -8 bp | 99.8% | **-12 bp** (-16 to -8) | 83% |
| Fade a forced hour, 24h | +42 bp | 100% | **-23 bp** (-56 to +10) | 31% |
| Go against the heavier side of the book, 24h | +3 bp | 98% | **-6 bp** (-23 to +10) | 82% |
| Buy when impact is high, short when low, 24h | -28 bp | 96% | **-34 bp** (-68 to -2) | 90% |

Pass was net above zero and above 95% of random. The forced-hour fade is the one to remember: it beat every random draw for
two and a half years, then failed.

**Volatility.** Past volatility, volume and hour of day explain 48% of the variation in the next day's volatility. The best
of the 11 added 0.4 points. DVOL added 4.1 points in the search and 0.2 in the holdout (BTC, ETH).

### What to distrust

- I changed the forced-hour trade after the search and before the holdout: its score had the wrong sign, an artefact of
  the regression. That makes 35 tests.
- The holdout was read twice. Binance's depth history turned out to be frozen or stubbed 2.5% of the time, so I filtered it
  and reran everything. No verdict changed.
- The ranges on the 24h trades are wide. An edge under about 20 to 30 bp could hide in them. The premium result is tight.
- One definition per measure, hourly clock, Binance data, today's coin list. Trading in seconds is a different game.
- One untested lead: *buying* after any forced hour, up or down, made 121 bp gross in the search and 47 bp in the holdout
  (range -12 to +122). I found it by looking at the holdout, so only new data can judge it.

## Sources

1. [Binance and Hyperliquid price discovery, 2026 preprint](https://www.researchsquare.com/article/rs-10147582/v1)
2. [Lim, Two-Regime Liquidity Recovery, 2026](https://journals.lincoln.ac.nz/index.php/JFDA/article/view/1395)
3. [Kim and Hansen, The Quarter-Hour Effect, 2026](https://arxiv.org/abs/2607.09426)

Also read, abstract or in part:
- [Donier and Bonart](https://arxiv.org/abs/1412.4503): impact grows with the square root of size on Bitcoin; the uninformed
  part fades almost completely.
- [Silantyev](https://link.springer.com/article/10.1007/s42521-019-00007-w): on BitMEX, trade flow explained same-period moves
  better than order book flow.
- [Schmeling, Schrimpf and Todorov, Crypto Carry](https://www.bis.org/publ/work1087.htm): a high futures premium predicts
  crashes. Not retested here.
- [Jeon](https://arxiv.org/abs/2607.09230): the state of the book predicts the next state of the book over minutes; order flow
  adds little for BTC.
- [Easley, O'Hara and others](https://ssrn.com/abstract=4814346): microstructure measures have some predictive power for price
  dynamics that matter to market makers and hedgers.
