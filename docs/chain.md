# On-chain collector (`desk:chain`)

The desk reads the same on-chain data Glassnode's weekly report is built on, from free sources, instead of relying on
the report alone. Code turns the numbers into fixed states (src/chain/signals.ts); the model only reads them.

## Where it runs

- **The desk's server (Ample).** The `chain` loop in `src/server/main.ts` runs whenever the desk loop does (turn it off
  with `CHAIN=off`). It collects every `CHAIN_EVERY` (a timeframe, default `4h`) and writes `desk:chain`, marked
  `server:<host>`. A failed pass tries again in 15m.
- **GitHub Action fallback.** `.github/workflows/chain.yml` checks every 1h and collects only when `desk:chain` is
  missing or older than `CHAIN_FALLBACK_AFTER` (default `5h`), marked `action`. A failed collection fails the job.
  It needs the store's `KV_REST_API_URL` and `KV_REST_API_TOKEN`, as the other workflows.

A pass where every source failed throws and never overwrites a good document.

## Sources (no keys)

| Value | Primary | Second source |
| --- | --- | --- |
| Price | Bitview `price_close` 4h | |
| Realized price | Bitview `realized_price` | CoinMetrics `PriceUSD / CapMVRVCur`, same day |
| LTH / STH cost basis | Bitview `lth_realized_price`, `sth_realized_price` | bitcoin-data `/last` (once a UTC day; its newest 7 days are withheld, so it is compared on its own date) |
| Balanced price | Bitview `balanced_price` | none free |
| Realized loss 7d, realized cap | Bitview `realized_loss_sum_1w`, `realized_cap` | |
| LTH supply 5d | Bitview `lth_supply` | |
| Exchange flows 3d | CoinMetrics `FlowInExNtv`, `FlowOutExNtv` | |
| Futures OI in BTC, 4d | the CEX feed's hourly series (`watch:cexfeed:1h`, Binance or Bybit) | |
| Exposed-key supply 1w | Bitview `exposed_address_supply` | |
| Wallets under 1 BTC, 1w | Bitview, sum of the 8 balance bands' `supply_delta_1w` | |
| Coins 5y+ moved, 1w | Bitview, sum of the 7 age bands' `transfer_volume_sum_1w` | |
| Realized volatility 1w | computed from Bitview's 4h closes | |

A second document, `desk:chain:history`, holds 420 days of daily readings for conjectures (docs/conjecture.md): exchange flows
(CoinMetrics, BTC and ETH), ETF flows (Farside), realized profit and loss, long-term holder supply and price against holder
cost levels (Bitview; for ETH the realized price only, CoinMetrics). `src/chain/history.ts` writes it in the same pass. A source
that fails keeps what was stored, with its old date. These readings carry no threshold and no side.

Not free: Glassnode's entity-adjusted figures and labels, any ETH holder split, liquidation history, and bitcoin-data's
newest 7 days.

Two sources further apart than 2% are marked DISAGREES in the snapshot. Glassnode's entity-adjusted figures (realized
loss, owner change, exchange inflows by its own entity labels) differ by method and are not compared as numbers; its
named levels are (realized price, LTH cost basis, balanced price, STH cost basis), with the same 2%.

## Signals

Every threshold is in `RULES` (src/chain/signals.ts): price at, above or below each level (±0.5%), the price zone,
realized loss against the realized cap (≥3% capitulation, ≥1% elevated), LTH supply rising or falling (±0.05%),
exchange net flow (±10K BTC), leverage (OI ±3%, "rebuilt into the drop" when price fell), exposed-key supply
(±10K BTC), small wallets (±100 BTC), old coins (≥2x the median of the four weeks before) and realized volatility
(≥100% extreme, ≥60% high).

## Reading it

`refreshFrames` (src/desk/main.ts) adds the document to every wake's snapshot, under the Glassnode block, re-read at
most every 15m. By hand: `bun run chain` (prints, writes nothing) or `bun run chain --json`.
