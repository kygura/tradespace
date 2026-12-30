# On-chain listener

Outsized Hyperliquid positions that may be someone trading ahead of news. Runs as its own always-on process,
`bun run onchain` (`src/onchain-cli.ts`), hosted on Ample as a service on the desk's server; code in `src/onchain/`.
It needs only Hyperliquid, which answers from Ample's US address, so it does not wait for the radar watch to leave Fly. The design note with the API limits, the first capture and the reasoning is
`/mnt/project-files/tradespace/onchain-listener-and-thesis-layer.md` in the project files.

## Modes

`ONCHAIN` on the onchain service:

- `record` (default): alerts are recorded and graded. Nothing wakes the desk.
- `off`: no listener.
- `wake`: a medium or high alert carrying a check listed in `wakeChecks` (radar/onchain.json) is queued for review, and
  a high one against the bias of the coin's own LTF research asks for an early rewrite of it. `wakeChecks` is empty until a
  check has earned it on its record.

## Pipeline

1. One websocket to `wss://api.hyperliquid.xyz/ws`, `trades` for every market on the listed dexes (main perps and
   `xyz` by default). Each fill carries both addresses; the aggressor is the buyer on `B`, the seller on `A`.
2. Fills with the same (coin, hash, taker) are one taker order. Each coin's taker-order sizes go into hourly log-binned
   histograms (days after 24h), kept 7d.
3. Size gate: the coin's own p99.9 (`sizeQuantile`), doubled in an hour under half the median hour; no gate until
   `minSamples` orders were seen. An order, or one address's taker flow on the coin over `flowWindow` (15m), at or over
   it is a candidate.
4. Enrichment within `weightPerMin` info weight (600 of the IP's 1200): `userRole` (cached), `clearinghouseState`,
   `userFillsByTime` over 7d, `userNonFundingLedgerUpdates` around the open, and the first ledger entry only when the
   fills point to a young wallet.
5. Checks (`src/onchain/detect.ts`), the same for long and short:
   - `whale_open`: the position after the fills is on the order's side, at least `oiShare` of open interest (0.5%;
     1% on HIP-3), and most of the flow opened or added.
   - `lev_conviction`: position over account value at least 10x and at least 0.25% of OI; a liquidation within two 1h
     ranges is one more step.
   - `fresh_wallet`: first ledger entry under 72h, under 50 fills in 7d, or new to the coin in 7d (`freshWhy` says which).
   - `deposit_then_open`: money in within 1h before the first opening fill, at least half the margin; the largest
     sender is kept as the funder.
   - `wallet_cluster`: three flagged wallets, same coin and side, within 1h, two fresh or one shared funder.
   - `hip3_offhours`: a HIP-3 market outside the NYSE cash session; a calendar event within 24h is one more step.
   - Excluded: vaults, sub-accounts of an excluded master, addresses whose 7d fills hit the 2000 cap, addresses that took
     both sides within the flow window, and `exclude` in radar/onchain.json.
   - Severity: `whale_open` alone is low, each other check or step adds one, high needs two.
6. Persistence: the position must still hold half its size `persistAfter` (15m) later. Then it is an alert, one per
   address, coin and side per 4h.

## Where alerts go

- `onchain.json` in `ONCHAIN_STATE_DIR` on the service's volume (`/data/state` on Ample) (histograms, pending rechecks, 30d of alerts).
- The signal queue, medium and high only, as `kind: "onchain"` items queued already reviewed with `recordOnly: true`:
  no wake carries them, the unreviewed list leaves them out, `GET /api/v1/signals?recordOnly=1` lists them. The
  timing layer reads them there.
- `onchain:alerts` (newest 300 with their grades) and `onchain:stats` in the store.

## Running it

On Ample, hands-on on the desk's server (the `[services.onchain]` block in `ample.toml` stays commented out: a second
manifest service renames the desk's app and would start a second desk loop):

1. `ample_server_exec` on the desk's server: `git clone --depth 1 https://github.com/kygura/tradespace /srv/onchain &&
   cd /srv/onchain && bun install --frozen-lockfile --production && mkdir -p /data/onchain`.
2. `ample_service_start` server = the desk's, name `tradespace-onchain`, dir `/srv/onchain`, command `bun run onchain`,
   public, env `ONCHAIN=record`, `ONCHAIN_STATE_DIR=/data/onchain`, `PUBLIC_URL=<its ample.run address>` and the two
   store secrets. The state sits on the desk's volume in its own folder.
3. A change ships with `git pull` in `/srv/onchain`, then `ample_service_restart`.

`GET /healthz` answers `{ok, ageSec}`: ok while the socket delivered a frame in the last 3 minutes (Hyperliquid answers
the 30 s ping, so a quiet market still counts). Ample pauses idle servers, so pass `PUBLIC_URL` (the service's own
ample.run address) on every deploy: the process pings itself every 25 s. Secrets: `KV_REST_API_URL` and
`KV_REST_API_TOKEN` (the desk store); `RADAR_GITHUB_TOKEN`, or `RADAR_PUBLIC_READ=1` without a token, is optional and
makes it read `radar/onchain.json` and the calendar from the repo instead of the release (docs/radar-watch.md,
Settings).

## Grading

Each alert gets its forward return at 1h, 4h and 24h, signed by its side, from the trade stream's last price, and
whether a `wire_shock` headline on the coin followed within 24h. `bun run onchain stats` (or `bun run watch onchain`) prints per check and per
severity: alerts, UTC days, hit rate and mean return per horizon, shock follow rate. A grade that landed more than a
quarter of its horizon late (the listener was down) is kept but not counted. Under 5 days the record is called thin.

A check earns `wakeChecks` on that record over 2 to 4 weeks: his call, not the code's.

## Not built

- Bridge inflows on Arbitrum (`bridge_inflow`): needs an Arbitrum log source; it was context-only in the design.
- Following wallets beyond the 15m recheck.
