// The goals' one way in: list, read, create, revise, remove. The page (/api/goals), the agent API (goals_* tools), the
// goal's chat (src/goals/chat.ts) and the seed all go through here, so every change is a logged revision.
import { randomBytes } from "node:crypto";
import type { Kv } from "../journal/store.ts";
import { applyRevision, emptyGoal } from "./apply.ts";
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

export type GoalView = GoalDoc & { due: string[]; nextReview: Record<string, string | null> };
export const viewOf = (doc: GoalDoc, now: number): GoalView => ({
  ...doc,
  due: dueNodes(doc, now).map((n) => n.id),
  nextReview: Object.fromEntries(doc.nodes.map((n) => [n.id, nextReviewAt(n)])),
});

const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "goal";

export function goalService(kv: Kv, now: () => number = Date.now) {
  const store = new GoalStore(kv);
  const iso = () => new Date(now()).toISOString();

  async function read(id: string): Promise<GoalDoc> {
    if (!isGoalId(id)) throw new GoalNotFound(id);
    const doc = await store.read(id);
    if (!doc) throw new GoalNotFound(id);
    return doc;
  }

  return {
    store,
    list: (): Promise<GoalIndexRow[]> => store.index(),
    read,
    view: async (id: string): Promise<GoalView> => viewOf(await read(id), now()),
    chat: (id: string): Promise<ChatTurn[]> => store.chat(id),

    /** A new, empty goal. `id` only for the seed; otherwise one is made from the title. */
    async create(raw: unknown, author: GoalAuthor, id?: string): Promise<GoalDoc> {
      const { title, statement } = parseNewGoal(raw);
      if ((await store.index()).length >= GOAL_LIMITS.goals) throw new GoalInputError(`at most ${GOAL_LIMITS.goals} goals; drop one first`);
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

    /** Applies a revision ({reason, ops}); all ops or none. */
    async revise(id: string, raw: unknown, author: GoalAuthor): Promise<{ goal: GoalDoc; changes: string[] }> {
      const input = parseRevision(raw);
      await read(id);
      const at = iso();
      const out = await store.mutate(id, (doc) => {
        if (!doc) throw new GoalNotFound(id);
        const r = applyRevision(doc, input, author, at);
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
export type GoalService = ReturnType<typeof goalService>;

/** A goal error as an HTTP answer, or null for anything else. */
export function goalErrorResponse(e: unknown): Response | null {
  const j = (status: number, error: string) => new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } });
  if (e instanceof GoalNotFound) return j(404, e.message);
  if (e instanceof GoalInputError) return j(400, e.message);
  if (e instanceof GoalConflictError) return j(409, e.message);
  return null;
}
