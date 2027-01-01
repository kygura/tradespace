# Execution algos and the paper account

The orders Hyperdash's trading agent has, on a Propr account: what each does here, how the server works it, and the paper
account to try it on.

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

## The algos

Built from Hyperdash's order pages (https://docs.hyperdash.com/orders/), read on 25 Dec 2026. What is different here, and
why, is under each table.

| Type | What it does | Its own fields |
|---|---|---|
| `twap` | Equal market clips, one every 30s, against a cumulative target | `minutes` (5 to 1440) |
| `chase_twap` | Each clip rests post-only at the touch; what it missed is swept at market at intervals, so it ends on time | `minutes` |
| `vwap` | The same, paced by the coin's usual volume: eight weeks of half hours, New York time, weekdays and each weekend day apart | `minutes` (180 to 1440, default 720) |
| `pov` | The same, for `rate` % of the volume of the last closed minute. Volume past the limit does not count, a backlog over about two minutes is dropped, no final sweep | `rate` (1 to 30, default 5) |
| `chase` | The whole size rests post-only one tick ahead of the touch and only moves toward the market. Ends when the market passes the limit | |
| `iceberg` | One clip at the limit, the next when it fills | `limit`, `clips` (10 to 200) |
| `swarm` | Immediate clips, 1, 2, 5, 10 or 20 a step, none retried | `clips` (2 to 200), `aggression` (1 to 5) |
| `market`, `limit` | One order, started by a trigger | `trigger_price` |

All take an optional `limit`. The timed ones and the split ones take `randomize` (size and timing, up to 20%). `twap`,
`chase_twap`, `market` and `limit` can wait for a `trigger_price`, above or below the price now. A part under the smallest
order ($11, the desk's figure: Propr publishes none) is carried into the next one.

**Exits.** `reduce_only: true` works the same types out of an open position, all or part of it. It never sells more than is
held, so it cannot flip it. With a trigger it is a take-profit or stop by limit, chase or TWAP. `propr_trailing_stop` closes
at market or by chase once the price turns back from its best. `propr_set_exits` sets or moves the plain stop and target at
Propr, all or part.

Where this differs from Hyperdash:

- **Speed.** Propr has no order stream and no amend, so the server looks every 5s and a resting order moves at most that
  often (every 30s after 60 orders). Hyperdash moves a chase every second.
- **Sweeps** may trade 0.5% past the touch, not 8%.
- **Long runs** are 240 slots at most, so past two hours the clips are further apart. 24 hours is the longest.
- **Chase** is one order, not two half-size ones.
- **Swarm** sends its clips one after another: Propr takes one entry a request, under the account's lock.
- **Five refusals in a row** end every entry but a swarm. Hyperdash documents that for chase, VWAP and POV. An exit is never
  given up that way while the position is open: you are told, and it is tried again.
- **A last sweep** that did not fill, or whose answer was lost, is tried for three minutes past the end.
- **A pause stops the clock.** A VWAP that was paused keeps its old curve, so it runs behind the real one. A paused trailing
  stop does not follow the price or fire.
- **An iceberg** does not look for your own opposite order: the engine refuses a second entry on a coin anyway.

## How one runs

1. The engine sizes the whole trade from its stop and risk cap and runs every check on it, per account, as for any order.
2. The account's mode decides. Dry: evaluated only. Approve: one proposal for the whole algo. Auto, or approved: started.
3. The `algos` loop on the server (`src/algo/run.ts`) asks the plan (`src/algo/plan.ts`) what should be on the book now. For
   each clip the engine judges the whole trade again on the account as it is, less what the algo already holds. The clip
   is cut to what the risk cap and the notional ceiling still leave, and goes out through the executor and the gateway with
   its own stop. Each one is a row in the audit log.
4. A clip a check refuses is not sent. The algo says why and tries again 30s later, until its time is up.
5. When it ends, one stop covers all it filled, and the targets go on.

What is left to buy counts as pending risk and takes the coin on that account, so no other entry uses that room.

**Restarts.** A clip is stored before it is sent, under an id made from the algo and the clip's number. After a restart the
account is asked for that id, and nothing new goes out until its outcome is known. Each write also carries a revision, so two
runners cannot both act on one algo.

**It ends early when** the position is not what it filled (its stop hit, or someone closed it), its order was cancelled
elsewhere, the venue refused a clip's stop, or five orders in a row. What filled is kept, with its stop.

**It waits when** `TRADING_ENABLED` is off, the account leaves auto, or the kill switch or the desk's pause is on (exits go on
through those last two, as a close does). Its resting order is taken off meanwhile.

**If the server is down** nothing is sent. Every filled part keeps its stop at Propr, but a trailing stop, a trigger or an
order left resting is not looked after until the loop is back. Starting one is refused when the loop is not running.

## Getting out, resends and keys

- `propr_cancel` leaves running algos and their orders alone unless `algos: true`. `propr_close` always stops the algos on the
  position first.
- `request_id` on a place or a close: a resend within 24 hours gives the first result with `repeated: true`. A refused call may
  be tried again. One with no known outcome is an error, so nothing is doubled.
- Rates per key: 120 reads, 30 orders and 30 exits a minute (30,000, 5,000 and 5,000 a day). Cancels, closes, stops, exits and
  pauses count as exits, so a key that used up its orders can still get out.
- **A revoked key, or one past its last day or its loss limit.** Hyperdash leaves its algos running. Here, what it was buying stops (what filled
  keeps its stop and gets its targets), and its exits go on. An algo the owner approved by hand also goes on. Its armed setups
  are skipped, its conjectures that have no order yet are cancelled, and its plans pause before a step that opens. A waiting
  instruction only ever takes risk off, so it stays. Orders at the exchange and open positions are not touched. When the key
  list can't be read, new entries of a key wait and exits go on (`keyGate` in `src/agent/key-limits.ts`). A paused key leaves
  all of it running.

## What each key's trades made

`src/agent/trades.ts`. Before an entry goes out for a key, its order ids are written down with the key: an order or ladder, an
algo's clips, a setup or conjecture the key armed, a plan it wrote, and a proposal of its own that the owner approved. Once a
minute the algo loop reads that account's positions, orders and fills, and the Agents page shows closed trades, net and open ones
per key, paper apart.

- A trade is a key's only when every entry fill in the position is that key's and the fills add up. Otherwise it is counted as
  not attributed, with no money put down to it, and it doesn't count towards the loss.
- Net is realised P&L less fees, part closes of an open trade included. Funding is not in it.
- Not seen: trades from before this was kept, tickets placed by hand (Breakout), and what the owner armed or released himself.
- **The most it may lose** is in dollars, from when the owner set it. A higher amount starts the count again, a lower one goes on with it. A key made for paper
  counts its paper trades, any other key its real ones. Once it is lost the key opens nothing, what it left waiting stands down as
  after a revoke, and the owner gets one alert. If an entry went out and the account hasn't been read for ten minutes, the key
  opens nothing until it has. A loss counts when it is realised and read, so an open trade can still take it past the amount.

## What is left

1. Limits per key: IP addresses. Accounts, coins, the most risk, entries a day, a last day and the most it may lose are there.
2. Browser sign-in (OAuth) for the MCP server.
3. On a real account: see what Propr does with a post-only order that would cross (a rejection and an instant cancel are both
   handled), for a chase and for a post-only limit alike, whether a chase saves any fee, and whether many small orders draw the frequency clause. Start small, and leave
   swarm for last.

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
