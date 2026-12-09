# BTC short setup C: fade the sweep above the 24h high (9 Dec 2026)

Status: **dry mode, planned, not placed.** Built 9 Dec 11:16-11:30 UTC after his "Fix and adjust plans accordingly…
These kinda things can't happen" (11:13 UTC). The only live plan: it replaces the 7 Dec Fed-week BTC rungs and the 8 Dec
setups A and B. Registry entry `btc-short-c-20261209` in `radar/setups.json`; `bun run setups` shows it passing the gate.
He places every order himself; nothing here is sent to an exchange.

## Tickets (pull unfilled rungs at 18:30 UTC, FOMC 19:00)

R:R is to TP1 after fees (`src/journal/firms.ts`: 0.08% a side Breakout, 0.09% Propr, as `src/desk/risk.ts` sizes),
at the full fill and with rung 1 alone. Risk is 0.5% of the 11:05 UTC balances; lots rounded down to 0.001 BTC.

- **Breakout 10K ($9,773.96):** 0.026 @ 49,350 · 0.026 @ 49,550 · SL 50,300 · TP 47,050 / 46,000 / 44,600 · risk $48.35 · R:R 2.50 (rung 1 alone 2.16)
- **Breakout 25K ($24,496.65):** 0.065 @ 49,350 · 0.065 @ 49,550 · SL 50,300 · TP 47,050 / 46,000 / 44,600 · risk $120.87 · R:R 2.50 (rung 1 alone 2.16)
- **Propr 10K ($10,000.00):** 0.026 @ 49,350 · 0.026 @ 49,550 · SL 50,300 · TP 47,050 / 46,000 / 44,600 · risk $48.87 · R:R 2.46 (rung 1 alone 2.13)

Invalidation: a 1h close above 49,600 (the short pool cleared and held) cancels unfilled rungs.

## Why these levels (read 9 Dec)

- Price: BTC 48,559 (CoinGlass 11:17 UTC; Binance perp 48,569), 24h range 46,183-49,217, +1.45%.
- Rungs: 24h short-liquidation pools at 49,445 ($5.9M) and 49,577 ($3.8M) on Binance (coinperps 11:16 UTC), under the
  49,500 Binance futures ask ($11.2M, CoinGlass 11:17 UTC). The 49,093 pool ($8.8M) is the likely first sweep; the rungs
  sit above it and above the 24h high so a fill means the sweep overshot.
- Stop 50,300: above the 50,000 OKX spot ask ($25.0M) and the 50,150 Bybit futures ask ($20.0M) (CoinGlass 11:17 UTC).
- TP1 47,050: above the 47,000 OKX futures bid ($10.6M) and under the 47,500 max pain for the 10 Dec expiry ($310.8M OI).
  TP2 46,000: above the 45,969 long pool ($26.2M, the largest within 5%). TP3 44,600: under the 45,000-45,125 spot bids.
- Lean: 3.6x more long liquidations than short within 5% (coinperps Binance 11:16 UTC: $241.5M vs $67.6M); all-venue
  map 80% longs. Against it: 24h liquidations 65% shorts ($177.5M), OI flat to down (short covering), ETF +$418.2M on
  8 Dec, funding near zero (0.0008%), Fear & Greed 6.

## What was dropped

- S&P fade (7,275 / 7,295, SL 7,340): 1.12R to TP1 after Propr's 0.09%. A re-cut from the 7,217 ES print (Investing.com,
  ~10:49 UTC; Reuters 10:17 UTC -0.61%) needs TP1 near 7,125 for a fade from the 7,255-7,270 prior-close zone: no level
  read today supports that target, so no S&P setup is live.
- S&P breakdown (7,195, SL 7,275): 0.88R. Nasdaq alternative: no target. ETH alternative: 1.95R, and TP1 1,440 sits at
  the 9 Dec price.
- Longs weighed: none live. B's replacement is a BTC short on all three accounts (hedge ban on BTC), and the plan's
  rule holds no resting dip-buys before mode C (bottom confirmed); nothing in today's read is mode C (BTC -17.5% on 7D,
  Fear & Greed 6, long pools below).
