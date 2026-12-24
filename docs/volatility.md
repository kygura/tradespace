# Volatility

One daily read per coin (`src/volatility-day.ts`), and every part of Tradespace reads that one. It says how far the coin
travels on a normal day, how much it has really moved, and whether that is a lot for this coin. It carries no side. It
never blocks a trade and never changes an idea's score, side, stop or size.

## What it measures

| Figure | How |
|---|---|
| Normal 1d range | ATR 14 on closed 1d candles, in price and as % of the close |
| Realized volatility, 7d, 14d and 30d | standard deviation of daily log returns, annualized (365 days) |
| DVOL | Deribit's 30d implied volatility index, BTC and ETH only |
| Rank, 0 to 100 | the share of the coin's own past year (365 values) that sits below today's figure |
| Rising, falling or flat | the 7d change of the range (and of DVOL) against the coin's own usual 7d change: under half a robust sigma is flat |

- A coin with less than a year of history ranks against what it has, and the line says how many days. Under 90 there is
  a figure but no rank and no trend.
- Today's open candle is left out. Candles or a DVOL value older than 3 days count as no read.
- The parameters are in `DAY_VOL`. They are lengths and shares: no market level is written in code.

The one line, the same everywhere: `<COIN> normal 1d range <x>% (<n>th percentile of its 1y, <trend>); realized,
annualized: 7d .., 14d .., 30d ..; DVOL ..`.

## Who reads it

| Reader | What it gets |
|---|---|
| `GET /api/public/desk-snapshot` | `assets[].volatility`: `range1d`, `realized` and `dvol`, each with source and time, and `line` |
| `GET /api/public/relay?market=1` | the same inside `market.snapshot`; a coin without a value is named in `missing` with why |
| Scan | `report.dayVol`; every idea's evidence line carries the read and the stop in normal days |
| Desk agent (`get_radar`, the wake snapshot) | one `VOL` line a coin |
| Setups decider | `market.volatility`: the line, and the setup's stop in normal days from the mark |
| Today | the selected coin's line under the regime (BTC's when the scan does not read that coin) |

## The stop, in normal days

A stop closer than a normal day's range can be hit by an ordinary day. The engine's `stop_vs_day_range` check says how the
stop compares and what size follows: the distance as a multiple of the range, the size the engine gave the trade, and the
size a stop one normal day wide would get for the same risk. It always passes and adds no warning. The previews, the
desk's order lines, the setups log and the agent API's `checks` show it. Without a 1d range it reads "not applicable".

An idea has no account yet, so its line gives size as a multiple of equity for each 1% of equity at risk.

The minimum stop is still the ATR of the setup's own timeframe (docs/desk.md, "Guards on every entry").

## Cost

One Hyperliquid call a coin and one Deribit call each for BTC and ETH, kept in process for `VOL_EVERY` (a timeframe,
default `1h`, from `5m` to `1d`) and read again at 00:00 UTC. The regime uses the same candles. The only stored bytes are
the line a coin in the published run row (about 150 characters) and the evidence text on its ideas.

`src/volatility.ts` is a different read: 4h compression on BTC and ETH, about when a quiet range may break.
