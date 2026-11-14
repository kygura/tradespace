// The guards. Pure functions: an idea, the live price and the account in, a sized order plan or the reasons it was
// refused out. Every check that fails is a reason; any reason means no order.
import type { Features, Idea } from "../types.ts";
import type { ExecConfig } from "./config.ts";
import type { AccountSnapshot, OrderPlan } from "./types.ts";

const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;

/** Largest |z| among the idea's signals: how extreme the dislocation is. */
export const surprise = (i: Idea) => Math.max(0, ...i.signals.map((s) => Math.abs(s.z ?? 0)));

/** Is this idea a long shot worth sending? Empty array = yes. */
export function longShotReasons(i: Idea, f: Features | undefined, cfg: ExecConfig): string[] {
  const r: string[] = [];
  const c = cfg.filter;
  if (c.skipRepeats && i.repeat) r.push("already sent by the radar in the last 12h");
  if (!c.setups.includes(i.setup)) r.push(`setup ${i.setup} not enabled`);
  const s = surprise(i);
  if (s < c.minSurprise) r.push(`not extreme enough (${s.toFixed(1)}σ, needs ${c.minSurprise}σ)`);
  if (i.rr < c.minRR) r.push(`R:R ${i.rr.toFixed(2)} under ${c.minRR}`);
  if (!f) r.push("no market features for the coin");
  else {
    if (f.oiUsd < c.minOiUsd) r.push(`open interest ${usd(f.oiUsd)} under ${usd(c.minOiUsd)}`);
    if (f.dayVolumeUsd < c.minDayVolumeUsd) r.push(`24h volume ${usd(f.dayVolumeUsd)} under ${usd(c.minDayVolumeUsd)}`);
  }
  return r;
}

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

/** Account-level reasons to open nothing this run. */
export function accountReasons(a: AccountSnapshot, cfg: ExecConfig): string[] {
  const r: string[] = [];
  const k = cfg.risk;
  const unprotected = a.positions.filter((p) => p.stop == null).map((p) => p.coin);
  if (unprotected.length) r.push(`open position without a stop: ${unprotected.join(", ")}`);
  if (a.entriesToday >= k.maxEntriesPerDay) r.push(`${a.entriesToday} entries today, cap ${k.maxEntriesPerDay}`);
  if (a.positions.length >= k.maxOpenPositions) r.push(`${a.positions.length} positions open, cap ${k.maxOpenPositions}`);
  const limit = a.dayStartBalance * (cfg.firm.dailyLossPct / 100);
  const used = Math.max(0, a.dayStartBalance - a.equity);
  if (limit > 0 && used >= k.haltDailyUsedShare * limit) r.push(`halted for the day: ${usd(used)} of the ${usd(limit)} daily limit used`);
  if (a.equity - dailyFloor(a, cfg) < a.dayStartBalance * (k.dailyBufferPct / 100)) r.push("equity inside the daily-loss buffer");
  if (a.equity - drawdownFloor(a, cfg) < a.startingBalance * (k.floorBufferPct / 100)) r.push("equity inside the drawdown-floor buffer");
  if (!(a.balance > 0) || !(a.equity > 0) || !(a.startingBalance > 0)) r.push("account figures unreadable");
  return r;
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

export const floorQty = (q: number, szDecimals: number) => {
  const f = 10 ** szDecimals;
  return Math.floor(q * f + 1e-9) / f;
};

export type PlanInput = {
  idea: Idea;
  features: Features;
  /** Live Hyperliquid mid, read just before the order. */
  livePx: number;
  szDecimals: number;
  account: AccountSnapshot;
  cfg: ExecConfig;
};

/** Size the idea at the live price and run every per-trade guard. */
export function planOrder(x: PlanInput): { plan?: OrderPlan; reasons: string[] } {
  const { idea, features: f, livePx, szDecimals, account: a, cfg } = x;
  const k = cfg.risk;
  const r: string[] = [];
  const long = idea.side === "long";

  if (a.positions.some((p) => p.coin === idea.coin)) r.push(`a ${idea.coin} position is already open`);
  if (!(livePx > 0)) return { reasons: [...r, "no live price"] };

  const atr = f.atr1h ?? 0;
  const drift = Math.abs(livePx - idea.entry);
  if (atr > 0 && drift > k.maxDriftAtr * atr) r.push(`price moved ${(drift / atr).toFixed(2)} ATR since the scan`);

  const entry = livePx;
  const stop = roundPx(idea.stop, szDecimals);
  const target = roundPx(idea.target, szDecimals);
  if (long ? !(stop < entry && target > entry) : !(stop > entry && target < entry)) return { reasons: [...r, "stop or target on the wrong side of the live price"] };

  const stopDist = Math.abs(entry - stop);
  const stopPct = (stopDist / entry) * 100;
  if (stopPct < k.minStopPct) r.push(`stop ${stopPct.toFixed(2)}% away, under ${k.minStopPct}%`);
  if (stopPct > k.maxStopPct) r.push(`stop ${stopPct.toFixed(2)}% away, over ${k.maxStopPct}%`);
  const rr = Math.abs(target - entry) / stopDist;
  if (rr < cfg.filter.minRR) r.push(`R:R ${rr.toFixed(2)} at the live price, under ${cfg.filter.minRR}`);

  const riskBudget = (k.riskPct / 100) * Math.min(a.balance, a.equity);
  const levCap = Math.min(k.maxLeverage, firmMaxLeverage(a, idea.coin));
  const qtyByRisk = riskBudget / stopDist;
  const qtyByLev = (levCap * a.equity) / entry;
  const qty = floorQty(Math.min(qtyByRisk, qtyByLev), szDecimals);
  const notional = qty * entry;
  if (!(qty > 0) || notional < 11) r.push(`size ${qty} (${usd(notional)}) under the $11 minimum order`);

  const riskUsd = qty * stopDist;
  const worst = riskUsd * k.stopSlipFactor + 2 * notional * (k.feePct / 100);
  const others = openRisk(a);
  const dailyRoom = a.equity - others - worst - dailyFloor(a, cfg);
  const floorRoom = a.equity - others - worst - drawdownFloor(a, cfg);
  if (dailyRoom < a.dayStartBalance * (k.dailyBufferPct / 100)) r.push(`worst case leaves ${usd(dailyRoom)} above the daily-loss floor, needs ${usd(a.dayStartBalance * (k.dailyBufferPct / 100))}`);
  if (floorRoom < a.startingBalance * (k.floorBufferPct / 100)) r.push(`worst case leaves ${usd(floorRoom)} above the drawdown floor, needs ${usd(a.startingBalance * (k.floorBufferPct / 100))}`);

  const plan: OrderPlan = {
    coin: idea.coin,
    side: idea.side,
    setup: idea.setup,
    qty,
    entry,
    stop,
    target,
    rr: Math.round(rr * 100) / 100,
    notionalUsd: Math.round(notional * 100) / 100,
    leverage: Math.round((notional / a.equity) * 100) / 100,
    riskUsd: Math.round(riskUsd * 100) / 100,
    worstLossUsd: Math.round(worst * 100) / 100,
    roomAfter: { dailyUsd: Math.round(dailyRoom), floorUsd: Math.round(floorRoom) },
  };
  return r.length ? { plan, reasons: r } : { plan, reasons: [] };
}
