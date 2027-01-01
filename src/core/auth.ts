// Agent API keys and the audit log. Keys are bearer tokens "tsk_<id>_<secret>"; only a SHA-256 of the whole key is
// stored (the key carries 192 random bits, so a fast hash is enough), under "agent:keys". A key that can place trades
// (trade:execute) holds trade scopes only, so it is always a separate key handed out on purpose.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Kv } from "../journal/store.ts";
import type { KeyLimits } from "../agent/key-limits.ts";
import { withLease } from "../exec/lock.ts";
import { formatTimeframe, tfEnv } from "../timeframe.ts";

export const SCOPES = ["journal:read", "journal:write", "trade:read", "trade:execute"] as const;
export type Scope = (typeof SCOPES)[number];

export type ApiKey = { id: string; name: string; hash: string; scopes: Scope[]; created_at: string; revoked_at: string | null; last_used_at?: string | null;
  /** The one desk account this key acts on (src/agent/reach.ts). Absent: not limited. */
  account?: string;
  /** Set while the owner has it paused: every call is refused until it is resumed. */
  paused_at?: string | null;
  /** What it may do inside what its account may do (src/agent/key-limits.ts). */
  limits?: KeyLimits };
/** What the owner paused for every agent, and for the routine's env key (AGENT_KEY), which has no record of its own. */
export type Paused = { all: string | null; routine: string | null };
export type KeyView = Omit<ApiKey, "hash">;

/** The id of a key made with KeyStore.create. */
export const KEY_ID = /^[0-9a-f]{10}$/;

const KEYS = "agent:keys";
const PAUSED = "agent:paused";
const AUDIT = "agent:audit";
/** When each key last opened the agent API: one small entry per key, so a call never rewrites the key list (a stale
 * rewrite could undo a revoke made at the same moment). */
const USED = "agent:key-used:";
export const AUDIT_MAX = 20_000;
/** How long an audit row is kept: AUDIT_KEEP, a timeframe (30d by default, 1d to 90d). The Agents page
 * shows a month of it; AUDIT_MAX still caps the count. */
export const AUDIT_KEEP_DEFAULT_MIN = 30 * 1440;
export const auditKeepMs = (env: Record<string, string | undefined> = process.env) => tfEnv(env, ["AUDIT_KEEP"], AUDIT_KEEP_DEFAULT_MIN, 1440, 90 * 1440) * 60_000;
/** The time window is applied at most once a day: the first audit() after this marker lapses trims the old end. */
const AUDIT_PRUNED = "agent:audit:pruned";
const AUDIT_PRUNE_EVERY_MS = 1440 * 60_000;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const view = ({ hash: _h, ...k }: ApiKey): KeyView => k;

export function checkScopes(scopes: string[]): Scope[] {
  const out = [...new Set(scopes.map((s) => s.trim()).filter(Boolean))];
  const bad = out.filter((s) => !SCOPES.includes(s as Scope));
  if (bad.length) throw new Error(`unknown scope ${bad.join(", ")}; use ${SCOPES.join(", ")}`);
  if (!out.length) throw new Error("give at least one scope");
  if (out.includes("trade:execute") && out.some((s) => s.startsWith("journal:"))) throw new Error("trade:execute goes on its own key: trade:read and trade:execute only");
  return out as Scope[];
}

/** A desk account id as a key holds it. */
export function checkAccount(v: unknown): string {
  const a = String(v ?? "").trim().toLowerCase();
  if (a === "paper") return "propr-paper";
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(a)) throw new Error("account: a desk account id such as propr-nung1btt, or paper");
  return a;
}

/** The account a new key is made with. One that can trade always has one. */
export function accountFor(scopes: string[], v: unknown): string | undefined {
  if (v != null && v !== "") return checkAccount(v);
  if (scopes.includes("trade:execute")) throw new Error("a key with trade:execute acts on one account: choose it");
  return undefined;
}

export class KeyStore {
  constructor(readonly kv: Kv) {}
  async all(): Promise<ApiKey[]> {
    const v = await this.kv.get(KEYS);
    return Array.isArray(v) ? (v as ApiKey[]) : [];
  }
  /** The keys without their hashes, each with when it last opened the agent API (null: never, or before this was kept). */
  async list(): Promise<KeyView[]> {
    const all = await this.all();
    const used = await Promise.all(all.map((k) => this.kv.get(USED + k.id).catch(() => null)));
    return all.map((k, i) => ({ ...view(k), last_used_at: typeof used[i] === "string" ? (used[i] as string) : (k.last_used_at ?? null) }));
  }
  /** A new key. The plain key is returned once and never stored. */
  async create(name: string, scopes: string[], account?: string, now = Date.now()): Promise<{ key: string; record: KeyView }> {
    const clean = name.trim().toLowerCase().replace(/[^a-z0-9_.\-]/g, "-").slice(0, 40);
    if (!clean) throw new Error("name the key after the agent that will hold it, e.g. claude");
    const sc = checkScopes(scopes);
    const id = randomBytes(5).toString("hex");
    const key = `tsk_${id}_${randomBytes(24).toString("base64url")}`;
    const rec: ApiKey = { id, name: clean, hash: sha(key), scopes: sc, created_at: new Date(now).toISOString(), revoked_at: null, ...(account ? { account: checkAccount(account) } : {}) };
    await this.#change(false, async () => this.kv.set(KEYS, [...(await this.all()), rec]));
    return { key, record: view(rec) };
  }
  async revoke(id: string, now = Date.now()): Promise<boolean> {
    return this.#change(true, async () => {
      const all = await this.all();
      const k = all.find((x) => x.id === id);
      if (!k || k.revoked_at) return false;
      k.revoked_at = new Date(now).toISOString();
      await this.kv.set(KEYS, all);
      return true;
    });
  }
  /** Tie a live key that has no account to one. It stays there: another account takes another key. */
  async tie(id: string, account: string): Promise<KeyView> {
    const to = checkAccount(account);
    return this.#change(false, async () => {
      const all = await this.all();
      const k = all.find((x) => x.id === id);
      if (!k || k.revoked_at) throw new Error("no such live key");
      if (k.account) throw new Error(`this key is already tied to ${k.account}: make a new key for another account`);
      k.account = to;
      await this.kv.set(KEYS, all);
      return view(k);
    });
  }
  /** Change one live key's record. */
  #edit(id: string, reduce: boolean, fn: (k: ApiKey) => void): Promise<KeyView> {
    return this.#change(reduce, async () => {
      const all = await this.all();
      const k = all.find((x) => x.id === id);
      if (!k || k.revoked_at) throw new Error("no such live key");
      fn(k);
      await this.kv.set(KEYS, all);
      return view(k);
    });
  }
  /** Pause a live key, or let it go on. A pause does not wait for ever on the lock. */
  pause(id: string, on: boolean, now = Date.now()): Promise<KeyView> {
    return this.#edit(id, on, (k) => void (k.paused_at = on ? (k.paused_at ?? new Date(now).toISOString()) : null));
  }
  setLimits(id: string, limits: KeyLimits | undefined): Promise<KeyView> {
    return this.#edit(id, false, (k) => void (limits ? (k.limits = limits) : delete k.limits));
  }
  async paused(): Promise<Paused> {
    const v = ((await this.kv.get(PAUSED)) ?? {}) as Partial<Paused>;
    return { all: v.all ?? null, routine: v.routine ?? null };
  }
  /** Pause every agent at once, or only the routine. A key paused on its own stays paused when all go on again. */
  pauseMany(what: keyof Paused, on: boolean, now = Date.now()): Promise<Paused> {
    return this.#change(on, async () => {
      const p = await this.paused();
      p[what] = on ? (p[what] ?? new Date(now).toISOString()) : null;
      await this.kv.set(PAUSED, p);
      return p;
    });
  }
  /** Why this key's calls are refused now, or null. */
  async heldBack(key: Pick<KeyView, "id" | "paused_at">, routine = false): Promise<string | null> {
    const p = await this.paused();
    if (p.all) return "Every agent is paused. The owner starts them again on the Agents page.";
    return key.paused_at || (routine && p.routine) ? "This key is paused. The owner starts it again on the Agents page." : null;
  }
  /** One change to the key list at a time, so a key made at the same moment never writes a revoked one back. A revoke does
   * not wait for ever on the lock. */
  #change<T>(revoke: boolean, fn: () => Promise<T>): Promise<T> {
    return withLease(this.kv, "lock:agent:keys", fn, { what: "changing the agent keys", waitMs: 5_000, ttlMs: 30_000, reduce: revoke });
  }
  /** The live key behind an Authorization header, or null. */
  async verify(header: string | null): Promise<KeyView | null> {
    const m = /^Bearer\s+(tsk_([0-9a-f]{10})_[A-Za-z0-9_\-]{20,})\s*$/.exec(header ?? "");
    if (!m) return null;
    const rec = (await this.all()).find((k) => k.id === m[2]);
    if (!rec || rec.revoked_at) return null;
    const a = Buffer.from(sha(m[1]!), "hex");
    const b = Buffer.from(rec.hash, "hex");
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    // Best effort: a failed write must not turn away a good key.
    await this.kv.set(USED + rec.id, new Date().toISOString()).catch(() => {});
    return view(rec);
  }
}

export type AuditRow = { at: string; key_id: string | null; key_name: string | null; via: "rest" | "mcp" | "cron" | "web" | "cli" | "algo"; tool: string; args: unknown; ok: boolean; status: number; result: unknown; ms: number };

const SECRET_KEYS = /key|token|secret|password|authorization/i;
/** Args and results as stored: secret-looking fields dropped, long text cut, the whole row kept small. */
export function redact(x: unknown, depth = 0): unknown {
  if (x == null || typeof x === "number" || typeof x === "boolean") return x;
  if (typeof x === "string") return x.replace(/pk_(live|test)_[A-Za-z0-9_\-]+/g, "pk_***").replace(/tsk_[0-9a-f]{10}_[A-Za-z0-9_\-]+/g, "tsk_***").slice(0, 2000);
  if (depth > 6) return "…";
  // 120 = the order ids of the largest ladder (20 rungs of 6 orders); the row as a whole is cut in audit().
  if (Array.isArray(x)) return x.slice(0, 120).map((v) => redact(v, depth + 1));
  if (typeof x === "object") return Object.fromEntries(Object.entries(x as Record<string, unknown>).map(([k, v]) => [k, SECRET_KEYS.test(k) && typeof v === "string" ? "***" : redact(v, depth + 1)]));
  return String(x);
}

export async function audit(kv: Kv, row: AuditRow): Promise<void> {
  let result = redact(row.result);
  if (JSON.stringify(result ?? null).length > 8000) {
    // A long answer is cut, but never what says which orders exist at the venue.
    const r = (result && typeof result === "object" && !Array.isArray(result) ? result : {}) as Record<string, unknown>;
    const keep = Object.fromEntries(["status", "reasons", "error", "order_ids", "order_id", "journal_error"].flatMap((k) => (r[k] === undefined ? [] : [[k, r[k]]])));
    result = { truncated: true, ...keep, preview: JSON.stringify(result).slice(0, 8000) };
  }
  try {
    await kv.push(AUDIT, { ...row, args: redact(row.args), result }, AUDIT_MAX);
  } catch (e) {
    // The call already happened; a failed log line must not turn it into an error. It still reaches the function log.
    console.error("audit log write failed:", e instanceof Error ? e.message : e, JSON.stringify({ ...row, result: undefined }));
    return;
  }
  await pruneAudit(kv, Date.parse(row.at) || Date.now());
}

/** Rows older than the AUDIT_KEEP window leave the log's old end, once a day. A failure is logged and never fails the call. */
export async function pruneAudit(kv: Kv, now: number, keepMs = auditKeepMs()): Promise<number> {
  try {
    if (!(await kv.setNx(AUDIT_PRUNED, { at: new Date(now).toISOString() }, AUDIT_PRUNE_EVERY_MS))) return 0;
    const gone = await kv.trimListOlder(AUDIT, "at", new Date(now - keepMs).toISOString());
    if (gone) console.log(`audit log: dropped ${gone} row(s) older than ${formatTimeframe(keepMs / 60_000)}`);
    return gone;
  } catch (e) {
    console.error("audit log prune failed:", e instanceof Error ? e.message : e);
    return 0;
  }
}

export const readAudit = (kv: Kv, n = 100) => kv.list(AUDIT, n);

/** A key made or revoked by hand (the desk's Agent keys page, or `bun run agent key`), in the same audit log. Never the
 * plain key: the row holds the id, the name and the scopes. */
export async function auditKeyChange(kv: Kv, via: "web" | "cli", action: "key_create" | "key_revoke" | "key_account" | "key_pause" | "key_resume" | "key_limits" | "keys_pause" | "keys_resume", rec: { id: string; name: string | null; scopes?: Scope[]; account?: string }, ok = true): Promise<void> {
  await audit(kv, { at: new Date().toISOString(), key_id: rec.id, key_name: rec.name, via, tool: action, args: { name: rec.name, ...(rec.scopes ? { scopes: rec.scopes } : {}), ...(rec.account ? { account: rec.account } : {}) }, ok, status: ok ? 200 : 404, result: { id: rec.id }, ms: 0 });
}
