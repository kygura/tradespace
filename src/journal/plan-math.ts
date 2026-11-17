// A written plan's numbers: a ladder of entries, a stop and a target in, size, average entry, loss at the stop and
// R:R out. Pure and import-free so the server (src/journal/plan.ts) and the desk (web/src) use the same maths.

export type PlanSide = "long" | "short";
/** One entry level: a price and the size bought or sold there, in coin units. */
export type Rung = { price: number; size: number };

export type PlanMath = {
  /** Total size if every rung fills, in coin units. */
  totalSize: number;
  /** Total notional at full fill, USD. */
  notional: number;
  /** Size-weighted average entry at full fill. */
  avgEntry: number;
  /** What the stop loses at full fill, USD (never negative), and as % of the account. Null without a valid stop. */
  lossUsd: number | null;
  lossPct: number | null;
  /** Reward to risk at full fill, and if only the top rung (the one price reaches first) fills. Null without a valid stop or target. */
  rrFull: number | null;
  rrTop: number | null;
  /** The top rung: highest price for a long, lowest for a short. */
  top: Rung;
  /** Share of what's left of today's loss limit, and of the account's max drawdown, the stop would use, in %. */
  dayUsedPct: number | null;
  ddUsedPct: number | null;
};

const ok = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** Rungs with a positive price and size; everything else is dropped. */
export function cleanLadder(raw: unknown): Rung[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r) => {
    const price = Number((r as Rung | null)?.price);
    const size = Number((r as Rung | null)?.size);
    return ok(price) && ok(size) && price > 0 && size > 0 ? [{ price, size }] : [];
  });
}

/** Is the stop on the losing side of every rung? */
export function stopValid(side: PlanSide, ladder: Rung[], stop: number | null | undefined): stop is number {
  if (!ok(stop) || stop <= 0 || !ladder.length) return false;
  return ladder.every((r) => (side === "long" ? stop < r.price : stop > r.price));
}

/**
 * The plan's numbers. `account` is the account size in USD; `dayRoomUsd` what's left of today's loss limit and
 * `ddRoomUsd` the account's max drawdown (both USD, optional). Null when the ladder is empty.
 */
export function planMath(
  p: { side: PlanSide; ladder: Rung[]; stop: number | null | undefined; target: number | null | undefined },
  ctx: { account: number; dayRoomUsd?: number | null; ddRoomUsd?: number | null },
): PlanMath | null {
  const ladder = cleanLadder(p.ladder);
  if (!ladder.length) return null;
  const s = p.side === "short" ? -1 : 1;
  const totalSize = ladder.reduce((t, r) => t + r.size, 0);
  const notional = ladder.reduce((t, r) => t + r.size * r.price, 0);
  const avgEntry = notional / totalSize;
  const top = ladder.reduce((a, b) => (s * b.price > s * a.price ? b : a));
  const hasStop = stopValid(p.side, ladder, p.stop);
  const lossUsd = hasStop ? ladder.reduce((t, r) => t + r.size * Math.abs(r.price - (p.stop as number)), 0) : null;
  const lossPct = lossUsd != null && ctx.account > 0 ? (lossUsd / ctx.account) * 100 : null;
  const rr = (entry: number) => {
    if (!hasStop || !ok(p.target)) return null;
    const risk = s * (entry - (p.stop as number));
    return risk > 0 ? (s * (p.target - entry)) / risk : null;
  };
  const share = (room: number | null | undefined) => (lossUsd == null || !ok(room) ? null : room <= 0 ? (lossUsd > 0 ? Infinity : 0) : (lossUsd / room) * 100);
  return { totalSize, notional, avgEntry, lossUsd, lossPct, rrFull: rr(avgEntry), rrTop: rr(top.price), top, dayUsedPct: share(ctx.dayRoomUsd), ddUsedPct: share(ctx.ddRoomUsd) };
}
