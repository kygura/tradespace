# Test plan, written before any result (Dec 23 2026)

Committed before the feature code ran, so the choices below cannot be bent to fit what came out.

**Question.** For each candidate measure: does it say anything about the next hours or day that price, volatility and
volume do not already say, and does a trade on it beat a random entry after costs?

**Data.** Binance public archive (data.binance.vision), USDT perps and spot, 5m bars with taker buy volume, 5m open
interest, book depth at 1-5% from mid (about every 30s), funding. Coinbase 1h bars. Deribit DVOL.
12 coins: BTC ETH SOL XRP DOGE BNB AVAX LINK ADA LTC HYPE ZEC (HYPE from its listing).
The coin list is today's, so it carries survivorship: read coin-level levels with care, comparisons less so.

**Periods.** Search: Jan 2023 to Jun 2025. Holdout: Jul 2025 to Dec 22 2026, read once, only for what passes the search.

**Clock.** One reading per hour per coin at time t, from data stamped at or before t (OI at or before t minus 5m).
Entry at the open of the 5m bar that starts at t+5m.

**Baseline (what a measure must beat).**
- Direction: returns of the last 1h, 4h, 24h, 72h in units of the coin's own volatility, plus volatility and volume z.
- Volatility: log realized volatility over 1h, 4h, 24h, 7d (HAR), |last 1h and 4h return|, volume z, hour of day, weekend.

**Measures (11, one definition each).** z means against the coin's own trailing 30 days.
1. `absorb`: 4h return minus the return its taker flow normally buys (trailing 30d slope of return on flow share).
2. `impact`: |return| per dollar traded over 24h (Amihud), z.
3. `depth`: book within 1% of mid, both sides, against the trailing 7 days at the same hour, log ratio.
4. `depthimb`: (bids - asks) / (bids + asks) within 1%, mean over the last hour, z.
5. `refill`: after a 1h move of 2 sigma or more, depth on the side hit now over depth before the move, log ratio.
6. `spotperp`: 4h signed taker flow share, spot z minus perp z.
7. `cbprem`: Coinbase over Binance spot (USDT adjusted), 4h mean, z. Coins Coinbase lists.
8. `opening`: 4h taker flow share times OI change: flow that opened positions (+OI) against flow that closed them, z.
9. `underwater`: price against the average entry of open interest (cost basis rolled by OI added and by turnover), in
   volatility units.
10. `forced`: 1h move of 2 sigma or more with OI falling 2 sigma or more (proxy for liquidations: no free history of the
    real ones), signed by the move.
11. `quarter`: signed flow share in the first minute of the last 16 quarter hours (Kim and Hansen 2026 use 10 seconds;
    one minute is the free proxy), z.

Each is scored on 3 targets: return over the next 4h, over the next 24h, and realized volatility over the next 24h.
11 x 3 = 33 tests in the search. DVOL is reported beside the volatility test for BTC and ETH as a reference, not a
candidate.

**Search scores.** Direction: rank correlation of the measure with the forward return after both are cleaned of the
baseline. Volatility: walk-forward out-of-sample R2 gained over the baseline model, refit every quarter. Errors by
weekly block bootstrap over all coins together, since coins move together.

**Advance to the holdout:** |t| >= 3 (33 tests, so 2 is not enough), the same sign in at least 8 of 12 coins and
in both halves of the search. At most 4 advance. The sign and the threshold freeze there.

**Holdout, direction.** Enter when the measure is past its trailing 90-day 95th or 5th percentile, in the side the
search fixed, hold for the horizon, no second entry in the coin until it is over. Cost 14 bp per round trip (5 bp taker
fee and 2 bp slippage per side) plus the funding really paid. Against 1,000 random draws with the same coin, side, month
and volatility third. Pass: net mean above 0 and above the 95th percentile of random.

**Holdout, volatility.** R2 gain with a weekly-block t of 2 or more, and at least 1 percentage point of R2: less than
that changes no stop and no size.

**Verdicts.** Keep, drop, or explain only (true and useful to read, no edge). "None of them help" is a valid result.

## Amendment, after the search and before the holdout was read

Five measures passed the search on direction, none on volatility. By |t| the four that advance: `cbprem` +1 4h (3.8),
`forced` 4h (3.3), `depthimb` -1 24h (3.3), `impact` +1 24h (3.1). `opening` 4h (3.0) passed and misses the cap of four.

`forced` changes side and horizon. Its search score was cleaned of the 1h return, which is almost the same thing as the
sign of the move, so the sign of that score is an artefact. The raw search trades show the reverse: after a forced hour
price moves back 8 bp over 4h and 41 bp over 24h (1,915 events), against 3 and 13 bp after equally large hours without the OI
drop. It goes to the holdout as a fade (-1) over 24h. This was chosen with the search data in view, so it counts as
two more trials: 35 in all. It also gets a second comparison: the same fade after equally large moves without the OI drop.

Already visible in the search: `cbprem` earns 6 bp gross against a 14 bp cost, so it can at best end as explain only.

## Correction, after the first holdout read

The archive's book-depth feed is broken about 2.5% of the time: frozen for days (mid April 2025, all coins) or one side
stuck at a stub (BTC bids, Oct 10 to 15 2025). `features.py` now drops 5m depth that is identical to the bar before or under
a tenth of its 30-day median, and an hour needs 6 good bars. The rule was set from the feed, not from returns. Search and
holdout are rerun in full, so the holdout has been read twice; the first read's numbers are in git history.
A real collapse of over 90% in depth is dropped with the broken data, so nothing here speaks to those hours.
