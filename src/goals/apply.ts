// Applies a revision's ops to a goal, in order, all or nothing: the first op that cannot apply (a node that is not
// there, a parent that would make a loop, a full list) throws a GoalInputError naming it and nothing is kept. Pure.
// New nodes may be named by a `ref` and used as a parent or target by later ops in the same revision.
import { thesisCheckText } from "./text.ts";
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

export function applyRevision(doc: GoalDoc, input: GoalRevisionInput, author: GoalAuthor, at: string): { doc: GoalDoc; changes: string[] } {
  const d: GoalDoc = structuredClone(doc);
  const refs = new Map<string, string>();
  const changes: string[] = [];
  const resolve = (ref: string, field: string): GoalNode => {
    const id = refs.get(ref) ?? ref;
    const n = d.nodes.find((x) => x.id === id);
    if (!n) throw new GoalInputError(`${field}: no node ${ref} in this goal`);
    return n;
  };
  const label = (n: GoalNode) => `${n.id} "${n.title}"`;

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
          proposal: op.proposal,
          thesisRef: op.thesisRef,
          lastReviewedAt: null,
          lastReviewNote: null,
          createdAt: at,
          updatedAt: at,
        };
        d.nodes.push(node);
        if (op.ref) refs.set(op.ref, id);
        changes.push(`added ${op.horizon} ${op.kind} ${label(node)}${parent ? ` under ${parent}` : ""}`);
        break;
      }
      case "update_node": {
        const n = resolve(op.node, `${f}.node`);
        const what: string[] = [];
        if (op.parent !== undefined) {
          const p = op.parent === null ? null : resolve(op.parent, `${f}.parent`).id;
          if (p === n.id || (p && descendants(d.nodes, n.id).includes(p))) throw new GoalInputError(`${f}.parent: ${p} is ${n.id} or under it`);
          n.parent = p;
          what.push(p ? `moved under ${p}` : "moved to the top");
        }
        for (const k of ["kind", "horizon", "title", "body", "cadence", "status", "due", "thesisRef"] as const) {
          if (op[k] === undefined) continue;
          (n as Record<string, unknown>)[k] = op[k];
          what.push(k === "status" || k === "horizon" || k === "cadence" || k === "kind" ? `${k} ${op[k]}` : k);
        }
        if (op.proposal !== undefined) {
          n.proposal = op.proposal;
          what.push("proposal");
        }
        if (n.kind === "proposal" && !n.proposal) throw new GoalInputError(`${f}: a proposal node needs its proposal`);
        if (n.kind !== "proposal" && n.proposal) throw new GoalInputError(`${f}: only a proposal node has a proposal; set proposal null`);
        n.updatedAt = at;
        changes.push(`${label(n)}: ${what.join(", ")}`);
        break;
      }
      case "remove_node": {
        const n = resolve(op.node, `${f}.node`);
        const gone = new Set([n.id, ...descendants(d.nodes, n.id)]);
        d.nodes = d.nodes.filter((x) => !gone.has(x.id));
        changes.push(`removed ${label(n)}${gone.size > 1 ? ` and ${gone.size - 1} under it` : ""}`);
        break;
      }
      case "add_check": {
        const n = resolve(op.node, `${f}.node`);
        if (n.checks.length >= GOAL_LIMITS.checks) throw new GoalInputError(`${f}: ${n.id} already has ${GOAL_LIMITS.checks} checks`);
        const c = freshCheck(nextId("c", n.checks.map((x) => x.id)), op.text, op.check);
        n.checks.push(c);
        n.updatedAt = at;
        changes.push(`${label(n)}: check ${c.id} "${op.text}" (${thesisCheckText(op.check)})`);
        break;
      }
      case "remove_check": {
        const n = resolve(op.node, `${f}.node`);
        if (!n.checks.some((c) => c.id === op.check)) throw new GoalInputError(`${f}.check: ${n.id} has no check ${op.check}`);
        n.checks = n.checks.filter((c) => c.id !== op.check);
        n.updatedAt = at;
        changes.push(`${label(n)}: removed check ${op.check}`);
        break;
      }
      case "set_options": {
        const n = resolve(op.node, `${f}.node`);
        n.options = op.options.map((t, j) => ({ id: `o${j + 1}`, text: t, chosen: false }));
        n.updatedAt = at;
        changes.push(`${label(n)}: options ${op.options.length ? op.options.map((t) => `"${t}"`).join(", ") : "cleared"}`);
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
      case "review": {
        const n = resolve(op.node, `${f}.node`);
        n.lastReviewedAt = at;
        n.lastReviewNote = op.note || null;
        changes.push(`${label(n)}: reviewed${op.note ? `, ${op.note}` : ""}`);
        break;
      }
    }
  });

  const rev = d.goal.headRev + 1;
  d.goal.headRev = rev;
  d.goal.updatedAt = at;
  d.revisions = [{ rev, at, author, reason: input.reason, changes }, ...d.revisions].slice(0, GOAL_LIMITS.revisions);
  return { doc: d, changes };
}
