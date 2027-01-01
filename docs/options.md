# Options and dealer gamma

Code: `src/options/read.ts`. Evidence only: it blocks no trade and changes no idea's score, side, stop or size. No number
is stored; every read fetches Deribit's public board and works everything out again.

## Each chart on its own

A chart sees only the expiries that end inside its reach (`REACH`), so tomorrow's expiry never colours the weekly read.

| Chart | Expiries within | Flow window |
|---|---|---|
| 15m | 1 day | 4 h |
| 1h | 2 days | 4 h |
| 4h | 10 days | 24 h |
| 1d | 45 days | 24 h |
| 1w | all | 24 h |

## What each number rests on

| Field | What it is | What it assumes |
|---|---|---|
| `gamma_usd_per_1pct`, `strikes` | what a 1% move makes delta hedgers trade, and at which strikes: Black-76 on open interest at Deribit's mark IV and forward | nothing about sides |
| `flow` | what takers bought less what they sold, and how that changed dealers' gamma | the dealer was the other side of each taker; an opening and a closing trade look the same; block trades are in |
| `dealers_assumed` | net gamma, and the price where it changes sign with each option's IV held | dealers are long every call and short every put. Open interest doesn't show it |
| `biggest` | the biggest expiry in reach: max pain, walls, ATM IV, 25-delta skew (put less call) | nothing about sides |

Deribit publishes open interest 8 hours late (since 10 Nov 2026). `oi_at` is the time it is from: gamma, strikes, walls and
max pain all miss what traded since. `flow` is read from trades, which are live except for block RFQ trades Deribit delays.

The words of both assumptions travel with the numbers (`assumes`), and `trades_say` holds the first one against what
customers did in the window. When they bought calls, the usual sign is the wrong way round for those contracts.

Not in it: OKX, Bybit and Binance options, and options on the ETFs. On small books the gamma is far below a bar's volume
and says nothing.

`tape_read` keeps its own options line for BTC and ETH: one expiry, the largest within 10 days, read through the relay.

## Who reads it

| Reader | Where |
|---|---|
| Timeframe readers | `options` in `GET /api/v1/timeframes/<chart>`, for the coins on that chart |
| The checker | `options` on each plan in `GET /api/v1/inbox/checks`; `unknown` says when it is missing |
| Any agent | `GET /api/v1/options?timeframe=&coin=`, MCP `options_read` |

The scan's fixed rules, the desk's decider and the web pages don't read it.

## Cost

Three board calls and about eight calls for a day of trades, shared for five minutes in process. A day with more trades
than the page limit gives no flow rather than part of one.
