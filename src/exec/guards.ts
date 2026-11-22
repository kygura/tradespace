// The guards. Pure functions: an idea, the live price and the account in, a sized order plan or the reasons it was
// refused out. Every check that fails is a reason; any reason means no order.
import type { Features, Idea } from "../types.ts";
import { convictionScore, convictionTerms, rungsFor, type ExecConfig } from "./config.ts";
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

// ---- Per-trade guards shared by the executor (planOrder) and the agent API's ladders (src/core/risk.ts planLadder),
// so both paths refuse the same trade for the same reason.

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

/** Loss if every rung fills and the stop slips by the configured factor (gaps), plus fees both ways. */
export const worstCaseLoss = (riskUsd: number, notional: number, k: Pick<ExecConfig["risk"], "stopSlipFactor" | "feePct">) => riskUsd * k.stopSlipFactor + 2 * notional * (k.feePct / 100);

export type PlanInput = {
  idea: Idea;
  features: Features;
  /** Live Hyperliquid mid, read just before the order. */
  livePx: number;
  szDecimals: number;
  account: AccountSnapshot;
  cfg: ExecConfig;
};

/** Far edge of the ladder: the setup's level, pulled back so the last rung keeps room before the stop. */
export function ladderEdge(side: "long" | "short", entry: number, stop: number, zone: number | undefined, atr: number, cfg: ExecConfig): number {
  const L = cfg.ladder;
  const dist = Math.abs(entry - stop);
  const gap = Math.max(L.minStopGapShare * dist, L.minStopGapAtr * atr);
  const raw = zone ?? (entry + stop) / 2;
  if (side === "long") return Math.min(entry, Math.max(raw, stop + gap));
  return Math.max(entry, Math.min(raw, stop - gap));
}

/** Rung prices from the live price to the edge, evenly spaced, rounded to Hyperliquid's price rules. */
export function ladderPrices(entry: number, edge: number, n: number, szDecimals: number): number[] {
  if (n <= 1 || entry === edge) return [entry];
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const p = i === 0 ? entry : roundPx(entry + ((edge - entry) * i) / (n - 1), szDecimals);
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

/** Size the idea as a ladder at the live price and run every per-trade guard. If every rung fills and the stop is hit,
 * the loss is the same budget a single entry would risk: equal quantity per rung, sized on the sum of the distances. */
export function planOrder(x: PlanInput): { plan?: OrderPlan; reasons: string[] } {
  const { idea, features: f, livePx, szDecimals, account: a, cfg } = x;
  const k = cfg.risk;
  const L = cfg.ladder;
  const r: string[] = [];
  const long = idea.side === "long";

  r.push(...sameCoinReasons(a, idea.coin));
  if (!(livePx > 0)) return { reasons: [...r, "no live price"] };

  const atr = f.atr1h ?? 0;
  const drift = Math.abs(livePx - idea.entry);
  if (atr > 0 && drift > k.maxDriftAtr * atr) r.push(`price moved ${(drift / atr).toFixed(2)} ATR since the scan`);

  const entry = livePx;
  const stop = roundPx(idea.stop, szDecimals);
  const target = roundPx(idea.target, szDecimals);
  if (long ? !(stop < entry && target > entry) : !(stop > entry && target < entry)) return { reasons: [...r, "stop or target on the wrong side of the live price"] };

  const stopDist = Math.abs(entry - stop);
  r.push(...stopDistanceReasons(entry, stop, k));
  const rr = Math.abs(target - entry) / stopDist;
  if (rr < cfg.filter.minRR) r.push(`R:R ${rr.toFixed(2)} at the live price, under ${cfg.filter.minRR}`);

  // Conviction slides risk and leverage from the base toward their full-conviction values; size stays risk-capped.
  const conviction = convictionScore(cfg, surprise(idea), rr);
  const terms = convictionTerms(cfg, idea.coin, 1, conviction);
  // The higher-timeframe regime can only shrink a trade, never grow it: a lower risk share and a lower Propr leverage
  // cap (which also lowers the notional ceiling below), e.g. 2x through capitulation and bottoming.
  const chosen = Math.min(terms.leverage, Math.max(1, idea.regime?.maxLeverage ?? Infinity));
  const regimeScale = Math.min(1, Math.max(0, idea.regime?.riskScale ?? 1));
  const riskPct = Math.round(terms.riskPct * regimeScale * 1000) / 1000;
  const riskBudget = (riskPct / 100) * riskBase(a);
  const firmCap = firmMaxLeverage(a, idea.coin);
  const levCap = Math.min(chosen, firmCap);
  const edge = ladderEdge(idea.side, entry, stop, idea.zone, atr, cfg);
  const zoneWide = Math.abs(entry - edge) >= Math.max(L.minZoneAtr * atr, entry * 0.001);

  // Fewer rungs when the zone is narrow or a rung would fall under the order minimum. The size is the smallest of
  // three: the risk budget, the 3x / firm ceiling, and the leverage you set for the ladder (if any).
  let prices: number[] = [entry];
  let each = 0;
  let sizedBy: OrderPlan["sizedBy"] = "risk";
  for (let n = zoneWide ? rungsFor(cfg, idea.coin) : 1; n >= 1; n--) {
    prices = ladderPrices(entry, edge, n, szDecimals);
    const sumDist = prices.reduce((s, p) => s + Math.abs(p - stop), 0);
    const sumPx = prices.reduce((s, p) => s + p, 0);
    const set = convictionTerms(cfg, idea.coin, prices.length, conviction).ladder;
    const byRisk = riskBudget / sumDist;
    const byCeiling = (levCap * a.equity) / sumPx;
    const bySet = set == null ? Infinity : (Math.min(set, levCap) * a.equity) / sumPx;
    const raw = Math.min(byRisk, byCeiling, bySet);
    sizedBy = raw === byRisk ? "risk" : raw === bySet ? "leverage" : "ceiling";
    each = floorQty(raw, szDecimals);
    if (prices.every((p) => each * p >= L.minRungUsd)) break;
  }
  const qty = floorQty(each * prices.length, szDecimals);
  const notional = prices.reduce((s, p) => s + each * p, 0);
  if (!(each > 0) || prices.some((p) => each * p < L.minRungUsd)) r.push(`size ${each} per rung (${usd(each * prices[prices.length - 1]!)}) under the $${L.minRungUsd} minimum order`);

  const riskUsd = prices.reduce((s, p) => s + each * Math.abs(p - stop), 0);
  const avgEntry = prices.reduce((s, p) => s + p, 0) / prices.length;
  const rrAvg = Math.abs(target - avgEntry) / Math.abs(avgEntry - stop);
  const worst = worstCaseLoss(riskUsd, notional, k);
  const others = openRisk(a) + a.pendingRisk;
  const dailyRoom = a.equity - others - worst - dailyFloor(a, cfg);
  const floorRoom = a.equity - others - worst - drawdownFloor(a, cfg);
  if (dailyRoom < a.dayStartBalance * (k.dailyBufferPct / 100)) r.push(`worst case leaves ${usd(dailyRoom)} above the daily-loss floor, needs ${usd(a.dayStartBalance * (k.dailyBufferPct / 100))}`);
  if (floorRoom < a.startingBalance * (k.floorBufferPct / 100)) r.push(`worst case leaves ${usd(floorRoom)} above the drawdown floor, needs ${usd(a.startingBalance * (k.floorBufferPct / 100))}`);

  const r2 = (v: number) => Math.round(v * 100) / 100;
  const plan: OrderPlan = {
    coin: idea.coin,
    side: idea.side,
    setup: idea.setup,
    qty,
    entry,
    stop,
    target,
    rr: r2(rr),
    sizedBy,
    conviction,
    riskPct,
    rungs: prices.map((px, i) => ({ px, qty: each, market: i === 0 && (L.firstAtMarket || prices.length === 1) })),
    avgEntry: roundPx(avgEntry, szDecimals),
    rrAvg: r2(rrAvg),
    notionalUsd: r2(notional),
    leverage: r2(notional / a.equity),
    // Propr's per-coin setting: the conviction-chosen leverage, never under what the ladder needs or over the firm cap.
    proprLeverage: Math.max(Math.max(1, Math.ceil(notional / a.equity)), Math.min(Math.round(chosen), Math.floor(firmCap))),
    riskUsd: r2(riskUsd),
    worstLossUsd: r2(worst),
    roomAfter: { dailyUsd: Math.round(dailyRoom), floorUsd: Math.round(floorRoom) },
  };
  return { plan, reasons: r };
}
