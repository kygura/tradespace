// The watch's part of a plan (docs/plans.md), once a tick: is it over, and do the conditions of its next step hold. It marks;
// the order loop does it (src/goals/carry.ts). No data is never a yes. The watch's image installs no packages, so nothing here
// may import one.
import type { Kv } from "../journal/store.ts";
import type { Tape } from "../thesis/checks.ts";
import { ThesisStore } from "../thesis/store.ts";
import { appendItems, deskItem } from "../watch/queue.ts";
import type { GoalDoc } from "./contract.ts";
import { isOver, nextStep } from "./plan.ts";
import { evaluateGoalCheck } from "./recheck.ts";
import { GoalStore, NO_CHANGE } from "./store.ts";
import { thesisCheckText } from "./text.ts";

const DAY = 86_400_000;
const GATE_MAX_AGE = 2 * DAY;

/** Writes a line in the plan's own log, as the desk. */
export function logged(d: GoalDoc, at: string, reason: string, changes: string[] = []): void {
  const rev = ++d.goal.headRev;
  d.goal.updatedAt = at;
  d.revisions = [{ rev, at, author: "system" as const, reason, changes }, ...d.revisions].slice(0, 300);
}
/** What happened, for the reviews: the plan's log is what the owner reads. */
export const planEvent = (kv: Kv, d: GoalDoc, at: string, text: string, severity: "low" | "medium" = "low") =>
  appendItems(kv, [deskItem({ id: `plan-${d.goal.id}-${d.goal.headRev}`, kind: "goal_review", severity, coin: d.plan!.coin, at, text: `Plan "${d.goal.title}" (${d.goal.id}), on paper: ${text}`, detail: { goalId: d.goal.id, plan: d.plan!.state, due: [] } })], at);

/** A plan at this tick: `end` when it is over, `met` when its next step's conditions hold. Pure. */
export function lookAtPlan(d: GoalDoc, tape: Tape, thesis: "open" | "over" | "unknown" | null): { end: string } | { met: string } | null {
  const p = d.plan!;
  if (p.state !== "running" && p.state !== "paused") return null;
  // The macro gate is read once a day by its own job, so its last answer stands for a while.
  const read = (c: GoalDoc["nodes"][number]["checks"][number]) => evaluateGoalCheck(c.check, { tape }, p) ?? (c.checkedAt && tape.now - Date.parse(c.checkedAt) < GATE_MAX_AGE ? c : { state: "unknown" as const, value: null });
  const ends = d.nodes.find((n) => n.id === p.thesisNode)!.checks.map((c) => ({ c, r: read(c) }));
  const hit = ends.find((x) => x.r.state === "true");
  if (hit) return { end: `${thesisCheckText(hit.c.check)}${hit.r.value != null ? ` (${hit.r.value})` : ""}.` };
  if (thesis === "over") return { end: "The thesis it leans on is no longer open." };
  if (isOver(p, tape.now)) return { end: `Its last day, ${p.until}, has passed.` };
  if (p.state === "paused") return null;
  const n = nextStep(d);
  if (!n || n.status !== "active" || n.step.metAt || n.step.actingAt) return null;
  if (n.step.wait_days && tape.now - Date.parse(p.lastStepAt ?? p.startedAt) < n.step.wait_days * DAY) return null;
  if (n.step.do.act === "open" && (thesis === "unknown" || ends.some((x) => x.r.state !== "false"))) return null;
  return n.checks.every((c) => read(c).state === "true") ? { met: n.id } : null;
}

export async function lookAtPlans(kv: Kv, tape: Tape): Promise<{ looked: number; met: number; ended: number }> {
  const store = new GoalStore(kv);
  const out = { looked: 0, met: 0, ended: 0 };
  const at = new Date(tape.now).toISOString();
  for (const row of await store.index()) {
    if (row.plan !== "running" && row.plan !== "paused") continue;
    out.looked++;
    const doc = await store.read(row.id);
    if (!doc?.plan) continue;
    let thesis: Parameters<typeof lookAtPlan>[2] = null;
    if (doc.plan.thesisId) {
      const [kind, key] = doc.nodes.find((n) => n.id === doc.plan!.thesisNode)!.thesisRef!.split(":") as ["asset" | "theme", string];
      const t = await new ThesisStore(kv).read({ kind, key }).then((s) => s?.theses.find((x) => x.thesis.id === doc.plan!.thesisId)?.thesis.status ?? "unknown").catch(() => "unknown" as const);
      thesis = t === "open" || t === "unknown" ? t : "over";
    }
    if (!lookAtPlan(doc, tape, thesis)) continue;
    const did = await store.mutate(row.id, (d) => {
      const r = d?.plan ? lookAtPlan(d, tape, thesis) : null;
      if (!r) return NO_CHANGE;
      if ("end" in r) {
        d!.plan!.state = "ending";
        d!.plan!.why = r.end;
        logged(d!, at, `The plan ends. ${r.end}`);
        return { doc: d!, value: "ended" as const };
      }
      d!.nodes.find((n) => n.id === r.met)!.step!.metAt = at;
      return { doc: d!, value: "met" as const };
    });
    if (did !== NO_CHANGE) out[did]++;
  }
  return out;
}
