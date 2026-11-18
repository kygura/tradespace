// Where the journal is kept. Two keys: "journal" (accounts, trades, payouts, plans, limits) and "journal:meta" (the last Propr
// read and the last regime read, so a fresh serverless instance doesn't start blind). The scan writes two more that the
// Today tab reads: "feed:runs" (its last runs, newest first) and the desk's executor settings, "desk:settings".
// "journal:cooldown" holds the stop-out locks (src/journal/cooldown.ts).
//   On Vercel: Upstash Redis over its REST API (KV_REST_API_URL / KV_REST_API_TOKEN, which the Vercel Marketplace
//   integration sets, or UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN). One small JSON value per key.
//   Locally: JSON files (JOURNAL_DATA, default data/journal.json, plus data/journal.meta.json), written to a temp file
//   and renamed so a crash never leaves half a file.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ACCOUNT_DEFAULT, type Account, type AcctId } from "./firms.ts";
import { GATE_DOC_DEFAULT, cleanLimits, type GateDoc } from "./limits.ts";
import type { Payout, ProprLive, Trade } from "./engine.ts";
import { normalizePlans, type Plan } from "./plan.ts";
import { normalizeTheses, type Thesis } from "./thesis.ts";
import type { CycleCache } from "../cycle/index.ts";
import type { MarketRegime } from "../regime.ts";

/** `plans`: every written plan, placed or not (src/journal/plan.ts). `theses`: his own thesis per coin (src/journal/thesis.ts). */
export type JournalData = { version: 1; accounts: Record<AcctId, Account>; trades: Trade[]; payouts: Payout[]; plans: Plan[]; theses: Thesis[]; gate: GateDoc };

export type ProprCache = { live: ProprLive | null; at: number | null; triedAt: number | null; error: string | null; last: { added: string[]; updated: string[]; closed: string[] } | null };
/** `cycle` is the day's cycle overlay fetch (src/cycle/index.ts), kept here so the page reads bitcoin-data once a UTC day. */
export type RegimeCache = { at: number; m: MarketRegime | null; error: string | null; cycle?: CycleCache | null };
export type Meta = { propr: ProprCache; regime: RegimeCache | null };

export const fresh = (): JournalData => ({ version: 1, accounts: structuredClone(ACCOUNT_DEFAULT), trades: [], payouts: [], plans: [], theses: [], gate: structuredClone(GATE_DOC_DEFAULT) });
export const freshMeta = (): Meta => ({ propr: { live: null, at: null, triedAt: null, error: null, last: null }, regime: null });

export function normalize(raw: Partial<JournalData> | null | undefined): JournalData {
  const d = fresh();
  if (!raw) return d;
  for (const id of ["breakout", "propr"] as AcctId[]) d.accounts[id] = { ...d.accounts[id], ...(raw.accounts?.[id] ?? {}) };
  d.trades = Array.isArray(raw.trades) ? raw.trades : [];
  d.payouts = Array.isArray(raw.payouts) ? raw.payouts : [];
  d.plans = normalizePlans(raw.plans);
  d.theses = normalizeTheses(raw.theses);
  if (raw.gate) d.gate = { limits: cleanLimits(raw.gate.limits), pending: raw.gate.pending ? { limits: cleanLimits(raw.gate.pending.limits), effectiveAt: raw.gate.pending.effectiveAt } : null, updatedAt: raw.gate.updatedAt ?? null };
  return d;
}

const normalizeMeta = (raw: Partial<Meta> | null | undefined): Meta => ({ ...freshMeta(), ...(raw ?? {}), propr: { ...freshMeta().propr, ...(raw?.propr ?? {}) } });

export interface Kv {
  readonly kind: "redis" | "file" | "memory";
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  /** The newest n items of a list the scan writes (LPUSH, newest first). */
  list(key: string, n: number): Promise<unknown[]>;
  /** Add to the front of a list and keep only its newest `max` items (the agent API's audit log). */
  push(key: string, value: unknown, max: number): Promise<void>;
}

/** push() for stores that keep a list as one JSON array. */
async function pushArray(kv: Pick<Kv, "get" | "set">, key: string, value: unknown, max: number) {
  const v = await kv.get(key);
  await kv.set(key, [value, ...(Array.isArray(v) ? v : [])].slice(0, max));
}

export class RedisKv implements Kv {
  readonly kind = "redis" as const;
  constructor(
    readonly url: string,
    readonly token: string,
    readonly prefix = "perp-radar:",
    readonly fetchFn: typeof fetch = fetch,
  ) {}
  async #cmd(args: string[]): Promise<unknown> {
    const r = await this.fetchFn(this.url.replace(/\/+$/, ""), { method: "POST", headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" }, body: JSON.stringify(args) });
    const body = (await r.json().catch(() => ({}))) as { result?: unknown; error?: string };
    if (!r.ok || body.error) throw new Error(`Storage error: ${body.error || r.status}`);
    return body.result ?? null;
  }
  async get(key: string) {
    const v = await this.#cmd(["GET", this.prefix + key]);
    return typeof v === "string" ? JSON.parse(v) : null;
  }
  async set(key: string, value: unknown) {
    await this.#cmd(["SET", this.prefix + key, JSON.stringify(value)]);
  }
  async list(key: string, n: number) {
    const v = await this.#cmd(["LRANGE", this.prefix + key, "0", String(Math.max(0, n - 1))]);
    return Array.isArray(v) ? v.flatMap((x) => (typeof x === "string" ? [JSON.parse(x)] : [])) : [];
  }
  async push(key: string, value: unknown, max: number) {
    await this.#cmd(["LPUSH", this.prefix + key, JSON.stringify(value)]);
    await this.#cmd(["LTRIM", this.prefix + key, "0", String(Math.max(0, max - 1))]);
  }
}

export class FileKv implements Kv {
  readonly kind = "file" as const;
  constructor(readonly journalPath: string) {}
  #path(key: string) {
    return key === "journal" ? this.journalPath : this.journalPath.replace(/(\.json)?$/, `.${key.replace(/^journal:/, "")}.json`);
  }
  async get(key: string) {
    const p = this.#path(key);
    return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
  }
  async set(key: string, value: unknown) {
    const p = this.#path(key);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(`${p}.tmp`, JSON.stringify(value, null, 2));
    renameSync(`${p}.tmp`, p);
  }
  async list(key: string, n: number) {
    const v = await this.get(key);
    return Array.isArray(v) ? v.slice(0, n) : [];
  }
  push(key: string, value: unknown, max: number) {
    return pushArray(this, key, value, max);
  }
}

export class MemoryKv implements Kv {
  readonly kind = "memory" as const;
  readonly m = new Map<string, string>();
  async get(key: string) {
    const v = this.m.get(key);
    return v == null ? null : JSON.parse(v);
  }
  async set(key: string, value: unknown) {
    this.m.set(key, JSON.stringify(value));
  }
  async list(key: string, n: number) {
    const v = await this.get(key);
    return Array.isArray(v) ? v.slice(0, n) : [];
  }
  push(key: string, value: unknown, max: number) {
    return pushArray(this, key, value, max);
  }
}

/** Redis when its env is set; files otherwise, except on Vercel, where files vanish and that's an error. */
export function kvFromEnv(env: Record<string, string | undefined>): Kv {
  const url = (env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || "").trim();
  const token = (env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || "").trim();
  if (url && token) return new RedisKv(url, token);
  if (env.VERCEL) throw new Error("No storage: add Upstash Redis to this Vercel project (Storage tab), then redeploy.");
  return new FileKv(env.JOURNAL_DATA?.trim() || "data/journal.json");
}

/** The journal and its meta on top of a Kv. Changes in one instance run one after another. */
export class Journal {
  #chain: Promise<unknown> = Promise.resolve();
  constructor(readonly kv: Kv) {}
  async read(): Promise<JournalData> {
    return normalize((await this.kv.get("journal")) as Partial<JournalData> | null);
  }
  async meta(): Promise<Meta> {
    return normalizeMeta((await this.kv.get("journal:meta")) as Partial<Meta> | null);
  }
  /** Read, apply a change, save it. */
  update<T>(fn: (d: JournalData) => T): Promise<T> {
    const run = this.#chain.then(async () => {
      const d = await this.read();
      const out = fn(d);
      await this.kv.set("journal", d);
      return out;
    });
    this.#chain = run.catch(() => {});
    return run;
  }
  updateMeta(fn: (m: Meta) => void): Promise<void> {
    const run = this.#chain.then(async () => {
      const m = await this.meta();
      fn(m);
      await this.kv.set("journal:meta", m);
    });
    this.#chain = run.catch(() => {});
    return run;
  }
}
