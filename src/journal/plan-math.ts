// A written plan's numbers: a ladder of entries, a stop and a target in, size, average entry, loss at the stop and
// R:R out. Pure and import-free so the server (src/journal/plan.ts) and the desk (web/src) use the same maths.

export type PlanSide = "long" | "short";
/** One entry level: a price and the size bought or sold there, in coin units. */
export type Rung = { price: number; size: number };
/** One place to take profit: a price and the share of the position closed there, in percent. */
export type PlanTarget = { price: number; share: number };
export const MAX_TARGETS = 4;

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
  /** What the targets make at full fill, each on its own share, USD. A share left to close by hand counts for nothing. */
  gainUsd: number | null;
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

/** Targets with a price and a share, the nearest first. */
export function cleanTargets(raw: unknown, side: PlanSide): PlanTarget[] {
  if (!Array.isArray(raw)) return [];
  const list = raw.flatMap((r) => {
    const price = Number((r as PlanTarget | null)?.price);
    const share = Number((r as PlanTarget | null)?.share);
    return ok(price) && ok(share) && price > 0 && share > 0 ? [{ price, share }] : [];
  });
  return list.sort((a, b) => (side === "short" ? b.price - a.price : a.price - b.price));
}

/** Why the targets can't stand as written, in plain words. None at all is for the gate to name. */
export function targetBlocks(side: PlanSide, ladder: Rung[], targets: PlanTarget[], restByHand: boolean): string[] {
  if (!targets.length) return [];
  const out: string[] = [];
  if (targets.length > MAX_TARGETS) out.push(`${targets.length} targets. ${MAX_TARGETS} is the most a plan takes.`);
  if (ladder.length && targets.some((t) => ladder.some((r) => (side === "long" ? t.price <= r.price : t.price >= r.price)))) out.push(`A target is on the wrong side of the entries for a ${side}.`);
  const sum = Math.round(targets.reduce((t, x) => t + x.share, 0) * 100) / 100;
  if (sum > 100) out.push(`The targets close ${sum}% of the position. They can’t go over 100%.`);
  else if (sum < 100 && !restByHand) out.push(`The targets close ${sum}% of the position. Bring them to 100%, or say you’ll close the rest by hand.`);
  return out;
}

/** The one price that makes what all the targets make together, for a check that takes a single target. */
export function blendedTarget(entry: number, targets: PlanTarget[] | null | undefined, target: number | null): number | null {
  if (!targets || targets.length === 0 || (targets.length === 1 && targets[0]!.share >= 100)) return target;
  return entry + targets.reduce((t, x) => t + (Math.min(100, x.share) / 100) * (x.price - entry), 0);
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
  p: { side: PlanSide; ladder: Rung[]; stop: number | null | undefined; target: number | null | undefined; targets?: PlanTarget[] | null },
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
    const target = blendedTarget(entry, p.targets, p.target ?? null);
    if (!hasStop || !ok(target)) return null;
    const risk = s * (entry - (p.stop as number));
    return risk > 0 ? (s * (target - entry)) / risk : null;
  };
  const share = (room: number | null | undefined) => (lossUsd == null || !ok(room) ? null : room <= 0 ? (lossUsd > 0 ? Infinity : 0) : (lossUsd / room) * 100);
  const aim = blendedTarget(avgEntry, p.targets, p.target ?? null);
  const gainUsd = ok(aim) ? s * (aim - avgEntry) * totalSize : null;
  return { totalSize, notional, avgEntry, lossUsd, lossPct, gainUsd, rrFull: rr(avgEntry), rrTop: rr(top.price), top, dayUsedPct: share(ctx.dayRoomUsd), ddUsedPct: share(ctx.ddRoomUsd) };
}
