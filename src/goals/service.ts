// The goals' one way in: list, read, create, revise, remove. The page (/api/goals), the agent API (goals_* tools), the
// goal's chat (src/goals/chat.ts) all go through here, so every change is a logged revision.
import { randomBytes } from "node:crypto";
import type { Kv } from "../journal/store.ts";
import { applyRevision, emptyGoal, type Asked } from "./apply.ts";
import { parsePlan, plainText, stepWords, riskOf, type PlanHead } from "./plan.ts";
import { thesisCheckText } from "./text.ts";
import { ThesisStore } from "../thesis/store.ts";
import { CADENCE_DAYS, GOAL_LIMITS, GoalInputError, isGoalId, parseNewGoal, parseRevision, type GoalAuthor, type GoalDoc, type GoalNode } from "./contract.ts";
import { GoalConflictError, GoalStore, NO_CHANGE, type ChatTurn, type GoalIndexRow } from "./store.ts";

const DAY = 86_400_000;

export class GoalNotFound extends Error {
  constructor(id: string) {
    super(`no goal ${id}`);
    this.name = "GoalNotFound";
  }
}

/** When a node is next due for review (null: `tick` cadence, or not active). Pure. */
export function nextReviewAt(n: GoalNode): string | null {
  if (n.cadence === "tick" || n.status !== "active") return null;
  const from = Date.parse(n.lastReviewedAt ?? n.createdAt);
  return new Date(from + CADENCE_DAYS[n.cadence] * DAY).toISOString();
}

export function dueNodes(doc: GoalDoc, now: number): GoalNode[] {
  if (doc.goal.status !== "active") return [];
  return doc.nodes.filter((n) => {
    const next = nextReviewAt(n);
    return next != null && Date.parse(next) <= now;
  });
}

export type GoalView = GoalDoc & {
  due: string[];
  nextReview: Record<string, string | null>;
  /** On a plan: what each step does and each condition is, in words made from the rules themselves, not from Claude's. */
  plain?: { does: Record<string, string>; checks: Record<string, string> };
};
export const viewOf = (doc: GoalDoc, now: number): GoalView => ({
  ...doc,
  due: dueNodes(doc, now).map((n) => n.id),
  nextReview: Object.fromEntries(doc.nodes.map((n) => [n.id, nextReviewAt(n)])),
  ...(doc.plan
    ? { plain: { does: Object.fromEntries(doc.nodes.flatMap((n) => (n.step ? [[n.id, stepWords(n.step.do, doc.plan!)]] : []))), checks: Object.fromEntries(doc.nodes.flatMap((n) => n.checks.map((c) => [`${n.id}.${c.id}`, thesisCheckText(c.check)]))) } }
    : {}),
});

/** Where a new plan runs. The caller has checked the account; `open` is the trade already there that it takes over. */
export type PlanStart = { account: string; open: { positionId: string; entry: number } | null; view?: PlanHead["view"]; key?: string };

const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "goal";

/** What makes two plans the same one: the trade, its steps and what ends it. Its words, reasons and last day may differ. */
const sameRules = (d: GoalDoc) => {
  const p = d.plan!;
  return JSON.stringify([p.account, p.coin, p.side, p.timeframe, p.on_end, d.nodes.find((n) => n.id === p.thesisNode)!.checks.map((c) => c.check), d.nodes.filter((n) => n.step).map((n) => [n.step!.do, n.step!.wait_days, n.checks.map((c) => c.check)])]);
};

export function goalService(kv: Kv, now: () => number = Date.now) {
  const store = new GoalStore(kv);
  const iso = () => new Date(now()).toISOString();

  async function read(id: string): Promise<GoalDoc> {
    if (!isGoalId(id)) throw new GoalNotFound(id);
    const doc = await store.read(id);
    if (!doc) throw new GoalNotFound(id);
    return doc;
  }

  /** A plan (docs/plans.md): a goal with its thesis, what ends it and its steps. Checks all of it and saves nothing. */
  async function buildPlan(raw: unknown, author: GoalAuthor, x: PlanStart): Promise<GoalDoc> {
    const p = parsePlan(raw, now());
    plainText(p.title, "title");
    plainText(p.why, "why");
    const { ops } = parseRevision({
      reason: "written",
      ops: [
        { op: "add_node", ref: "thesis", kind: "thesis", horizon: "mid", title: `Why ${p.coin} ${p.side}, and what ends it`, body: p.why, cadence: p.review ?? "weekly", due: p.until, checks: p.ends, ...(p.thesis_ref ? { thesis_ref: p.thesis_ref } : {}) },
        ...p.steps.map((s) => ({ op: "add_node", parent: "thesis", kind: "action", horizon: "short", title: s.title, ...(s.why ? { body: s.why } : {}), cadence: "tick", checks: s.waits ?? [], step: { do: s.do, ...(s.wait_days === undefined ? {} : { wait_days: s.wait_days }) } })),
      ],
    });
    const [thesis, ...steps] = ops as Extract<(typeof ops)[number], { op: "add_node" }>[];
    for (const [i, s] of [thesis!, ...steps].entries()) for (const t of [s.title, s.body, ...s.checks.map((c) => c.text)]) if (i || t !== s.title) plainText(t, i ? `steps[${i - 1}]` : "ends");
    let thesisId: string | null = null;
    if (thesis!.thesisRef) {
      const [kind, key] = thesis!.thesisRef.split(":") as ["asset" | "theme", string];
      thesisId = (await new ThesisStore(kv).read({ kind, key }))?.theses.find((t) => t.thesis.status === "open")?.thesis.id ?? null;
      if (!thesisId) throw new GoalInputError(`thesis_ref: no open thesis on ${thesis!.thesisRef}`);
    }
    const at = iso();
    const id = `${slug(p.title)}-${randomBytes(2).toString("hex")}`;
    const head: PlanHead = { account: x.account, coin: p.coin, side: p.side, timeframe: p.timeframe, until: p.until, on_end: p.on_end, state: "running", startedAt: at, riskPct: 0, thesisNode: "n1", thesisId, positionId: x.open?.positionId ?? null, entry: x.open?.entry ?? null, lastStepAt: null, ...(p.narratives.length ? { narratives: p.narratives } : {}), ...(x.view ? { view: x.view } : {}) };
    const r = applyRevision({ ...emptyGoal(id, p.title, p.said, at), plan: head }, { reason: x.view ? `Started from the ${x.view.frame.toUpperCase()} view` : "Plan written from what you said", ops }, author, at, { key: x.key });
    r.doc.plan!.riskPct = riskOf(r.doc);
    // The first entry of its log is the plan as it was asked for.
    r.doc.revisions[0]!.changes = [...planWords(r.doc).steps.map((s) => `${s.title}: ${s.does}`), ...r.doc.nodes[0]!.checks.map((c) => `Ends if ${thesisCheckText(c.check)}`)];
    return r.doc;
  }

  return {
    store,
    list: (): Promise<GoalIndexRow[]> => store.index(),
    read,
    view: async (id: string): Promise<GoalView> => viewOf(await read(id), now()),
    chat: (id: string): Promise<ChatTurn[]> => store.chat(id),

    /** A new, empty goal. Its id is made from the title unless one is given. */
    async create(raw: unknown, author: GoalAuthor, id?: string): Promise<GoalDoc> {
      const { title, statement } = parseNewGoal(raw);
      if ((await store.index()).filter((r) => !r.plan).length >= GOAL_LIMITS.goals) throw new GoalInputError(`at most ${GOAL_LIMITS.goals} goals; drop one first`);
      const gid = id ?? `${slug(title)}-${randomBytes(2).toString("hex")}`;
      const at = iso();
      const out = await store.mutate(gid, (doc) => {
        if (doc) throw new GoalInputError(`goal ${gid} already exists`);
        const fresh = emptyGoal(gid, title, statement, at);
        fresh.revisions = [{ rev: 0, at, author, reason: "goal created", changes: [`goal "${title}" created`] }];
        return { doc: fresh, value: fresh };
      });
      if (out === NO_CHANGE) throw new GoalConflictError("not created");
      return out;
    },

    buildPlan,

    /** Saves a plan (buildPlan), all or none. A coin may have any number, on any charts and either side; only the very same
     * one twice is refused. */
    async createPlan(raw: unknown, author: GoalAuthor, x: PlanStart): Promise<GoalDoc> {
      const fresh = await buildPlan(raw, author, x);
      const id = fresh.goal.id;
      const rows = await store.index();
      for (const r of rows.filter((r) => r.plan && r.plan !== "ended")) {
        const other = await store.read(r.id);
        if (other?.plan && sameRules(other) === sameRules(fresh)) throw new GoalInputError(`"${r.title}" (${r.id}) already runs with the same steps and the same end`);
      }
      const out = await store.mutate(id, (doc) => {
        if (doc) throw new GoalInputError(`goal ${id} already exists`);
        return { doc: fresh, value: fresh };
      });
      if (out === NO_CHANGE) throw new GoalConflictError("not created");
      return out;
    },

    /** Applies a revision ({reason, ops}); all ops or none. */
    async revise(id: string, raw: unknown, author: GoalAuthor, asked: Asked = {}): Promise<{ goal: GoalDoc; changes: string[] }> {
      const input = parseRevision(raw);
      await read(id);
      const at = iso();
      const out = await store.mutate(id, (doc) => {
        if (!doc) throw new GoalNotFound(id);
        const r = applyRevision(doc, input, author, at, asked);
        return { doc: r.doc, value: { goal: r.doc, changes: r.changes } };
      });
      if (out === NO_CHANGE) throw new GoalConflictError("not revised");
      return out;
    },

    async remove(id: string): Promise<void> {
      await read(id);
      await store.remove(id);
    },
  };
}
/** A plan in a few lines, for whoever asked for it. */
export function planWords(d: GoalDoc) {
  const p = d.plan!;
  const steps = d.nodes.filter((n) => n.step);
  return {
    id: d.goal.id, title: d.goal.title, account: p.account, state: p.state, ...(p.why ? { why: p.why } : {}), coin: p.coin, side: p.side, timeframe: p.timeframe, ...(p.narratives ? { narratives: p.narratives } : {}), until: p.until, risk_pct: p.riskPct,
    at_the_end: p.on_end === "keep" ? "the trade stays, with its stop" : "the trade is closed",
    ends_if: d.nodes.find((n) => n.id === p.thesisNode)!.checks.map((c) => thesisCheckText(c.check)),
    steps: steps.map((n) => ({ id: n.id, title: n.title, does: stepWords(n.step!.do, p), waits_for: [...(n.step!.wait_days ? [`${n.step!.wait_days} days after the step before`] : []), ...n.checks.map((c) => thesisCheckText(c.check))], status: n.status, ...(n.step!.ran ? { ran: n.step!.ran } : {}) })),
    words: `${p.coin} ${p.side}, ${steps.length} step${steps.length === 1 ? "" : "s"}, until ${p.until}`,
  };
}
export type GoalService = ReturnType<typeof goalService>;

/** A goal error as an HTTP answer, or null for anything else. */
export function goalErrorResponse(e: unknown): Response | null {
  const j = (status: number, error: string) => new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } });
  if (e instanceof GoalNotFound) return j(404, e.message);
  if (e instanceof GoalInputError) return j(400, e.message);
  if (e instanceof GoalConflictError) return j(409, e.message);
  return null;
}
