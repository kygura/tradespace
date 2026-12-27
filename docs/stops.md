# Stop map

Where other traders' stops rest on Hyperliquid, from the wallets this server has seen trade. It runs as the `stops` loop of
`bun run server` (`docs/server.md`) and keeps its data in one SQLite file on the server's disk. No database service, no
new app, $0. Code in `src/stops/`, ported from hypertrade's `platform/crawler.ts`, `priority.ts`, `stopmap.ts` and
`stopmapLoop.ts` (option B of the stop map proposal, PR #101).

Record-only: nothing here wakes the desk or the routine until the map has a graded record.

## What it is and isn't

The estimated liquidation map (`src/watch/clusters.ts`) guesses where forced flow rests from OI build and a leverage mix.
The stop map shows where traders actually placed reduce-only stop orders. Only Hyperliquid publishes trigger orders, and
only per wallet, so the map is a **sample**: the largest wallets the crawler found, on one venue (about 9% of global perp
OI). It misses mental stops and every CEX. Read it with its coverage figure.

## Pipeline

1. **Addresses.** One websocket to `wss://api.hyperliquid.xyz/ws`, `trades` for each coin in `STOPS_COINS` (default
   `BTC,ETH`). Both addresses of every fill go into the `addresses` table. This is a separate socket from the on-chain
   listener's, which runs in its own process (`docs/onchain.md`).
2. **Crawler.** Every 5 s it polls `clearinghouseState` (weight 2) for the best-ranked wallets: never polled first, then
   holders not polled for `STOPS_MAX_AGE_MIN` (30), then the rest by notional × closeness to liquidation × staleness,
   then idle wallets hourly. At most `STOPS_CRAWL_WEIGHT_PER_MIN` (120, so 60 polls a minute). Positions in the tracked
   coins are kept; the rest are ignored.
3. **Order pass.** Every `STOPS_EVERY` (15m), the `STOPS_WALLETS` (100) largest holders of the tracked coins are asked for
   `frontendOpenOrders` (weight 20), paced at `STOPS_ORDERS_WEIGHT_PER_MIN` (150, so about 13 minutes for 100 wallets).
   Reduce-only stops (stop market, stop limit, position stop-losses) go on the 25 bp grid of `clusters.ts`, within ±15%
   of mark. Take profits and stop entries are dropped.
4. **Snapshot.** One row per coin in SQLite: mark, OI, the cells, how many polled wallets hold the coin, and their
   notional. The nearest and biggest cluster each side (the `clustersOf` rule) go to `stops:latest` in the shared store.

5. **Measured liquidation map.** At the start of the same pass, every fresh crawled position's liquidation price
   (`positions.liq_px`, already polled) goes on the same 25 bp grid within ±15% of mark (`src/stops/liqmap.ts`, ported
   from hypertrade's `platform/liqmap.ts` and `liqmapLoop.ts`): longs below mark, shorts above, a liquidation price on
   the wrong side of mark or missing (cross margin with room) left out. One row per coin in `liq_snapshots`; the nearest
   and biggest cluster each side with coverage and poll ages go to `stops:latest` under `liq` (same key, same write);
   and the watch in the same process gets it in memory. No extra Hyperliquid weight. It is saved before the order polls,
   so a failed order pass still leaves it in SQLite and with the watch (the store write then waits for the next pass).

A 429 from Hyperliquid pauses both passes for a minute.

### Measured vs estimated liquidations in the watch

Each watch snapshot carries `clusters.measured` next to `clusters.estimated`, and `clusters.use` picks one for the
trapped-side map (`src/watch/forced.ts pickClusters`): the measured map when it is at most `forced.liqMeasuredMaxAge`
(default `1h`) old and its coverage is at least `forced.liqMeasuredMinCoverage` (default 0.25, hypertrade's floor for
reading its liqmap), else the estimate. `clusters.source` reads `measured: crawled positions, coverage 31%` or
`estimated`, `clusters.note` says why a measured map was passed over, and each `liq_cluster` item's note and source say
which map it came from. Measured distances are re-read at the watch's mark; a cluster price has traded through since is
dropped. A watch on another host than the stops loop has no measured map and keeps the estimate.

### Coverage

`coverage` = notional of the wallets whose orders were read ÷ both sides of OI (2 × OI × mark). 0.05 means the map sees
the stops of wallets holding 5% of the coin's Hyperliquid positions. `crawlCoverage` is the same for every fresh crawled
position. A 100-second live run from a fresh file gave 0.5% on BTC and 1.2% on ETH; it grows as the crawler works through
the address list, and the largest wallets are reached first.

## Budget

Hyperliquid allows 1,200 REST weight a minute per IP. On the Ample server the on-chain listener takes up to 600 and the
watch a few dozen. The stops loop defaults to 120 + 150 = 270, which leaves headroom. Lower `STOPS_WALLETS` or the two
`*_WEIGHT_PER_MIN` values if 429s show in the hourly log line.

## Storage

`STOPS_DB`, default `state/stops/stops.db`; on Ample `/data/stops/stops.db` on the desk's volume (`ample.toml`). Uses
`bun:sqlite`, built into Bun, with WAL and incremental vacuum.

| Table | Holds | Size |
|---|---|---|
| `addresses` | every wallet seen on the tracked coins, its crawl state | about 100 bytes a wallet; idle wallets unseen for 14 days are dropped |
| `positions` | the latest polled position per wallet and tracked coin | one row per holder |
| `snapshots` | one stop map per coin per pass, cells as `[idx, longUsd, shortUsd]` | up to ~3 KB a row, 192 rows a day for two coins, under 1 MB a day |
| `liq_snapshots` | one measured liquidation map per coin per pass, same cell format, with positions, wallets, tracked notional and poll ages | about the same as `snapshots` |

Every table is `CREATE TABLE IF NOT EXISTS`, so a file from before `liq_snapshots` gains it on open with its data kept.
Retention and the size cap cover both kinds of snapshot.

Thinning: once a snapshot of either kind is 30 days old, only the last one of each hour per coin stays
(`THIN_AFTER_DAYS` in `src/stops/store.ts`). The other three are deleted for good.

Retention: `STOPS_RETENTION_DAYS` (365: the measured liquidation map cannot be bought or rebuilt, and grading it needs
a year of sweeps). Hard cap: `STOPS_MAX_MB` (500); over it, the oldest tenth of snapshots goes
until the file fits. Measured on the server on Dec 23 2026: 37.5 MB, of which about 32 MB is wallets and positions, and
both kinds of snapshot together grow about 0.5 MB a day, so a year needs roughly 230 MB plus wallet growth. On the Ample
free plan (1 GB, about 906 MB free in Dec 2026) the cap leaves about 400 MB free. The file is not mirrored to the shared store: a fresh host starts with an empty map that fills within a pass or two.
Pruning runs hourly and logs the file size, counts and the last hour's polls.

## Reading it

- `GET /api/stops` (signed in): `stops:latest`, every coin, with the measured liquidation clusters under `liq`.
  `?coin=BTC` for one (both lists filtered). Works on any host that reads the store (Vercel too).
- `GET /api/stops?coin=BTC&history=96`: the newest 96 snapshots with their cells, from the SQLite file; `&map=liq` for
  the measured liquidation maps. Only on the server that runs the loop; 404 elsewhere.
- `GET /api/levels?coin=BTC`: the clusters as price lines for Today's chart, beside the live setups (`docs/desk.md`).
- `GET /api/desk/health` (owner) shows the loop's last pass (`map: BTC 32w 4M, ETH 27w 1M`) and the websocket's age.

## Running it

On Ample it ships with the desk's service: `SERVER_LOOPS = "desk,watch,stops"` and `STOPS_DB` in `ample.toml`, and
`/data/stops` is created by the start command. It holds `server:lease:stops`, so a second server never crawls at the
same time. Locally: `SERVER_LOOPS=stops bun run server`. `all` leaves it out on purpose.

To switch it off: drop `stops` from `SERVER_LOOPS` and restart. The file stays on the volume.

## Settings

| Variable | Default | |
|---|---|---|
| `STOPS_DB` | `state/stops/stops.db` | SQLite file |
| `STOPS_COINS` | `BTC,ETH` | tracked coins, at most 10 |
| `STOPS_CRAWL_WEIGHT_PER_MIN` | 120 | position polls' weight budget |
| `STOPS_ORDERS_WEIGHT_PER_MIN` | 150 | order polls' weight budget |
| `STOPS_WALLETS` | 100 | wallets asked for orders each pass |
| `STOPS_EVERY` | `15m` | time between order passes (a timeframe) |
| `STOPS_MAX_AGE_MIN` | 30 | a holder is polled again within this |
| `STOPS_RETENTION_DAYS` | 365 | snapshot retention |
| `STOPS_MAX_MB` | 500 | file size cap |

### What a level sweep cleared

When the watch's `level_sweep` fires on a coin this loop crawls, it reads the newest `liq_snapshots` and `snapshots` row
taken at or before the sweep bar's open (and no more than `1h` before it) straight from this SQLite file, in the same
`bun run server` process, and sums each side between the level and the wick: longs and long stops for a low sweep,
shorts and short stops for a high one (`src/watch/sweep-fuel.ts`, hypertrade's `clearedLiquidity`). The event's facts
gain `clearedLiqUsd`, `shareOfSide`, `stopsUsd`, `coverage: {liq, stops}`, `liqAt`, `stopsAt`, `zone`, `fuelSource`,
`fuelSrc` (provenance) and `fuelNotes`. Null means unknown: no snapshot before the bar, a coin outside `STOPS_COINS`,
no OI to measure coverage against, or the loop not running in this process. Both sums are lower bounds by their
coverage. Facts only: they never gate, rank or re-grade the event.

## Next

Not built here, in the order the proposal gives:

1. ~~"Stops cleared: $X, coverage Y%" on `level_sweep` facts~~: built, above.
2. Record for 2 to 4 weeks, then grade: do sweeps through a stop cluster reverse more often than sweeps through empty
   levels? If yes, show it on the Today page next to the estimated map and in the watch snapshot. If no, switch it off.
