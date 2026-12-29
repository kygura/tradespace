// Goals in the store: one document per goal and an index, both written by compare-and-set (Kv.setIfVersion), so a
// chat revision, the page, the agent API and the rechecks never write over each other.
//
//   goal:index      { goals: [{ id, title, status, updatedAt }] }
//   goal:d:<id>     GoalDoc (src/goals/contract.ts)
//   goal:chat:<id>  the goal's conversation, newest last, at most CHAT_MAX turns
import type { Kv } from "../journal/store.ts";
import type { GoalDoc, GoalStatus } from "./contract.ts";
import type { PlanHead } from "./plan.ts";

export const GOAL_INDEX_KEY = "goal:index";
export const goalKey = (id: string) => `goal:d:${id}`;
export const chatKey = (id: string) => `goal:chat:${id}`;
export const CHAT_MAX = 80;
const RETRIES = 6;

export type GoalIndexRow = { id: string; title: string; status: GoalStatus; updatedAt: string; /** On a goal that is a plan. */ plan?: PlanHead["state"] };
export type ChatTurn = { role: "user" | "assistant"; text: string; at: string; changes?: string[] };

export class GoalConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoalConflictError";
  }
}
export const NO_CHANGE = Symbol("goal-no-change");

const backoff = (i: number) => new Promise((r) => setTimeout(r, 20 * (i + 1) + Math.random() * 30));

export class GoalStore {
  constructor(readonly kv: Kv) {}

  async index(): Promise<GoalIndexRow[]> {
    const { value } = await this.kv.getVersioned(GOAL_INDEX_KEY);
    const rows = (value as { goals?: GoalIndexRow[] } | null)?.goals;
    return Array.isArray(rows) ? rows : [];
  }

  async read(id: string): Promise<GoalDoc | null> {
    const { value } = await this.kv.getVersioned(goalKey(id));
    return value && typeof value === "object" ? structuredClone(value as GoalDoc) : null;
  }

  async #index(row: GoalIndexRow | { id: string; remove: true }): Promise<void> {
    for (let i = 0; i < RETRIES * 2; i++) {
      const { value, version } = await this.kv.getVersioned(GOAL_INDEX_KEY);
      const goals = ((value as { goals?: GoalIndexRow[] } | null)?.goals ?? []).filter((g) => g.id !== row.id);
      if (!("remove" in row)) goals.unshift(row);
      if (await this.kv.setIfVersion(GOAL_INDEX_KEY, version, { goals })) return;
      await backoff(i);
    }
    throw new GoalConflictError("the goal index kept changing; retry");
  }

  /**
   * Read, change, compare-and-set. `fn` gets a copy of the goal (null when it does not exist) and returns the new goal
   * with a value, or NO_CHANGE. On a lost race it runs again on the fresh goal. The index row follows the write.
   */
  async mutate<T>(id: string, fn: (doc: GoalDoc | null) => { doc: GoalDoc; value: T } | typeof NO_CHANGE): Promise<T | typeof NO_CHANGE> {
    const key = goalKey(id);
    for (let i = 0; i < RETRIES; i++) {
      const { value, version } = await this.kv.getVersioned(key);
      const doc = value && typeof value === "object" ? structuredClone(value as GoalDoc) : null;
      // Taken before `fn`, which may change the copy in place.
      const was = doc && JSON.stringify([doc.goal.title, doc.goal.status, doc.goal.headRev]);
      const m = fn(doc);
      if (m === NO_CHANGE) return NO_CHANGE;
      if (await this.kv.setIfVersion(key, version, m.doc)) {
        const g = m.doc.goal;
        if (was !== JSON.stringify([g.title, g.status, g.headRev]))
          await this.#index({ id: g.id, title: g.title, status: g.status, updatedAt: g.updatedAt, ...(m.doc.plan ? { plan: m.doc.plan.state } : {}) }).catch(() => {});
        return m.value;
      }
      await backoff(i);
    }
    throw new GoalConflictError(`goal ${id} kept changing; retry`);
  }

  async remove(id: string): Promise<void> {
    await this.kv.del(goalKey(id));
    await this.kv.del(chatKey(id));
    await this.#index({ id, remove: true });
  }

  async chat(id: string): Promise<ChatTurn[]> {
    const v = await this.kv.get(chatKey(id)).catch(() => null);
    return Array.isArray(v) ? (v as ChatTurn[]) : [];
  }

  async appendChat(id: string, turns: ChatTurn[]): Promise<void> {
    const have = await this.chat(id);
    await this.kv.set(chatKey(id), [...have, ...turns].slice(-CHAT_MAX));
  }
}
