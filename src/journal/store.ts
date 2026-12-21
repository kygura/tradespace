// Where the journal is kept. Two keys: "journal" (accounts, trades, payouts, plans, limits) and "journal:meta" (the last Propr
// read and the last regime read, so a fresh serverless instance doesn't start blind). The scan writes two more that the
// Today tab reads: "feed:runs" (its last runs, newest first) and the desk's executor settings, "desk:settings".
// "journal:cooldown" holds the stop-out locks (src/journal/cooldown.ts). "journal:ver" is a counter bumped on every write
// of "journal" (writeJournal), so a loop that polls the journal (the Propr guard) asks one small INCR'd number each tick
// and fetches the whole document only when it moved (journalVersion).
//   On Vercel: Upstash Redis over its REST API (KV_REST_API_URL / KV_REST_API_TOKEN, which the Vercel Marketplace
//   integration sets, or UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN). One small JSON value per key.
//   On a host with a disk (Ample): one SQLite file, KV_SQLITE (src/journal/sqlite-kv.ts), ahead of any Upstash env.
//   Locally: JSON files (JOURNAL_DATA, default data/journal.json, plus data/journal.meta.json), written to a temp file
//   and renamed so a crash never leaves half a file.
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

/** `live`, `at`, `error`: the primary Propr account, the one the gate and the firm card use. `accounts`: every active one by its
 * Propr id, each with its last good read and its own error. */
export type ProprCache = { live: ProprLive | null; accounts?: Record<string, { live: ProprLive | null; error: string | null }>; at: number | null; triedAt: number | null; error: string | null; last: { added: string[]; updated: string[]; closed: string[] } | null };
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
  readonly kind: "redis" | "file" | "memory" | "sqlite";
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  /** The newest n items of a list the scan writes (LPUSH, newest first). */
  list(key: string, n: number): Promise<unknown[]>;
  /** Add to the front of a list and keep only its newest `max` items (the agent API's audit log). */
  push(key: string, value: unknown, max: number): Promise<void>;
  /** Set only if the key does not exist, in one step (a lock): true when this call set it. The key is gone after
   * `ttlMs`, so a holder that died never blocks for longer. A plain set() drops the expiry, and a key set to null still
   * exists: free it with del(). */
  setNx(key: string, value: unknown, ttlMs: number): Promise<boolean>;
  del(key: string): Promise<void>;
  /** Reset a key's expiry to `ttlMs` only if it still holds `value` (as setNx stored it), in one step: true when it
   * did. A lease's holder renews it this way without extending someone else's. */
  renewIf(key: string, value: unknown, ttlMs: number): Promise<boolean>;
  /** Delete a key only if it still holds `value`, in one step: true when it did. */
  delIf(key: string, value: unknown): Promise<boolean>;
  /** Add `n` to a counter (0 when absent) in one step and return the new total. The key is gone `ttlMs` after this call
   * (the LLM daily caps, src/llm-guard.ts). Read it back with get(). */
  incrBy(key: string, n: number, ttlMs: number): Promise<number>;
  /** Add 1 to a counter (0 when absent) in one step, with no expiry, and return the new total. Read it back with get().
   * The journal's version counter (writeJournal). */
  incr(key: string): Promise<number>;
  /** Drop items from the old end of a push() list while their `field` (an ISO time string, compared as text) is before
   * `before`; stops at the first item that is newer or has no such field. Returns how many went. The audit log's time
   * window (src/core/auth.ts). On Redis it runs as one script, so no item travels over the network. */
  trimListOlder(key: string, field: string, before: string): Promise<number>;
  /** A value written by setIfVersion, with its version (0 and null when the key is absent). Only for keys written that way. */
  getVersioned(key: string): Promise<{ value: unknown; version: number }>;
  /** Only the version of a key written by setIfVersion (0 when absent): a cheap "has it moved?" without the value. */
  version(key: string): Promise<number>;
  /** version() of several keys in one command (one EVAL on Redis): the watch's per-tick "has anything moved?". */
  versions(keys: string[]): Promise<number[]>;
  /** Compare-and-set: writes `value` at version + 1 only if the key is still at `version` (0: absent), in one step.
   * False when another writer got there first: re-read and retry. The thesis ledger's only write (src/thesis/store.ts). */
  setIfVersion(key: string, version: number, value: unknown): Promise<boolean>;
  /** A hash of JSON values (the signal queue's payloads, src/watch/queue.ts): set fields, read some, drop some, list the
   * field names. Never on a key written by setIfVersion. */
  hset(key: string, entries: Record<string, unknown>): Promise<void>;
  hmget(key: string, fields: string[]): Promise<unknown[]>;
  hdel(key: string, fields: string[]): Promise<void>;
  hkeys(key: string): Promise<string[]>;
}

/** Fields per HSET / HMGET / HDEL call, so no one request carries a whole store. */
export const HASH_CHUNK = 100;
const chunks = <T>(xs: T[], n = HASH_CHUNK) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/** hset / hmget / hdel / hkeys for stores that keep a hash as one JSON object. */
const objOf = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
async function hashSet(kv: Pick<Kv, "get" | "set">, key: string, entries: Record<string, unknown>) {
  await kv.set(key, { ...objOf(await kv.get(key)), ...entries });
}
async function hashDel(kv: Pick<Kv, "get" | "set">, key: string, fields: string[]) {
  const o = { ...objOf(await kv.get(key)) };
  for (const f of fields) delete o[f];
  await kv.set(key, o);
}

/** The Redis side of setIfVersion: a hash {v, doc}, checked and written in one Lua call (Upstash runs EVAL atomically). */
export const CAS_SCRIPT = "local cur = redis.call('HGET', KEYS[1], 'v') if (cur or '0') ~= ARGV[1] then return 0 end redis.call('HSET', KEYS[1], 'v', ARGV[2], 'doc', ARGV[3]) return 1";

/** versions() on Redis: each key's 'v' field, '0' when the key or field is missing (a nil would cut the reply short). */
export const VERSIONS_SCRIPT = "local r = {} for i, k in ipairs(KEYS) do r[i] = redis.call('HGET', k, 'v') or '0' end return r";

/** trimListOlder() on Redis: pop the tail while its JSON field (found by pattern; ARGV[1] is a plain [a-z_] name) is
 * older than ARGV[2]. An ISO time compares as text. */
export const TRIM_OLDER_SCRIPT =
  "local n = 0 while true do local v = redis.call('LINDEX', KEYS[1], -1) if not v then break end local t = string.match(v, '\"' .. ARGV[1] .. '\":\"([^\"]+)\"') if t and t < ARGV[2] then redis.call('RPOP', KEYS[1]) n = n + 1 else break end end return n";

/** renewIf and delIf on Redis: compare the stored text with the caller's, then act, in one script. */
export const RENEW_IF_SCRIPT = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) else return 0 end";
export const DEL_IF_SCRIPT = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

/** Only plain field names go into the script's pattern. */
const FIELD_NAME = /^[a-z_]{1,32}$/;

/** trimListOlder() for stores that keep a list as one JSON array (newest first). */
async function trimArrayOlder(kv: Pick<Kv, "get" | "set">, key: string, field: string, before: string) {
  const v = await kv.get(key);
  if (!Array.isArray(v)) return 0;
  let end = v.length;
  while (end > 0) {
    const t = (v[end - 1] as Record<string, unknown> | null)?.[field];
    if (typeof t === "string" && t < before) end--;
    else break;
  }
  if (end === v.length) return 0;
  await kv.set(key, v.slice(0, end));
  return v.length - end;
}

/** Longest one storage call may take, so a hung store fails the request instead of holding it to the function's limit. */
export const REDIS_TIMEOUT_MS = 10_000;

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
  /** Bytes sent and received by every RedisKv in this process since it started (request and response bodies): what
   * Upstash bills as bandwidth, give or take headers. The hourly budget lines read them (src/watch/service.ts,
   * src/server/main.ts). */
  static bytesOut = 0;
  static bytesIn = 0;
  /** The same bytes by key (prefix dropped; an EVAL counts under its first key), since the hourly budget line last
   * read them (storeBytes): which keys use the bandwidth. */
  static byKey = new Map<string, number>();
  #tally(args: string[], n: number) {
    const raw = args[0] === "EVAL" ? args[3] : args[1];
    if (!raw) return;
    const key = raw.startsWith(this.prefix) ? raw.slice(this.prefix.length) : raw;
    RedisKv.byKey.set(key, (RedisKv.byKey.get(key) ?? 0) + n);
  }
  async #cmd(args: string[]): Promise<unknown> {
    const req = JSON.stringify(args);
    RedisKv.bytesOut += req.length;
    this.#tally(args, req.length);
    const r = await this.fetchFn(this.url.replace(/\/+$/, ""), { method: "POST", headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" }, body: req, signal: AbortSignal.timeout(REDIS_TIMEOUT_MS) });
    const text = await r.text().catch(() => "");
    RedisKv.bytesIn += text.length;
    this.#tally(args, text.length);
    let body: { result?: unknown; error?: string } = {};
    try {
      body = JSON.parse(text) as typeof body;
    } catch {}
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
  async setNx(key: string, value: unknown, ttlMs: number) {
    return (await this.#cmd(["SET", this.prefix + key, JSON.stringify(value), "NX", "PX", String(Math.max(1, Math.round(ttlMs)))])) === "OK";
  }
  async del(key: string) {
    await this.#cmd(["DEL", this.prefix + key]);
  }
  async renewIf(key: string, value: unknown, ttlMs: number) {
    return Number(await this.#cmd(["EVAL", RENEW_IF_SCRIPT, "1", this.prefix + key, JSON.stringify(value), String(Math.max(1, Math.round(ttlMs)))])) === 1;
  }
  async delIf(key: string, value: unknown) {
    return Number(await this.#cmd(["EVAL", DEL_IF_SCRIPT, "1", this.prefix + key, JSON.stringify(value)])) === 1;
  }
  async incrBy(key: string, n: number, ttlMs: number) {
    const total = Number(await this.#cmd(["INCRBY", this.prefix + key, String(n)]));
    await this.#cmd(["PEXPIRE", this.prefix + key, String(Math.max(1, Math.round(ttlMs)))]);
    return total;
  }
  async incr(key: string) {
    return Number(await this.#cmd(["INCR", this.prefix + key]));
  }
  async list(key: string, n: number) {
    const v = await this.#cmd(["LRANGE", this.prefix + key, "0", String(Math.max(0, n - 1))]);
    return Array.isArray(v) ? v.flatMap((x) => (typeof x === "string" ? [JSON.parse(x)] : [])) : [];
  }
  async push(key: string, value: unknown, max: number) {
    await this.#cmd(["LPUSH", this.prefix + key, JSON.stringify(value)]);
    await this.#cmd(["LTRIM", this.prefix + key, "0", String(Math.max(0, max - 1))]);
  }
  async trimListOlder(key: string, field: string, before: string) {
    if (!FIELD_NAME.test(field)) throw new Error(`trimListOlder: field must be a plain name, got ${field}`);
    return Number(await this.#cmd(["EVAL", TRIM_OLDER_SCRIPT, "1", this.prefix + key, field, before])) || 0;
  }
  async getVersioned(key: string) {
    const v = await this.#cmd(["HMGET", this.prefix + key, "v", "doc"]);
    const [ver, doc] = Array.isArray(v) ? v : [];
    return typeof doc === "string" ? { value: JSON.parse(doc) as unknown, version: Number(ver) || 0 } : { value: null, version: 0 };
  }
  async version(key: string) {
    return Number(await this.#cmd(["HGET", this.prefix + key, "v"])) || 0;
  }
  async versions(keys: string[]) {
    if (!keys.length) return [];
    const v = await this.#cmd(["EVAL", VERSIONS_SCRIPT, String(keys.length), ...keys.map((k) => this.prefix + k)]);
    return keys.map((_, i) => (Array.isArray(v) ? Number(v[i]) || 0 : 0));
  }
  async setIfVersion(key: string, version: number, value: unknown) {
    return Number(await this.#cmd(["EVAL", CAS_SCRIPT, "1", this.prefix + key, String(version), String(version + 1), JSON.stringify(value)])) === 1;
  }
  async hset(key: string, entries: Record<string, unknown>) {
    for (const part of chunks(Object.entries(entries))) await this.#cmd(["HSET", this.prefix + key, ...part.flatMap(([f, v]) => [f, JSON.stringify(v)])]);
  }
  async hmget(key: string, fields: string[]) {
    const out: unknown[] = [];
    for (const part of chunks(fields)) {
      const v = await this.#cmd(["HMGET", this.prefix + key, ...part]);
      out.push(...part.map((_, i) => (Array.isArray(v) && typeof v[i] === "string" ? JSON.parse(v[i]) : null)));
    }
    return out;
  }
  async hdel(key: string, fields: string[]) {
    for (const part of chunks(fields)) await this.#cmd(["HDEL", this.prefix + key, ...part]);
  }
  async hkeys(key: string) {
    const v = await this.#cmd(["HKEYS", this.prefix + key]);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  }
}

/** How FileKv keeps a versioned value: this wrapper, in the key's own file. */
const VER = "__version";
/** A FileKv compare-and-set lock older than this was left by a dead process and is cleared. */
const FILE_LOCK_STALE_MS = 10_000;

/** How FileKv writes a value that expires (setNx): this wrapper, in the key's own file. */
const EXPIRES = "__expiresAt";
const isExpiring = (v: unknown): v is { [EXPIRES]: number; value: unknown } => !!v && typeof v === "object" && typeof (v as Record<string, unknown>)[EXPIRES] === "number";

export class FileKv implements Kv {
  readonly kind = "file" as const;
  constructor(
    readonly journalPath: string,
    readonly clock: () => number = Date.now,
  ) {}
  #path(key: string) {
    return key === "journal" ? this.journalPath : this.journalPath.replace(/(\.json)?$/, `.${key.replace(/^journal:/, "")}.json`);
  }
  async get(key: string) {
    const p = this.#path(key);
    if (!existsSync(p)) return null;
    const v = JSON.parse(readFileSync(p, "utf8"));
    if (!isExpiring(v)) return v;
    return v[EXPIRES] > this.clock() ? v.value : null;
  }
  async setNx(key: string, value: unknown, ttlMs: number) {
    const p = this.#path(key);
    mkdirSync(dirname(p), { recursive: true });
    // An expired value is cleared first; then "wx" creates the file only if it is not there, in one step.
    const old = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
    if (isExpiring(old) && old[EXPIRES] <= this.clock()) rmSync(p, { force: true });
    try {
      writeFileSync(p, JSON.stringify({ [EXPIRES]: this.clock() + ttlMs, value }), { flag: "wx" });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  }
  async del(key: string) {
    rmSync(this.#path(key), { force: true });
  }
  /** Read and write with no await between them: atomic within the process (the file twin is for one machine). */
  async renewIf(key: string, value: unknown, ttlMs: number) {
    const p = this.#path(key);
    const old = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
    if (!isExpiring(old) || old[EXPIRES] <= this.clock() || JSON.stringify(old.value) !== JSON.stringify(value)) return false;
    writeFileSync(`${p}.tmp`, JSON.stringify({ [EXPIRES]: this.clock() + ttlMs, value: old.value }));
    renameSync(`${p}.tmp`, p);
    return true;
  }
  async delIf(key: string, value: unknown) {
    const p = this.#path(key);
    const old = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
    const cur = isExpiring(old) ? (old[EXPIRES] > this.clock() ? old.value : null) : old;
    if (cur == null || JSON.stringify(cur) !== JSON.stringify(value)) return false;
    rmSync(p, { force: true });
    return true;
  }
  /** Read and write with no await between them: atomic within the process (the file twin is for one machine). */
  async incrBy(key: string, n: number, ttlMs: number) {
    const p = this.#path(key);
    mkdirSync(dirname(p), { recursive: true });
    const old = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
    const live = isExpiring(old) && old[EXPIRES] > this.clock() ? Number(old.value) || 0 : 0;
    const total = live + n;
    writeFileSync(`${p}.tmp`, JSON.stringify({ [EXPIRES]: this.clock() + ttlMs, value: total }));
    renameSync(`${p}.tmp`, p);
    return total;
  }
  /** Read and write with no await between them: atomic within the process (the file twin is for one machine). */
  async incr(key: string) {
    const p = this.#path(key);
    mkdirSync(dirname(p), { recursive: true });
    const total = (existsSync(p) ? Number(JSON.parse(readFileSync(p, "utf8"))) || 0 : 0) + 1;
    writeFileSync(`${p}.tmp`, JSON.stringify(total));
    renameSync(`${p}.tmp`, p);
    return total;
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
  trimListOlder(key: string, field: string, before: string) {
    return trimArrayOlder(this, key, field, before);
  }
  async getVersioned(key: string) {
    const v = await this.get(key);
    return v && typeof v === "object" && typeof (v as Record<string, unknown>)[VER] === "number" ? { value: (v as { value: unknown }).value, version: (v as Record<string, number>)[VER]! } : { value: null, version: 0 };
  }
  async version(key: string) {
    return (await this.getVersioned(key)).version;
  }
  versions(keys: string[]) {
    return Promise.all(keys.map((k) => this.version(k)));
  }
  async hset(key: string, entries: Record<string, unknown>) {
    if (Object.keys(entries).length) await hashSet(this, key, entries);
  }
  async hmget(key: string, fields: string[]) {
    const o = objOf(await this.get(key));
    return fields.map((f) => o[f] ?? null);
  }
  async hdel(key: string, fields: string[]) {
    if (fields.length) await hashDel(this, key, fields);
  }
  async hkeys(key: string) {
    return Object.keys(objOf(await this.get(key)));
  }
  /** Other processes (the watch, a dev server) may share the file: a lock file makes check-and-write one step. The lock
   * is written whole to a temp file and hard-linked into place (link fails if it exists), so no reader sees it empty. */
  async setIfVersion(key: string, version: number, value: unknown) {
    const p = this.#path(key);
    mkdirSync(dirname(p), { recursive: true });
    const lock = `${p}.lock`;
    const mine = `${lock}.${process.pid}.${randomUUID()}`;
    writeFileSync(mine, String(this.clock()));
    try {
      linkSync(mine, lock);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // A lost race. Stale only when its stamp reads as a real time older than the window; a lock released meanwhile
      // (ENOENT) or unreadable is left alone.
      let at = 0;
      try {
        at = Number(readFileSync(lock, "utf8"));
      } catch {}
      if (Number.isFinite(at) && at > 0 && this.clock() - at > FILE_LOCK_STALE_MS) rmSync(lock, { force: true });
      return false;
    } finally {
      rmSync(mine, { force: true });
    }
    try {
      if ((await this.getVersioned(key)).version !== version) return false;
      await this.set(key, { [VER]: version + 1, value });
      return true;
    } finally {
      rmSync(lock, { force: true });
    }
  }
}

export class MemoryKv implements Kv {
  readonly kind = "memory" as const;
  readonly m = new Map<string, string>();
  readonly expires = new Map<string, number>();
  constructor(readonly clock: () => number = Date.now) {}
  async get(key: string) {
    if ((this.expires.get(key) ?? Infinity) <= this.clock()) await this.del(key);
    const v = this.m.get(key);
    return v == null ? null : JSON.parse(v);
  }
  async set(key: string, value: unknown) {
    this.m.set(key, JSON.stringify(value));
    this.expires.delete(key);
  }
  async setNx(key: string, value: unknown, ttlMs: number) {
    if ((this.expires.get(key) ?? Infinity) <= this.clock()) this.m.delete(key);
    if (this.m.has(key)) return false;
    this.m.set(key, JSON.stringify(value));
    this.expires.set(key, this.clock() + ttlMs);
    return true;
  }
  async del(key: string) {
    this.m.delete(key);
    this.expires.delete(key);
  }
  async renewIf(key: string, value: unknown, ttlMs: number) {
    if ((this.expires.get(key) ?? Infinity) <= this.clock()) this.m.delete(key);
    if (this.m.get(key) !== JSON.stringify(value)) return false;
    this.expires.set(key, this.clock() + ttlMs);
    return true;
  }
  async delIf(key: string, value: unknown) {
    if ((this.expires.get(key) ?? Infinity) <= this.clock()) this.m.delete(key);
    if (this.m.get(key) !== JSON.stringify(value)) return false;
    await this.del(key);
    return true;
  }
  async incrBy(key: string, n: number, ttlMs: number) {
    // No await between the read and the write: atomic within the process.
    const live = (this.expires.get(key) ?? Infinity) > this.clock() ? Number(this.m.get(key)) || 0 : 0;
    const total = live + n;
    this.m.set(key, JSON.stringify(total));
    this.expires.set(key, this.clock() + ttlMs);
    return total;
  }
  async incr(key: string) {
    // No await between the read and the write: atomic within the process.
    const live = (this.expires.get(key) ?? Infinity) > this.clock() ? Number(this.m.get(key)) || 0 : 0;
    this.m.set(key, JSON.stringify(live + 1));
    this.expires.delete(key);
    return live + 1;
  }
  async list(key: string, n: number) {
    const v = await this.get(key);
    return Array.isArray(v) ? v.slice(0, n) : [];
  }
  push(key: string, value: unknown, max: number) {
    return pushArray(this, key, value, max);
  }
  trimListOlder(key: string, field: string, before: string) {
    return trimArrayOlder(this, key, field, before);
  }
  readonly vers = new Map<string, number>();
  async getVersioned(key: string) {
    const v = this.m.get(key);
    return v == null ? { value: null, version: 0 } : { value: JSON.parse(v) as unknown, version: this.vers.get(key) ?? 0 };
  }
  async version(key: string) {
    return this.m.has(key) ? (this.vers.get(key) ?? 0) : 0;
  }
  async versions(keys: string[]) {
    return Promise.all(keys.map((k) => this.version(k)));
  }
  async hset(key: string, entries: Record<string, unknown>) {
    if (Object.keys(entries).length) await hashSet(this, key, entries);
  }
  async hmget(key: string, fields: string[]) {
    const o = objOf(await this.get(key));
    return fields.map((f) => o[f] ?? null);
  }
  async hdel(key: string, fields: string[]) {
    if (fields.length) await hashDel(this, key, fields);
  }
  async hkeys(key: string) {
    return Object.keys(objOf(await this.get(key)));
  }
  /** Check and write with no await between them: atomic within the process. */
  async setIfVersion(key: string, version: number, value: unknown) {
    if ((this.m.has(key) ? (this.vers.get(key) ?? 0) : 0) !== version) return false;
    this.m.set(key, JSON.stringify(value));
    this.vers.set(key, version + 1);
    return true;
  }
}

/** "store 1.2 MB out, 3.4 MB in (top: signals:queue 2.1 MB, …)": what RedisKv moved since the given totals (all of this process's Redis stores), or ""
 * when nothing went to Redis. Upstash's free tier caps bandwidth at 10 GB a month, about 13.7 MB an hour. */
export function storeBytes(out0: number, in0: number): string {
  const o = RedisKv.bytesOut - out0, i = RedisKv.bytesIn - in0;
  const top = [...RedisKv.byKey].sort((a, b) => b[1] - a[1]).slice(0, 3);
  RedisKv.byKey.clear();
  if (!o && !i) return "";
  const mb = (n: number) => `${(n / 1e6).toFixed(n < 1e5 ? 2 : 1)} MB`;
  return `store ${mb(o)} out, ${mb(i)} in${top.length ? ` (top: ${top.map(([k, n]) => `${k} ${mb(n)}`).join(", ")})` : ""}`;
}

/** SQLite when KV_SQLITE names a file (an always-on host with a disk: it wins over any Upstash env left on the host);
 * Redis when its env is set; files otherwise, except on Vercel, where files vanish and that's an error. */
export function kvFromEnv(env: Record<string, string | undefined>): Kv {
  const sqlite = env.KV_SQLITE?.trim();
  if (sqlite) {
    if (env.VERCEL) throw new Error("KV_SQLITE is for a host with its own disk: a Vercel function's files vanish. Remove it from this Vercel project.");
    // Loaded here, not imported at the top: the web app's typecheck reaches this file through shared types and has no
    // bun:sqlite. Bun's require loads the ES module synchronously.
    const { SqliteKv } = require("./sqlite-kv.ts") as { SqliteKv: new (path: string) => Kv };
    return new SqliteKv(sqlite);
  }
  const url = (env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || "").trim();
  const token = (env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || "").trim();
  if (url && token) return new RedisKv(url, token);
  if (env.VERCEL) throw new Error("No storage: add Upstash Redis to this Vercel project (Storage tab), then redeploy.");
  return new FileKv(env.JOURNAL_DATA?.trim() || "data/journal.json");
}

/** The counter bumped on every write of "journal". */
export const JOURNAL_VER_KEY = "journal:ver";

/** The journal's version: one small command, 0 before the first counted write. A reader that caches the journal
 * fetches it again only when this moved. Read it before the document: a write lands the document first, then bumps. */
export async function journalVersion(kv: Kv): Promise<number> {
  return Number(await kv.get(JOURNAL_VER_KEY)) || 0;
}

/** The one way "journal" is written: the document, then the version, in that order, so a reader that saw the new
 * version always gets the new document (one that reads the old version with the new document only fetches again). */
export async function writeJournal(kv: Kv, d: JournalData): Promise<void> {
  await kv.set("journal", d);
  await kv.incr(JOURNAL_VER_KEY);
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
  /** Read, apply a change, save it. A change that leaves the document as it was (same JSON) writes nothing and leaves
   * the version where it was. */
  update<T>(fn: (d: JournalData) => T): Promise<T> {
    const run = this.#chain.then(async () => {
      const d = await this.read();
      const before = JSON.stringify(d);
      const out = fn(d);
      if (JSON.stringify(d) !== before) await writeJournal(this.kv, d);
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
