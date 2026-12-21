// The guards the execution engine still shares (src/engine/room.ts, size.ts, checks.ts): open risk, price rounding, the
// same-coin and stop-distance reasons. The scan executor's idea filter and order planner are gone: the engine sizes.
import type { ExecConfig } from "./config.ts";
import type { AccountSnapshot } from "./types.ts";

export const dailyFloor = (a: AccountSnapshot, cfg: ExecConfig) => a.dayStartBalance * (1 - cfg.firm.dailyLossPct / 100);
export const drawdownFloor = (a: AccountSnapshot, cfg: ExecConfig) => a.startingBalance * (1 - cfg.firm.maxDrawdownPct / 100);

/** What every open position can still lose down to its stop. Infinity when one has no stop. */
export function openRisk(a: AccountSnapshot): number {
  let total = 0;
  for (const p of a.positions) {
    if (p.stop == null) return Infinity;
    const perUnit = p.side === "long" ? p.mark - p.stop : p.stop - p.mark;
    total += Math.max(0, perUnit) * p.qty;
  }
  return total;
}

export function firmMaxLeverage(a: AccountSnapshot, coin: string): number {
  return a.firmLeverage.overrides[coin] ?? a.firmLeverage.defaultMax;
}

/** Hyperliquid price rules: at most 5 significant figures and at most 6 − szDecimals decimals. */
export function roundPx(px: number, szDecimals: number): number {
  if (!(px > 0)) return px;
  const intDigits = Math.floor(Math.log10(px)) + 1;
  const dp = Math.max(0, Math.min(6 - szDecimals, 5 - intDigits));
  const f = 10 ** dp;
  const r = Math.round(px * f) / f;
  if (intDigits > 5) {
    const g = 10 ** (intDigits - 5);
    return Math.round(px / g) * g;
  }
  return r;
}

export { floorQty, worstCaseLoss } from "../orders/sizing.ts";

// ---- Per-trade guards the engine's checks reuse.

/** No second trade on a coin with a position open or entry orders resting (no merging, no hedging). */
export function sameCoinReasons(a: { positions: Array<{ coin: string }>; working: string[] }, coin: string): string[] {
  const c = coin.toUpperCase();
  const r: string[] = [];
  if (a.positions.some((p) => p.coin.toUpperCase() === c)) r.push(`a ${coin} position is already open`);
  if (a.working.some((w) => w.toUpperCase() === c)) r.push(`entry orders on ${coin} are already resting`);
  return r;
}

/** Stop distance from the entry farthest from it, % of price: tiny stops make huge sizes, far ones are not a trade. */
export function stopDistanceReasons(entry: number, stop: number, k: Pick<ExecConfig["risk"], "minStopPct" | "maxStopPct">): string[] {
  const stopPct = (Math.abs(entry - stop) / entry) * 100;
  const r: string[] = [];
  if (stopPct < k.minStopPct) r.push(`stop ${stopPct.toFixed(2)}% away, under ${k.minStopPct}%`);
  if (stopPct > k.maxStopPct) r.push(`stop ${stopPct.toFixed(2)}% away, over ${k.maxStopPct}%`);
  return r;
}

/** What a risk % is a share of: the lower of balance and equity, so open losses shrink the next trade. */
export const riskBase = (a: { balance: number; equity: number }) => Math.min(a.balance, a.equity);
