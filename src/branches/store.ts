// Saved branches, on the desk's Kv (Redis on Vercel, JSON files locally): "branches" holds the list and each branch's
// last run sits under "branch-result-<id>", so the list stays small. Hypertrade keeps the same two things in its
// branches and branch_results tables.
import type { Kv } from "../journal/store.ts";
import { newId } from "../journal/util.ts";
import type { BranchConfig } from "./config.ts";
import type { SimResult } from "./sim.ts";

export type Branch = { id: string; name: string; config: BranchConfig; created_at: string; updated_at: string };
export type BranchRun = { computed_at: string; result: SimResult; notes: string[] };

export class Branches {
  #chain: Promise<unknown> = Promise.resolve();
  constructor(readonly kv: Kv) {}

  async list(): Promise<Branch[]> {
    const v = await this.kv.get("branches");
    return Array.isArray(v) ? (v as Branch[]) : [];
  }
  async get(id: string): Promise<Branch | null> {
    return (await this.list()).find((b) => b.id === id) ?? null;
  }
  async result(id: string): Promise<BranchRun | null> {
    return ((await this.kv.get(`branch-result-${id}`)) as BranchRun | null) ?? null;
  }

  /** Read the list, change it, save it; changes in one instance run one after another. */
  #update<T>(fn: (list: Branch[]) => T): Promise<T> {
    const run = this.#chain.then(async () => {
      const list = await this.list();
      const out = fn(list);
      await this.kv.set("branches", list);
      return out;
    });
    this.#chain = run.catch(() => {});
    return run;
  }

  create(name: string, config: BranchConfig, now = Date.now()): Promise<Branch> {
    const at = new Date(now).toISOString();
    const b: Branch = { id: newId(), name, config, created_at: at, updated_at: at };
    return this.#update((list) => (list.push(b), b));
  }

  /** A changed config drops the last run: it no longer describes this branch. */
  async update(id: string, patch: { name?: string; config?: BranchConfig }, now = Date.now()): Promise<Branch | null> {
    const b = await this.#update((list) => {
      const x = list.find((y) => y.id === id);
      if (!x) return null;
      if (patch.name !== undefined) x.name = patch.name;
      if (patch.config !== undefined) x.config = patch.config;
      x.updated_at = new Date(now).toISOString();
      return x;
    });
    if (b && patch.config !== undefined) await this.kv.set(`branch-result-${id}`, null);
    return b;
  }

  async remove(id: string): Promise<boolean> {
    const ok = await this.#update((list) => {
      const i = list.findIndex((y) => y.id === id);
      if (i < 0) return false;
      list.splice(i, 1);
      return true;
    });
    if (ok) await this.kv.set(`branch-result-${id}`, null);
    return ok;
  }

  saveResult(id: string, run: BranchRun): Promise<void> {
    return this.kv.set(`branch-result-${id}`, run);
  }
}
