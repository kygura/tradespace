// The risk profile that matches a desk account: the engine's defaults for its firm and plan, with the account's own
// firm rules (radar/desk-accounts.json or Propr's plan table) and desk policy laid over them. Pure.
import { DD, type Plan } from "../../journal/firms.ts";
import type { DeskAccount } from "../../desk/types.ts";
import { defaultProfile } from "../profiles.ts";
import type { Firm, RiskProfile } from "../types.ts";

export const firmOf = (a: DeskAccount): Firm => (a.platform === "breakout" ? "breakout" : "propr");
export const planOf = (a: DeskAccount): Plan => (a.plan in DD ? (a.plan as Plan) : "classic");

export function profileOf(a: DeskAccount, switches: RiskProfile["switches"] = { tradingEnabled: false, killed: false }): RiskProfile {
  const base = defaultProfile(firmOf(a), planOf(a), a.id);
  const R = a.rules;
  return {
    ...base,
    firm: { ...base.firm, dailyLossPct: R.dailyLossPct, maxDdPct: R.maxDdPct, ddType: R.ddType, leverageMode: R.leverage.mode, ...(R.maxPositionUsdByCoin ? { maxPositionUsdByCoin: R.maxPositionUsdByCoin } : {}) },
    desk: { ...base.desk!, riskPct: a.policy.riskPctPerTrade, bufferPct: a.policy.bufferPct, minRR: a.policy.minRR, protectNearTargetPct: a.policy.protectNearTargetPct, eventBlackout: a.policy.eventBlackout === true },
    exec: base.exec && { ...base.exec, dailyLossPct: R.dailyLossPct, maxDrawdownPct: R.maxDdPct },
    api: base.api && { ...base.api, dailyLossPct: R.dailyLossPct, maxDrawdownPct: R.maxDdPct },
    ...(a.own ? { own: a.own } : {}),
    ...(a.platform === "hyperliquid" ? { lossStops: false as const } : {}),
    switches,
  };
}

/** The firm's floors and target in dollars of equity for an account whose start and day-start balances are known. */
export function floorsOf(a: DeskAccount, dayStartBalance: number) {
  return {
    floorUsd: a.size * (1 - a.rules.maxDdPct / 100),
    dailyFloorUsd: dayStartBalance * (1 - a.rules.dailyLossPct / 100),
    targetEquity: a.rules.targetPct == null ? null : a.size * (1 + a.rules.targetPct / 100),
  };
}
