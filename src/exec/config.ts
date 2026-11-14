// Executor settings. Defaults fit a Propr Classic 1-Step account; a few can be overridden by environment
// variables (repo variables in GitHub Actions), every one of them clamped so a typo can't open the risk up.

export type ExecConfig = {
  /** Long-shot filter: only ideas this far out are sent. */
  filter: {
    /** Largest |z| among the idea's signals (price deviation, OI collapse, funding). The radar itself starts at 2. */
    minSurprise: number;
    /** Reward:risk at the live price. The radar's own floor is 2. */
    minRR: number;
    /** Ideas already sent by the radar inside 12h are never traded again. */
    skipRepeats: boolean;
    /** Liquidity floor on Hyperliquid, so a gamble is never in a thin market (Propr itself lists OI > $1M). */
    minOiUsd: number;
    minDayVolumeUsd: number;
    /** Setups allowed to trade. */
    setups: string[];
    /** At most this many orders per scan. */
    maxPerRun: number;
  };
  risk: {
    /** Risk per trade, % of the current balance (hard max 1). */
    riskPct: number;
    /** New entries per UTC day on the account, manual ones included (hard max 3). */
    maxEntriesPerDay: number;
    /** Open positions on the account, manual ones included (hard max 4). */
    maxOpenPositions: number;
    /** Our own leverage ceiling, under the firm's. */
    maxLeverage: number;
    /** Stops closer than this (% of price) are refused: tiny stops make huge sizes. */
    minStopPct: number;
    /** Stops farther than this are refused. */
    maxStopPct: number;
    /** Worst case assumes the stop fills this many times its distance away (gaps, slippage). */
    stopSlipFactor: number;
    /** Fee per side, used in the worst case. Propr's docs quote 0.075%. */
    feePct: number;
    /** Equity kept above the daily-loss floor after the worst case, % of the day-start balance. */
    dailyBufferPct: number;
    /** Equity kept above the static drawdown floor after the worst case, % of the starting balance. */
    floorBufferPct: number;
    /** Stop opening trades for the rest of the UTC day once this share of the daily limit is used. */
    haltDailyUsedShare: number;
    /** Skip an idea when the live price has moved more than this many 1h ATRs from the scan's entry. */
    maxDriftAtr: number;
  };
  /** Entries laddered across the stall zone instead of one fill at the live price. */
  ladder: {
    /** Rungs from the live price to the setup's level (1 = a single entry, as before; hard max 8). */
    rungs: number;
    /** First rung fills at market so a move that never comes back is not missed; the rest rest as limits. */
    firstAtMarket: boolean;
    /** Last rung keeps at least this share of the entry-to-stop distance between it and the stop. */
    minStopGapShare: number;
    /** ...and at least this many 1h ATRs. */
    minStopGapAtr: number;
    /** A zone narrower than this many 1h ATRs is not worth splitting: one entry instead. */
    minZoneAtr: number;
    /** Unfilled rungs are cancelled on the first run after this many hours (hard max 24). */
    ttlHours: number;
    /** Smallest rung in dollars (Hyperliquid's order minimum is about $10). */
    minRungUsd: number;
  };
  firm: {
    /** Propr 1-Step: 3% daily from the 00:00 UTC balance, 6% static floor (Classic), both on equity. */
    dailyLossPct: number;
    maxDrawdownPct: number;
    /** Used only if /leverage-limits/effective doesn't answer: the lower of Propr's docs and rulebook. */
    fallbackLeverage: { defaultMax: number; overrides: Record<string, number> };
  };
};

export const DEFAULT_EXEC: ExecConfig = {
  filter: {
    minSurprise: 3,
    minRR: 2.5,
    skipRepeats: true,
    minOiUsd: 20_000_000,
    minDayVolumeUsd: 25_000_000,
    setups: ["fade_extension", "flush_reversion", "squeeze_exhaustion", "short_squeeze_loading", "long_squeeze_loading"],
    maxPerRun: 1,
  },
  risk: {
    riskPct: 0.5,
    maxEntriesPerDay: 2,
    maxOpenPositions: 2,
    maxLeverage: 3,
    minStopPct: 0.3,
    maxStopPct: 8,
    stopSlipFactor: 1.5,
    feePct: 0.075,
    dailyBufferPct: 1,
    floorBufferPct: 1.5,
    haltDailyUsedShare: 0.5,
    maxDriftAtr: 0.3,
  },
  ladder: {
    rungs: 5,
    firstAtMarket: true,
    minStopGapShare: 0.2,
    minStopGapAtr: 0.25,
    minZoneAtr: 0.25,
    ttlHours: 8,
    minRungUsd: 11,
  },
  firm: {
    dailyLossPct: 3,
    maxDrawdownPct: 6,
    fallbackLeverage: { defaultMax: 2, overrides: { BTC: 5, ETH: 5 } },
  },
};

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

function num(env: Record<string, string | undefined>, key: string): number | null {
  const v = env[key]?.trim();
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Defaults with the few allowed overrides applied, each clamped to a safe range. */
export function execConfigFromEnv(env: Record<string, string | undefined>, base: ExecConfig = DEFAULT_EXEC): ExecConfig {
  const c: ExecConfig = structuredClone(base);
  const risk = num(env, "PROPR_RISK_PCT");
  if (risk != null) c.risk.riskPct = clamp(risk, 0.05, 1);
  const perDay = num(env, "PROPR_MAX_ENTRIES_PER_DAY");
  if (perDay != null) c.risk.maxEntriesPerDay = clamp(Math.floor(perDay), 0, 3);
  const open = num(env, "PROPR_MAX_OPEN_POSITIONS");
  if (open != null) c.risk.maxOpenPositions = clamp(Math.floor(open), 0, 4);
  const dd = num(env, "PROPR_MAX_DRAWDOWN_PCT");
  if (dd != null) c.firm.maxDrawdownPct = clamp(dd, 1, 10);
  const daily = num(env, "PROPR_DAILY_LOSS_PCT");
  if (daily != null) c.firm.dailyLossPct = clamp(daily, 1, 5);
  const rungs = num(env, "PROPR_LADDER_RUNGS");
  if (rungs != null) c.ladder.rungs = clamp(Math.floor(rungs), 1, 8);
  const ttl = num(env, "PROPR_LADDER_TTL_HOURS");
  if (ttl != null) c.ladder.ttlHours = clamp(ttl, 1, 24);
  const mkt = env.PROPR_LADDER_FIRST_AT_MARKET?.trim().toLowerCase();
  if (mkt === "false" || mkt === "0" || mkt === "no") c.ladder.firstAtMarket = false;
  return c;
}
