# Data sources

Audit of every external feed Tradespace reads, as of Dec 17 2026 (main at `bdc3df4`), and how it compares with the
Perps Tape widget's catalog. Read only: no code changed with this file.

Since Dec 20 2026 the hosts changed (docs/server.md): the store is SQLite on the Ample volume (no Upstash), the scan,
session-end and goals run in the Ample process, Vercel only serves the page and forwards `/api/*` to Ample, and Fly is
scaled to 0, so the CEX feed (`watch:cexfeed`) is no longer written and Binance and Bybit reach nothing of ours. The
table below is current; the rows further down that name Upstash or the Fly feed describe the Dec 17 audit.

## Where things run

| Host | Region | What runs there | Binance / Bybit |
|---|---|---|---|
| Ample (`bun run server`, loops in `ample.toml`, `SERVER_LOOPS`) | US | `/api/*` (forwarded from Vercel), the store (`KV_SQLITE`), desk loop (1m poll, 30m in-process scan), radar watch (5m tick), stop map crawler, chain loop (4h), the scan 8×/day, session-end hourly, goals daily | refused (451 / 403) |
| Fly `tradespace-radar-watch` | `fra` (fly.toml) | scaled to 0: no watch, no CEX feed | (reachable, unused) |
| Vercel `tradespace` (team projects-8bb1) | no `regions` in vercel.json, so the default (US, iad1) | the static web app; `/api/*` forwarded to Ample. No cron, no store | — |
| GitHub Actions | US runners | chain fallback (hourly, only when the doc is >5h old), watch `--once` fallback when `/healthz` fails | refused |

Shared HTTP helper `getJson` (src/http.ts): 15 s timeout, one retry on network error, 429 or 5xx. A 451 or 403 is not
retried.

## Market data: perps, spot, options

| Provider | Endpoints | Auth | Fetches | Trigger / interval | Lands in → read by | Failure handling |
|---|---|---|---|---|---|---|
| Hyperliquid | `POST /info`: `metaAndAssetCtxs` (main + xyz dex), `candleSnapshot` 15m×72h, 1h×45d, 1d full history, `fundingHistory`, `l2Book`, `allMids`, `perpsAtOpenInterestCap`; ws `trades` | public | mark, OI, funding, premium, bars, book, taker flow (ws) for the 14 assets in radar/assets.json | watch tick 5m (1h bars every 15m, funding hourly); desk `allMids` 1m; scan; novelty once per daily close; breadth hourly | watch.json (`/data/watch`, mirrored hourly), `signals:queue`, desk wake text, `scan:state`, `candles:1d:<coin>` | backbone: a failed contexts call fails the tick; other calls `settle`; never parked. Daily candles fall back to Binance's `data-api.binance.vision` mirror |
| Hyperliquid (stop map) | ws `trades` BTC/ETH, `clearinghouseState`, `frontendOpenOrders` | public | holders' positions, reduce-only stops, liquidation prices, 25 bp grid | crawler 5s (120 weight/min), order pass 15m over 100 wallets | SQLite `/data/stops/stops.db`, `stops:latest`, measured liquidation map → watch (memory) | 429 pauses 60s; fails when >80% of polls fail; ws reconnects with backoff |
| Hyperliquid (on-chain listener) | ws `trades` all markets + user endpoints | public | outsized positions | continuous; hand-started, commented out in ample.toml, **not confirmed running** | `onchain:alerts`, `onchain:stats`, queue | failed publish kept for next flush |
| OKX | `public/funding-rate`, `rubik/stat/contracts/open-interest-volume` (5m, 1H), `rubik/stat/taker-volume` (**5m only**), `rubik/stat/contracts/long-short-account-ratio` (5m), `public/liquidation-orders` + `public/instruments`, `public/open-interest`, `market/candles` 1H×200 (spot and swap) | public | funding, OI history, taker buy share, L/S, filled liquidations, current OI, 1h quote volume; 7 crypto coins | every watch tick (OI history and taker only while HL's own history is short); candles once per coin per hour; scan; intel | watch snapshot, queue, scan, spot-vs-perp flow (6h z), PR #135 evidence line | first fallback after HL; `settle`; parked only on 451/403 |
| Binance futures | `fapi/v1/premiumIndex`, `fundingInfo`, `futures/data/openInterestHist` (15m×100, 1h×168), `globalLongShortAccountRatio`, `topLongShortPositionRatio`, `takerlongshortRatio` (5m×48) | public | funding, OI, L/S, taker | Fly feed every 5m; Ample watch tries directly; scan; intel | `watch:cexfeed` → Ample watch (`RADAR_CEX_FEED=1`) | Ample: first 451 parks it 6h. **Scan (Vercel and desk) and intel call it from the US every run with no parking and no feed: always empty** |
| Bybit | `v5/market/tickers`, `instruments-info`, `open-interest` (15min×100, 1h×168), `account-ratio` | public | funding, OI, L/S | as Binance | as Binance | as Binance (403) |
| CEX feed (Fly → Upstash) | Binance + Bybit above | public | funding, OI 15m and 1h, L/S, taker per coin | each Fly tick while it stands by | `watch:cexfeed` (~40–45 KB, 12×/h), `watch:cexfeed:1h` hourly | not written when a pass read nothing; reader takes values younger than 15m (75m for 1h) and stamps them "via feed" |
| Nine extra venues | Bitget, Gate, KuCoin, MEXC, BingX, Kraken Futures, dYdX, HTX, Deribit `public/ticker` | public | funding and OI in USD | every watch tick, in parallel | `funding.others`, `oi.venuesUsd` (informational) | one retry on 429/5xx; "not listed" re-asked after 6h |
| Deribit options | `get_volatility_index_data` (DVOL, `resolution=86400`), `get_book_summary_by_currency?kind=option` | public | DVOL now and a week ago, put/call OI, top strikes, 30-day skew at 10% OTM; **BTC only** | intel only (daily, GitHub Actions) | `intel:evidence` → thesis prompt | both calls in one `Promise.all`: either failing drops the snapshot. The `86400` resolution is unverified (eval uses `1D`) |
| Deribit DVOL, daily | `get_volatility_index_data` (`resolution=1D`, 420 days) | public | the shared daily volatility read, BTC and ETH (docs/volatility.md) | every `VOL_EVERY` (1h), in process | nothing stored | the rest of the read stands without it |
| Coinbase | `products/BTC-USD/ticker`, `products/BTC-USD/book?level=2` | public | price vs **HL perp mark** (carries the perp basis), book depth bands | intel only (daily) | `intel:evidence` | book step throws only if Coinbase and HL books both fail |
| Binance spot mirror | `data-api.binance.vision/api/v3/klines` 1d×1000 | public | daily bars before a coin's HL listing | branches replays | `candles:1d:<coin>` | fallback for HL daily candles |
| Propr | `api.propr.xyz/v1` accounts, challenge attempts, positions, orders | `PROPR_API_KEY` | balances, equity, positions | desk 1m; attempts hourly | desk ledger, alerts | `.catch(() => null)` |
| Tradespace `/api/public/tape` | serves HL price, 24h change, funding, OI | public | for the Live Desk Refresh button | on request | response only | — |
| Tradespace `/api/public/relay` | run summaries (`relay:runs`), live setups (`desk:inbox`), and the snapshot, tape and briefing on `?market=1` | public, saved with `AGENT_KEY` | for other routines | on request | response only | a dead part is null and listed in `missing` |

## On-chain, macro, news

| Provider | Endpoints | Auth | Fetches | Trigger | Lands in | Failure handling |
|---|---|---|---|---|---|---|
| Bitview | `api/series/bulk` (day1, hour4) | public | realized price levels, balance and age bands, 4h price; long-term cost, NUPL and supply in profit for the cycle board | chain loop 4h on Ample; Actions fallback; cycle board daily | `desk:chain` → desk wake text | each call settled; "STALE" after 2× interval |
| CoinMetrics community | `v4/timeseries/asset-metrics` | public | price, MVRV, exchange flows; full history for cycle, and activity, fees, hashrate and blocks for its board | intel, chain, cycle (daily), eval | snapshot, `desk:chain`, `journal:meta`, `eval:*` | chain asks flows in the same call as MVRV (intel splits them because the free tier can refuse flows) |
| bitcoin-data.com | `/v1/<metric>`, `/last` | keyless or `BGEOMETRICS_TOKEN` | STH/LTH realized price, SOPR, NUPL, ETF flow | cycle, intel, chain, eval, macro | various | stops on 429. **Keyless quota (~15/day) is oversubscribed** by these callers |
| Deribit options | `get_book_summary_by_currency`, `get_last_trades_by_currency_and_time` | public | every option's open interest, mark IV and forward; a day of trades with the taker's side | a chart packet, the checker's packet or `options_read`; 5m in-process cache | response only (docs/options.md) | each book settled; a failed one is under `gaps`, and a coin whose own book failed is left out |
| DefiLlama | `stablecoincharts/all` | public | stablecoin supply | intel, cycle, macro | snapshot, macro block | note / gap entry; full history fetched by 3 callers |
| alternative.me, CoinGecko `/global` | — | public | Fear & Greed; market cap, dominance | intel, eval, cycle board (Fear & Greed, daily) | snapshot | note |
| FRED, Yahoo chart, Treasury DTS, Polymarket gamma, ForexFactory | — | public | 23 FRED series, ^TNX, DXY, VIX, MOVE, NDX, FX, TGA, FOMC odds, weekly calendar | `getMacro` (30m in-process cache), intel, cycle board (6 FRED series, daily) | macro block, `macro_read` tool, goals cron | gap entries; FRED retries once on transport error; on Ample FRED is read through `api/fredfeed.ts` (Frankfurt Vercel Function, `MACRO_FRED_FEED_URL`) because FRED's Akamai edge 403s datacenter hosts on and off; the function uses FRED's API when `FRED_API_KEY` is set on Vercel, retries 3x, and the desk serves the last good series (24h) when the feed fails |
| Glassnode research, Notion weekly tape, `INTEL_FEEDS` | RSS → sitemap → slug guess | public / `NOTION_TOKEN` | weekly report text | intel | thesis evidence | fallback chain; failures become notes |
| The Glassnode page in Notion (docs/setups.md) | opened by the "tradespace execution" routine with its Notion connector, at most every 4h | the routine's own; the page id is `GLASSNODE_NOTION_PAGE` | the newest weekly report's call and levels, what has held | shared HTF, Bitcoin's HTF, wakes, Plans | `desk:frame:source:glassnode`, `desk:glassnode:look` | last copy kept, shown as old or missing |
| RSS briefing (20 feeds) | Fed, BLS, Google News, CNBC, MarketWatch, Yahoo, Investing, FT, WSJ, CoinDesk, The Block, Cointelegraph, Decrypt | public | 24h headlines | `/api/public/briefing`, 5m cache | response only | failed feed listed `ok:false` |
| RSS wire | CNBC, Dow Jones, CoinDesk, 2 Google News queries | public | shock headlines | watch, every 5m | `signals:queue` (`wire_shock`) | `allSettled` |
| GitHub | contents / raw / commits | public (`RADAR_PUBLIC_READ=1`) | radar/*.json, narratives, events.json | watch (5m cache) | memory | last good copy kept; deployed copy as fallback |
| Anthropic | routine fire, Messages (web search) | `CLAUDE_ROUTINE_TOKEN`, `ANTHROPIC_API_KEY` | — | watch wakes; `src/ask` with no key or no credits | — | parked 1h on 4xx |
| SQLite (Ample volume), Turso | KV store (`KV_SQLITE`, Upstash until Dec 20); history sink | env | — | the Ample process | — | SQLite: local file; Turso: never throws |

## Against the Perps Tape catalog

| Catalog source | In Tradespace | Status |
|---|---|---|
| OKX ticker / funding | funding yes (every tick); `market/ticker` (last, open24h) no, price comes from HL | covered |
| OKX OI history 1H (~30d) | yes, but used only while HL's own history is short, and the OI percentile runs on the watch's 7 days | partial |
| OKX candles 1H perp + spot | yes (spot vs perp flow, PR #135) | covered |
| OKX candles `1Dutc` (prior-day H/L, day open, 7-day range) | no OKX daily; HL daily candles exist | covered via HL |
| OKX taker volume 1H | 5m only (two days back) | gap |
| OKX liquidations | yes | covered |
| OKX options (OI by expiry and strike) | no | gap |
| OKX all-swap tickers + OI (movers) | no | gap |
| Binance futures (premiumIndex, OI hist 1h, taker 1h) | yes, but only through the Fly feed; scan and intel call it from the US and get nothing | partial (geo) |
| Bybit tickers | as Binance | partial (geo) |
| Coinbase ticker (premium) | intel only, daily, against the HL perp mark | partial |
| Deribit DVOL + options board | intel only, daily, BTC only | partial |
| perps-relay | not used anywhere | gap |

| Perps Tape metric | In Tradespace | Status |
|---|---|---|
| Tape read by timeframe (4h/1D/1W, price vs OI, scaled thresholds) | desk/flow.ts labels the quadrant with no thresholds and no timeframe scaling; the evidence line shows OI 4h/24h change | partial |
| Setup context (fade at OI ≥ 80th pct of 30d; breakout at ≤ 40th and spot-led) | OI percentile exists over 7d (watch `crowdOf`); spot-led flow exists (6h z, a different rule) | partial |
| Venue-weighted funding and combined OI (OKX + Binance + Bybit) | funding listed per venue and as a spread; no OI weighting, no combined OI | gap |
| Estimated liquidation levels | watch/clusters.ts: new OI split 50/50 (not by taker share), leverage mix 5/10/20/50/100x, 25 bp grid. Plus a measured HL map from the stop crawler | partial (different model) |
| Options levels (max pain, walls, P/C, 25-delta skew, ATM IV, DVOL 24h) | intel has P/C, top strikes, 10%-OTM skew, ATM IV, DVOL week-over-week, daily and BTC only; the desk and setups never see it | gap for the agent |
| Coinbase premium vs OKX spot | intel only, vs HL perp mark | gap for the agent |
| Movers ($50M+ USDT perps, by 24h move, with OI) | no (breadth reads HL OI caps; novelty reads HL top 20 by volume) | gap |

## Gap list for approval

Each item lists its Upstash cost if derived numbers only (a few KB) are stored; raw replies stay in memory on Ample.

1. **Route the scan's and intel's Binance/Bybit calls through perps-relay** (or the existing `watch:cexfeed`). Today
   they fail on every run from Vercel, the desk and Actions. Fixes funding across venues and OI on scan ideas. Upstash:
   none extra.
2. **Options levels for BTC and ETH through perps-relay** (Deribit, ≈1–5 KB): max pain, call/put walls, P/C, 25-delta
   skew, ATM IV for the largest expiry within 10 days, DVOL and its 24h change. Into the evidence line and the desk wake
   so the agent can cite them. OKX options as the fallback.
3. **Venue-weighted funding and combined OI** (OKX + Binance + Bybit, funding weighted by each venue's OI).
4. **Tape read by timeframe** (4h / 1D / 1W) with the scaled thresholds, reported as one line per timeframe, HTF and
   LTF kept apart.
5. **Setup context on 30 days of OKX hourly OI** (fade conditions at ≥ 80th pct, breakout conditions at ≤ 40th pct plus
   spot share ≥ 1.2× its 24h share). Reports the conditions present, picks no side. Your Dec 16 rule says breakout
   setups don't interest you: say if you want the breakout condition shown anyway for completeness, or fades only.
6. **Liquidation estimate with taker-share split** (needs OKX taker 1H + Binance taker 1h) and timeframe bins (±3/6/15%,
   24 bins, "big" at ≥ 40% of the side's largest bin). Decision: replace clusters.ts's 50/50 model, or run both side by
   side with the measured HL map.
7. **Coinbase premium vs OKX spot**, live on the watch tick, instead of daily vs the HL perp mark.
8. **Movers screen** (OKX all-swap tickers + OI, ≈250 KB, hourly, in memory only, a short list stored).

## Problems found along the way

- Scan (now in the Ample process), intel and the Actions `--once` fallback get no Binance or
  Bybit data, from the US, with no parking (item 1).
- bitcoin-data.com's keyless quota is oversubscribed; most days some series come back partial unless `BGEOMETRICS_TOKEN`
  is set.
- Intel's Deribit DVOL call uses `resolution=86400` where eval uses `1D`; if Deribit rejects it, the whole options
  snapshot is dropped with it.
- Chain asks CoinMetrics flows in the same call as MVRV; if the free tier refuses flows, the realized-price second
  reading goes too.
- The on-chain listener is not in ample.toml and was hand-started; whether it runs now is unconfirmed.
- perps-relay (Vercel, created Dec 17) shows deployment protection on. Before Tradespace can call it, its production
  address has to answer without a Vercel login; to check first in Phase 2.
- Hyperliquid weight: stop map (≈270/min) + listener if running (600/min) + watch share one IP against HL's 1,200/min.
