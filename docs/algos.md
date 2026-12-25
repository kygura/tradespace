# Execution algos and the paper account

What Hyperdash's trading agent does (https://hyperdash.com/products/trade/api, https://docs.hyperdash.com), which of it
holds up on a Propr account, and the order it is built in. Read on 25 Dec 2026.

## What Propr gives us

- Order types: market, limit, stop market, stop limit, take-profit market, take-profit limit; time in force GTC, IOC, FOK
  and GTX (post-only). No algo of any kind, so each one runs on Tradespace's server and sends ordinary orders.
- **No amend and no cancel-all.** Moving an order is a cancel and a new order, with a moment in between when neither rests.
- One entry per request. A stop or target needs an open position or an entry in the same group. `intentId` is documented as
  idempotent, for how long is not said.
- 1,200 requests a minute per key.
- Rulebook (https://www.propr.xyz/rules): "Automated trading is permitted", but Propr may restrict an account whose trade
  frequency or volume harms its systems. No latency arbitrage, wash trading or opposite positions across accounts.
- Propr routes a trade to Hyperliquid or fills it itself, and does not say which.

Not documented, so not assumed: the most open orders an account may hold, the smallest order, what happens to a post-only
order that would cross, and whether a resting limit is in Hyperliquid's book. Fees are stated two ways (0.075% maker and
taker in the API docs, Hyperliquid's own fees in the rulebook), so a cheaper maker fill is not proven either.

## Which hold up

| Algo | On Propr | Why |
|---|---|---|
| Single market and limit | Yes | Native. |
| Move a stop or target, all or part | Yes | New one first, then the old one cancelled, so the position is never bare. |
| Trailing stop | Yes | The real stop stays at Propr and the server only tightens it. If the server dies, the last stop still stands. (Hyperdash's rests nowhere.) |
| TWAP | Yes | Few orders, no dependence on the book. |
| VWAP | Yes | TWAP with a volume curve from Hyperliquid's candles. |
| POV | Yes | Follows Hyperliquid's volume. Slices are small against it at these account sizes, so it mostly acts as a pace. |
| Chase, chase TWAP | With care | Each re-price is a cancel and a new order. The gain is a maker fee we have not confirmed. Needs a floor on how often it re-prices. |
| Iceberg | Works, little gained | It hides size from a book our size does not move, and that the order may not be in. |
| Swarm | Weakest | 200 clips with a stop and a target each is 600 orders: what the frequency clause is about. If built, far fewer clips. |

## The order

1. The paper account, and single market and limit orders. **Built.**
2. The runner, TWAP, and the tools to place, follow, pause, resume and cancel.
3. Moving stops and targets, and the trailing stop.
4. Limits per key: accounts, markets, IP addresses, rate. Before any algo runs on an account in auto.
5. VWAP and POV.
6. Chase, then chase TWAP, once a post-only order that would cross has been seen on a real account.
7. Browser sign-in (OAuth) for the MCP server.
8. Iceberg. Swarm last, if at all.

How the runner will work: a supervised, leased loop on the Tradespace server (`src/server`), with each parent order in the
shared store, so the MCP server on Vercel only writes the request. The engine sizes and checks the parent for its whole
size before the first clip. Each clip is checked again on the account as it is by then, carries its own stop, and goes
through the order gateway. Its id is stored before it is sent, so a restart finds it at Propr instead of sending it twice.

## The paper account

Name `paper` in `account` or `accounts` on any `propr_*` tool. It is a 10,000 USD Classic account at Hyperliquid's live
prices, on the same engine, gateway, checks and locks as a real one. `propr_paper_reset` starts it over and keeps the
finished run.

- It never sends anything to Propr: `src/paper/venue.ts` answers Propr's API in process. The one call it lets out is the
  public leverage table, without a key.
- It is in no fan-out. A call that does not name it never touches it, and it cannot share a call with a real account.
- Its account is always on auto and always enabled, in its own context only. `TRADING_ENABLED`, `PROPR_GUARD` and the
  account modes on the server are not changed. `PROPR_KILL` and the desk's pause stop its entries too, and
  with `PROPR_GUARD=live` the guard's entry limits (entries a day, cooldowns) apply to it. The guard itself never closes it.
- Its writes sit under `paper:` in the store, so the desk's queue, logs, locks and journal do not see it.

Fills are worked out on each read from one-minute bars since the last one:

- A resting limit fills only when price trades through it. A touch is not a fill.
- With a stop and a target in one bar, the stop wins. In the bar an entry fills, only its stop counts.
- Market orders walk the live book. Stops and targets pay slippage. Every fill pays 0.09%.
- Not modelled: funding, partial fills of a resting limit, liquidation, Propr closing a breached account, and what price did
  in the rest of the minute an order was placed in.
- Left unread for over three days it uses 15-minute bars, then hourly ones, which are coarser.
