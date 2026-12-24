// Floors and room, shared by the sizer (which shrinks to fit) and the checks (which verify the result).
import { openRisk } from "../exec/guards.ts";
import { tightest, type Tight } from "./tight.ts";
import type { AccountSnapshot, RiskProfile, Side } from "./types.ts";

/** The firm's daily-loss pct (smallest of every path's copy) and the dollar floor it gives (or the account's own, if higher). */
export function dailyFloor(a: AccountSnapshot, p: RiskProfile): { usd: number; pct: Tight; source: string } {
  const pct = tightest("min", [{ source: "firm", value: p.firm.dailyLossPct }, { source: "exec", value: p.exec?.dailyLossPct }, { source: "api", value: p.api?.dailyLossPct }])!;
  const fl = tightest("max", [{ source: pct.source, value: a.dayStartBalance * (1 - pct.value / 100) }, { source: "account", value: a.dailyFloorUsd }])!;
  return { usd: fl.value, pct, source: fl.source };
}

/** The drawdown floor: the smallest drawdown pct any path allows, static or trailing, or the account's own level if higher. */
export function drawdownFloor(a: AccountSnapshot, p: RiskProfile): { usd: number; pct: Tight; source: string } {
  const pct = tightest("min", [{ source: "firm", value: p.firm.maxDdPct }, { source: "exec", value: p.exec?.maxDrawdownPct }, { source: "api", value: p.api?.maxDrawdownPct }])!;
  const dd = (a.startBalance * pct.value) / 100;
  const level = p.firm.ddType === "static" ? a.startBalance - dd : Math.min(a.startBalance, Math.max(a.highWater ?? Math.max(a.startBalance, a.balance, a.equity), a.startBalance) - dd);
  const fl = tightest("max", [{ source: pct.source, value: level }, { source: "account", value: a.floorUsd }])!;
  return { usd: fl.value, pct, source: fl.source };
}

/** What open positions lose at their stops: the larger of the mark-based (exec) and entry-based (desk) measures. A stop
 * past the entry risks nothing from the entry, only the profit between the price and it. */
export function openRiskUsd(a: AccountSnapshot): number {
  const byMark = openRisk(a as unknown as Parameters<typeof openRisk>[0]);
  let byEntry = 0;
  for (const x of a.positions) {
    if (x.stop == null) return Infinity;
    byEntry += Math.max(0, x.side === "long" ? x.entry - x.stop : x.stop - x.entry) * x.qty;
  }
  return Math.max(byMark, byEntry);
}

/** What the account would lose on one side if every stop on that side traded, resting entries included: crypto moves
 * together, so same-side stops go in the same hour. A resting entry whose own risk is not known counts on both sides. */
export function sameSideRiskUsd(a: AccountSnapshot, side: Side): number {
  if (!Number.isFinite(a.pendingRiskUsd)) return Infinity;
  const other = (a.resting ?? []).filter((x) => x.side !== side).reduce((t, x) => t + (x.riskUsd ?? 0), 0);
  return openRiskUsd({ ...a, positions: a.positions.filter((x) => x.side === side) }) + Math.max(0, a.pendingRiskUsd - other);
}

/** Buffers in dollars the room must keep: the desk's is a share of the starting balance, the executor's of the day-start
 * (daily) and start (floor). The largest any path asks. */
export function buffersOf(a: AccountSnapshot, p: RiskProfile) {
  const dBuf = tightest("max", [{ source: "desk", value: p.desk ? (a.startBalance * p.desk.bufferPct) / 100 : undefined }, { source: "exec", value: p.exec ? (a.dayStartBalance * p.exec.dailyBufferPct) / 100 : undefined }, { source: "api", value: p.api ? (a.dayStartBalance * p.api.ruleBufferPct) / 100 : undefined }]);
  const fBuf = tightest("max", [{ source: "desk", value: p.desk ? (a.startBalance * p.desk.bufferPct) / 100 : undefined }, { source: "exec", value: p.exec ? (a.startBalance * p.exec.floorBufferPct) / 100 : undefined }, { source: "api", value: p.api ? (a.startBalance * p.api.ruleBufferPct) / 100 : undefined }]);
  const own = p.own?.floorBufferPct;
  if (own == null) return { dBuf, fBuf };
  // The account's own buffer over the floor replaces the shared ones; the daily buffer and the firm's floor stay.
  return { dBuf, fBuf: tightest("max", [{ source: "account setting", value: (a.startBalance * own) / 100 }]) };
}
