# Reading a perp

Reference for `prompts/routine.md`. Evidence: `docs/perps-framework/research.md`.

## Order of work

Answer in order. Write "unknown" for a missing input.

1. **Common or own?** `moves.residualZ` (the coin's return minus beta times BTC). Under 1 either way: it is the market, so stop looking for a coin-specific cause.
2. **Size.** `moves.z`, the move in the coin's own volatility on that timeframe. Use it for stops and size. `assets[].volatility` in `GET $BASE/api/public/desk-snapshot` has the normal 1d range, realized volatility and DVOL ranked on the coin's own past year: say what the stop is in normal days.
3. **Flow and response.** Taker flow and price over the same window. Opposite signs, or no response: "passive orders absorbed it", not a divergence signal.
4. **Opened or closed.** OI change in coins only. Up: new positions on both sides. Down: exits. Name the aggressor only if taker flow supports it.
5. **Forced next.** Measured Hyperliquid liquidations with their coverage, then clusters labelled "estimated", funding cost, unlocks and expiries. Give a level and a condition: "below X, about $Y of longs are forced (coverage Z%)".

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

- A side needs a cause outside this table: a catalyst, a level with an invalidation, or a graded setup. Agreeing readings of the same move are one piece of evidence.
- Separate the tenses: "shorts covered" is the past; "shorts will have to cover above X" needs step 5.
- Quote timeframe, venue and unit with every number. Never compare a dollar OI change with a price change.
- An impossible number (depth down 99% on one side in a quiet market, OI up 8% in 5 minutes) is a feed fault until a second source agrees.

## Perps Tape: `GET /api/v1/tape`

`{reads{BTC,ETH}, movers[], lines[], gaps{}}`, cached 15m (movers 1h), `?fresh=1` refetches.

- `tf`: price against combined OI over 4h (low timeframe), 1D and 1W (high). Quote the timeframe and keep low and high apart.
- `oiUnit: "coins"`: OI changes, percentiles and `liq` are in coins. Field missing: they are dollars, so draw no opened-or-closed conclusion.
- `setup.oiPct30d`: OKX OI against its last 30 days. Leverage, not a side. Ignore `setup.fade`.
- `liq` levels are estimates; say so when quoting one.
- Options levels, DVOL and the Coinbase premium are evidence to weigh like any other number.

## Options and dealer gamma: `GET /api/v1/options?timeframe=<chart>`

Every expiry inside that chart's reach, from Deribit, for each coin it lists (`&coin=BTC` for one). The readers and the checker have it in their packets already: read it here only for a verdict or an order they didn't cover. How to weigh it is in `prompts/timeframes/reader.md`, Options. Name `dealers_assumed` as assumed in anything you write.
