// The goals' live side. Two passes write check states, both code only, no LLM:
//   - the tape pass, in the Fly watch tick (src/watch-cli.ts) every 15 minutes: every tape check on an active node
//     (the thesis ledger's kinds, evaluated by src/thesis/checks.ts);
//   - the daily goals job (GET /api/cron/goals, vercel.json "schedules"): every gate check against the macro gate
//     (src/macro.ts), then the review queue.
// A check that goes from true to false or back queues one `goal_check` desk event per goal. A goal that still
// holds an order or a price check from before 27 Dec 2026 has it retired first (src/goals/retire.ts). Nodes whose review cycle came round queue one low `goal_review` event per
// goal and day; the radar routine reviews them (prompts/routine.md) and stamps them with a `review` op. The desk queue
// (src/watch/queue.ts) is the one channel to the owner: these ride the same wake as every other desk event.
import type { Kv } from "../journal/store.ts";
import type { MacroGate } from "../macro.ts";
import { cmp, evaluateCheck, type Tape } from "../thesis/checks.ts";
import type { ThesisCheck } from "../thesis/contract.ts";
import { appendItems, deskItem } from "../watch/queue.ts";
import type { CheckState, GoalCheck, GoalDoc, GoalNode, NodeCheck } from "./contract.ts";
import { retireOrders } from "./retire.ts";
import { evaluateLive, isLiveCheck, type PlanHead } from "./plan.ts";
import { dueNodes } from "./service.ts";
import { GoalStore, NO_CHANGE } from "./store.ts";
import { thesisCheckText } from "./text.ts";

/** What a pass can read. A check whose source is absent is left as it was. */
export type Sources = { tape?: Tape; gate?: MacroGate | null };
type Eval = { state: CheckState; value: number | string | null; source: string | null };

const isGate = (c: GoalCheck) => c.kind === "gate_open" || c.kind === "gate_condition" || c.kind === "gate_phase";

/** One check against the sources: null when this pass has no source for it. Pure. */
export function evaluateGoalCheck(c: GoalCheck, s: Sources, plan?: PlanHead | null): Eval | null {
  if (isGate(c)) {
    const g = s.gate;
    if (g === undefined) return null;
    if (!g) return { state: "unknown", value: null, source: "macro gate unavailable" };
    const src = `macro gate ${g.date}`;
    if (c.kind === "gate_open") return { state: cmp(g.open, c.op, c.count) ? "true" : "false", value: `${g.open}/7`, source: src };
    if (c.kind === "gate_phase") return { state: g.phase === c.phase ? "true" : "false", value: `phase ${g.phase}`, source: src };
    if (c.kind === "gate_condition") {
      const x = [...g.conditions, ...g.confirmations].find((k) => k.key === c.key);
      if (!x || x.state === "n/a") return { state: "unknown", value: x ? "n/a" : "no such condition", source: src };
      return { state: (x.state === "open") === (c.state === "open") ? "true" : "false", value: x.state, source: src };
    }
  }
  if (!s.tape) return null;
  if (isLiveCheck(c)) return evaluateLive(c, s.tape, plan);
  const r = evaluateCheck(c as ThesisCheck, s.tape);
  return { state: r.status === "supported" ? "true" : r.status === "contradicted" ? "false" : "unknown", value: r.evidence?.value ?? null, source: r.evidence?.source.label ?? null };
}

export type Flip = { node: GoalNode; check: NodeCheck; from: CheckState; to: CheckState };

/** A value kept fresh on the page at most this often when nothing flipped (each write is a store command). */
export const REFRESH_MS = 60 * 60_000;

/** New check states for a goal: the changed document (null when nothing worth writing changed) and the flips. Pure. */
export function recheckDoc(doc: GoalDoc, s: Sources, now: number): { doc: GoalDoc | null; flips: Flip[] } {
  if (doc.goal.status !== "active") return { doc: null, flips: [] };
  // Nothing in a plan that is over is read any more.
  if (doc.plan?.state === "ended") return { doc: null, flips: [] };
  const d = structuredClone(doc);
  const at = new Date(now).toISOString();
  const flips: Flip[] = [];
  let write = false;
  for (const n of d.nodes) {
    if (n.status !== "active" && n.status !== "blocked") continue;
    for (const c of n.checks) {
      const e = evaluateGoalCheck(c.check, s, d.plan);
      if (!e) continue;
      const from = c.state;
      const stale = !c.checkedAt || now - Date.parse(c.checkedAt) >= REFRESH_MS;
      if (from === e.state && !stale) continue;
      if (from !== e.state) write = true;
      if (stale) write = true;
      // Unknown in either direction is a source that failed or came back: noted, never a flip.
      if (from !== e.state && from !== "unknown" && e.state !== "unknown") {
        c.changedAt = at;
        // What a plan waits for is acted on by the desk itself (src/goals/steps.ts): it wakes nobody.
        if (!d.plan) flips.push({ node: n, check: c, from, to: e.state });
      }
      Object.assign(c, { state: e.state, value: e.value, source: e.source, checkedAt: at });
    }
  }
  return { doc: write ? d : null, flips };
}

export function flipText(goal: GoalDoc["goal"], flips: Flip[]): string {
  const parts = flips.map((f) => `${f.node.kind} ${f.node.id} "${f.node.title}": "${f.check.text}" now ${f.to}${f.check.value != null ? ` (${f.check.value})` : ""} [${thesisCheckText(f.check.check)}]`);
  return `Goal "${goal.title}" (${goal.id}): ${parts.join("; ")}.`;
}

export type GoalsPassResult = { goals: number; written: number; flips: number; alerts: number; reviews: number; errors: string[] };

/** One pass over every active goal: write new check states, queue a flip event per goal and, with `reviews`, the
 * review events. A goal that fails never stops the others. */
export async function goalsPass(o: { kv: Kv; now: number; sources: Sources; reviews?: boolean }): Promise<GoalsPassResult> {
  const store = new GoalStore(o.kv);
  const at = new Date(o.now).toISOString();
  const res: GoalsPassResult = { goals: 0, written: 0, flips: 0, alerts: 0, reviews: 0, errors: [] };
  for (const row of await store.index()) {
    if (row.status !== "active") continue;
    res.goals++;
    try {
      let flips: Flip[] = [];
      let goal: GoalDoc["goal"] | null = null;
      const wrote = await store.mutate(row.id, (doc) => {
        if (!doc) return NO_CHANGE;
        const retired = retireOrders(doc, at);
        const r = recheckDoc(retired ?? doc, o.sources, o.now);
        flips = r.flips;
        goal = doc.goal;
        const next = r.doc ?? retired;
        return next ? { doc: next, value: true } : NO_CHANGE;
      });
      if (wrote !== NO_CHANGE) res.written++;
      if (flips.length && goal) {
        res.flips += flips.length;
        const key = flips.map((f) => `${f.node.id}.${f.check.id}=${f.to}`).join(",");
        const n = await appendItems(
          o.kv,
          [
            deskItem({
              id: `goal-${row.id}-${at.slice(0, 13)}-${key}`.slice(0, 200),
              kind: "goal_check",
              severity: "medium",
              coin: "",
              at,
              text: flipText(goal, flips),
              detail: { goalId: row.id, flips: flips.map((f) => ({ node: f.node.id, kind: f.node.kind, title: f.node.title, check: f.check.id, text: f.check.text, from: f.from, to: f.to, value: f.check.value, source: f.check.source })) },
            }),
          ],
          at,
        );
        res.alerts += n;
      }
      if (o.reviews) {
        const doc = await store.read(row.id);
        const due = doc ? dueNodes(doc, o.now) : [];
        if (doc && due.length) {
          res.reviews += await appendItems(
            o.kv,
            [
              deskItem({
                id: `goal-review-${row.id}-${at.slice(0, 10)}`,
                kind: "goal_review",
                severity: "low",
                coin: "",
                at,
                text: `Goal "${doc.goal.title}" (${row.id}): ${due.length} node(s) due for review: ${due.map((n) => `${n.id} ${n.kind} "${n.title}" (${n.cadence})`).join("; ")}.`,
                detail: { goalId: row.id, due: due.map((n) => ({ node: n.id, kind: n.kind, horizon: n.horizon, title: n.title, cadence: n.cadence, lastReviewedAt: n.lastReviewedAt })) },
              }),
            ],
            at,
          );
        }
      }
    } catch (e) {
      res.errors.push(`${row.id}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return res;
}

export const passLine = (r: GoalsPassResult) =>
  `${r.goals} goal(s), ${r.written} written, ${r.flips} flip(s), ${r.alerts} alert(s)${r.reviews ? `, ${r.reviews} review(s) queued` : ""}${r.errors.length ? `, ${r.errors.length} error(s)` : ""}`;

/** The watch tick runs the tape pass at most this often. */
export const GOALS_TAPE_EVERY_MS = 15 * 60_000;
