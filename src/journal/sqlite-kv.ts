// The store as one SQLite file on the server's own disk (KV_SQLITE, /data/kv/store.db on Ample): every Kv method is one
// synchronous transaction, so it is atomic within the process (no await between a read and its write) and across
// processes (BEGIN IMMEDIATE takes the write lock before the read; WAL lets readers go on meanwhile; busy_timeout waits
// for a held lock instead of failing). It replaces FileKv's read-modify-write on whole JSON files and Upstash's
// per-command bill. bun:sqlite is built into Bun: no dependency, no service, $0. Three tables:
//   kv       one row per key: its type (string, list, hash, versioned), the JSON text of a string or versioned value,
//            the version of a versioned one, and when it expires (ms, null: never)
//   kv_list  a list's items, oldest first by id (push() appends; the newest has the highest id)
//   kv_hash  a hash's fields, in the order they were first set
// Values are stored as the JSON text RedisKv sends, so a copy to or from Upstash (src/server/kv-copy.ts) moves the same
// bytes. An expired key reads as absent; a write that touches it clears it, and a write clears every expired key at
// most once a minute.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Kv } from "./store.ts";

export type RawType = "string" | "list" | "hash" | "versioned";
/** One key as stored, for copying between stores: values are the stored JSON text, never parsed. A list is newest
 * first (as list() reads it); expiresAt is in ms (null: never). */
export type RawEntry =
  | { key: string; type: "string"; value: string; expiresAt: number | null }
  | { key: string; type: "list"; value: string[]; expiresAt: number | null }
  | { key: string; type: "hash"; value: Record<string, string>; expiresAt: number | null }
  | { key: string; type: "versioned"; value: string; version: number; expiresAt: number | null };

type Row = { type: RawType; value: string | null; version: number; expires_at: number | null };

/** How often a write also clears every expired key. */
const SWEEP_EVERY_MS = 60_000;
/** How long a call waits for another process's write lock before it fails. */
const BUSY_TIMEOUT_MS = 5_000;

/** Only plain field names, as RedisKv's trim script requires (store.ts). */
const FIELD_NAME = /^[a-z_]{1,32}$/;

const ttl = (ms: number) => Math.max(1, Math.round(ms));

export class SqliteKv implements Kv {
  readonly kind = "sqlite" as const;
  readonly db: Database;
  #tx: { deferred: (fn: () => unknown) => unknown; immediate: (fn: () => unknown) => unknown };
  #sweptAt = 0;

  constructor(
    readonly path: string,
    readonly clock: () => number = Date.now,
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, type TEXT NOT NULL, value TEXT, version INTEGER NOT NULL DEFAULT 0, expires_at INTEGER);
      CREATE INDEX IF NOT EXISTS kv_expires ON kv (expires_at) WHERE expires_at IS NOT NULL;
      CREATE TABLE IF NOT EXISTS kv_list (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS kv_list_key ON kv_list (key, id);
      CREATE TABLE IF NOT EXISTS kv_hash (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, UNIQUE (key, field));
    `);
    this.#tx = this.db.transaction((fn: () => unknown) => fn());
  }

  close() {
    this.db.close();
  }

  /** A read: one DEFERRED transaction, so a multi-statement read sees one snapshot. */
  #read<T>(fn: () => T): T {
    return this.#tx.deferred(fn) as T;
  }
  /** A write: BEGIN IMMEDIATE takes the write lock first, so the read inside it can't be raced by another process. */
  #write<T>(fn: () => T): T {
    return this.#tx.immediate(() => {
      const now = this.clock();
      if (now - this.#sweptAt >= SWEEP_EVERY_MS) {
        this.#sweptAt = now;
        this.db.query("DELETE FROM kv_list WHERE key IN (SELECT key FROM kv WHERE expires_at <= ?1)").run(now);
        this.db.query("DELETE FROM kv_hash WHERE key IN (SELECT key FROM kv WHERE expires_at <= ?1)").run(now);
        this.db.query("DELETE FROM kv WHERE expires_at <= ?1").run(now);
      }
      return fn();
    }) as T;
  }

  /** The key's row if it is there and not expired (no write: safe in a read). */
  #peek(key: string): Row | null {
    const r = this.db.query("SELECT type, value, version, expires_at FROM kv WHERE key = ?1").get(key) as Row | null;
    return r && (r.expires_at == null || r.expires_at > this.clock()) ? r : null;
  }
  /** #peek inside a write, clearing an expired key on the way. */
  #live(key: string): Row | null {
    const r = this.db.query("SELECT type, value, version, expires_at FROM kv WHERE key = ?1").get(key) as Row | null;
    if (r && r.expires_at != null && r.expires_at <= this.clock()) {
      this.#drop(key);
      return null;
    }
    return r;
  }
  #drop(key: string) {
    this.db.query("DELETE FROM kv_list WHERE key = ?1").run(key);
    this.db.query("DELETE FROM kv_hash WHERE key = ?1").run(key);
    this.db.query("DELETE FROM kv WHERE key = ?1").run(key);
  }
  /** Make the key a fresh row of `type` (any other type it held goes, list items and hash fields with it). */
  #put(key: string, type: RawType, value: string | null, version: number, expiresAt: number | null) {
    this.db.query("DELETE FROM kv_list WHERE key = ?1").run(key);
    this.db.query("DELETE FROM kv_hash WHERE key = ?1").run(key);
    this.db.query("INSERT OR REPLACE INTO kv (key, type, value, version, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)").run(key, type, value, version, expiresAt);
  }
  /** A list or hash row for `key`, made when absent; a key of another type is replaced, as FileKv and MemoryKv do. */
  #container(key: string, type: "list" | "hash") {
    const r = this.#live(key);
    if (r?.type === type) return;
    this.#put(key, type, null, 0, null);
  }
  #listItems(key: string, n?: number): string[] {
    const rows = (n == null
      ? this.db.query("SELECT value FROM kv_list WHERE key = ?1 ORDER BY id DESC").all(key)
      : this.db.query("SELECT value FROM kv_list WHERE key = ?1 ORDER BY id DESC LIMIT ?2").all(key, n)) as { value: string }[];
    return rows.map((r) => r.value);
  }
  #hashEntries(key: string): [string, string][] {
    return (this.db.query("SELECT field, value FROM kv_hash WHERE key = ?1 ORDER BY id").all(key) as { field: string; value: string }[]).map((r) => [r.field, r.value]);
  }

  async get(key: string) {
    return this.#read(() => {
      const r = this.#peek(key);
      if (!r) return null;
      if (r.type === "list") return this.#listItems(key).map((v) => JSON.parse(v) as unknown);
      if (r.type === "hash") return Object.fromEntries(this.#hashEntries(key).map(([f, v]) => [f, JSON.parse(v) as unknown]));
      return r.value == null ? null : (JSON.parse(r.value) as unknown);
    });
  }
  async set(key: string, value: unknown) {
    const text = JSON.stringify(value);
    this.#write(() => this.#put(key, "string", text, 0, null));
  }
  async setNx(key: string, value: unknown, ttlMs: number) {
    const text = JSON.stringify(value);
    return this.#write(() => {
      if (this.#live(key)) return false;
      this.#put(key, "string", text, 0, this.clock() + ttl(ttlMs));
      return true;
    });
  }
  async del(key: string) {
    this.#write(() => this.#drop(key));
  }
  async renewIf(key: string, value: unknown, ttlMs: number) {
    const text = JSON.stringify(value);
    return this.#write(() => {
      const r = this.#live(key);
      if (r?.type !== "string" || r.value !== text) return false;
      this.db.query("UPDATE kv SET expires_at = ?2 WHERE key = ?1").run(key, this.clock() + ttl(ttlMs));
      return true;
    });
  }
  async delIf(key: string, value: unknown) {
    const text = JSON.stringify(value);
    return this.#write(() => {
      const r = this.#live(key);
      if (r?.type !== "string" || r.value !== text) return false;
      this.#drop(key);
      return true;
    });
  }
  #counter(key: string): number {
    const r = this.#live(key);
    return r?.type === "string" && r.value != null ? Number(JSON.parse(r.value)) || 0 : 0;
  }
  async incrBy(key: string, n: number, ttlMs: number) {
    return this.#write(() => {
      const total = this.#counter(key) + n;
      this.#put(key, "string", JSON.stringify(total), 0, this.clock() + ttl(ttlMs));
      return total;
    });
  }
  async incr(key: string) {
    return this.#write(() => {
      const total = this.#counter(key) + 1;
      this.#put(key, "string", JSON.stringify(total), 0, null);
      return total;
    });
  }
  async list(key: string, n: number) {
    return this.#read(() => (this.#peek(key)?.type === "list" ? this.#listItems(key, Math.max(0, n)).map((v) => JSON.parse(v) as unknown) : []));
  }
  async push(key: string, value: unknown, max: number) {
    const text = JSON.stringify(value);
    this.#write(() => {
      this.#container(key, "list");
      this.db.query("INSERT INTO kv_list (key, value) VALUES (?1, ?2)").run(key, text);
      const keep = Math.max(0, Math.floor(max));
      if (keep === 0) return this.#drop(key);
      // Everything at or below the id of the (keep+1)-th newest goes.
      this.db.query("DELETE FROM kv_list WHERE key = ?1 AND id <= (SELECT id FROM kv_list WHERE key = ?1 ORDER BY id DESC LIMIT 1 OFFSET ?2)").run(key, keep);
    });
  }
  async trimListOlder(key: string, field: string, before: string) {
    if (!FIELD_NAME.test(field)) throw new Error(`trimListOlder: field must be a plain name, got ${field}`);
    return this.#write(() => {
      if (this.#live(key)?.type !== "list") return 0;
      let last: number | null = null;
      let n = 0;
      for (const row of this.db.query("SELECT id, value FROM kv_list WHERE key = ?1 ORDER BY id ASC").iterate(key) as Iterable<{ id: number; value: string }>) {
        let t: unknown;
        try {
          const v = JSON.parse(row.value) as unknown;
          t = v && typeof v === "object" ? (v as Record<string, unknown>)[field] : undefined;
        } catch {}
        if (typeof t === "string" && t < before) {
          last = row.id;
          n++;
        } else break;
      }
      if (last == null) return 0;
      this.db.query("DELETE FROM kv_list WHERE key = ?1 AND id <= ?2").run(key, last);
      if (!this.db.query("SELECT 1 FROM kv_list WHERE key = ?1 LIMIT 1").get(key)) this.#drop(key);
      return n;
    });
  }
  async getVersioned(key: string) {
    return this.#read(() => {
      const r = this.#peek(key);
      return r?.type === "versioned" && r.value != null ? { value: JSON.parse(r.value) as unknown, version: r.version } : { value: null, version: 0 };
    });
  }
  async version(key: string) {
    return this.#read(() => {
      const r = this.#peek(key);
      return r?.type === "versioned" ? r.version : 0;
    });
  }
  async versions(keys: string[]) {
    if (!keys.length) return [];
    return this.#read(() =>
      keys.map((k) => {
        const r = this.#peek(k);
        return r?.type === "versioned" ? r.version : 0;
      }),
    );
  }
  /** A key of another type reads as version 0, so writing at version 0 replaces it. */
  async setIfVersion(key: string, version: number, value: unknown) {
    const text = JSON.stringify(value);
    return this.#write(() => {
      const r = this.#live(key);
      const cur = r?.type === "versioned" ? r.version : 0;
      if (cur !== version) return false;
      this.#put(key, "versioned", text, version + 1, null);
      return true;
    });
  }
  async hset(key: string, entries: Record<string, unknown>) {
    const pairs = Object.entries(entries).map(([f, v]) => [f, JSON.stringify(v)] as const);
    if (!pairs.length) return;
    this.#write(() => {
      this.#container(key, "hash");
      const up = this.db.query("INSERT INTO kv_hash (key, field, value) VALUES (?1, ?2, ?3) ON CONFLICT (key, field) DO UPDATE SET value = excluded.value");
      for (const [f, v] of pairs) up.run(key, f, v);
    });
  }
  async hmget(key: string, fields: string[]) {
    return this.#read(() => {
      if (this.#peek(key)?.type !== "hash") return fields.map(() => null);
      const q = this.db.query("SELECT value FROM kv_hash WHERE key = ?1 AND field = ?2");
      return fields.map((f) => {
        const r = q.get(key, f) as { value: string } | null;
        return r ? (JSON.parse(r.value) as unknown) : null;
      });
    });
  }
  async hdel(key: string, fields: string[]) {
    if (!fields.length) return;
    this.#write(() => {
      if (this.#live(key)?.type !== "hash") return;
      const del = this.db.query("DELETE FROM kv_hash WHERE key = ?1 AND field = ?2");
      for (const f of fields) del.run(key, f);
      // An emptied hash is gone, as on Redis.
      if (!this.db.query("SELECT 1 FROM kv_hash WHERE key = ?1 LIMIT 1").get(key)) this.#drop(key);
    });
  }
  async hkeys(key: string) {
    return this.#read(() => (this.#peek(key)?.type === "hash" ? (this.db.query("SELECT field FROM kv_hash WHERE key = ?1 ORDER BY id").all(key) as { field: string }[]).map((r) => r.field) : []));
  }

  // Copying (src/server/kv-copy.ts): raw stored text in and out, no JSON parsing, so nothing changes on the way.

  /** Every live key as stored, sorted by key. */
  listRaw(): RawEntry[] {
    return this.#read(() => {
      const now = this.clock();
      const rows = this.db.query("SELECT key, type, value, version, expires_at FROM kv WHERE expires_at IS NULL OR expires_at > ?1 ORDER BY key").all(now) as (Row & { key: string })[];
      return rows.flatMap((r): RawEntry[] => {
        const base = { key: r.key, expiresAt: r.expires_at };
        if (r.type === "list") return [{ ...base, type: "list", value: this.#listItems(r.key) }];
        if (r.type === "hash") return [{ ...base, type: "hash", value: Object.fromEntries(this.#hashEntries(r.key)) }];
        if (r.type === "versioned") return [{ ...base, type: "versioned", value: r.value ?? "null", version: r.version }];
        return [{ ...base, type: "string", value: r.value ?? "null" }];
      });
    });
  }
  /** Write one key exactly as given, replacing whatever it held. An empty list or hash, or a value already expired,
   * leaves the key absent (Redis keeps neither). Running it twice gives the same store. */
  importRaw(e: RawEntry) {
    this.importMany([e]);
  }
  /** importRaw for many keys in one transaction. */
  importMany(entries: RawEntry[]) {
    this.#write(() => {
      const now = this.clock();
      for (const e of entries) {
        this.#drop(e.key);
        if (e.expiresAt != null && e.expiresAt <= now) continue;
        if (e.type === "string") this.#put(e.key, "string", e.value, 0, e.expiresAt);
        else if (e.type === "versioned") this.#put(e.key, "versioned", e.value, e.version, e.expiresAt);
        else if (e.type === "list") {
          if (!e.value.length) continue;
          this.#put(e.key, "list", null, 0, e.expiresAt);
          const ins = this.db.query("INSERT INTO kv_list (key, value) VALUES (?1, ?2)");
          // Oldest first, so the newest gets the highest id.
          for (let i = e.value.length - 1; i >= 0; i--) ins.run(e.key, e.value[i]!);
        } else {
          const pairs = Object.entries(e.value);
          if (!pairs.length) continue;
          this.#put(e.key, "hash", null, 0, e.expiresAt);
          const ins = this.db.query("INSERT INTO kv_hash (key, field, value) VALUES (?1, ?2, ?3)");
          for (const [f, v] of pairs) ins.run(e.key, f, v);
        }
      }
    });
  }
}

/** Every key of a SqliteKv as stored (SqliteKv.listRaw). */
export const sqliteDump = (kv: SqliteKv): RawEntry[] => kv.listRaw();
