# Flow replay

Tests the two trend setups (`balance_breakout` on 4h and 1D, `trend_pullback` with a 1D trend and 4h entry; `src/auction.ts`,
`src/setups.ts`), the flow checks on breakouts, the auction rules with real volume, and two flow states, on Binance
public data (data.binance.vision) for BTC, ETH and SOL since Jan 2024: USD-M perp 15m klines with taker volume, spot 15m
klines, 5m open interest and funding settlements. The method and every control are in the header of `replay.ts`.

Run it with the `flow-replay` workflow (Actions tab, or a push to the branch that touches these files), or locally where
data.binance.vision answers:

```
bash backtest/flow-replay/fetch.sh data
bun run backtest/flow-replay/replay.ts data out
```

Output: `out/results.json` (per setup, timeframe, entry mode, side and coin: trades, win rate, mean and median R, t, the
control's mean R; breakout results split by each flow check; the 80% rule and naked POC; the flow states) and
`out/trades.csv` (one row per trade).
