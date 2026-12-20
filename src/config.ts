// Universe and thresholds. Everything the scanner decides on lives here, so a tweak is one edit.

/** The majors that are always scanned (Hyperliquid coin names). */
export const CORE = ["BTC", "ETH", "HYPE", "SOL", "LIT", "ZEC", "XPL"] as const;

export type Config = {
  core: string[];
  /** Extra slots for the day's emerging tokens, picked from the liquid Hyperliquid perps by the size of their 24h move. */
  emergingSlots: number;
  /** A perp needs this much 24h notional volume (USD) to be an emerging candidate. */
  emergingMinVolumeUsd: number;
  /** Max ideas reported per run. */
  maxIdeas: number;
  /** The reward:risk from which an idea ranks at full weight; under it the rank shrinks smoothly (src/scan.ts rrWeight). No
   * hard line: ideas are never sent to the watchlist for a thin R:R alone. */
  minRR: number;
  /** Which trend setups (src/setups.ts trendIdeas) the scan proposes. The flow replay (backtest/flow-replay, Jan 2024 to
   * Nov 2026, BTC ETH SOL) found only the daily breakout leaning positive; the 4h breakout and the pullback lost after
   * costs, so they stay off until a change to them passes the replay. */
  trendSetups: Array<"breakout_1d" | "breakout_4h" | "pullback">;
  /** Which rare forced-flow setups (src/flow-events.ts, src/setups.ts flowEventIdeas) the scan proposes: the upside-climax buy and
   * the 12% OI flush buy, the two that held in the forced-flow replay (backtest/flow-replay/events.ts). Long only. */
  flowEventSetups: Array<"climax_buy" | "flush_buy">;
  thresholds: {
    /** |z| of the 24h or 4h return against the coin's own history. */
    returnZ: number;
    /** |z| of the last close against the 72h range (median, MAD sigma). */
    rangeZ: number;
    /** OI collapse: drop over 24h (fraction) or over 4h. */
    oiDrop24h: number;
    oiDrop4h: number;
    /** OI build that counts as positioning loading up (24h, fraction). */
    oiBuild24h: number;
    /** Funding counts as extreme at this annualized % on Hyperliquid, or at this robust z vs its 7d history. */
    fundingAprExtreme: number;
    fundingZ: number;
    /** Cross-venue funding spread (annualized %) that counts as a divergence. */
    fundingSpreadApr: number;
  };
};

export const DEFAULT_CONFIG: Config = {
  core: [...CORE],
  emergingSlots: 5,
  emergingMinVolumeUsd: 25_000_000,
  maxIdeas: 3,
  minRR: 2,
  trendSetups: ["breakout_1d"],
  flowEventSetups: ["climax_buy", "flush_buy"],
  thresholds: {
    returnZ: 2,
    rangeZ: 2.5,
    oiDrop24h: 0.1,
    oiDrop4h: 0.06,
    oiBuild24h: 0.05,
    fundingAprExtreme: 40,
    fundingZ: 2.5,
    fundingSpreadApr: 25,
  },
};
