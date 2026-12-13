// What a setup pays and how likely it is to pay it, for him to weigh. R:R is one input next to the probability: nothing
// here blocks a setup. He takes a high-probability 1.8 to 1 and passes on a long-shot 3 to 1, so the ranking key is the
// expected R, p × R:R − (1 − p), with the routine's p_target (the probability TP1 is touched before the stop within 72h)
// as p. A setup at or under zero expected R carries a warning; no code R:R bar acts (a low R:R only shrinks size,
// src/desk/risk.ts rrSizeScale), only a setup's own min_rr, set by its publisher as data.
//
// R:R is after fees, per firm: the round trip costs `fee` of the notional on each side (FEE in src/journal/firms.ts),
// so risk grows by fee × (entry + stop) and reward shrinks by fee × (entry + TP1), per unit. Two fills are shown: the
// whole ladder (equal-weight average entry) and the nearest rung alone, the fill that happens when price only tags
// the first level and turns.
//
// Pure.
import { FEE } from "../journal/firms.ts";
import type { Side } from "./types.ts";

export type Firm = keyof typeof FEE;
export const FIRMS = Object.keys(FEE) as Firm[];

export interface EdgeIn { side: Side; entries: readonly number[]; stop: number; targets: readonly number[]; pTarget?: number | null }
export interface FirmEdge {
  /** R:R to TP1 after fees with every rung filled. */
  rr: number | null;
  /** R:R to TP1 after fees when only the nearest rung fills. */
  rrFirstRung: number | null;
  /** p × rr − (1 − p), with rr the full-fill R:R; null without a p. */
  expectedR: number | null;
}
export interface Edge { p: number | null; firms: Record<Firm, FirmEdge>; /** The lowest expected R across firms (the ranking key); null without a p. */ expectedR: number | null; warnings: string[] }

const r2 = (x: number) => Math.round(x * 100) / 100;

/** R:R to `tp` after a round trip of `feePct` per side, from `entry` to `stop`. Null when the levels make no trade. */
export function rrAfterFees(side: Side, entry: number, stop: number, tp: number, feePct: number): number | null {
  const f = feePct / 100;
  const risk = Math.abs(entry - stop) + f * (entry + stop);
  const reward = (side === "long" ? tp - entry : entry - tp) - f * (entry + tp);
  if (!(risk > 0) || !Number.isFinite(reward)) return null;
  return reward / risk;
}

/** The rung price fills first: the highest for a long's limits, the lowest for a short's. */
export const nearestRung = (side: Side, entries: readonly number[]) => (side === "long" ? Math.max(...entries) : Math.min(...entries));

export const expectedR = (p: number, rr: number) => p * rr - (1 - p);

/** A market entry has no price to measure until it fills: its R:R is null. */
export function edgeOf(s: EdgeIn, o: { mid?: number | null } = {}): Edge {
  const p = s.pTarget != null && s.pTarget > 0 && s.pTarget < 1 ? s.pTarget : null;
  const tp = s.targets[0];
  const entries = s.entries.length ? s.entries : o.mid != null && o.mid > 0 ? [o.mid] : [];
  const avg = entries.length ? entries.reduce((a, b) => a + b, 0) / entries.length : null;
  const firms = {} as Record<Firm, FirmEdge>;
  for (const k of FIRMS) {
    const full = avg != null && tp != null ? rrAfterFees(s.side, avg, s.stop, tp, FEE[k]) : null;
    const first = entries.length && tp != null ? rrAfterFees(s.side, nearestRung(s.side, entries), s.stop, tp, FEE[k]) : null;
    firms[k] = { rr: full == null ? null : r2(full), rrFirstRung: first == null ? null : r2(first), expectedR: p == null || full == null ? null : r2(expectedR(p, full)) };
  }
  const evs = FIRMS.map((k) => firms[k].expectedR).filter((x): x is number => x != null);
  const ev = evs.length ? Math.min(...evs) : null;
  const warnings: string[] = [];
  if (p == null) warnings.push("no p_target yet: expected R waits for the routine's read");
  if (ev != null && ev <= 0) warnings.push(`expected R ${ev} at p ${p}: the odds don't pay for the R:R`);
  const rrs = FIRMS.map((k) => firms[k].rr).filter((x): x is number => x != null);
  if (rrs.length && Math.min(...rrs) <= 0) warnings.push("TP1 does not cover the fees");
  return { p, firms, expectedR: ev, warnings };
}

/** Newest-first list to best-first: by expected R, setups without one after those with one, newest first within ties. */
export function byExpectedR<T extends { edge: Edge }>(items: readonly T[]): T[] {
  return items
    .map((x, i) => ({ x, i }))
    .sort((a, b) => {
      const ea = a.x.edge.expectedR, eb = b.x.edge.expectedR;
      if (ea == null && eb == null) return a.i - b.i;
      if (ea == null) return 1;
      if (eb == null) return -1;
      return eb - ea || a.i - b.i;
    })
    .map(({ x }) => x);
}
