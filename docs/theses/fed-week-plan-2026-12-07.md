# Fed week plan: pass the evals, blow nothing (7 Dec 2026)

Status: **RETIRED 9 Dec 11:30 UTC: every ticket below is off.** BTC rungs: superseded (8 Dec setup B, then 9 Dec
setup C in `btc-short-setups-2026-12-09.md`). S&P fade 1.12R and breakdown 0.88R to TP1 after fees, ETH 1.95R, Nasdaq
has no target. The gate (`src/plan/gate.ts`, `bun run setups`) keeps them out; numbers in `radar/setups.json`.
Was: re-cut 7 Dec 17:45 UTC on his "Update them" (17:40 UTC), planned, not placed.** First pick 13:32 UTC: "Shorts and fade". He places every order himself.

## Re-check 9 Dec 11:05 UTC (balances read in his Chrome, unchanged since 7 Dec)

Balances: Breakout 10K $9,773.96, Breakout 25K $24,496.65, Propr 10K $10,000.00, all flat. The desk's sizer
(`src/desk/risk.ts`, 0.5% risk, R:R ≥ 2 to TP1 at its fee rates) on the tickets below:
- **Breakout 10K BTC ladder:** refused, R:R 1.96 to TP1 46,900 (risk $129 is also 1.3% of balance, over the 0.5% policy).
- **Breakout 25K BTC ladder:** passes, R:R 2.55; at the 0.5% policy it is 0.025 @ 49,500 · 0.063 @ 50,900 (risk $121).
- **Propr S&P fade:** R:R about 1.1 at the desk's 0.09% fee and 1.5 at Propr's 0.015% maker, under 2; $100 risk is
  also 1% of balance. Not tradable as written.
- The BTC rungs were superseded on 8 Dec by `btc-short-setups-2026-12-08.md` setup B; its sizes stand.

## Current tickets (re-cut 7 Dec 17:45 UTC; replace every earlier ticket below)

- **Breakout 10K, BTC short:** 0.016 @ 49,100 · 0.018 @ 49,500 · 0.046 @ 50,900 · SL 51,800 · TP 46,900 / 45,800 (risk $129; all filled +263 / +351)
- **Breakout 25K, BTC short:** 0.021 @ 49,500 · 0.053 @ 50,900 · SL 51,800 · TP 46,900 / 45,800 (risk $99; all filled +264 / +345)
- **Propr 10K, S&P short (fade):** 0.70 @ 7,275 · 1.05 @ 7,295 · SL 7,340 · TP 7,200 / 7,120 (risk ~$100; +148 / +288)
- Propr breakdown alternative, unchanged: 1.15 @ 7,195 after an hourly close under 7,200 · SL 7,275 · TP 7,100 / 7,000. One index trade at a time.
- Cancel unfilled BTC rungs on a daily close above 49.8K (was 49.1K): the top of the 48.8-49.8K short cluster.
- Pull unfilled rungs before Wed 18:30 UTC (FOMC 19:00). Breakout fees 0.04% a side, Propr 0.015% maker / 0.045% taker, included.
- Partial fills: 10K first two rungs only is about 0.95R to TP1 and 1.4R to TP2; 25K first rung only is 1.1R / 1.6R.

What changed and why:
- BTC: the first rung moves from 48,900 to 49,100 and a 49,500 rung is added, so the fills sit inside the 48.8-49.8K
  cluster instead of under it. TPs move to just above the long clusters at 46.7K and 45.7K.
- S&P: the 7,330-7,345 fade zone is now 1.7% above price after today's -1.2%. The fade moves to a bounce into Friday's
  7,297 close, with the stop above it.

## Market (7 Dec 17:40-17:45 UTC)

- BTC 47,430 (Legend, Binance perp) / 47,229 (CoinGecko); 24h range 45,500-48,750. ETH 1,455. SOL 60.1 (-2.9%). HYPE 58.1 (-5.5%).
- Funding: BTC -0.0050% Binance (Legend), -0.0033% OI-weighted (CoinGlass). ETH -0.0043% Binance (Legend).
- OI: BTC Binance $5.38B +2.7% 24h (Legend); all venues $37.2B +1.6% (coinperps). ETH Binance $3.83B -1.7% (Legend).
  Long/short 0.99 (coinperps). Read: OI rising with price up and funding slightly negative. Shorts are adding into the
  bounce, which is fuel for a squeeze into the cluster above, where the ladder sits.
- BTC clusters (coinperps, Binance 24H and 7D model, 17:43 UTC): shorts 48,145 ($12.8M), 48,189 ($24.2M), 48,901
  ($19.5M), 49,034 ($32.0M); about $200M between 48.8K and 49.8K on the 7D model; all three venues' largest short level
  49,041 ($66.7M). Longs 46,676-46,801 ($42M; all venues $63.7M at 46,683), 45,698 ($21-25M), 44,755 ($24M), 42,349 ($58.5M).
  Within 5%: shorts $294-301M vs longs $317-350M (balanced). 7D all venues: shorts above $6.6B vs longs below $1.5B.
- Cross-check 7 Dec 17:50-17:56 UTC, four sources. Why the heatmaps were blank at 17:40: his PC clock read 02:02 UTC
  (about 16 hours behind), so CoinGlass rejected the time-signed heatmap requests (error 40001). With the page time
  corrected the Legend heatmap loaded. Fix on his side: Windows "Set time automatically" and "Sync now".
  - CoinGlass Liquidation Map, Binance+OKX+Bybit, 1 day: shorts 48.25-48.5K $179M, 48.75-49.25K $360M (49,011 $69M,
    49,065 $71M), 49.25-50K $170M; longs 46.75-47K $138M, 45.5-46K $293M (46,095-46,149 $98M). 7 day: shorts 48.5-49.5K
    $660M (49,042 $123M, 49,554 $96M), 50-51K $414M, 51.5-52.5K $369M; longs 45-46.5K $884M.
  - CoinGlass Legend heatmap, Binance BTCUSDT model 1, 1h, 17:54 UTC: shorts 48,324 $46M; 48.8-49.1K $136M (49,132
    $76M); 49.45-49.94K $95M; 50,748 $79M; 51.23-51.40K $73M; 52.04-52.20K $105M. Longs 46,546 $69M; 46.0-46.1K $36M;
    45.6-45.7K $51M; 45.1-45.3K $44M; 42,344 $45M.
  - coinperps Binance 24H, 17:55 UTC: shorts 48,189 $24M, 48,901 $20M, 49,034 $32M (cumulative $206M); longs 46,676 $42M,
    46,187 $21M, 46,053 $18M, 45,698 $21M. Binance 7D largest shorts sit at 55-58K; Hyperliquid 7D shorts 54.7-58.6K.
  - Glassnode: the futures liquidation heatmap needs Glassnode's paid market package; not signed in there, not read.
  - All three readable sources put the nearest big short band at 48.8-49.6K, where rungs 1-2 sit, and a second one at
    50.7-51.4K, just under rung 3. New: Legend shows $105M at 52.0-52.2K, 200-400 above the 51,800 stop. Tickets unchanged;
    the stop is his call (keep 51,800, or 52,400 with sizes cut to hold the same $ risk).
  - ETH (Legend, 17:54 UTC, 1,451): shorts 1,494 $25M, 1,520-1,528 $41M, 1,570-1,583 $54M, 1,637 $42M; longs 1,397-1,410
    $81M, 1,381 $55M, 1,364-1,368 $75M, 1,351-1,355 $63M. CoinGlass 7 day agrees (shorts 1,480-1,540, longs 1,360-1,400).
- ETH clusters (coinperps Binance 24H): shorts 1,489 ($11.7M), 1,519-1,525 ($18M); longs 1,436 ($11.2M), 1,415, 1,382.
- S&P 500 7,209.71 at 17:43 UTC (-1.20%), Friday close 7,297. Nasdaq -1.6%, SOX -4.3% on Nvidia; VIX 23.6.
  Sources: Reuters via Investing.com, Yahoo Finance, 7 Dec.

## Earlier picks (superseded by Current tickets)

## Account roles (agreed 7 Dec 13:36 UTC: "Exactly right.")

- Breakout 10K is the aggressive account: $273.96 above the $9,500 floor, worth less than a fresh eval, needs +$1,426.
- Breakout 25K is the account to protect: $746.65 above the $23,750 floor, needs +$3,503.
- Propr 10K stays as planned ($100 risk on the S&P fade).

Re-sizing (chosen: the 10K ladder and the 25K at $100; the one shot was not picked). Breakout fees 0.04% a side included:
- 10K aggressive, one shot (not chosen): 0.182 @ 50,900 · SL 51,600 · TP 47,300 / 46,100 (risk $135; +649 / +867). One loss leaves $139.
- **10K aggressive, ladder (chosen):** 0.015 @ 48,900 · 0.016 @ 49,100 · 0.046 @ 50,900 · SL 51,800 · TP 47,300 / 46,100 (risk $130; +215 / +307).
- **25K protected (chosen):** 0.018 @ 49,100 · 0.053 @ 50,900 · SL 51,800 · TP 47,300 / 46,100 (risk $100, was $171; +221 / +307).
- The 50,900 rung sits on the 50,829 short cluster ($78M) and the 51,600 stop clears the 50.3-51.3K band. A daily close above 49.1K still cancels every unfilled short rung.

## His frame (7 Dec, his words, trimmed)

"For me, the biggest priority is passing the accounts and not blowing them up. I'm in no rush to buy the dip because
I think the dip, the bottom is forming." "Bitcoin and the crypto assets likely front-ran what's going to happen to
equities and AI spending." "I can sit on our hands." "This is the time to rebuild our positions and to position
intelligently against the broader market."

## Accounts (read 7 Dec 12:31 and 13:22 UTC in his Chrome)

| Account | Equity | Floor | Room to floor | Daily limit (reset) | Open |
|---|---|---|---|---|---|
| Breakout 10K Pro | $9,773.96 | $9,500 static | $274 | $300 (00:30 UTC) | flat, no orders |
| Breakout 25K Pro | $24,496.65 | $23,750 static | $747 | daily line $23,761.75 (00:30 UTC) | flat, no orders |
| Propr 10K 1-Step Pro (#1bTt) | $10,000.00 | $9,500 static | $500 | $300 (00:00 UTC) | flat, no orders |

Targets: $11,200 / $28,000 / $11,200. Propr fees 0.045% taker / 0.015% maker; Breakout 0.04% a side.
Propr lists SP500-USDC and XYZ100-USDC (Nasdaq 100) at 10x. An earlier Propr 10K Pro shows as breached at -3.17%:
the 3% daily line is the one that kills these accounts.

## Market (7 Dec ~13:20 UTC)

- BTC 46,530 (Propr/Hyperliquid), 46,565 (CoinGecko). Dec 5 wick 40.8K, bounce since.
- CoinGlass Binance BTCUSDT 24h heatmap, Model 1 (13:22 UTC): shorts 47,121 ($36.7M), 47,477 ($37.1M), 48,901
  ($19.5M), 49,034 ($26.8M); longs 46,053 ($33.9M), 45,698 ($14.9M), 45,431 ($18.0M), 44,719 ($13.9M). Same zones as
  the 12:08 Legend read (shorts 48.7-49.05K and 50.9-51.3K, longs 45.5-45.8K and 44.4-44.7K).
- Funding: BTC OI-weighted -0.0014%, ETH -0.0004% (CoinGlass); Hyperliquid BTC +0.0006% (Propr). OI $92.7B, -1.1%
  24h; long/short 49.3/50.7. Read: no crowded side, shorts slightly paying. Not a squeeze setup, not a flush setup.
- Legend (CoinGlass Legend, Binance 1h, Liquidation Heatmap Model 1, 13:27 UTC, his Chrome):
  - BTC shorts above: 49.0-49.7K $164M (49,213 $72M); 50.3-51.3K $148M (50,829 $78M); older bands 56-58.5K.
  - BTC longs below: 45.3-46.3K $71M; 43.9-44.8K $70M; 42.1-42.6K $86M (42,425 $45M).
  - Read: twice as much short leverage above as long leverage below in the next 10%. A squeeze into 49-51K is the
    easier path first; that is where the short ladder sits, with the stop above the 51.3K band.
  - Legend Binance BTC: OI $5.23B (-0.36% 24h), funding -0.0041%, 24h range 45,500-48,750.
  - ETH 1,458: longs 1,370-1,395 $127M (1,382.7 $55M); shorts 1,517-1,543 $53M. Here the long side is the bigger
    magnet, so ETH leans to a sweep of 1,380 first. ETH OI $3.90B (+1.2%), funding +0.0001%.
- Equities: S&P 7,297 Fri close (-1.5%), ~7% under the 6 Oct high; SP500 perp 7,266, XYZ100 26,607 on Propr.
  Nasdaq futures -0.8 to -1% Mon on Nvidia's late 10-Q and material-weakness admission. 10y ~5.0%.
  Sources: CNBC, Reuters via Yahoo/Investing.com, 7 Dec.
- Fed is hiking: CME FedWatch ~95% for +25bp on Wed (to 4.00-4.25%), dot plot expected to show ~2 more in 2027.

## Calendar (UTC = his time)

- Wed 9 Dec 19:00 FOMC statement and dots, 19:30 Warsh presser; Broadcom earnings after the US close (~21:15).
- Thu 10 Dec 13:30 November CPI (consensus headline -0.1% m/m, core +0.2%); Huang's classified House hearing.
- No new entries at market from Wed 18:30 to Thu 14:00. Orders already resting above or below price may stay.

## The rules for this week

1. **Default is flat.** Nothing triggers, nothing is done. Sitting on hands is a valid week.
2. **One direction across all three accounts.** Both firms ban offsetting positions across accounts and venues,
   correlated assets included. A BTC long on Breakout next to an S&P short on Propr reads as a hedge. Shorts
   everywhere or longs everywhere, never both.
3. **Risk caps (all stops hit, fees in):** Breakout 10K $60 open, Breakout 25K $175 open, Propr 10K $100 per trade
   and one index trade at a time. That is 22%, 23% and 20% of the room to each floor, and under a third of each daily
   limit. Two full losses in a row on any account still leave it alive.
4. **Inside 2% of a target, halve the size.**

## Modes and triggers (conditions, not permanent levels)

- **A. Flat (now).** BTC between the 46K long pocket and the 47.1-49K short pockets, funding flat, Fed ahead.
- **B. Risk-off continuation (his thesis).** Any of: BTC squeezes into the 48.9-51K short liquidity and fails
  (resting shorts take it); S&P rallies into 7,330-7,345 and stalls; or S&P loses 7,200 on an hourly close after the
  Fed or CPI. Shorts on all three accounts.
- **C. Bottom confirmed.** BTC daily close above ~48K that holds through CPI, with US spot demand back and funding not
  hot. Then shorts come off and a long plan is sized fresh from that day's data (pullback into the reclaimed zone,
  stop under the last higher low). No resting dip-buys before that.
- **Cancel unfilled BTC short rungs** if BTC closes a day above 49.1K: the cluster was taken and the bid is real.

## Orders (only in mode B)

Breakout 10K, BTC short ladder (risk $57 at the stop):
- 0.006 @ 48,900 · 0.007 @ 49,100 · 0.021 @ 50,900 · SL 51,800 · TP 47,300 / 46,100

Breakout 25K, BTC short ladder (risk $171 at the stop):
- 0.019 @ 48,900 · 0.021 @ 49,100 · 0.061 @ 50,900 · SL 51,800 · TP 47,300 / 46,100

Propr 10K, S&P short, one of the two (risk ~$100, leverage set at 2-3x, cross):
- Fade: 0.61 @ 7,330 · 0.75 @ 7,345 · SL 7,405 · TP 7,200 / 7,100
- Breakdown (after an hourly close under 7,200): 1.15 @ 7,195 · SL 7,275 · TP 7,100 / 7,000

Nasdaq alternative to the S&P fade (higher beta to the AI unwind): 0.117 @ 26,850 · 0.182 @ 27,000 · SL 27,250.

ETH alternative to the BTC ladder on Breakout (one or the other, never both; Breakout fees 0.04% included):
- 10K: 0.55 @ 1,525 · 0.75 @ 1,540 · SL 1,578 · TP 1,440 / 1,390 (risk $60; +122 / +188)
- 25K: 1.6 @ 1,525 · 2.2 @ 1,540 · SL 1,578 · TP 1,440 / 1,390 (risk $175; +355 / +548)

## What would change the plan

- BTC daily close above 49.1K, or above 48K held through CPI: mode C, shorts off.
- S&P hourly close under 7,200: breakdown short live; BTC short rungs stay.
- Dots show 3+ hikes in 2027 or core CPI 0.3%+: risk-off odds up; keep shorts, no longs.
- Funding turns clearly negative (< -0.01%) with OI rising into lows: shorts crowded, take short profits early.
- Nasdaq makes a new low while BTC holds above 44.7K: BTC setting its own pace (his "front-ran" thesis), the first
  sign for mode C.
