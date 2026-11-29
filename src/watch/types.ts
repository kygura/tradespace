// The radar watch (docs/radar-watch.md): a deterministic job that measures the market every few minutes and writes
// a snapshot plus an events feed. It never decides a trade. Claude reads the feed and writes the setups.
import type { SweepRead } from "../levels.ts";
import type { Bar, LiqSummary, OiPoint } from "../types.ts";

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
  /** CEX OI hourly over 7 days, for the estimated liquidation map. */
  cexOi1h: OiPoint[] | null;
  longShort: { binanceAccounts: number | null; binanceTop: number | null; bybitAccounts: number | null };
  taker: Array<{ t: number; buy: number; sell: number }> | null;
  liq: LiqSummary | null;
  /** hypertrade's tracked nearest clusters, when HYPERTRADE_URL answers. */
  tracked: { long: Cluster | null; short: Cluster | null } | null;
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
  /** Robust z of the latest 15m and 1h returns against the coin's own recent ones. */
  z: { m15: number | null; h1: number | null };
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
    tracked: CoinRaw["tracked"];
    /** Modelled from OI added at price and a leverage mix (src/watch/clusters.ts). An estimate, not a position list. */
    estimated: { long: Cluster | null; short: Cluster | null; biggestLong: Cluster | null; biggestShort: Cluster | null } | null;
  };
  zones: ZoneRead[];
  sweeps: SweepFlags[];
  /** A reclaimed sweep of an obvious level on the last closed 4h or 1d bar (src/levels.ts). */
  levelSweep: SweepRead | null;
};

export type RadarEvent = {
  id: string;
  t: string;
  coin: string;
  kind: "edge" | "sweep_a" | "sweep_b" | "sweep_c" | "sweep_abc" | "oi_drop" | "funding_extreme" | "funding_spread" | "move_2sigma" | "liq_burst" | "line_close" | "level_sweep" | "narrative_crowded";
  severity: Severity;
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
  /** Last processed bar open per coin and tf, so a line or level fires once per bar. */
  lastWake?: number;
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
