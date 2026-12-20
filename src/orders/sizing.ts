// One sizing kernel for every Propr entry: the agent's ladders (src/core/risk.ts planLadder, which desk tickets on Propr
// and approved proposals also go through) and the scan executor (src/exec/guards.ts planOrder). Each path keeps its own
// policy (where the rungs go, what the budget is, which leverage it asks for); the arithmetic that turns a budget into
// a quantity, and the check against the firm's floors, is here once.
//
// The desk's sizeOpen (src/desk/risk.ts) sets a ticket's budget for every firm, Breakout included. A Propr ticket's
// order is sized again here, from that budget, when the desk sends it.

/** Round a quantity down to the coin's size step. */
export const floorQty = (q: number, szDecimals: number) => {
  const f = 10 ** szDecimals;
  return Math.floor(q * f + 1e-9) / f;
};

export type SizeInput = {
  /** Rung prices, already rounded to the venue's tick. */
  prices: number[];
  stop: number;
  /** Loss at the stop if every rung fills, in dollars. */
  budgetUsd: number;
  szDecimals: number;
  /** Notional ceilings, in dollars, each a cap on the whole ladder. Left out, only the budget sizes it. */
  ceilingUsd?: number;
  /** The leverage set for the ladder, as a notional cap (equity × leverage). Reported as sizedBy "leverage". */
  leverageUsd?: number;
  /** Each rung's share of the size, in rung order (a desk ladder's qtyFrac). Left out, every rung gets the same. */
  weights?: number[];
};

export type Sized = {
  /** Quantity on the smallest rung (on every rung when unweighted). */
  each: number;
  /** Quantity on each rung, in rung order. */
  qtys: number[];
  qty: number;
  notionalUsd: number;
  /** Loss at the stop if every rung fills, from the rounded size. */
  riskUsd: number;
  /** What bound the size. */
  sizedBy: "risk" | "ceiling" | "leverage";
  /** The smallest rung in dollars. */
  smallestUsd: number;
};

/** Quantity per rung by weight (equal unless weights are given), sized on the weighted sum of the stop distances, so
 * that if every rung fills and the stop is hit the loss is the budget; then the smallest of the budget and the notional
 * caps, each rung rounded down to the size step. */
export function sizeRungs(x: SizeInput): Sized {
  const w = x.prices.map((_, i) => x.weights?.[i] ?? 1);
  const sumDist = x.prices.reduce((s, p, i) => s + w[i]! * Math.abs(p - x.stop), 0);
  const sumPx = x.prices.reduce((s, p, i) => s + w[i]! * p, 0);
  const byRisk = x.budgetUsd / sumDist;
  const byCeiling = x.ceilingUsd == null ? Infinity : x.ceilingUsd / sumPx;
  const bySet = x.leverageUsd == null ? Infinity : x.leverageUsd / sumPx;
  const raw = Math.min(byRisk, byCeiling, bySet);
  const sizedBy = raw === byRisk ? "risk" : raw === bySet ? "leverage" : "ceiling";
  const qtys = w.map((wi) => floorQty(raw * wi, x.szDecimals));
  return {
    each: Math.min(...qtys),
    qtys,
    qty: floorQty(qtys.reduce((s, q) => s + q, 0), x.szDecimals),
    notionalUsd: x.prices.reduce((s, p, i) => s + qtys[i]! * p, 0),
    riskUsd: x.prices.reduce((s, p, i) => s + qtys[i]! * Math.abs(p - x.stop), 0),
    sizedBy,
    smallestUsd: Math.min(...x.prices.map((p, i) => p * qtys[i]!)),
  };
}

/** Loss if every rung fills and the stop slips by `stopSlipFactor` (gaps), plus fees both ways. */
export const worstCaseLoss = (riskUsd: number, notional: number, k: { stopSlipFactor: number; feePct: number }) => riskUsd * k.stopSlipFactor + 2 * notional * (k.feePct / 100);

export type FloorInput = {
  equity: number;
  dayStartBalance: number;
  startingBalance: number;
  /** The firm's floors, in dollars of equity. */
  dailyFloorUsd: number;
  drawdownFloorUsd: number;
  /** What open positions and resting entries lose at their stops; Infinity when one has no stop. */
  openRiskUsd: number;
  pendingRiskUsd: number;
  /** This trade's worst case. */
  worstUsd: number;
  /** Room each floor must keep, % of the day-start and the starting balance. */
  dailyBufferPct: number;
  floorBufferPct: number;
};

/** Room left above each floor if this trade and everything else open stop out, and the reasons it is too little. */
export function floorRoom(x: FloorInput): { reasons: string[]; dailyUsd: number; drawdownUsd: number } {
  const reasons: string[] = [];
  if (!Number.isFinite(x.openRiskUsd)) reasons.push("an open position has no stop: no new risk until it does");
  if (!Number.isFinite(x.pendingRiskUsd)) reasons.push("a resting entry has no stop: no new risk until it does");
  const others = (Number.isFinite(x.openRiskUsd) ? x.openRiskUsd : 0) + (Number.isFinite(x.pendingRiskUsd) ? x.pendingRiskUsd : 0);
  const dailyUsd = x.equity - others - x.worstUsd - x.dailyFloorUsd;
  const drawdownUsd = x.equity - others - x.worstUsd - x.drawdownFloorUsd;
  const dBuf = x.dayStartBalance * (x.dailyBufferPct / 100);
  const fBuf = x.startingBalance * (x.floorBufferPct / 100);
  if (dailyUsd < dBuf) reasons.push(`daily-loss limit: the worst case leaves $${Math.round(dailyUsd)} above the floor, the buffer is $${Math.round(dBuf)} (${x.dailyBufferPct}%)`);
  if (drawdownUsd < fBuf) reasons.push(`max drawdown: the worst case leaves $${Math.round(drawdownUsd)} above the floor, the buffer is $${Math.round(fBuf)} (${x.floorBufferPct}%)`);
  return { reasons, dailyUsd, drawdownUsd };
}
