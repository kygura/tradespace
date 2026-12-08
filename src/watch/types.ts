// The radar watch (docs/radar-watch.md): a deterministic job that measures the market every few minutes and writes
// a snapshot plus an events feed. It never decides a trade. Claude reads the feed and writes the setups.
import type { SweepRead } from "../levels.ts";
import type { Bar, LiqSummary, OiPoint } from "../types.ts";
import type { ForcedFlow } from "./forced.ts";
import type { Trap } from "./trap.ts";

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
};

/** A line whose close beyond it matters (range invalidation, a bull or bear marker). */
export type Line = { id: string; coin: string; label: string; px: number; when: "close_above" | "close_below"; tf: "1h" | "4h" | "1d" };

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
  /** CEX OI history at 15m, the first venue that answered. */
  cexOi: { venue: "binance" | "bybit"; points: OiPoint[] } | null;
  /** CEX OI hourly over 7 days, for the estimated liquidation map and crowded_asymmetry's OI leg. */
  cexOi1h: OiPoint[] | null;
  /** Hyperliquid hourly funding rates over the last 7 days, oldest first (crowded_asymmetry's funding leg). */
  fundingHist?: number[] | null;
  /** The premium each of those hours settled on (fundingHistory), same order: the trap score's premium leg. */
  premiumHist?: number[] | null;
  longShort: { binanceAccounts: number | null; binanceTop: number | null; bybitAccounts: number | null };
  taker: Array<{ t: number; buy: number; sell: number }> | null;
  liq: LiqSummary | null;
};

export type Cluster = { priceLo: number; priceHi: number; distancePct: number; notionalUsd: number };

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
  funding: { hl: number; binance: number | null; bybit: number | null; okx: number | null; spread: number | null };
  oi: {
    hlCoins: number;
    hlUsd: number;
    /** % change of Hyperliquid OI in coins, from this job's own samples. Null until it has the history. */
    hl: { h1: number | null; h4: number | null; h24: number | null };
    cex: { venue: string; h1: number | null; h4: number | null; h24: number | null } | null;
    /** The reading the triggers use: Hyperliquid when it has the window, else the CEX one. */
    h1: number | null;
    h4: number | null;
    h24: number | null;
  };
  longShort: CoinRaw["longShort"];
  /** Binance taker buy share of volume, %. */
  takerBuyPct: { h1: number | null; h4: number | null };
  liq: { venue: string; long1h: number; short1h: number; long4h: number; short4h: number; windowMin: number } | null;
  clusters: {
    /** Modelled from OI added at price and a leverage mix (src/watch/clusters.ts). An estimate, not a position list. */
    estimated: { long: Cluster | null; short: Cluster | null; biggestLong: Cluster | null; biggestShort: Cluster | null } | null;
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
  narratives?: Array<{ slug: string; title: string; odds: number; horizon: "long" | "short" | null; expected: "up" | "down" | null; expectedBy: string | null; alignment: "with" | "against" | "none" }>;
  alignment?: "with" | "against" | "none";
};

/** Kept between ticks (state/watch.json, mirrored on the data branch). */
export type WatchState = {
  /** Hyperliquid OI in coins per tick, 25h ring. */
  hlOi: Record<string, OiPoint[]>;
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

export const emptyWatchState = (): WatchState => ({ hlOi: {}, sweeps: {}, fired: {}, edgeSpent: {} });
