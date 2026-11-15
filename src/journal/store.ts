// The journal lives in one JSON file (JOURNAL_DATA, default data/journal.json). Writes go to a temp file and are renamed
// over the old one, one at a time, so a crash never leaves half a file.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ACCOUNT_DEFAULT, type Account, type AcctId } from "./firms.ts";
import { GATE_DOC_DEFAULT, cleanLimits, type GateDoc } from "./limits.ts";
import type { Payout, Trade } from "./engine.ts";

export type JournalData = { version: 1; accounts: Record<AcctId, Account>; trades: Trade[]; payouts: Payout[]; gate: GateDoc };

const fresh = (): JournalData => ({ version: 1, accounts: structuredClone(ACCOUNT_DEFAULT), trades: [], payouts: [], gate: structuredClone(GATE_DOC_DEFAULT) });

export class Store {
  #data: JournalData;
  #chain: Promise<unknown> = Promise.resolve();
  constructor(readonly path: string) {
    this.#data = this.#load();
  }
  #load(): JournalData {
    if (!existsSync(this.path)) return fresh();
    const raw = JSON.parse(readFileSync(this.path, "utf8")) as Partial<JournalData>;
    const d = fresh();
    for (const id of ["breakout", "propr"] as AcctId[]) d.accounts[id] = { ...d.accounts[id], ...(raw.accounts?.[id] ?? {}) };
    d.trades = Array.isArray(raw.trades) ? raw.trades : [];
    d.payouts = Array.isArray(raw.payouts) ? raw.payouts : [];
    if (raw.gate) d.gate = { limits: cleanLimits(raw.gate.limits), pending: raw.gate.pending ? { limits: cleanLimits(raw.gate.pending.limits), effectiveAt: raw.gate.pending.effectiveAt } : null, updatedAt: raw.gate.updatedAt ?? null };
    return d;
  }
  get data(): Readonly<JournalData> {
    return this.#data;
  }
  /** Apply a change and save it; changes run one after another. */
  update<T>(fn: (d: JournalData) => T): Promise<T> {
    const run = this.#chain.then(() => {
      const next = structuredClone(this.#data);
      const out = fn(next);
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp`;
      writeFileSync(tmp, JSON.stringify(next, null, 2));
      renameSync(tmp, this.path);
      this.#data = next;
      return out;
    });
    this.#chain = run.catch(() => {});
    return run;
  }
}
