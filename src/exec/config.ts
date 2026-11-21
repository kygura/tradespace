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
    /** Risk per trade, % of the current balance (hard max 1). Default 0.2, the Trading Desk gate's figure. */
    riskPct: number;
    /** Own day stop: no new entry once the day's loss plus this trade's risk would pass this % of the day-start
     * balance (the gate's dayLossPct, 0.4), well inside the firm's daily limit. */
    dayStopPct: number;
    /** New entries per UTC day on the account, manual ones included (hard max 3). */
    maxEntriesPerDay: number;
    /** Open positions on the account, manual ones included (hard max 4). */
    maxOpenPositions: number;
    /** Our own leverage ceiling, under the firm's per-coin cap (Propr lets you pick 1x up to 10x). Default 3, hard max 10. */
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
  /** Each idea gets a conviction score from 0 to 1: half from how extreme its signal is (from the filter's minimum σ up to
   * `minSurprise`) and half from its R:R (from the filter's minimum up to `minRR`). Risk and leverage slide from the base
   * (score 0) to the values here (score 1). Null = same as the base, so nothing changes until you set them. */
  conviction: {
    /** σ at which the signal half of the score is full. */
    minSurprise: number;
    /** R:R at which the R:R half of the score is full. */
    minRR: number;
    /** Risk % at full conviction. */
    riskPct: number | null;
    /** Leverage at full conviction: the size ceiling and the leverage set on Propr. */
    maxLeverage: number | null;
  };
  /** Entries laddered across the stall zone instead of one fill at the live price. */
  ladder: {
    /** Rungs from the live price to the setup's level (1 = a single entry; hard max 20). */
    rungs: number;
    /** Rung count for a given coin, over `rungs` (e.g. { BTC: 8, LIT: 3 }). */
    rungsByCoin: Record<string, number>;
    /** Optional leverage cap on the ladder, under the 3x ceiling and the firm's cap. Null = sized by risk only. */
    leverage: {
      /** "total": x is the whole ladder's leverage if every rung fills. "per_rung": x is each rung's own leverage, so the
       * whole ladder can reach rungs × x. */
      mode: "total" | "per_rung";
      x: number | null;
      /** Leverage for a given coin, in the same mode, over `x`. */
      byCoin: Record<string, number>;
    };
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
    minRR: 3,
    skipRepeats: true,
    minOiUsd: 20_000_000,
    minDayVolumeUsd: 25_000_000,
    setups: ["fade_extension", "flush_reversion", "squeeze_exhaustion", "short_squeeze_loading", "long_squeeze_loading"],
    maxPerRun: 1,
  },
  risk: {
    riskPct: 0.2,
    dayStopPct: 0.4,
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
  conviction: { minSurprise: 6, minRR: 5, riskPct: null, maxLeverage: null },
  ladder: {
    rungs: 5,
    rungsByCoin: {},
    leverage: { mode: "total", x: null, byCoin: {} },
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

/** "BTC:8, sol:3" → { BTC: 8, SOL: 3 }, each value clamped; bad pairs are dropped. */
function byCoin(env: Record<string, string | undefined>, key: string, lo: number, hi: number, int: boolean): Record<string, number> | null {
  const v = env[key]?.trim();
  if (!v) return null;
  const out: Record<string, number> = {};
  for (const part of v.split(/[,;\s]+/)) {
    const m = /^([A-Za-z0-9]+)[:=]([0-9.]+)$/.exec(part.trim());
    if (!m) continue;
    const n = Number(m[2]);
    if (!Number.isFinite(n)) continue;
    out[m[1]!.toUpperCase()] = clamp(int ? Math.floor(n) : n, lo, hi);
  }
  return out;
}

/** Rungs for a coin: its own setting, else the general one. */
export const rungsFor = (cfg: ExecConfig, coin: string) => cfg.ladder.rungsByCoin[coin] ?? cfg.ladder.rungs;

/** The ladder's leverage cap if every rung fills, given how many rungs it has. Null = no cap beyond the ceiling. */
export function ladderLeverage(cfg: ExecConfig, coin: string, rungs: number): number | null {
  const L = cfg.ladder.leverage;
  const x = L.byCoin[coin] ?? L.x;
  if (x == null) return null;
  return L.mode === "per_rung" ? x * rungs : x;
}

/** Defaults with the few allowed overrides applied, each clamped to a safe range. */
export function execConfigFromEnv(env: Record<string, string | undefined>, base: ExecConfig = DEFAULT_EXEC): ExecConfig {
  const c: ExecConfig = structuredClone(base);
  const risk = num(env, "PROPR_RISK_PCT");
  if (risk != null) c.risk.riskPct = clamp(risk, 0.05, 1);
  const dayStop = num(env, "PROPR_DAY_STOP_PCT");
  if (dayStop != null) c.risk.dayStopPct = clamp(dayStop, 0.1, 3);
  const perDay = num(env, "PROPR_MAX_ENTRIES_PER_DAY");
  if (perDay != null) c.risk.maxEntriesPerDay = clamp(Math.floor(perDay), 0, 3);
  const open = num(env, "PROPR_MAX_OPEN_POSITIONS");
  if (open != null) c.risk.maxOpenPositions = clamp(Math.floor(open), 0, 4);
  const dd = num(env, "PROPR_MAX_DRAWDOWN_PCT");
  if (dd != null) c.firm.maxDrawdownPct = clamp(dd, 1, 10);
  const daily = num(env, "PROPR_DAILY_LOSS_PCT");
  if (daily != null) c.firm.dailyLossPct = clamp(daily, 1, 5);
  const maxLev = num(env, "PROPR_LEVERAGE") ?? num(env, "PROPR_MAX_LEVERAGE");
  if (maxLev != null) c.risk.maxLeverage = clamp(maxLev, 1, 10);
  const hiSigma = num(env, "PROPR_HIGH_CONVICTION_SIGMA");
  if (hiSigma != null) c.conviction.minSurprise = clamp(hiSigma, c.filter.minSurprise + 0.5, 10);
  const hiRR = num(env, "PROPR_HIGH_CONVICTION_RR");
  if (hiRR != null) c.conviction.minRR = clamp(hiRR, c.filter.minRR + 0.5, 10);
  const hiRisk = num(env, "PROPR_HIGH_CONVICTION_RISK_PCT");
  if (hiRisk != null) c.conviction.riskPct = clamp(hiRisk, 0.05, 1);
  const hiLev = num(env, "PROPR_HIGH_CONVICTION_LEVERAGE");
  if (hiLev != null) c.conviction.maxLeverage = clamp(hiLev, 1, 10);
  const rungs = num(env, "PROPR_LADDER_RUNGS");
  if (rungs != null) c.ladder.rungs = clamp(Math.floor(rungs), 1, 20);
  const rungsCoin = byCoin(env, "PROPR_LADDER_RUNGS_BY_COIN", 1, 20, true);
  if (rungsCoin) c.ladder.rungsByCoin = rungsCoin;
  const levMode = env.PROPR_LADDER_LEVERAGE_MODE?.trim().toLowerCase().replace("-", "_");
  if (levMode === "per_rung" || levMode === "total") c.ladder.leverage.mode = levMode;
  const lev = num(env, "PROPR_LADDER_LEVERAGE");
  if (lev != null && lev > 0) c.ladder.leverage.x = clamp(lev, 0.05, 10);
  const levCoin = byCoin(env, "PROPR_LADDER_LEVERAGE_BY_COIN", 0.05, 10, false);
  if (levCoin) c.ladder.leverage.byCoin = levCoin;
  const ttl = num(env, "PROPR_LADDER_TTL_HOURS");
  if (ttl != null) c.ladder.ttlHours = clamp(ttl, 1, 24);
  const mkt = env.PROPR_LADDER_FIRST_AT_MARKET?.trim().toLowerCase();
  if (mkt === "false" || mkt === "0" || mkt === "no") c.ladder.firstAtMarket = false;
  return c;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Conviction from 0 to 1: the mean of how far the signal's σ and the R:R sit between the filter's minimum and full. */
export function convictionScore(cfg: ExecConfig, sigma: number, rr: number): number {
  const C = cfg.conviction;
  const F = cfg.filter;
  const s = clamp01((sigma - F.minSurprise) / Math.max(0.01, C.minSurprise - F.minSurprise));
  const r = clamp01((rr - F.minRR) / Math.max(0.01, C.minRR - F.minRR));
  return Math.round(((s + r) / 2) * 100) / 100;
}

/** Risk %, leverage and ladder leverage for a score: each slides from the base to its full-conviction value. */
export function convictionTerms(cfg: ExecConfig, coin: string, rungs: number, score: number) {
  const C = cfg.conviction;
  const k = cfg.risk;
  const riskPct = Math.round(lerp(k.riskPct, C.riskPct ?? k.riskPct, score) * 100) / 100;
  const leverage = Math.round(lerp(k.maxLeverage, C.maxLeverage ?? k.maxLeverage, score) * 100) / 100;
  const set = ladderLeverage(cfg, coin, rungs);
  const ladder = set == null ? null : lerp(set, Math.max(set, C.maxLeverage ?? set), score);
  return { riskPct, leverage, ladder };
}
