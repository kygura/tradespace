# BTC: the case for one more leg down (Nov 26, 2026)

Written ~00:30 UTC Nov 26. Price 60,438 (CoinGecko) / 60,466 (CoinPerps). 24h low 57,256.
Builds on `btc-cycle-bottom-2026-11.md` (PR #36). Every number has a source; lines marked
**speculation** are the read, not data.

## Verdict

One more leg down is the base case: **~55%** to 48–53K, **~20%** deeper to 41–45K,
**~25%** that the Nov 21 low holds. (speculation)

The market is now driven by ETF flows and perps. Spot ETF holders are selling at record pace,
the bounce is being bought with leverage, and price sits ~13.6% above realized price, the level
every past bear has closed below.

## Evidence for the leg

### ETFs (the main driver)
- November outflow record: $4.94B through Nov 24 (Bitfinex, crypto.news); $4.71B through Nov 23
  (TradingNEWS). Previous record June 2026, $4.51B.
- IBIT is ~84% of it; record day −$544.7M on Nov 20. Nov 23 −$569.7M, Nov 24 −$231.4M,
  Nov 25 −$74M (CoinPerps). 5-day −$2.1B (CoinPerps).
- ETF holdings ~1.22M BTC, near a 17-month low (Bitfinex). Selling > 5x mining output (TradingNEWS).
- ETF holder MVRV 0.97 (Glassnode, via PR #36) → cost basis ~61.7K (derived). Holders are under
  water, so rallies into 61–62K meet break-even selling.
- Bitfinex: below realized price with ETF outflows > $300M/day, the next target is the LTH cost
  basis near 48.3K.

### Perps (crowded long into a downtrend)
- Bitfinex: OI +13,200 BTC on Nov 24 while price fell 2.4% (dip bought with leverage); "buying
  since the cycle low appears to have come largely from futures."
- Live: OI $39.9B (+1.9% 24h), Binance account L/S 2.82 and rising, funding ~0.008% and rising
  (CoinGlass). No net-negative funding day Oct 20–Nov 18.
- Funding sources conflict: +6–8% annualised (Bitfinex) vs flat (TradingNEWS).
- Coinbase premium negative, −0.12% to −0.15% (US spot is a seller).
- Options: dealers short gamma 58–64K (Glassnode), which amplifies moves both ways. Nov 27 expiry
  $6.5–9.4B; max pain 70K (CoinGlass) vs 75K (secondary source, single).

### On-chain
- Realized price 53.2K (Glassnode, Nov 24). Glassnode: a close below 60K and the June low 58.5K
  "could open the way to the Realized Price at $53.2K."
- Every past bear closed below realized price. Depth below it: 2020 ~−15% (≈45K), 2022 ~−23% (≈41K),
  2018 ~−30% (≈37K). Depth mapping is derived.
- STH-SOPR 0.981, below 1 for 19 days. STH cost basis ~72.4K. LTH cost basis ~48.3K (Bitfinex) / 48.5K.

### Treasuries, miners, liquidity
- MSTR mNAV 0.92 (mnav.com). MSCI removal at the Nov 30 close: ~$1.5–1.6B passive stock selling
  (stock, not BTC). Strategy cost basis ~$75.45K; sale program up to $1.25B; Saylor Nov 19 "may sell more."
- Hashprice record low $29.36/PH/day (Luxor, Nov 23); hash rate −8% YoY; difficulty +9.5% expected
  ~Nov 26; MARA holds 13,597 BTC; Bitdeer sells all output.
- Stablecoins $280.33B, −1.33% on the week; −$14.2B in 30 days to Nov 9, fastest since June 2022.
- US 10-year real yield 2.81%, near a 23-year high.

## Evidence against (why it is 55%, not 80%)
- CME basis trade already unwound: CME OI 102.1K → 89.9K BTC (Nov 16–25), basis 4.8%, leveraged
  funds barely net short. That source of forced ETF selling is mostly spent.
- Realized losses heaviest since FTX, called "the first major capitulation event of this bear"
  (Glassnode). But in 2022 a similar spike came ~5 months before the final low.
- Miner stress is usually a late-bear marker.
- 7D liquidation maps: shorts above outweigh longs 5.9x (Binance) and 10.1x (Hyperliquid); all
  exchanges shorts $2.79B vs longs $1.30B (CoinPerps). Squeeze fuel above, short-term only.

## Where the leg lands (speculation)
| Zone | Why |
|---|---|
| 53.0–53.7K | Realized price 53.2K, PR #36 support 53.7K |
| ~51.5K | Long-liquidation cluster just below realized price |
| 48.0–48.5K | LTH cost basis; Bitfinex target with heavy ETF outflows |
| 44.6–45K | 2020-depth below realized price; 7–11% overshoot past 48K |
| 41K | 2022-depth (tail, inside the 20% scenario) |

## Positioning (his orders, his sizing; nothing here is placed)
- **Data contradiction with the current ladder:** 55.9/55.5/55.1K with stop 54.6K sits above
  realized price. If the leg comes, it likely fills and then stops out. Options: treat it as a
  bounce trade, pull it, or move it lower. His call.
- **Next-leg tranches:** ~53.0K (realized price), just under 51.5K (past the long cluster),
  ~48.0K (LTH basis). Stop in the gap around 44.6–45K, past the 2020-depth level, per the
  overshoot rule (never inside a cluster).
- **Shorts:** rallies into 61.7–66K (ETF break-even plus the 62–66K band). The 62,800 short
  (stop 63,550, target 60,550) and S2 66,300 fit this.
- Pull resting orders before Fri 08:00 UTC (Thanksgiving thin session, Nov 27 expiry).

## Confirms the leg
- Daily close < 58.5K, then < 53.7K.
- ETF outflows > $300M/day continuing.
- OI rising into lower prices; L/S staying > 2.5.

## Kills the leg
- A week of ETF inflows.
- Coinbase premium turns positive.
- Funding goes negative while price holds above 55.1K (shorts crowding instead of longs).
- Daily close > 66K.

## Calendar (UTC)
- Nov 26: Thanksgiving, US ETFs closed.
- Nov 27: short session, Deribit expiry 08:00.
- Nov 30: MSCI rebalance close.
- Dec 8: SpaceX lockup ends.
- Dec 9: FOMC.

## Gaps
Bloomberg, coincentral and incrypted pages refused fetch; Polymarket blocked, so no market odds.
Hash ribbon status unknown. Max pain sources disagree.
