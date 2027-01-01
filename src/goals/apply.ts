// Applies a revision's ops to a goal, in order, all or nothing: the first op that cannot apply (a node that is not
// there, a parent that would make a loop, a full list) throws a GoalInputError naming it and nothing is kept. Pure.
// New nodes may be named by a `ref` and used as a parent or target by later ops in the same revision.
import { thesisCheckText } from "./text.ts";
import { fits, inOrder, isOver, nextStep, plainText, PLAN_LIMITS, riskOf, stepsOf, stepWords, untilOf, type Step } from "./plan.ts";
import { GOAL_LIMITS, GoalInputError, type GoalAuthor, type GoalCheck, type GoalDoc, type GoalNode, type GoalRevisionInput, type NodeCheck } from "./contract.ts";

const nextId = (prefix: string, ids: string[]) => {
  let max = 0;
  for (const id of ids) {
    const m = new RegExp(`^${prefix}(\\d+)$`).exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}${max + 1}`;
};

const freshCheck = (id: string, text: string, check: GoalCheck): NodeCheck => ({ id, text, check, state: "unknown", value: null, source: null, checkedAt: null, changedAt: null });

export function emptyGoal(id: string, title: string, statement: string, at: string): GoalDoc {
  return { goal: { id, title, statement, status: "active", createdAt: at, updatedAt: at, headRev: 0 }, nodes: [], revisions: [] };
}

/** Descendants of a node (not the node itself). */
export function descendants(nodes: GoalNode[], id: string): string[] {
  const out: string[] = [];
  const walk = (p: string) => {
    for (const n of nodes) if (n.parent === p) (out.push(n.id), walk(n.id));
  };
  walk(id);
  return out;
}

/** What a plan's revision may do. `alone`: Claude without the owner asking, in a review (docs/plans.md). */
/** `key`: the agent key that asks. */
export type Asked = { alone?: boolean; key?: string };

/** A plan after a revision: nothing done is rewritten, and what only the owner may change was asked for by them. */
function checkPlan(before: GoalDoc, d: GoalDoc, input: GoalRevisionInput, author: GoalAuthor, alone: boolean): void {
  const p = d.plan!, was = before.plan!;
  const no = (what: string) => {
    throw new GoalInputError(`${what}: that is the owner's to decide. Put it on the plan as options (set_options) for them to choose.`);
  };
  if (stepsOf(d).length > PLAN_LIMITS.steps) throw new GoalInputError(`a plan has at most ${PLAN_LIMITS.steps} steps`);
  const ends = d.nodes.find((n) => n.id === p.thesisNode);
  if (!ends || ends.status !== "active") throw new GoalInputError(`${p.thesisNode} is the plan's thesis, with what ends it: it stays, and active. End the plan instead.`);
  if (p.state === "running" || p.state === "paused") inOrder(d, !!p.positionId);
  if (ends.thesisRef !== (before.nodes.find((n) => n.id === p.thesisNode) ?? ends).thesisRef) throw new GoalInputError("the thesis a plan leans on stays: write a new plan for another one");
  if (d.goal.status !== before.goal.status && p.state !== "ended") throw new GoalInputError("this goal is a plan: end the plan (update_plan) instead");
  for (const n of stepsOf(d)) if (n.kind !== "action" || (!n.step.ran && n.status === "met")) throw new GoalInputError(`${n.id} is a step of the plan: it can be changed or dropped, and only the desk marks it done`);
  if (!ends.checks.length) throw new GoalInputError("a plan keeps at least one check that would end it");
  for (const [i, op] of input.ops.entries()) for (const k of ["title", "body", "text", "note"] as const) if (author === "agent" && typeof (op as Record<string, unknown>)[k] === "string") plainText((op as Record<string, string>)[k]!, `ops[${i}].${k}`);
  if (author === "agent") for (const [i, op] of input.ops.entries()) {
    if ("checks" in op) op.checks.forEach((c, j) => plainText(c.text, `ops[${i}].checks[${j}].text`));
    if ("options" in op) op.options.forEach((t, j) => plainText(t, `ops[${i}].options[${j}]`));
  }
  if (alone) {
    if (d.goal.statement !== before.goal.statement || d.goal.title !== before.goal.title || d.goal.status !== before.goal.status) no("the owner's words and the goal's own state");
    if (riskOf(d) > was.riskPct + 1e-9) no(`${riskOf(d)}% of risk in all, over the ${was.riskPct}% of the plan as asked`);
    const kept = new Set(ends.checks.map((c) => c.id));
    if (before.nodes.find((n) => n.id === was.thesisNode)!.checks.some((c) => !kept.has(c.id))) no("removing what would end the plan");
    if (p.until > was.until) no("a later last day");
    if (p.on_end !== was.on_end) no("what happens to the trade at the end");
    if (p.state === "running" && was.state === "paused") no("going on with a paused plan");
    if (input.ops.some((o) => o.op === "choose_option")) no("choosing an option");
  } else p.riskPct = riskOf(d);
}

export function applyRevision(doc: GoalDoc, input: GoalRevisionInput, author: GoalAuthor, at: string, asked: Asked = {}): { doc: GoalDoc; changes: string[] } {
  const d: GoalDoc = structuredClone(doc);
  const refs = new Map<string, string>();
  const changes: string[] = [];
  const resolve = (ref: string, field: string): GoalNode => {
    const id = refs.get(ref) ?? ref;
    const n = d.nodes.find((x) => x.id === id);
    if (!n) throw new GoalInputError(`${field}: no node ${ref} in this goal`);
    return n;
  };
  /** A step that is being done, or was, is a fact: no revision changes it. One that waits starts its wait again. */
  const touch = (n: GoalNode, f: string) => {
    if (!n.step) return;
    if (n.step.actingAt && !n.step.ran) throw new GoalInputError(`${f}: ${n.id} is being done right now: try again in a minute`);
    if (n.step.ran) throw new GoalInputError(`${f}: ${n.id} is done and stays as it was`);
    delete n.step.metAt;
  };
  const planStep = (step: Step, f: string) => {
    if (!d.plan) throw new GoalInputError(`${f}.step: this goal is not a plan`);
    if (d.plan.state === "ended" || d.plan.state === "ending") throw new GoalInputError(`${f}.step: this plan is over`);
    fits(step, d.plan.timeframe, `${f}.step.do`);
    return step;
  };
  // A plan's log is read by the owner, so it says what changed in the plan and leaves the ids out.
  const label = (n: GoalNode) => (d.plan ? `"${n.title}"` : `${n.id} "${n.title}"`);
  const waits = (n: GoalNode, c: GoalCheck, now: boolean) => (n.id === d.plan!.thesisNode ? `${now ? "Also ends" : "No longer ends"} if ${thesisCheckText(c)}` : `${label(n)} ${now ? "now waits" : "no longer waits"} for: ${thesisCheckText(c)}`);

  input.ops.forEach((op, i) => {
    const f = `ops[${i}]`;
    switch (op.op) {
      case "update_goal": {
        if (op.title) d.goal.title = op.title;
        if (op.statement) d.goal.statement = op.statement;
        if (op.status) d.goal.status = op.status;
        changes.push(`goal ${[op.title && "title", op.statement && "statement", op.status && `status ${op.status}`].filter(Boolean).join(", ")} updated`);
        break;
      }
      case "add_node": {
        if (d.nodes.length >= GOAL_LIMITS.nodes) throw new GoalInputError(`${f}: a goal holds at most ${GOAL_LIMITS.nodes} nodes`);
        if (op.ref && (refs.has(op.ref) || d.nodes.some((n) => n.id === op.ref))) throw new GoalInputError(`${f}.ref: ${op.ref} is already used`);
        const parent = op.parent ? resolve(op.parent, `${f}.parent`).id : null;
        const id = nextId("n", d.nodes.map((n) => n.id));
        const checks: NodeCheck[] = [];
        for (const c of op.checks) checks.push(freshCheck(nextId("c", checks.map((x) => x.id)), c.text, c.check));
        const node: GoalNode = {
          id,
          parent,
          kind: op.kind,
          horizon: op.horizon,
          title: op.title,
          body: op.body,
          cadence: op.cadence,
          status: "active",
          due: op.due,
          checks,
          options: op.options.map((t, j) => ({ id: `o${j + 1}`, text: t, chosen: false })),
          proposal: null,
          thesisRef: op.thesisRef,
          lastReviewedAt: null,
          lastReviewNote: null,
          createdAt: at,
          updatedAt: at,
          ...(op.step ? { step: planStep(op.step, f) } : {}),
        };
        const before = op.before ? resolve(op.before, `${f}.before`) : null;
        if (before) touch(before, `${f}.before`);
        d.nodes.splice(before ? d.nodes.indexOf(before) : d.nodes.length, 0, node);
        if (op.ref) refs.set(op.ref, id);
        changes.push(d.plan ? `${op.step ? "New step" : "Added"} ${label(node)}${op.step ? `: ${stepWords(op.step.do, d.plan)}` : ""}` : `added ${op.horizon} ${op.kind} ${label(node)}${parent ? ` under ${parent}` : ""}${op.step ? `: ${stepWords(op.step.do, d.plan!)}` : ""}`);
        break;
      }
      case "update_node": {
        const n = resolve(op.node, `${f}.node`);
        const what: string[] = [];
        const was = label(n);
        touch(n, f);
        if (op.step) {
          if (!n.step) throw new GoalInputError(`${f}.step: ${n.id} is not a step: add one`);
          n.step = planStep(op.step, f);
          what.push(`now ${stepWords(op.step.do, d.plan!)}`);
        }
        if (op.parent !== undefined) {
          const p = op.parent === null ? null : resolve(op.parent, `${f}.parent`).id;
          if (p === n.id || (p && descendants(d.nodes, n.id).includes(p))) throw new GoalInputError(`${f}.parent: ${p} is ${n.id} or under it`);
          n.parent = p;
          what.push(p ? `moved under ${p}` : "moved to the top");
        }
        for (const k of ["kind", "horizon", "title", "body", "cadence", "status", "due", "thesisRef"] as const) {
          if (op[k] === undefined) continue;
          (n as Record<string, unknown>)[k] = op[k];
          if (d.plan && (k === "status" || k === "title" || k === "body")) what.push(k === "title" ? `now called "${op.title}"` : k === "body" ? "its reason rewritten" : op.status === "dropped" ? "skipped" : op.status === "active" ? "back in the plan" : `${op.status}`);
          else what.push(k === "status" || k === "horizon" || k === "cadence" || k === "kind" ? `${k} ${op[k]}` : k);
        }
        n.updatedAt = at;
        changes.push(`${was}: ${what.join(", ")}`);
        break;
      }
      case "remove_node": {
        const n = resolve(op.node, `${f}.node`);
        const gone = new Set([n.id, ...descendants(d.nodes, n.id)]);
        for (const x of d.nodes) if (gone.has(x.id)) touch(x, f);
        d.nodes = d.nodes.filter((x) => !gone.has(x.id));
        changes.push(`removed ${label(n)}${gone.size > 1 ? ` and ${gone.size - 1} under it` : ""}`);
        break;
      }
      case "add_check": {
        const n = resolve(op.node, `${f}.node`);
        touch(n, f);
        if (n.checks.length >= GOAL_LIMITS.checks) throw new GoalInputError(`${f}: ${n.id} already has ${GOAL_LIMITS.checks} checks`);
        const c = freshCheck(nextId("c", n.checks.map((x) => x.id)), op.text, op.check);
        n.checks.push(c);
        n.updatedAt = at;
        changes.push(d.plan ? waits(n, op.check, true) : `${label(n)}: check ${c.id} "${op.text}" (${thesisCheckText(op.check)})`);
        break;
      }
      case "remove_check": {
        const n = resolve(op.node, `${f}.node`);
        touch(n, f);
        const gone = n.checks.find((c) => c.id === op.check);
        if (!gone) throw new GoalInputError(`${f}.check: ${n.id} has no check ${op.check}`);
        n.checks = n.checks.filter((c) => c.id !== op.check);
        n.updatedAt = at;
        changes.push(d.plan ? waits(n, gone.check, false) : `${label(n)}: removed check ${op.check}`);
        break;
      }
      case "set_options": {
        const n = resolve(op.node, `${f}.node`);
        n.options = op.options.map((t, j) => ({ id: `o${j + 1}`, text: t, chosen: false }));
        n.updatedAt = at;
        changes.push(d.plan ? (op.options.length ? `Suggested: ${op.options.join(" ")}` : "The suggestion is off the plan") : `${label(n)}: options ${op.options.length ? op.options.map((t) => `"${t}"`).join(", ") : "cleared"}`);
        break;
      }
      case "choose_option": {
        const n = resolve(op.node, `${f}.node`);
        const o = n.options.find((x) => x.id === op.option);
        if (!o) throw new GoalInputError(`${f}.option: ${n.id} has no option ${op.option}`);
        for (const x of n.options) x.chosen = x.id === o.id;
        n.updatedAt = at;
        changes.push(`${label(n)}: chose "${o.text}"`);
        break;
      }
      case "update_plan": {
        const p = d.plan;
        if (!p) throw new GoalInputError(`${f}: this goal is not a plan`);
        if (p.state === "ended" || p.state === "ending") throw new GoalInputError(`${f}: this plan is over: write a new one`);
        if (op.until) p.until = untilOf(op.until, Date.parse(at));
        if (op.on_end) p.on_end = op.on_end;
        if (op.narratives) p.narratives = op.narratives;
        const by = author === "operator" || !asked.alone ? "owner" : "claude";
        if (op.state === "ended") Object.assign(p, { state: "ending", why: by === "owner" ? "You ended it." : `Claude ended it: ${input.reason}` });
        else if (op.state === "paused") Object.assign(p, { state: "paused", pausedBy: by, why: input.reason });
        else if (op.state === "running" && p.state === "paused") {
          if (isOver(p, Date.parse(at))) throw new GoalInputError(`${f}: its last day has passed: give a later one too`);
          p.state = "running";
          delete p.pausedBy;
          if (by === "owner") delete p.key;
          delete p.why;
          // The step that stopped it is tried again.
          const n = nextStep(d);
          if (n?.status === "blocked") {
            n.status = "active";
            delete n.step.metAt;
            delete n.step.actingAt;
          }
        }
        changes.push(`The plan ${[op.until && `runs until ${op.until}`, op.on_end && `ends with the trade ${op.on_end === "keep" ? "kept with its stop" : "closed"}`, op.state && { running: "goes on", paused: "is paused", ended: "is ended" }[op.state], op.narratives && (op.narratives.length ? `comes from ${op.narratives.join(", ")}` : "comes from no narrative")].filter(Boolean).join(", ")}`);
        break;
      }
      case "review": {
        const n = resolve(op.node, `${f}.node`);
        n.lastReviewedAt = at;
        n.lastReviewNote = op.note || null;
        changes.push(`${label(n)}: reviewed${op.note ? `, ${op.note}` : ""}`);
        break;
      }
    }
  });

  if (d.plan && doc.plan) checkPlan(doc, d, input, author, author === "agent" && asked.alone === true);
  if (d.plan && asked.key) d.plan.key = asked.key;
  const rev = d.goal.headRev + 1;
  d.goal.headRev = rev;
  d.goal.updatedAt = at;
  d.revisions = [{ rev, at, author, reason: input.reason, changes }, ...d.revisions].slice(0, GOAL_LIMITS.revisions);
  return { doc: d, changes };
}
