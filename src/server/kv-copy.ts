// Copy the store between Upstash Redis and the server's SQLite file (src/journal/sqlite-kv.ts), either way:
//   bun run src/server/kv-copy.ts --from upstash --to sqlite [--sqlite /data/kv/store.db] [--dry-run]
//   bun run src/server/kv-copy.ts --from sqlite --to upstash [--sqlite /data/kv/store.db] [--dry-run]
// Upstash is read over its REST API with the env RedisKv uses (KV_REST_API_URL / KV_REST_API_TOKEN, or
// UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN), keys under RedisKv's prefix (perp-radar:, --prefix to change).
// The SQLite file is --sqlite, else KV_SQLITE.
//
// Reading Upstash: SCAN (MATCH prefix*, COUNT 500), then TYPE for every key, then one command per key (GET and PTTL for a
// string, LRANGE 0 -1 for a list, HGETALL for a hash), all sent as pipelines, so a few hundred keys cost a handful of
// requests (Upstash still bills each command in a pipeline: about 3 per key). A hash with exactly the fields v and doc is
// RedisKv's versioned encoding (setIfVersion) and arrives as a versioned value at the same version. Sets, sorted sets and
// streams are skipped (the store writes none). Values travel as the stored JSON text, never parsed.
// Writing Upstash: the same encodings RedisKv reads (a versioned value as the hash {v, doc}); a list or hash is deleted
// and written whole, so running the copy twice leaves the same store. Nothing is ever deleted on the source side.
// Skipped both ways: leases (server:lease:*), locks (any key with "lock" in it, scan:run-lock among them) and the old
// file mirror (server:file:*): each belongs to the process that holds it, and a copied lease or lock would block the new
// host until it expired.
// --dry-run reads the source and prints what it would copy (counts per type, bytes, skipped keys) and writes nothing.
import { existsSync } from "node:fs";
import { SqliteKv, type RawEntry, type RawType } from "../journal/sqlite-kv.ts";

/** RedisKv's default prefix (src/journal/store.ts). */
export const UPSTASH_PREFIX = "perp-radar:";
/** Keys per SCAN reply asked for. */
const SCAN_COUNT = 500;
/** Commands per pipeline request, and the most JSON one request carries (a single bigger command still goes alone). */
const PIPE_MAX_CMDS = 200;
const PIPE_MAX_BYTES = 512 * 1024;
/** Values per RPUSH, fields per HSET, when writing Upstash. */
const WRITE_CHUNK = 100;
const PIPE_TIMEOUT_MS = 30_000;

/** Why a key is not copied, or null when it is (keys without the prefix). */
export function skipReason(key: string): string | null {
  if (key.startsWith("server:lease:")) return "lease";
  if (key.startsWith("server:file:")) return "file mirror";
  if (key.includes("lock")) return "lock";
  return null;
}

export type Upstash = { url: string; token: string; fetchFn?: typeof fetch };

export function upstashFromEnv(env: Record<string, string | undefined>): Upstash | null {
  const url = (env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || "").trim();
  const token = (env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || "").trim();
  return url && token ? { url, token } : null;
}

/** Send commands as pipelines (POST <url>/pipeline), in order, and return each result. Any command's error throws. */
export async function pipeline(u: Upstash, cmds: string[][], tally?: { commands: number; requests: number }): Promise<unknown[]> {
  const out: unknown[] = [];
  let i = 0;
  while (i < cmds.length) {
    const batch: string[][] = [];
    let bytes = 2;
    while (i < cmds.length && batch.length < PIPE_MAX_CMDS) {
      const n = JSON.stringify(cmds[i]).length + 1;
      if (batch.length && bytes + n > PIPE_MAX_BYTES) break;
      batch.push(cmds[i]!);
      bytes += n;
      i++;
    }
    const r = await (u.fetchFn ?? fetch)(`${u.url.replace(/\/+$/, "")}/pipeline`, {
      method: "POST",
      headers: { authorization: `Bearer ${u.token}`, "content-type": "application/json" },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(PIPE_TIMEOUT_MS),
    });
    const text = await r.text().catch(() => "");
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {}
    if (!r.ok || !Array.isArray(body)) throw new Error(`Upstash pipeline failed: ${(body as { error?: string } | null)?.error || r.status}`);
    if (tally) {
      tally.commands += batch.length;
      tally.requests++;
    }
    body.forEach((x: { result?: unknown; error?: string }, j) => {
      if (x?.error) throw new Error(`Upstash ${batch[j]![0]} ${batch[j]![1] ?? ""}: ${x.error}`);
      out.push(x?.result ?? null);
    });
  }
  return out;
}

export type Skipped = { key: string; why: string };
export type Read = { entries: RawEntry[]; skipped: Skipped[] };

/** Every key under `prefix` on Upstash, prefix dropped, as RawEntry. */
export async function readUpstash(u: Upstash, prefix = UPSTASH_PREFIX, now = Date.now(), tally = { commands: 0, requests: 0 }): Promise<Read> {
  const seen = new Set<string>();
  let cursor = "0";
  do {
    const [r] = await pipeline(u, [["SCAN", cursor, "MATCH", `${prefix}*`, "COUNT", String(SCAN_COUNT)]], tally);
    const [next, keys] = Array.isArray(r) ? (r as [string, string[]]) : ["0", []];
    for (const k of keys ?? []) seen.add(k);
    cursor = String(next);
  } while (cursor !== "0");

  const skipped: Skipped[] = [];
  const keys: string[] = [];
  for (const full of [...seen].sort()) {
    const key = full.slice(prefix.length);
    const why = full.startsWith(prefix) ? skipReason(key) : "outside the prefix";
    if (why) skipped.push({ key, why });
    else keys.push(key);
  }
  const types = (await pipeline(u, keys.map((k) => ["TYPE", prefix + k]), tally)).map(String);

  // One read per key, its results found by offset.
  const cmds: string[][] = [];
  const plan: { key: string; type: string; at: number }[] = [];
  keys.forEach((key, i) => {
    const type = types[i]!, k = prefix + key;
    if (type === "string") plan.push({ key, type, at: cmds.push(["GET", k], ["PTTL", k]) - 2 });
    else if (type === "list") plan.push({ key, type, at: cmds.push(["LRANGE", k, "0", "-1"]) - 1 });
    else if (type === "hash") plan.push({ key, type, at: cmds.push(["HGETALL", k]) - 1 });
    else skipped.push({ key, why: type === "none" ? "gone before it was read" : `unsupported type ${type}` });
  });
  const res = await pipeline(u, cmds, tally);

  const entries: RawEntry[] = [];
  for (const { key, type, at } of plan) {
    if (type === "string") {
      const v = res[at], pttl = Number(res[at + 1]);
      if (typeof v !== "string" || pttl === -2) {
        skipped.push({ key, why: "gone before it was read" });
        continue;
      }
      entries.push({ key, type: "string", value: v, expiresAt: pttl > 0 ? now + pttl : null });
    } else if (type === "list") {
      const v = res[at];
      const items = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
      if (!items.length) skipped.push({ key, why: "gone before it was read" });
      else entries.push({ key, type: "list", value: items, expiresAt: null });
    } else {
      const flat = Array.isArray(res[at]) ? (res[at] as string[]) : [];
      const h: Record<string, string> = {};
      for (let j = 0; j + 1 < flat.length; j += 2) h[flat[j]!] = flat[j + 1]!;
      const fields = Object.keys(h);
      if (!fields.length) skipped.push({ key, why: "gone before it was read" });
      else if (fields.length === 2 && "v" in h && "doc" in h && /^\d+$/.test(h.v!)) entries.push({ key, type: "versioned", value: h.doc!, version: Number(h.v), expiresAt: null });
      else entries.push({ key, type: "hash", value: h, expiresAt: null });
    }
  }
  return { entries, skipped };
}

/** The commands that write `entries` to Upstash under `prefix`, as RedisKv would read them back. */
export function upstashWrites(entries: RawEntry[], prefix = UPSTASH_PREFIX, now = Date.now()): string[][] {
  const cmds: string[][] = [];
  const parts = <T>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / WRITE_CHUNK) }, (_, i) => xs.slice(i * WRITE_CHUNK, (i + 1) * WRITE_CHUNK));
  for (const e of entries) {
    const k = prefix + e.key;
    const left = e.expiresAt == null ? null : e.expiresAt - now;
    if (left != null && left <= 0) continue;
    if (e.type === "string") {
      cmds.push(left == null ? ["SET", k, e.value] : ["SET", k, e.value, "PX", String(Math.max(1, Math.round(left)))]);
      continue;
    }
    cmds.push(["DEL", k]);
    if (e.type === "versioned") cmds.push(["HSET", k, "v", String(e.version), "doc", e.value]);
    else if (e.type === "list") for (const p of parts(e.value)) cmds.push(["RPUSH", k, ...p]);
    else for (const p of parts(Object.entries(e.value))) cmds.push(["HSET", k, ...p.flat()]);
    if (left != null) cmds.push(["PEXPIRE", k, String(Math.max(1, Math.round(left)))]);
  }
  return cmds;
}

export function readSqlite(kv: SqliteKv): Read {
  const entries: RawEntry[] = [];
  const skipped: Skipped[] = [];
  for (const e of kv.listRaw()) {
    const why = skipReason(e.key);
    if (why) skipped.push({ key: e.key, why });
    else entries.push(e);
  }
  return { entries, skipped };
}

export type Side = "upstash" | "sqlite";
export type CopyReport = {
  from: Side;
  to: Side;
  dryRun: boolean;
  counts: Record<RawType, number>;
  keys: number;
  bytes: number;
  skipped: Skipped[];
  /** Upstash commands and requests sent, both ways. */
  commands: number;
  requests: number;
};

/** Stored bytes of an entry: key plus value text (UTF-8). */
const entryBytes = (e: RawEntry) => {
  const b = (s: string) => Buffer.byteLength(s, "utf8");
  const v = e.type === "list" ? e.value.reduce((s, x) => s + b(x), 0) : e.type === "hash" ? Object.entries(e.value).reduce((s, [f, x]) => s + b(f) + b(x), 0) : b(e.value);
  return b(e.key) + v;
};

export async function copyKv(o: { from: Side; to: Side; upstash: Upstash | null; sqlite: SqliteKv | string | null; prefix?: string; dryRun?: boolean; now?: number }): Promise<CopyReport> {
  if (o.from === o.to) throw new Error(`--from and --to are both ${o.from}`);
  const prefix = o.prefix ?? UPSTASH_PREFIX;
  const now = o.now ?? Date.now();
  if (!o.upstash) throw new Error("No Upstash env: set KV_REST_API_URL and KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN).");
  if (!o.sqlite) throw new Error("No SQLite file: pass --sqlite <path> or set KV_SQLITE.");
  if (typeof o.sqlite === "string" && o.from === "sqlite" && !existsSync(o.sqlite)) throw new Error(`No SQLite file at ${o.sqlite}`);
  const tally = { commands: 0, requests: 0 };
  // A path is opened only when used (a dry run into SQLite creates no file), and closed here.
  const own: { kv: SqliteKv | null } = { kv: null };
  const sqlite = () => (typeof o.sqlite === "string" ? (own.kv ??= new SqliteKv(o.sqlite)) : o.sqlite!);
  try {
    const read = o.from === "upstash" ? await readUpstash(o.upstash, prefix, now, tally) : readSqlite(sqlite());
    if (!o.dryRun) {
      if (o.to === "sqlite") sqlite().importMany(read.entries);
      else await pipeline(o.upstash, upstashWrites(read.entries, prefix, now), tally);
    }
    const counts: Record<RawType, number> = { string: 0, list: 0, hash: 0, versioned: 0 };
    for (const e of read.entries) counts[e.type]++;
    return { from: o.from, to: o.to, dryRun: !!o.dryRun, counts, keys: read.entries.length, bytes: read.entries.reduce((s, e) => s + entryBytes(e), 0), skipped: read.skipped, commands: tally.commands, requests: tally.requests };
  } finally {
    own.kv?.close();
  }
}

export function formatReport(r: CopyReport): string {
  const kb = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} MB` : `${(n / 1e3).toFixed(1)} KB`);
  const lines = [
    `${r.dryRun ? "dry run: would copy" : "copied"} ${r.keys} keys ${r.from} -> ${r.to}: ${r.counts.string} string, ${r.counts.list} list, ${r.counts.hash} hash, ${r.counts.versioned} versioned; ${kb(r.bytes)}`,
    `upstash: ${r.commands} commands in ${r.requests} requests`,
    `skipped ${r.skipped.length}${r.skipped.length ? ":" : ""}`,
    ...r.skipped.map((s) => `  ${s.key} (${s.why})`),
  ];
  return lines.join("\n");
}

function parseArgs(argv: string[]) {
  const o: { from?: string; to?: string; sqlite?: string; prefix?: string; dryRun: boolean } = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const val = () => {
      const v = argv[++i];
      if (!v) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--from") o.from = val();
    else if (a === "--to") o.to = val();
    else if (a === "--sqlite") o.sqlite = val();
    else if (a === "--prefix") o.prefix = val();
    else if (a === "--dry-run") o.dryRun = true;
    else throw new Error(`unknown argument ${a}`);
  }
  const side = (s: string | undefined, name: string): Side => {
    if (s === "upstash" || s === "sqlite") return s;
    throw new Error(`${name} must be upstash or sqlite`);
  };
  return { from: side(o.from, "--from"), to: side(o.to, "--to"), sqlite: o.sqlite, prefix: o.prefix, dryRun: o.dryRun };
}

if (import.meta.main) {
  try {
    const env = process.env as Record<string, string | undefined>;
    const a = parseArgs(process.argv.slice(2));
    const r = await copyKv({ from: a.from, to: a.to, upstash: upstashFromEnv(env), sqlite: a.sqlite ?? env.KV_SQLITE?.trim() ?? null, prefix: a.prefix, dryRun: a.dryRun });
    console.log(formatReport(r));
  } catch (e) {
    console.error(`kv-copy: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
