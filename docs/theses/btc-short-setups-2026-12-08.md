# BTC short setups: short now vs squeeze first (8 Dec 2026)

Status: **RETIRED 9 Dec 11:30 UTC, superseded by `btc-short-setups-2026-12-09.md` (setup C).** A: price is above its
invalidation. B: rungs 1-2 sit under the 9 Dec price (they would fill at market) and rung 1 alone pays 1.55-1.57R after
fees. The gate (`src/plan/gate.ts`, `bun run setups`) keeps both out. Was: dry mode, planned, not placed. Built 8 Dec 17:20-17:30 UTC on his "this is the ideal range for a short"
and "unless they get squeezed first, which can be anticipated" (17:15 UTC). He places every order himself; nothing here
is sent to an exchange. Pick one variant: both are shorts (same side on every account, so no hedge), but A's stop sits
below B's ladder, so running both means paying A's stop to get B's fill.

Supersedes the BTC rungs in `fed-week-plan-2026-12-07.md` (49,100 / 49,500 / 50,900, SL 51,800): never placed, and
they now sit 6-10% above price.

## Re-check 9 Dec 11:05 UTC: balances unchanged, sizes stand

Read in his Chrome, read only: Breakout 10K $9,773.96 and Breakout 25K $24,496.65 (equity = balance, flat, same as
7 Dec), Propr 10K $10,000.00 (flat, 0%). Room to the binding limit: 10K $273.96 (floor), 25K $734.90 (daily line
$23,761.75), Propr $300 (daily, from the $10,000 00:00 UTC balance). On each account the 0.5% policy risk is under the
room left after the desk's 0.5% buffer, so room does not cut any size: the desk's `sizeOpen` returns B's tickets above
unchanged (10K 0.015/0.020/0.015, 25K 0.039/0.052/0.039, Propr 0.015/0.021/0.015). BTC 48,636 on CoinGecko at 11:07
UTC: above rungs 1 and 2, so those two fill at market the moment they are placed; rung 3 and the 48,800 4h-close
invalidation are both close.

## Tickets

Risk is the desk policy, 0.5% of balance (`radar/desk-accounts.json`). Fees in, at the desk's own rates
(`src/journal/firms.ts`: 0.08% a side Breakout, 0.09% Propr, the conservative figure `risk.ts` sizes with). R:R is to
TP1, as `risk.ts` checks it. Lots rounded down to 0.001 BTC. Breakout leverage fixed at 10x; Propr set to 10x.

### A. Short now, from the current range

- **Breakout 10K:** 0.025 @ 46,450 · 0.025 @ 46,900 · SL 47,550 · TP1 44,650 / TP2 42,450 · risk $47.5 · R:R 2.14 · +$98 / +$208
- **Breakout 25K:** 0.064 @ 46,450 · 0.064 @ 46,900 · SL 47,550 · TP1 44,650 / TP2 42,450 · risk $121.7 · R:R 2.14 · +$250 / +$532
- **Propr 10K:** 0.026 @ 46,450 · 0.026 @ 46,900 · SL 47,550 · TP1 44,650 / TP2 42,450 · risk $49.9 · R:R 2.02 · +$101 / +$216

Average entry 46,675. Rung 1 sits on the Binance futures ask wall (46,441.7, $19.4M) and fills on any small bounce;
rung 2 sits into the Hyperliquid ask wall (46,952, $10.5M) and the first short cluster (46,887 / 46,958). The stop
clears the 47,086 and 47,325 short clusters plus a buffer, so a sweep of those survives; a squeeze to 48.4K does not.
TP1 sits above the 44,500 Binance futures bid wall ($24.4M) after the long clusters at 46,015-46,251, 45,426 and
44,719 are run; TP2 sits above the 42,362 long cluster ($57.8M) and the 42,000 spot bids. Rung 1 only: half the
risk, R:R 1.47 to TP1 and 3.3 to TP2.

- **Invalidation:** a 1h close above 47,330 (the 46.9-47.3K short clusters swept and held): the squeeze is under way.
- **Skip it if:** funding goes negative (under -0.003% OI-weighted) while aggregate OI rises on a down move, which is
  shorts piling in and fuel for B instead; or the 1h taker buy ratio holds above 1.10 with 1h short liquidations over
  $20M; or price is already above 46,900 when he gets to it (then it is B's setup, not A's).
- **Expires:** Wed 9 Dec 18:30 UTC. Pull unfilled rungs then (no new entries 18:30 Wed to 14:00 Thu UTC, FOMC and CPI).

### B. Squeeze first, ladder into the sweep

- **Breakout 10K:** 0.015 @ 48,320 · 0.020 @ 48,460 · 0.015 @ 48,700 · SL 49,350 · TP1 46,500 / TP2 45,480 / TP3 44,560 · risk $46.9 · R:R 2.04 · +$96 / +$147 / +$193
- **Breakout 25K:** 0.039 @ 48,320 · 0.052 @ 48,460 · 0.039 @ 48,700 · SL 49,350 · TP1 46,500 / TP2 45,480 / TP3 44,560 · risk $122.0 · R:R 2.04 · +$249 / +$382 / +$501
- **Propr 10K:** 0.015 @ 48,320 · 0.021 @ 48,460 · 0.015 @ 48,700 · SL 49,350 · TP1 46,500 / TP2 45,480 / TP3 44,560 · risk $48.4 · R:R 2.01 · +$97 / +$149 / +$196

Average entry 48,490. The rungs sit in the biggest short pool on every 24h model: 48,319 ($23.4M) and 48,439 ($28.1M)
on Binance, 48,458 ($59.6M) across Binance + Bybit + Hyperliquid, and the +5% line at 48,695 ($275.7M cumulative).
The stop sits 1.3% above the top of that pool and under the 50,000 / 50,300 spot ask walls. TP1 sits above the
46,251 and 46,015 long clusters, TP2 above 45,426, TP3 above the 44,500 bid wall. Rung 1 only: 30% of the risk, R:R 1.57 to
TP1 and 2.5 to TP2.

- **Place the ladder only after these show the squeeze is real (two or more):**
  1. A 1h close above 47,330: the 46.9-47.3K short clusters are swept.
  2. Short liquidations over $20M in 1h (CoinGlass futures page; now $1.34M).
  3. 1h taker buy/sell above 1.10 on Binance and Hyperliquid (now 1.03 / 1.02 over 24h).
  4. OI rising with price (aggregate 1h OI change positive on a green hour) or funding flipping positive above
     0.010%: late longs chasing into the cluster, which is what the ladder sells to.
- **Exhaustion to look for at the rungs:** funding above 0.010%, OI flat or falling while price makes a new high, a
  wick through 48,460 that closes back under it on the 15m.
- **Invalidation:** a 4h close above 48,800: the pool cleared and price held, so the squeeze is turning into a trend.
- **Skip it if:** price flushes under 45,950 first (the long pools went first; the squeeze isn't coming before the
  Fed and A's targets are being hit instead); or the move to 48.3K comes as one news candle inside the blackout.
- **Expires:** Wed 9 Dec 18:30 UTC, like A. After CPI (Thu 14:00 UTC) re-read and re-cut before placing again.

## Which is better now (my read, his call)

A has the edge right now, on positioning; B is the better trade only if the squeeze signals above light up.

- **For A:** the crowd is long, not short. Retail account L/S 2.39 Binance, 2.13 OKX, 2.25 Bybit; OI-weighted funding
  +0.0041% and drifting up; OI −4.82% in 24h with 64% of liquidations longs ("long unwinding" on 12h and 24h). Shorts
  aren't crowded, so the squeeze has little fuel: no negative funding, no OI build on the down move. Spot taker net
  selling −$221.6M in 24h. Fear & Greed 6. On the 7D model the lean is 1.5x more longs below within 5% ($409M vs $265M),
  with $73M of longs at 46,015-46,251 right under price. Headlines 16:56-17:05 UTC report BTC closed below its
  average buyer cost for the first time since 2023 and holders realized about $16B of losses (The Defiant / Crypto
  Briefing; on-chain, not re-checked on Glassnode).
- **For B:** every 24h model leans up: 66% shorts within 5% on Binance (2.0x), 70-72% across venues, and the single
  biggest level is 48,458 ($59.6M). Options max pain for the 9 Dec expiry is 47,000 ($393M), above price. The last 5m,
  30m and 1h read "short build-up" (small: +$7M OI in 5m, flat 1h). Top traders on Hyperliquid (0.80 by position) and
  OKX (0.55) are net short, so there are shorts to squeeze.
- **What tips it:** B's cost when the squeeze never comes is a missed trade; A's cost when it does is a full stop. A
  is the trade if he wants exposure before the Fed; B is the trade if he'd rather wait for the market to show its hand.

## Data (8 Dec 2026, UTC; every figure read in the browser, nothing from memory)

- **CoinGlass BTC overview, 17:16:41:** price 46,366.1 (−2.21% 24h), range 46,182.9-48,250.0; aggregate OI $35.45B
  (−4.82%), OI/market cap 3.80%; OI-weighted funding 0.0041%; 24h liquidations $119.82M, 64% longs; Fear & Greed 6;
  spot taker net −$221.61M 24h; ETF +$214.0M (Dec 7). Key levels: asks 46,441.7 Binance futures $19.4M, 46,952
  Hyperliquid $10.5M, 50,000 Binance spot $4.5M, 50,300 Coinbase $2.7M; bids 45,949 Hyperliquid $10.5M, 44,500
  Binance futures $24.4M, 42,000 Binance spot $10.5M / Coinbase $6.4M; short cluster 48,438.7 ($28.1M); long cluster
  46,171.3 ($17.1M); max pain 47,000 (9 Dec expiry, $393.3M). Funding: Binance 0.0002%, OKX 0.0044%, Bybit 0.0052%,
  Hyperliquid 0.0013%/1h. OI 24h: Binance $5.18B (−3.78%), OKX $1.45B (−12.39%), Bybit $3.20B (−8.75%), Hyperliquid
  $2.22B (−0.82%).
- **CoinGlass BTC futures, 17:16:51:** taker buy/sell 24h Binance 1.0347, OKX 0.9970, Bybit 0.9757, Hyperliquid
  1.0191. Accounts L/S Binance 2.3875, OKX 2.13, Bybit 2.25, Hyperliquid 1.3443. Top-trader positions Binance 1.66,
  OKX 0.5516, Bybit 0.9821, Hyperliquid 0.8029. Liquidations long/short: 1h $477K / $1.34M; 4h $41.11M / $4.35M; 24h
  $76.40M / $43.42M. OI by window: 5m +$7.1M (short build-up), 1h flat (short build-up), 4h −$875.2M, 24h −$1.8B
  (long unwinding). Binance perp basis −0.038%.
- **coinperps heatmap, Binance 24H, 17:17:** shorts above $352.8M vs longs below $139.6M; within 5% 66% shorts (2.0x).
  Shorts 46,887 ($18.0M), 47,086 ($17.1M), 47,325 ($20.2M), 48,319 ($23.4M), 48,439 ($28.1M). Longs 46,171 ($17.1M),
  45,972 ($15.4M), 45,853, 45,694, 45,495. Moves: +2% $74.1M shorts, +5% $275.7M; −2% $110.3M longs, −5% $139.6M.
- **coinperps heatmap, Binance 7D, 17:17:** longs below within 5% $409.3M vs shorts $265.0M (1.5x more below).
  Nearest shorts 46,958 ($25.5M), nearest longs 46,251 ($29.5M); long levels 46,015 ($43.9M), 45,426 ($28.4M), 44,719
  ($23.6M), 42,362 ($57.8M); short levels start at 55,206 on this view.
- **coinperps map, Binance + Bybit + Hyperliquid, 24H, 17:17:** shorts above $863.7M vs longs below $372.0M (70%
  shorts); largest short 48,458 ($59.6M, +4.5%); largest long 45,698 ($34.0M). Liquidations 8 Dec: Binance $92.7M
  (62% shorts), Hyperliquid $69.1M (60% shorts).
- **Not read:** Glassnode (the sandbox proxy blocks it); the Breakout balances are the 7 Dec 13:31 UTC dashboard read
  and the Propr 10K is sized on its $10,000 start (the desk reads the live balance from Propr's API).
- **Calendar (Fed week plan):** options expiry Wed 9 Dec 08:00 UTC; FOMC Wed 19:00 UTC, presser 19:30; CPI Thu 13:30
  UTC; no new entries Wed 18:30 to Thu 14:00 UTC.

## Desk inbox

`btc-short-setups-2026-12-08.json` holds both variants as `setup_submit` payloads with `arm: false`, so submitting
them only logs them (Today and per account); the desk sizes them per account at the 0.5% policy, nothing is sent.
