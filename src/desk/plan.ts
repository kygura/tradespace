// The board: every plan the model writes is a setup in the inbox with its own page, and one checker agent tries to kill
// each new or changed one before it can go anywhere (prompts/routine/checker.md, docs/desk.md "The board"). This file is
// the rules, pure: what counts as the same plan, what holds one back, what a checker's answer must carry, and how its
// calls are scored against what happened. src/desk/plan-store.ts files plans, builds the checker's packet and stores its
// answer.
//
//   no answer yet     the plan waits: it cannot be armed by an agent, and one that is armed does not go on
//   drop              it waits for the owner, who arms it anyway or drops it
//   keep              it goes on through every check there was before; a keep adds nothing and skips nothing
//
// It only ever holds a plan back. Sizing, limits, orders and the trade record are untouched, and no order path reads
// anything here but planGate.
import { barOpen } from "../charts/settings.ts";
import { round } from "../stats.ts";
import { TF_HOURS, type Timeframe } from "../timeframe.ts";
import type { Bar } from "../types.ts";
import type { Case } from "./cases.ts";
import type { ManualSetup } from "./inbox.ts";

const H = 3_600_000;

/** Two plans whose prices sit within this share of the risk (entry to stop) of each other are the same plan: a chart
 * read again words the same level a tick away. */
export const SAME_R = 0.2;
/** A reading older than this is unknown to the checker. */
export const FRESH_MIN = 30;
/** Finished plans before the checker's calls are compared with what happened. */
export const SCORE_AFTER = 20;

/** The trigger a plan waits for: a bar of `tf` closing over or under a level. `closedAt`: when one first did, set by code; the plan's own time
 * when it was written after the close. */
export interface Waits { op: "above" | "below"; level: number; tf: Timeframe; closedAt: string | null }
export interface PlanInfo {
  /** reader: a chart's read; run: the main run's own; conjecture: the model's own trade. */
  from: "reader" | "run" | "conjecture";
  /** owner: the target is only the first level on the way, or missing; the exit is his. */
  exit: "target" | "owner";
  /** What has to happen first, or why it holds now, in the writer's words. */
  condition: string | null;
  waits: Waits | null;
  /** When it stopped standing before it could fill: withdrawn, replaced or cancelled. What price did later is not its result. */
  over?: { at: string; why: string } | null;
}
export interface CheckDue { at: string; why: "new" | "changed"; /** The run was woken for it, once. */ wokeAt?: string | null }
export const CALLS = ["keep", "drop"] as const;
export type Call = (typeof CALLS)[number];
/** What the checker found. The answer stands for the levels it was written on: a changed plan is checked again. */
export interface PlanCheck {
  at: string;
  by: string;
  call: Call;
  /** The strongest thing against the plan, on a keep too. */
  objection: string;
  why: string;
  /** What past times the same trigger fired showed. */
  past: string;
  found: string[];
  /** Read nowhere, or only older than FRESH_MIN. */
  unknown: string[];
  sources: string[];
  /** The time of the oldest live reading it rests on. */
  dataAt: string;
  /** The levels it was given for. Small edits are measured from here, so a few of them cannot add up unseen. */
  on: Levels;
  /** The owner armed it anyway. */
  owner?: { at: string } | null;
}

/** The close it names had come before it was written: its limit may rest from the start. */
export const cameFirst = (s: Pick<ManualSetup, "createdAt"> & { plan?: PlanInfo | null }): boolean => !!s.plan?.waits?.closedAt && s.plan.waits.closedAt <= s.createdAt;

export type Levels = Pick<ManualSetup, "coin" | "side" | "entries" | "stop" | "targets" | "timeframe" | "trigger"> & { plan?: PlanInfo | null };
export const levelsOf = (s: Levels): Levels => ({ coin: s.coin, side: s.side, entries: s.entries, stop: s.stop, targets: s.targets, timeframe: s.timeframe ?? null, trigger: s.trigger ?? null, plan: s.plan ?? null });

/** The plan's levels as one short word: an answer names it, so one written for older levels is refused. */
export function planKey(s: Levels): string {
  const w = s.plan?.waits;
  const text = JSON.stringify([s.coin, s.side, s.timeframe ?? null, s.entries, s.stop, s.targets, s.trigger ? [s.trigger.op, s.trigger.level] : null, w ? [w.op, w.level, w.tf] : null]);
  let h = 0xcbf29ce484222325n;
  for (const c of text) h = ((h ^ BigInt(c.codePointAt(0)!)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return h.toString(36);
}

/** The same plan: same coin, side, chart and trigger, and every price within SAME_R of the risk. The first level of a
 * plan whose exit is the owner's may come and go. */
export function samePlan(a: Levels, b: Levels): boolean {
  if (a.coin !== b.coin || a.side !== b.side || (a.timeframe ?? null) !== (b.timeframe ?? null) || a.entries.length !== b.entries.length) return false;
  const from = a.entries[0] ?? a.trigger?.level ?? b.stop;
  const near = (x: number, y: number) => Math.abs(x - y) <= SAME_R * Math.abs(from - a.stop) + 1e-12;
  const level = (x: { op: string; level: number } | null | undefined, y: { op: string; level: number } | null | undefined) => (x && y ? x.op === y.op && near(x.level, y.level) : !x && !y);
  const free = a.plan?.exit === "owner" && b.plan?.exit === "owner" && (!a.targets.length || !b.targets.length);
  return a.entries.every((e, i) => near(e, b.entries[i]!)) && near(a.stop, b.stop) && (free || (a.targets.length === b.targets.length && a.targets.every((t, i) => near(t, b.targets[i]!))))
    && level(a.trigger, b.trigger) && level(a.plan?.waits, b.plan?.waits) && (a.plan?.waits?.tf ?? null) === (b.plan?.waits?.tf ?? null);
}

/** What holds a plan back, or null. The owner's own setups, and plans from before the board, carry no check and pass. */
export function planGate(s: Pick<ManualSetup, "checkDue" | "check">): { waits: "checker" | "owner"; why: string } | null {
  if (s.checkDue) return { waits: "checker", why: "no answer from the checker yet" };
  if (s.check?.call === "drop" && !s.check.owner) return { waits: "owner", why: `the checker says drop: ${s.check.objection}` };
  return null;
}

/** When bars of `tf` closed, from 1h bars (15m bars for a 15m chart, else its closes are read on the hour). */
export function closesOf(tf: Timeframe, bars: readonly Bar[], now: number): Array<{ at: number; c: number }> {
  const step = bars.length > 1 ? Math.min(H, bars[1]!.t - bars[0]!.t) : H;
  return bars.flatMap((b) => {
    const at = b.t + step;
    return at <= now && (TF_HOURS[tf] * H <= step || barOpen(tf, at) === at) ? [{ at, c: b.c }] : [];
  });
}
export const beyond = (w: Pick<Waits, "op" | "level">, px: number): boolean => (w.op === "above" ? px > w.level : px < w.level);
/** The first bar that closed beyond the level after `from`, or null. */
export const firstClose = (w: Pick<Waits, "op" | "level" | "tf">, bars: readonly Bar[], from: number, now: number): number | null => closesOf(w.tf, bars, now).find((x) => x.at > from && beyond(w, x.c))?.at ?? null;

// ------------------------------------------------------------------------------------------------------- the score

export interface CallScore { plans: number; made_money: number; lost: number; not_filled: number; avg_r: number | null; total_r: number }
export interface CheckerScore {
  /** Checked plans that filled as written and ended. */
  finished: number;
  of: number;
  ready: boolean;
  keep: CallScore;
  drop: CallScore;
  line: string;
}
const signed = (x: number) => `${x < 0 ? "-" : "+"}${Math.abs(x).toFixed(2)}R`;

/** The checker's calls against what happened. Every plan is graded the same way, as written on 1h candles after fees,
 * whether anyone traded it or not: a dropped plan has no other result. Counts, not odds. Pure. */
export function checkerScore(cases: ReadonlyArray<Pick<Case, "check" | "written">>): CheckerScore {
  const of = (call: Call): CallScore => {
    const mine = cases.filter((c) => c.check?.call === call && c.written?.final);
    const rs = mine.flatMap((c) => (c.written!.netR == null ? [] : [c.written!.netR]));
    const total = rs.reduce((a, b) => a + b, 0);
    return { plans: rs.length, made_money: rs.filter((r) => r > 0).length, lost: rs.filter((r) => r <= 0).length, not_filled: mine.filter((c) => c.written!.ungraded === "not_filled").length, avg_r: rs.length ? round(total / rs.length, 2) : null, total_r: round(total, 2) };
  };
  const keep = of("keep"), drop = of("drop"), finished = keep.plans + drop.plans;
  const say = (s: CallScore, word: string) => (s.plans ? `${word} ${s.plans}: ${s.made_money} made money, ${s.lost} lost, ${signed(s.avg_r!)} each on average` : `${word} none that finished`);
  return { finished, of: SCORE_AFTER, ready: finished >= SCORE_AFTER, keep, drop, line: finished >= SCORE_AFTER ? `${finished} plans finished. ${say(keep, "Kept")}. ${say(drop, "Dropped")}.` : `${finished} of ${SCORE_AFTER} plans finished.` };
}
