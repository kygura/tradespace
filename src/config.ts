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
  /** What counts as unusual. Every cut is in robust sigmas of the coin's own recent history, so none of them assumes what a
   * large move, a large OI change or expensive funding is for a coin, and each applies the same way up and down. */
  thresholds: {
    /** |z| of the 24h or 4h return against the coin's own history. */
    returnZ: number;
    /** |z| of the last close against the 72h range (median, MAD sigma). */
    rangeZ: number;
    /** |z| of the 4h or 24h change in open interest against the coin's last 7 days: a collapse below, a build above. */
    oiZ: number;
    /** |z| of funding against its last 7 days; also how many of those sigmas the spread across venues must reach. */
    fundingZ: number;
  };
};

export const DEFAULT_CONFIG: Config = {
  core: [...CORE],
  emergingSlots: 5,
  emergingMinVolumeUsd: 25_000_000,
  maxIdeas: 3,
  minRR: 2,
  trendSetups: ["breakout_1d"],
  thresholds: { returnZ: 2, rangeZ: 2.5, oiZ: 2, fundingZ: 2.5 },
};
