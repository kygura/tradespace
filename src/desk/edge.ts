// What a setup pays: its R:R after fees, per firm. Code measures it from the levels alone. No probability enters: a model's
// guess at its own odds is not data, so nothing here reads one and nothing is ranked, held or sized by one. A low R:R only
// shrinks size (src/desk/risk.ts rrSizeScale); only a setup's own min_rr, set by its publisher as data, acts as a bar.
//
// The round trip costs `fee` of the notional on each side (FEE in src/journal/firms.ts), so risk grows by
// fee × (entry + stop) and reward shrinks by fee × (entry + TP1), per unit. Two fills are shown: the whole ladder
// (equal-weight average entry) and the nearest rung alone, the fill that happens when price only tags the first level
// and turns. A setup with no take-profit has no R:R: its size comes from the stop alone.
//
// Pure.
import { FEE } from "../journal/firms.ts";
import type { Side } from "./types.ts";

export type Firm = keyof typeof FEE;
export const FIRMS = Object.keys(FEE) as Firm[];

export interface EdgeIn { side: Side; entries: readonly number[]; stop: number; targets: readonly number[] }
export interface FirmEdge {
  /** R:R to TP1 after fees with every rung filled. */
  rr: number | null;
  /** R:R to TP1 after fees when only the nearest rung fills. */
  rrFirstRung: number | null;
}
export interface Edge { firms: Record<Firm, FirmEdge>; warnings: string[] }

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

/** A market entry has no price to measure until it fills: its R:R is null. */
export function edgeOf(s: EdgeIn, o: { mid?: number | null } = {}): Edge {
  const tp = s.targets[0];
  const entries = s.entries.length ? s.entries : o.mid != null && o.mid > 0 ? [o.mid] : [];
  const avg = entries.length ? entries.reduce((a, b) => a + b, 0) / entries.length : null;
  const firms = {} as Record<Firm, FirmEdge>;
  for (const k of FIRMS) {
    const full = avg != null && tp != null ? rrAfterFees(s.side, avg, s.stop, tp, FEE[k]) : null;
    const first = entries.length && tp != null ? rrAfterFees(s.side, nearestRung(s.side, entries), s.stop, tp, FEE[k]) : null;
    firms[k] = { rr: full == null ? null : r2(full), rrFirstRung: first == null ? null : r2(first) };
  }
  const warnings: string[] = [];
  if (tp == null) warnings.push("no take-profit: the owner decides when to sell, the size comes from the stop alone");
  const rrs = FIRMS.map((k) => firms[k].rr).filter((x): x is number => x != null);
  if (rrs.length && Math.min(...rrs) <= 0) warnings.push("TP1 does not cover the fees");
  return { firms, warnings };
}
