// The confidence score and the risk rung of a new entry, ported from propr-desk (agent/src/confidence.ts, rung.ts).
// Five factors, one point each, all computed in code: level (a thesis level, or a level price touched twice on the 4h
// or daily), catalyst (a calendar event or a measured session edge within the horizon), htf (the 4h and daily close on
// the side's side of EMA20), narrative (an open narrative on the coin that expects this side), rr (3R to the first
// target). Under the minimum, the entry is refused.
//
// The rung (1..5) maps the score to how much of the account's own risk the entry may use: base from the score, +1 when
// the catalyst and the 3R both hold, + the win streak (max 2) at score 3+ with the catalyst or 3R. propr-desk's race
// steps (prize line, prize zone) and its index step are left out on purpose. The fraction per rung is the account
// policy's riskRungs (or DESK_RISK_RUNGS): it only ever shrinks risk, never raises it.
//
// Pure.
import type { CalEvent } from "../intel/events.ts";
import { sessionEdges } from "../intel/sessions.ts";
import type { Narrative } from "../watch/narratives.ts";
import type { Bar } from "../types.ts";
import { htfAgrees, levelTouches, SWING_BARS, type Level } from "./levels.ts";
import type { Side } from "./types.ts";
import { MEASURED_EDGE_RANGE } from "./windows.ts";

export const FACTORS = ["level", "catalyst", "htf", "narrative", "rr"] as const;
export type Factor = (typeof FACTORS)[number];
export const RR_FACTOR = 3;
export const MIN_TOUCHES = 2;
const HOUR = 3_600_000;

export interface FactorResult { ok: boolean; why: string }
export interface Confidence { score: number; factors: Record<Factor, FactorResult> }

export interface ScoreIn {
  coin: string; side: Side; now: number;
  entry: number; stop: number; target: number;
  /** The level the entry sits at, when it sits at one. */
  level: Level | null;
  tolerancePct: number; horizonH: number;
  closed4h: readonly Bar[]; closed1d: readonly Bar[];
  events: readonly CalEvent[]; narratives: readonly Narrative[];
}

/** The narrative that backs this side on this coin: open, names the coin, and its likelier outcome moves it our way. */
export function narrativeFor(coin: string, side: Side, list: readonly Narrative[]): Narrative | null {
  const want = side === "long" ? "up" : "down";
  return list.find((n) => n.status === "open" && n.assets.some((a) => a.symbol.toUpperCase() === coin && (n.odds >= 0.5 ? a.ifYes === want : a.ifYes !== want))) ?? null;
}

export function scoreEntry(i: ScoreIn): Confidence {
  const level = ((): FactorResult => {
    if (!i.level) return { ok: false, why: "the entry sits at no thesis level or swing" };
    if (i.level.source === "thesis") return { ok: true, why: `${i.level.px} is in a thesis Levels table` };
    if (i.level.source === "setup") return { ok: true, why: `${i.level.px} is the level the setup waits at` };
    const t4 = levelTouches(i.closed4h, SWING_BARS["4h"], i.level.px, i.tolerancePct), t1 = levelTouches(i.closed1d, SWING_BARS["1d"], i.level.px, i.tolerancePct);
    if (t4 >= MIN_TOUCHES) return { ok: true, why: `${i.level.px} touched ${t4}x in the last ${SWING_BARS["4h"]} 4h candles` };
    if (t1 >= MIN_TOUCHES) return { ok: true, why: `${i.level.px} touched ${t1}x in the last ${SWING_BARS["1d"]} daily candles` };
    return { ok: false, why: `${i.level.px} is a ${i.level.source} swing touched ${t4}x (4h) / ${t1}x (1d), under ${MIN_TOUCHES}` };
  })();
  const end = i.now + i.horizonH * HOUR;
  const ev = i.events.find((e) => e.t >= i.now && e.t <= end && e.impact !== "low");
  const edge = ev ? null : sessionEdges(i.now, end).find((e) => e.t > i.now && e.t <= end && MEASURED_EDGE_RANGE[e.id] != null);
  const catalyst: FactorResult = ev ? { ok: true, why: `event ${ev.name}` } : edge ? { ok: true, why: `session edge ${edge.id} (measured ${MEASURED_EDGE_RANGE[edge.id]}x range)` } : { ok: false, why: `no event or measured session edge in the next ${i.horizonH}h` };
  const htf = htfAgrees(i.side, i.closed4h, i.closed1d);
  const n = narrativeFor(i.coin, i.side, i.narratives);
  const narrative: FactorResult = n ? { ok: true, why: `narrative ${n.slug} at ${Math.round(n.odds * 100)}%` } : { ok: false, why: `no open narrative on ${i.coin} that expects a ${i.side}` };
  // Signed: a stop or a target on the wrong side of the entry is no R:R, not a large one.
  const dir = i.side === "long" ? 1 : -1;
  const risk = dir * (i.entry - i.stop);
  const rrv = risk > 0 ? Math.max(0, dir * (i.target - i.entry)) / risk : 0;
  const rr: FactorResult = { ok: rrv >= RR_FACTOR - 1e-9, why: `R:R ${rrv.toFixed(2)} to the first target (needs ${RR_FACTOR})` };
  const factors = { level, catalyst, htf, narrative, rr };
  return { score: FACTORS.filter((f) => factors[f].ok).length, factors };
}

export const scoreTag = (c: Confidence) => `confidence ${c.score}/5 (${FACTORS.filter((f) => c.factors[f].ok).join(", ") || "none"})`;

const BASE = (score: number) => (score <= 2 ? 1 : score === 3 ? 2 : score === 4 ? 3 : 4);

/** The rung 1..5. `outcomes` are closed trades' pnl, newest first; a close within 0.1% of equity is neither win nor loss. */
export function pickRung(c: Confidence, outcomes: readonly number[], equity: number): { rung: number; steps: string[] } {
  const real = outcomes.filter((p) => Math.abs(p) >= 0.001 * equity);
  let rung = BASE(c.score);
  const steps = [`base ${c.score}/5 -> R${rung}`];
  if (c.factors.catalyst.ok && c.factors.rr.ok) { rung++; steps.push("+1 catalyst and 3R"); }
  const firstLoss = real.findIndex((p) => !(p > 0)), streak = firstLoss === -1 ? real.length : firstLoss;
  if (streak > 0 && c.score >= 3 && (c.factors.catalyst.ok || c.factors.rr.ok)) { const n = Math.min(2, streak); rung += n; steps.push(`+${n} win streak ${streak}`); }
  const clamped = Math.min(5, Math.max(1, rung));
  if (clamped !== rung) steps.push(`clamped to R${clamped}`);
  return { rung: clamped, steps };
}

/** The share of the account's own risk per rung, R1..R5. Rung 3 and up use the full risk. */
export const DEFAULT_RISK_RUNGS = [0.5, 0.75, 1, 1, 1] as const;

/** Parse "0.5,0.75,1,1,1": five fractions in (0, 1], not decreasing. Null when it does not parse. */
export function parseRungs(raw: string | undefined | null): number[] | null {
  if (!raw?.trim()) return null;
  const v = raw.split(/[,\s]+/).filter(Boolean).map(Number);
  if (v.length !== 5 || v.some((x) => !(x > 0 && x <= 1)) || v.some((x, k) => k > 0 && x < v[k - 1]!)) return null;
  return v;
}

export function rungScale(rung: number, rungs: readonly number[] = DEFAULT_RISK_RUNGS): number {
  return rungs[Math.min(5, Math.max(1, rung)) - 1] ?? 1;
}
