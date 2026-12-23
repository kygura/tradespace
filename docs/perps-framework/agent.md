# Perp reading framework, agent version

Draft for approval. Nothing loads this file. Evidence for each rule: `research.md`.

## Order of work

Answer these in order for any perp move or setup. Write "unknown" when the input is missing; never fill it by inference.

1. **Common or own?** Coin return minus beta times BTC (`moves.residualZ`). If |residualZ| < 1, attribute the move to the
   market and stop looking for a coin-specific cause in positioning.
2. **Size.** The move in units of the coin's own volatility over the same timeframe (`moves.z`). Use this for stops and size.
3. **Flow and response.** Net taker flow and price over the same window. Same sign: ordinary. Opposite sign or no response:
   say "passive orders absorbed it". This happens in 23-34% of 4h windows. Do not call it a divergence signal.
4. **Opened or closed.** OI change in coins only. Up: new positions on both sides. Down: exits. Name the aggressor side
   only if taker flow supports it.
5. **Forced next.** Measured Hyperliquid liquidations with their coverage, then estimated clusters labelled "estimated",
   funding cost, unlocks and expiries. State a level and a condition: "below X, about $Y of longs are forced (coverage Z%)".

## What each reading may be used for

| Reading | May support | May not support |
|---|---|---|
| Realized volatility, DVOL | size, stop width, expected range | direction |
| Taker flow, spot vs perp lead, Coinbase premium | explaining the move that happened | a forecast at 4h or 24h |
| Price vs OI label (coins) | rejecting a false story | a side |
| OI percentile | saying leverage is high | a fade by itself |
| Book depth, depth imbalance | order size, slippage | direction, volatility forecast |
| OI flush with a 2 sigma hour | "forced exits probably happened" | a fade or a chase by itself |
| Liquidation clusters | where a move could speed up, stop placement | a target price "should" reach |

## Rules

- A side needs a cause outside this table: a catalyst, a level with an invalidation, or a graded setup. Tape readings
  never add up to one. Five agreeing readings of the same move are one piece of evidence, because all of them move
  with price.
- Never raise `p_target` because of a reading in this table. The tested ones added nothing out of sample.
- Separate the tenses. "Shorts covered" is about the past; "shorts will have to cover above X" needs step 5.
- Quote timeframe, venue and unit with every number. Never compare a dollar OI change with a price change.
- An impossible number (depth down 99% on one side while price is quiet, OI jumping 8% in 5 minutes) is a feed fault until
  a second source agrees.
