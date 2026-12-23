// The radar watch (docs/radar-watch.md): a deterministic job that measures the market every few minutes and writes
// a snapshot plus an events feed. It never decides a trade. Claude reads the feed and writes the setups.
import type { SweepRead } from "../levels.ts";
import type { Bar, LiqSummary, OiPoint } from "../types.ts";
import type { Source } from "./sources.ts";
import type { ForcedFlow } from "./forced.ts";
import type { FundingOiBuild, Trap } from "./trap.ts";
import type { PricedIn } from "./priced-in.ts";
import type { SpotPerpFlow, SpotPerpRaw } from "./spot-perp.ts";

export type Side = "long" | "short";
export type Severity = "low" | "medium" | "high";

/** A range zone or liquidation pocket to watch, written by the interpretation layer (radar/zones.json on the zones
 * branch). `side` is the trade the zone sets up after a sweep: a long pocket below price (longs' liquidations) sets up
 * a long once flushed, a short pocket above sets up a short once squeezed. */
export type Zone = {
  id: string;
  coin: string;
  label: string;
  lo: number;
  hi: number;
  side: Side;
  /** The ready order the interpretation layer attached, passed through untouched. */
  order?: { entry: number; stop: number; target: number; size?: number; riskUsd?: number };
  sweepOdds?: string;
  overshoot?: string;
  note?: string;
  /** ISO time after which the zone no longer stands. Without it, ZONE_MAX_AGE_MS from the file's updatedAt. */
  validUntil?: string;
};

/** A line whose close beyond it matters (range invalidation, a bull or bear marker). */
export type Line = { id: string; coin: string; label: string; px: number; when: "close_above" | "close_below"; tf: "1h" | "4h" | "1d"; validUntil?: string };

export type ZonesFile = { updatedAt?: string; zones: Zone[]; lines?: Line[] };

/** Everything one tick fetched for a coin. Nulls are venues that did not answer. */
export type CoinRaw = {
  coin: string;
  mark: number;
  /** Hyperliquid OI in coins and hourly funding, from metaAndAssetCtxs. */
  hlOi: number;
  hlFundingHourly: number;
  bars15m: Bar[];
  bars1h: Bar[];
  funding: { binance: number | null; bybit: number | null; okx: number | null };
  /** CEX OI history at 15m, the first fallback that answered; fetched only while the watch's own Hyperliquid samples
   * span less than 24h (null once they do). */
  cexOi: { venue: "okx" | "binance" | "bybit"; points: OiPoint[] } | null;
  /** Hourly OI over 7 days, in coins, for the estimated liquidation map and crowded_asymmetry's OI leg: Hyperliquid's
   * own hourly samples (state.hlOi1h) once they span the week, a CEX series until then (the name predates that;
   * `sources["oi.1h"]` says which). */
  cexOi1h: OiPoint[] | null;
  /** Hyperliquid hourly funding rates over the last 7 days, oldest first (crowded_asymmetry's funding leg). */
  fundingHist?: number[] | null;
  /** The premium each of those hours settled on (fundingHistory), same order: the trap score's premium leg. */
  premiumHist?: number[] | null;
  /** Ratio of accounts net long to net short. Hyperliquid publishes none: `accounts` is the first of OKX, Binance and
   * Bybit that answered (`accountsVenue`), the others beside it. The fields after accountsVenue predate it and may be
   * absent on old snapshots. */
  longShort: { accounts?: number | null; accountsVenue?: "okx" | "binance" | "bybit" | null; okxAccounts?: number | null; binanceAccounts: number | null; binanceTop: number | null; bybitAccounts: number | null };
  /** Taker buy and sell per 5m, last 4h: Hyperliquid's trades stream once it has run 4h, else OKX, else Binance.
   * Read as a buy share; the units are the venue's. */
  taker: Array<{ t: number; buy: number; sell: number }> | null;
  liq: LiqSummary | null;
  /** Current funding (annualized %) and open interest (USD) from the venues beyond Hyperliquid, Binance and Bybit
   * (src/sources/venues.ts), by venue; OKX's entry holds its current OI. Informational: no trigger reads them. */
  perVenue?: Record<string, { apr: number | null; oiUsd: number | null }>;
  /** OKX's spot and swap 1h quote volume over ~8 days (src/watch/spot-perp.ts), fetched once an hour for the core coins;
   * a leg OKX does not list is null. Absent when not fetched (other coins, a failed fetch, tests and replays). */
  spotPerp?: SpotPerpRaw | null;
  /** Where each reading came from and when it was fetched ("funding.hl", "oi.hl", "oi.cex", "oi.1h", "taker",
   * "longShort", "liq", "bars.15m", …). Absent in tests and replays. */
  sources?: Record<string, Source>;
};

export type Cluster = { priceLo: number; priceHi: number; distancePct: number; notionalUsd: number };

type ClusterSet = { long: Cluster | null; short: Cluster | null; biggestLong: Cluster | null; biggestShort: Cluster | null };

/** One coin's measured liquidation map as the stops loop publishes it (src/stops/loop.ts LiqLatestCoin): the crawled
 * Hyperliquid positions' liquidation prices, nearest and biggest cluster each side, with coverage. */
export type MeasuredLiq = ClusterSet & {
  coin: string;
  /** When the map was taken (ISO). */
  at: string;
  /** Crawled notional over both sides of OI, 0-1; null when OI was unknown. */
  coverage: number | null;
  positions: number;
  trackedUsd: number;
};

export type ZoneRead = { id: string; label: string; side: Side; lo: number; hi: number; /** % from mark to the nearest edge, 0 inside. */ distPct: number; inside: boolean; order?: Zone["order"]; sweepOdds?: string; overshoot?: string };

export type SweepFlags = {
  zoneId: string;
  side: Side;
  /** a: price traded through the pocket's far edge. b: OI in contracts down ≥ the reset bar from its peak before a,
   * with funding flat. c: a closed 15m or 1h bar back across the near edge. */
  a: boolean;
  b: boolean;
  c: boolean;
  armedAt: number | null;
  /** Furthest price since a, and how far past the far edge it went (%). */
  extreme: number | null;
  overshootPct: number | null;
  oiResetPct: number | null;
};

export type CoinSnapshot = {
  coin: string;
  t: string;
  mark: number;
  /** % change over 15m, 1h, 4h, 24h. */
  chg: { m15: number | null; h1: number | null; h4: number | null; h24: number | null };
  /** ATR(14) as % of mark on closed 1h and daily bars: the volatility unit regime-relative thresholds use. */
  atrPct: { h1: number | null; d1: number | null };
  /** Robust z of the latest 15m and 1h returns against the coin's own recent ones (by US session for equities). */
  z: { m15: number | null; h1: number | null };
  /** Assets read by US session (equities; measure.ts sessionBarZ): when the last bar is an opening bar, its move from the
   * prior session close in % (its z above is that gap against earlier openings' gaps), else null. Absent for crypto. */
  gapPct?: { m15: number | null; h1: number | null };
  /** Annualized %. */
  funding: {
    hl: number;
    binance: number | null;
    bybit: number | null;
    okx: number | null;
    /** max − min over hl, binance, bybit and okx: the one funding_spread reads. */
    spread: number | null;
    /** The other venues' funding by venue (Bitget, Gate, KuCoin, …), and the spread over every venue. Informational. */
    others?: Record<string, number>;
    spreadAll?: number | null;
  };
  oi: {
    hlCoins: number;
    hlUsd: number;
    /** Current OI in USD by venue (Hyperliquid, OKX and the other venues that answered) and their sum. Venues not in
     * the map (Binance, Bybit) are not in the sum. Informational. */
    venuesUsd?: Record<string, number>;
    totalUsd?: number;
    /** % change of Hyperliquid OI in coins, from this job's own samples. Null until it has the history. */
    hl: { h1: number | null; h4: number | null; h24: number | null };
    cex: { venue: string; h1: number | null; h4: number | null; h24: number | null } | null;
    /** The reading the triggers use: Hyperliquid when it has the window, else the CEX one. */
    h1: number | null;
    h4: number | null;
    h24: number | null;
  };
  /** Those OI changes against the coin's own changes of the same length over 7 days (units.ts oiChangeZ); null without
   * two days of hourly OI. Absent on older snapshots. */
  oiZ?: { h1: number | null; h4: number | null; h24: number | null };
  longShort: CoinRaw["longShort"];
  /** The accounts ratio against its own last week on the same venue (units.ts ratioZ): + more long than usual. */
  longShortZ?: number | null;
  /** Taker buy share of volume, % (the venue in sources.taker: Hyperliquid's own trades, else OKX or Binance). */
  takerBuyPct: { h1: number | null; h4: number | null };
  /** Sums over the last 1h and 4h. windowMin: how far back the feed was read; a 1h sum is a lower bound under 60, and a
   * 4h sum it does not cover is null. */
  liq: { venue: string; long1h: number; short1h: number; long4h: number | null; short4h: number | null; windowMin: number } | null;
  clusters: {
    /** Modelled from OI added at price and a leverage mix (src/watch/clusters.ts). An estimate, not a position list. */
    estimated: ClusterSet | null;
    /** Measured from crawled positions' liquidation prices (src/stops/liqmap.ts), as the stops loop last published it,
     * distances re-read at this tick's mark; null when this process holds none (absent on older snapshots). */
    measured?: (ClusterSet & { at: string; coverage: number | null; positions: number; trackedUsd: number }) | null;
    /** Which set the trapped-side map reads (forced.ts pickClusters): measured when fresh with coverage at the floor. */
    use?: "measured" | "estimated" | null;
    /** "measured: crawled positions, coverage 31%" or "estimated". */
    source?: string | null;
    /** Why the measured map was passed over, when there was one. */
    note?: string | null;
  };
  zones: ZoneRead[];
  sweeps: SweepFlags[];
  /** A reclaimed sweep of an obvious level on the last closed 4h or 1d bar (src/levels.ts). */
  levelSweep: SweepRead | null;
  /** Moves against the coin's own history and against BTC (measure.ts movesOf; absent on snapshots from before it). */
  moves?: Moves;
  /** Funding and OI against their own last 7 days (measure.ts crowdOf), null without that history. */
  crowd?: Crowd | null;
  /** hypertrade's flow_diagnostics trap score over the last 24h (src/watch/trap.ts): informational, never a trigger;
   * null under two bars in the window (absent on snapshots from before it). */
  trap?: Trap | null;
  /** Funding paid by one side while it keeps adding OI and price will not go its way (src/watch/trap.ts
   * fundingOiBuild): shorts (negative_funding_oi_build, squeeze fuel) or longs (positive_funding_oi_build, flush fuel).
   * Informational, never a trigger; null when it does not hold (absent on snapshots from before it). */
  fundingOiBuild?: FundingOiBuild | null;
  /** hypertrade's spot_led / perp_led flow on OKX's spot and swap 1h volume (src/watch/spot-perp.ts): `flow` set when
   * price moved 2 robust sigmas over 6h and the spot-minus-perp volume z gap is at least 1 either way. A fact, never a
   * trigger; null when OKX lists only one market or nothing was fetched (absent on snapshots from before it). */
  spotPerp?: SpotPerpFlow | null;
  /** CoinRaw.sources passed through: every reading's venue and fetch time (absent on snapshots from before it). */
  sources?: Record<string, Source>;
  /** The trapped-side map (src/watch/forced.ts): informational, never a trigger by itself; absent on snapshots from
   * before it. */
  forced?: ForcedFlow | null;
};

type Wins = { h4: number | null; h24: number | null; h72: number | null };

/** hypertrade's price_dislocation math on closed 1h bars: `z` is the 4h/24h/72h log return in robust sigmas of the
 * coin's own same-length returns over 30 days; `vs` the market the residual removes (BTC for crypto, the Nasdaq-100
 * perp for equities; null for those themselves, judged on their own move); `beta` the 30-day OLS beta of its 4h
 * returns on that market's (clamped 0..2); `residualPct` the return left after beta × the market's (%), and
 * `residualZ` that residual against the coin's own residual history. `barResidualZ` is the same residual z for the
 * last closed 15m and 1h bar: the move_2sigma gate (read by US session for equities, as CoinSnapshot.z). Beta and residuals are null without the market's bars. */
export type Moves = { z: Wins; vs: string | null; beta: number | null; residualPct: Wins; residualZ: Wins; barResidualZ: { m15: number | null; h1: number | null } };

/** Funding now against its hourly history (percentile 0..1 and robust level z) and CEX OI in coins against its hourly
 * history; `hours` is how much history each leg had (7 days at most). `z24h`: moves.z.h24. */
export type Crowd = { fundingPctile: number; fundingZ: number | null; oiPctile: number; z24h: number | null; hours: { funding: number; oi: number } };

export type RadarEvent = {
  id: string;
  t: string;
  coin: string;
  kind: "edge" | "sweep_a" | "sweep_b" | "sweep_c" | "sweep_abc" | "oi_drop" | "funding_extreme" | "funding_spread" | "move_2sigma" | "liq_burst" | "line_close" | "level_sweep" | "narrative_crowded" | "crowded_asymmetry" | "breadth" | "novelty" | "range_break";
  severity: Severity;
  /** How far past the cut of its severity the reading is (1 = at the cut), for kinds with a numeric cut: ranks events
   * of one severity across kinds (hypertrade's pastCut). */
  pastCut?: number;
  side?: Side;
  zoneId?: string;
  /** One line of facts. Never a verdict. */
  text: string;
  facts: Record<string, unknown>;
  /** The desk's cooldown reasons when this coin is locked after a stop-out (calm-desk spec §3): shown, never woken on. */
  blockedBy?: string[];
  /** The open narratives on this asset (narratives/*.json) and whether this event's direction is with or against
   * what they expect (src/watch/narratives.ts). */
  narratives?: Array<{ slug: string; title: string; odds: number; horizon: "long" | "short" | null; expected: "up" | "down" | null; expectedBy: string | null; alignment: "with" | "against" | "none"; firstSeen?: string | null; pricedIn?: PricedIn | null }>;
  alignment?: "with" | "against" | "none";
};

/** Kept between ticks (state/watch.json, mirrored on the data branch). */
export type WatchState = {
  /** Hyperliquid OI in coins per tick, 25h ring. */
  hlOi: Record<string, OiPoint[]>;
  /** Hyperliquid OI in coins, one sample per UTC hour (the first tick of the hour, stamped at the hour), 7 days and
   * 2 hours kept: the hourly OI once it spans the week (collect.ts). Absent in state files from before it. */
  hlOi1h?: Record<string, OiPoint[]>;
  /** The accounts long/short ratio, one sample per UTC hour for 7 days (the ratio in `oi`), on one venue: a change of
   * venue starts it again. */
  accounts1h?: Record<string, { venue: string; points: OiPoint[] }>;
  sweeps: Record<string, SweepMachine>;
  /** Dedupe: event key → last time it fired. */
  fired: Record<string, number>;
  /** Zones whose edge alert is spent until price leaves by the re-arm distance. */
  edgeSpent: Record<string, true>;
};

export type SweepMachine = {
  zoneId: string;
  side: Side;
  armedAt: number | null;
  extreme: number | null;
  /** OI in coins at its peak in the 4h before a, and the low since. */
  oiPeak: number | null;
  oiLow: number | null;
  b: boolean;
  c: boolean;
  /** Last closed bar seen, so c is only judged on bars after a. */
  lastBarT: number;
};

export const emptyWatchState = (): WatchState => ({ hlOi: {}, hlOi1h: {}, sweeps: {}, fired: {}, edgeSpent: {} });
