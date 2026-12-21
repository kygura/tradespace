// Default risk profiles, built from the defaults each path ships with today. Nothing here reads the environment or a
// file: env overrides and radar/desk-accounts.json are the adapter's job (a later phase).
import { RISK_DEFAULTS } from "../core/risk.ts";
import { DEFAULT_EXEC } from "../exec/config.ts";
import { DAILY_PCT, DD, FEE, type Plan } from "../journal/firms.ts";
import { LIMITS_DEFAULT } from "../journal/limits.ts";
import type { ApiLimits, DeskLimits, ExecLimits, Firm, FirmRules, RiskProfile } from "./types.ts";

/** src/desk/tools.ts DEFAULT_GUARDS and radar/desk-accounts.json profiles (riskPctPerTrade 0.5, maxOpenTrades 2,
 * bufferPct 0.5, minRR 2, protectNearTargetPct 2, eventBlackout false). Copied as data: desk/tools.ts imports fs, zod
 * and the whole desk, and desk-accounts.json is read from disk. */
export const DESK_DEFAULT: DeskLimits = {
  riskPct: 0.5,
  maxOpenTrades: 2,
  bufferPct: 0.5,
  minRR: 2,
  protectNearTargetPct: 2,
  eventBlackout: false,
  minStopAtr: 1,
  maxStopPct: 8,
  maxEntriesPerDay: 3,
  cooldownMin: 240,
  maxEntryAwayPct: 4,
};

export const execLimitsOf = (c = DEFAULT_EXEC): ExecLimits => ({
  riskPct: c.risk.riskPct,
  maxEntriesPerDay: c.risk.maxEntriesPerDay,
  maxOpenPositions: c.risk.maxOpenPositions,
  maxLeverage: c.risk.maxLeverage,
  minStopPct: c.risk.minStopPct,
  maxStopPct: c.risk.maxStopPct,
  stopSlipFactor: c.risk.stopSlipFactor,
  feePct: c.risk.feePct,
  dailyBufferPct: c.risk.dailyBufferPct,
  floorBufferPct: c.risk.floorBufferPct,
  haltDailyUsedShare: c.risk.haltDailyUsedShare,
  maxDriftAtr: c.risk.maxDriftAtr,
  minRR: c.filter.minRR,
  minRungUsd: c.ladder.minRungUsd,
  dailyLossPct: c.firm.dailyLossPct,
  maxDrawdownPct: c.firm.maxDrawdownPct,
});

export const apiLimitsOf = (c = RISK_DEFAULTS): ApiLimits => ({
  maxRiskPct: c.maxRiskPct,
  maxLeverage: c.maxLeverage,
  ruleBufferPct: c.ruleBufferPct,
  dailyLossPct: c.dailyLossPct,
  maxDrawdownPct: c.maxDrawdownPct,
  sessionEnd: c.sessionEnd,
  timeZone: c.timeZone,
  minOrderUsd: c.minOrderUsd,
  feePct: c.feePct,
  maxOrders: c.maxOrders,
  limitEntriesOnly: true,
});

/** The firm's own rules for a firm and plan (journal/firms.ts: floors Classic 6, Pro 5, Turbo 3; daily 3; fee per side). */
export const firmRulesOf = (firm: Firm, plan: Plan = "classic"): FirmRules => ({
  dailyLossPct: DAILY_PCT,
  maxDdPct: DD[plan] ?? DD.classic,
  ddType: "static",
  feePct: FEE[firm],
  leverageMode: firm === "breakout" ? "fixed" : "chosen",
});

/** Every path's defaults at once: the engine then uses the tightest of them on each limit. TRADING_ENABLED is off and
 * the kill switch is off, like the server's own defaults, so only "dry" accounts evaluate until the caller says live. */
export function defaultProfile(firm: Firm, plan: Plan = "classic", id = `${firm}-${plan}`): RiskProfile {
  return {
    id,
    firm: firmRulesOf(firm, plan),
    desk: { ...DESK_DEFAULT },
    exec: execLimitsOf(),
    api: apiLimitsOf(),
    journal: { ...LIMITS_DEFAULT },
    switches: { tradingEnabled: false, killed: false },
  };
}
