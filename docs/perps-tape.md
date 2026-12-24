# Perps Tape reads

The eight gaps from the data-sources audit (PR 136), built. Each one is evidence for the agent's verdict: nothing here
blocks a trade or changes an idea's score, side, stop or size.

Code: `src/tape/` (rules and assembly), `src/sources/relay.ts` (perps-relay), `src/sources/deribit.ts` (DVOL), new
read-only calls in `src/sources/okx.ts`. The rules are a port of the Perps Tape widget, so the phone and the agent
read the same numbers, with one difference since Dec 23: here OI is counted in coins, and the widget still uses dollars.

## OI in coins

The venues publish hourly OI in dollars, so a price move alone changes it: with nobody trading, a 2% rise reads as OI up
2% and gets labelled "Longs adding". Counting coins changed the label on 35-46% of BTC and ETH hours
(`docs/perps-framework/research.md`). Every OI change, the 30-day percentile and the liquidation estimate now divide each
hour's dollars by that hour's price (`oiInCoins`). `oiUnit: "coins"` on the read says so. The combined OI is still
quoted in dollars.

Which price belongs to a row depends on the venue. Binance stamps the start of the hour. OKX stamped the start until
2026-12-10 01:00 UTC and the end since. The code tries both and keeps the one that leaves the smoother series over the
last week, so another switch needs no change here.

## Where the agent sees it

| Reader | What it gets |
|---|---|
| Scan (Vercel cron, desk every 30m, CLI) | BTC and ETH ideas carry a short `tape:` part after the squeeze evidence line; `report.tape.lines` holds the full read |
| Desk decider (`get_radar`) | the evidence line on each idea and the full read as `TAPE` lines |
| Routine (`GET /api/v1/tape`, MCP `tape_read`) | the full read as numbers and `lines`, plus `gaps` |
| Intel (thesis rewrite) | a `perps-tape` snapshot; the positioning snapshot gets Binance and Bybit back; Coinbase premium is spot against spot |

The daily volatility read (normal 1d range, realized volatility, DVOL on its own past year) is separate: `docs/volatility.md`.

## Cadence and cost

- Cached in process: the BTC and ETH read every `TAPE_EVERY` (default `15m`), movers every `TAPE_MOVERS_EVERY`
  (default `1h`). Both are timeframes (`15m`, `1h`, `4h`), parsed like every other timeframe setting.
- Per read: about 13 public calls per coin (OKX, the relay, Coinbase, Deribit), 2 for movers.
- Upstash: the tape writes and reads nothing. The only stored bytes it adds are the short `tape:` part on BTC and ETH
  ideas in the published run row (about 280 characters per idea).
- The Fly feed for the other coins (item 1) is read only: `watch:cexfeed` (about 40 KB) when a scan is refused by
  Binance or Bybit, and `watch:cexfeed:1h` only when its hour moved. The desk keeps both between its 30m scans
  (document at most once per `RADAR_FEED_MAX_AGE`, 15m); a Vercel cron run reads both once.

## perps-relay

A Vercel function pinned to Frankfurt (`fra1`), project `perps-relay` in team projects-8bb1. Address:
`https://perps-relay-projects-8bb1.vercel.app/api/desk?ccy=BTC` (override with `PERPS_RELAY_URL`). It serves BTC and
ETH only: Deribit options levels, Binance funding, hourly OI and taker share, Bybit funding and OI. It answers without
a Vercel login now (the audit found protection on; checked Dec 20).

## The eight items, and why each one

**1. Binance and Bybit through the relay (scan, intel).** The scan runs on Vercel (iad1) and the desk on Ample, intel
on GitHub's US runners. Binance answers 451 and Bybit 403 to all of them, and nothing parked or rerouted those calls,
so every run came back without either venue. The funding spread then missed the two largest venues, and OI history
fell through to Bybit (also blocked) and then OKX. Now, when a direct call fails, BTC and ETH take funding from both
venues and Binance's hourly OI from the relay. The relay serves BTC and ETH only, so the other coins read the Fly
feed (`watch:cexfeed`, written from Frankfurt by `tradespace-radar-watch`): Binance and Bybit funding and the hourly OI
series, each value used only while fresh (funding 15m, hourly OI 75m). What it adds: the funding spread and OI depth
the scan's signals were designed on, across the scanned coins.

**2. Options levels for BTC and ETH.** Options positioning pins and repels price around large expiries, and none of it
reached the desk: intel had a daily BTC-only read the desk never saw. Now: max pain, the call wall above price, the put
wall below, put/call by OI, 25-delta skew (put IV minus call IV) and ATM IV for the largest expiry within 10 days, plus
DVOL and its 24h change. Deribit through the relay; OKX options (no skew or IV) when the relay has none. What it adds:
levels to target or fade against, and a read on whether the options market is paying up for downside.

**3. Venue-weighted funding and combined OI.** A single venue's funding can be a local quirk; the desk listed funding
per venue and a spread, but no number for where the bulk of open interest is paying. Now funding is weighted by each
venue's OI (OKX, Binance, Bybit) and the three OIs are summed. What it adds: one funding figure that reflects where the
positions are, and the total size at stake.

**4. Tape read by 4h, 1D and 1W, each against the coin's own usual change.** The desk's flow line labelled price-vs-OI with one fixed
flat band and no timeframe. A 0.4% move with OI up 0.8% means new longs on a 4h and nothing on a week. Each timeframe
now counts a move from half a robust sigma of the coin's own changes of that length over the month read (it says so when
there is too little history), and the line keeps 4h (LTF) apart from
1D and 1W (HTF). What it adds: who is adding or leaving at each horizon, without a small-timeframe wiggle reading as a
weekly story.

**5. OI percentile on 30 days of OKX OI.** The watch ranked OI over its own 7 days, too short to
say how much leverage is open. OKX publishes 30 days of hourly OI, and the read gives the newest hour's percentile, in
coins. It carries no side. Until Dec 23 the 80th percentile and over was tagged "fade context"; fading the last 24h
move in those hours lost 7 to 24 bp a trade before costs on BTC and ETH, so the tag is gone. No breakout label either.
What it adds: how much could be forced out if a move runs.

**6. Liquidation estimate with the taker split, beside the current model.** `src/watch/clusters.ts` splits new OI 50/50
between longs and shorts. The tape's estimate splits each hour's new OI by that hour's taker buy share (OKX and
Binance), so a buy-led build puts more of its liquidation levels under price. It runs beside clusters.ts and the
measured Hyperliquid map; it replaces neither. The read gives the nearest cluster on each side holding 40% or more of
that side's largest, per timeframe range (±3%, ±6%, ±15%). What it adds: a second estimate built on flow direction, to
compare against the 50/50 model and the measured map. Quote it as estimated.

**7. Live Coinbase premium.** Intel read it once a day against the Hyperliquid perp mark, so the perp's basis was
inside the number. It is now Coinbase spot over OKX spot on every tape read (15m cache), and intel uses the same
comparison. What it adds: US spot demand, timely, without the perp basis distorting it.

**8. Movers screen.** The scan's emerging list ranks Hyperliquid perps; nothing showed where the alt action was across
a deeper venue. Movers: OKX USDT perps with $50M+ traded in 24h, BTC and ETH aside, top 5 by the size of the 24h move,
with OI. What it adds: which alts are moving today and whether OI backs the move, as a pointer for where to look.

## Checked on Dec 20

- From this cloud container, which gets the same 451/403 as a US host: the scan's venues read `binance 451`,
  `bybit 403`, `relay ok (BTC, ETH)`; intel's positioning lists Binance and Bybit funding and Binance OI.
- The tape read for both coins is about 2 KB of numbers.
- Deribit accepts intel's `resolution=86400` (the audit flagged it as unverified): it does, so that snapshot stands.
