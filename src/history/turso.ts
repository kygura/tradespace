// The off-server history in Turso (hosted SQLite, free plan), beside the live store (SQLite on the Ample server,
// src/journal/sqlite-kv.ts). The live store holds the hot window; this keeps 90 days of what no API can give back,
// and is the one copy that lives off the server:
//   verdicts  the routine's take / watch / pass, one row per verdict, the full record with its crowd readings
//             (calibration and the verdict views read these once a verdict leaves the store's 1,000-record doc)
//   signals   one short row per queued signal: coin, kind, severity, side, mark, the event's facts (the verdict views
//             grade signals acked without a verdict from these once the live queue has let them go)
//   docs      one snapshot a UTC day of the key store documents (journal, guard, desk, goals, theses, verdicts), so
//             a lost server disk can be put back with src/history/restore.ts
// stop_maps and sector_rows (older layouts) are no longer written or pruned: the server's own stops.db and sectors.db
// serve every read. The tables stay until dropped by hand.
// Only appends (INSERT OR IGNORE, so a repeat costs nothing), and a daily prune of rows older than HISTORY_KEEP.
// Turso bills rows read and written, not bytes, so a big row costs the same as a small one.
//
// TURSO_DATABASE_URL (libsql://<db>-<org>.turso.io) and TURSO_AUTH_TOKEN turn it on; without both, every call is a
// no-op. Through Turso's own serverless driver (@tursodatabase/serverless, fetch only). The database is a Turso
// (tursodb, MVCC) database, so each write chunk is one BEGIN CONCURRENT transaction: Ample and Vercel append in
// parallel and only clash on the same row, which INSERT OR IGNORE makes rare; a clash is retried. A database that
// refuses concurrent transactions (concurrent writes off in its Turso settings) drops to one writer at a time.
// A failed write is logged and never fails the caller: the live store already has the data, so the worst case is a
// gap in the history.
import { formatTimeframe, tfEnv } from "../timeframe.ts";

type Env = Record<string, string | undefined>;
type Arg = string | number | null;
export type Stmt = { sql: string; args?: Arg[] };
export type Row = Array<string | number | null>;
export type WriteMode = "concurrent" | "immediate";

/** What the history needs from a database: statements in one request, rows back per statement. With a mode the
 * request is one transaction (BEGIN <mode> … COMMIT, rolled back on any failure); without one each statement commits. */
export interface SqlClient {
  batch(stmts: Stmt[], mode?: WriteMode): Promise<Row[][]>;
}

/** libsql:// and turso:// addresses become https:// for the HTTP API. */
export const httpUrl = (url: string) => url.trim().replace(/^(libsql|turso):\/\//i, "https://").replace(/\/+$/, "");

/** The real client: Turso's serverless driver. One connection is one stream; calls on it queue. The driver loads on
 * first use, so the watch and scan images (src/ copied with no install step) still start; there a write fails and is
 * logged like any other. */
export function tursoClient(url: string, token: string): SqlClient {
  type Conn = { batch(s: Array<{ sql: string; args: Arg[] }>, o: { mode?: WriteMode; raw: boolean }): Promise<unknown> };
  let conn: Promise<Conn> | null = null;
  const open = () =>
    (conn ??= import("@tursodatabase/serverless").then(
      (m) => m.connect({ url: httpUrl(url), authToken: token, defaultQueryTimeout: HISTORY_TIMEOUT_MS }) as unknown as Conn,
      (e) => {
        conn = null;
        throw new Error(`Turso driver not installed here (${e instanceof Error ? e.message : String(e)})`);
      },
    ));
  return {
    async batch(stmts, mode) {
      const res = (await (await open()).batch(
        stmts.map((s) => ({ sql: s.sql, args: s.args ?? [] })),
        mode ? { mode, raw: true } : { raw: true },
      )) as Array<{ rows?: unknown[] } | null> | null;
      return (Array.isArray(res) ? res : []).map((r) =>
        (r?.rows ?? []).map((row) => (Array.isArray(row) ? row : Object.values(row as object)).map((v) => (typeof v === "bigint" ? Number(v) : (v as string | number | null)))),
      );
    },
  };
}

const errText = (e: unknown) => (e instanceof Error ? `${e.message} ${(e as { code?: string }).code ?? ""}` : String(e));
/** A write-write clash between concurrent transactions (SQLITE_BUSY): roll back and run the chunk again. */
export const isConflict = (e: unknown) => /busy|conflict/i.test(errText(e));
/** The database won't open a concurrent transaction at all (not MVCC, or concurrent writes switched off). */
export const isNoConcurrent = (e: unknown) => !isConflict(e) && /concurrent|mvcc/i.test(errText(e));

/** How long history is kept: HISTORY_KEEP, a timeframe (default 90d, 90d to 3y). The floor is calibration's longest
 * window (src/verdicts/calibration.ts, CAL_WINDOWS): a shorter keep would starve it. */
export const HISTORY_KEEP_DEFAULT_MIN = 90 * 1440;
export const HISTORY_KEEP_MIN_MIN = 90 * 1440;
export const historyKeepMs = (env: Env) => tfEnv(env, ["HISTORY_KEEP"], HISTORY_KEEP_DEFAULT_MIN, HISTORY_KEEP_MIN_MIN, 3 * 365 * 1440) * 60_000;
/** One request's limit. The database is in Ireland and the server in US West; a chunk of document snapshots can run to a few hundred KB. */
export const HISTORY_TIMEOUT_MS = 30_000;
/** Statements per pipeline request, so one request never carries a whole backfill (100 timed out on the live first fill). */
export const PIPELINE_CHUNK = 25;
/** Tries after a concurrent clash before the chunk counts as failed. */
export const CONFLICT_TRIES = 4;
const PRUNE_EVERY_MS = 1440 * 60_000;
const TEXT_MAX = 2_000;

export const SCHEMA: string[] = [
  "CREATE TABLE IF NOT EXISTS verdicts (id TEXT PRIMARY KEY, at_ms INTEGER NOT NULL, coin TEXT, kind TEXT, verdict TEXT, side TEXT, p_target REAL, rec TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS verdicts_at ON verdicts (at_ms)",
  "CREATE TABLE IF NOT EXISTS signals (id TEXT PRIMARY KEY, ts_ms INTEGER NOT NULL, coin TEXT, kind TEXT, severity TEXT, side TEXT, px REAL, text TEXT, facts TEXT)",
  "CREATE INDEX IF NOT EXISTS signals_ts ON signals (ts_ms)",
  "CREATE TABLE IF NOT EXISTS docs (key TEXT NOT NULL, at_ms INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (key, at_ms))",
  "CREATE INDEX IF NOT EXISTS docs_at ON docs (at_ms)",
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT, at_ms INTEGER)",
];

/** The tables a prune walks, with their time column. */
const TIMED: Array<[string, string]> = [
  ["verdicts", "at_ms"],
  ["signals", "ts_ms"],
  ["docs", "at_ms"],
];

/** A verdict as the history needs it: the full record (crowd readings included) plus the columns calibration filters on. */
export type VerdictIn = { id: string; at: string; coin: string; kind: string; verdict: string; side: string; pTarget?: number | null };
export type SignalIn = { id: string; ts: string; coin: string; kind: string; severity: string; side: string | null; px: number | null; text: string; facts: unknown };
/** A signal row read back: the columns as written, `facts` parsed (null when absent or unreadable). */
export type SignalOut = { id: string; ts: string; coin: string; kind: string; severity: string; side: string | null; px: number | null; text: string | null; facts: unknown };
/** One document snapshot: a store key, when it was taken and its value. */
export type DocIn = { key: string; at: number; value: unknown };
export type DocOut = { key: string; at: number; value: unknown };

const cut = (s: string | null | undefined, n = TEXT_MAX) => (s == null ? null : s.length > n ? s.slice(0, n) : s);
const json = (v: unknown, n = TEXT_MAX * 4) => (v == null ? null : cut(JSON.stringify(v), n));
const ms = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};


export interface History {
  readonly on: boolean;
  verdicts(rows: Array<{ in: VerdictIn; rec: unknown }>): Promise<void>;
  signals(rows: SignalIn[]): Promise<void>;
  /** Document snapshots (the daily copy of the key store documents). */
  docs(rows: DocIn[]): Promise<void>;
  /** Verdict records at or after `sinceMs`, newest first ([] when off or on a failed read). */
  verdictsSince(sinceMs: number): Promise<unknown[]>;
  /** Signal rows at or after `sinceMs`, newest first ([] when off or on a failed read). */
  signalsSince(sinceMs: number): Promise<SignalOut[]>;
  /** Snapshots taken: every (key, at) pair, newest first, without values ([] when off or on a failed read). */
  docsList(): Promise<Array<{ key: string; at: number; bytes: number }>>;
  /** One key's snapshot: the newest, or the newest at or before `atMs`. Null when none. Throws on a failed read. */
  docAt(key: string, atMs?: number): Promise<DocOut | null>;
  /** Rows older than the window go, at most once a day. Returns rows dropped (0 when not due). */
  maybePrune(now: number): Promise<number>;
  /** Run `fn` once per database (a `meta` marker), e.g. a backfill. True when it ran. */
  once(key: string, fn: () => Promise<void>): Promise<boolean>;
  /** Run `fn` at most once per UTC day per database (a `meta` row `key` holding when it last ran), e.g. the document
   * snapshot. The marker moves only when every write inside `fn` landed, so a failed day is tried again the next hour.
   * True when it ran and landed. */
  daily(key: string, now: number, fn: () => Promise<void>): Promise<boolean>;
  /** Rows written and requests made by this process, for the hourly log line. */
  readonly stats: { requests: number; rows: number; failures: number };
}

export class OffHistory implements History {
  readonly on = false;
  readonly stats = { requests: 0, rows: 0, failures: 0 };
  async verdicts(_rows: Array<{ in: VerdictIn; rec: unknown }>) {}
  async signals(_rows: SignalIn[]) {}
  async docs(_rows: DocIn[]) {}
  async verdictsSince(_sinceMs: number): Promise<unknown[]> {
    return [];
  }
  async signalsSince(_sinceMs: number): Promise<SignalOut[]> {
    return [];
  }
  async docsList(): Promise<Array<{ key: string; at: number; bytes: number }>> {
    return [];
  }
  async docAt(_key: string, _atMs?: number): Promise<DocOut | null> {
    return null;
  }
  async maybePrune(_now: number) {
    return 0;
  }
  async once(_key: string, _fn: () => Promise<void>) {
    return false;
  }
  async daily(_key: string, _now: number, _fn: () => Promise<void>) {
    return false;
  }
}

export class TursoHistory implements History {
  readonly on = true;
  readonly stats = { requests: 0, rows: 0, failures: 0, conflicts: 0 };
  #ready: Promise<void> | null = null;
  #lastError = 0;
  #mode: WriteMode = "concurrent";
  #wrote = false;
  /** The UTC day each daily job last ran or was seen done, so the rest of that day costs no read. */
  #dailyDone = new Map<string, string>();
  constructor(
    readonly url: string,
    readonly token: string,
    readonly keepMs: number = HISTORY_KEEP_DEFAULT_MIN * 60_000,
    readonly client: SqlClient = tursoClient(url, token),
    readonly log: (m: string) => void = console.error,
  ) {}

  /** How write chunks commit now: concurrent until the database refuses it. */
  get writeMode(): WriteMode {
    return this.#mode;
  }

  /** Runs statements in one request, each committing on its own; rows of every statement, in order. Throws on any failure. */
  async run(stmts: Stmt[]): Promise<Row[]> {
    if (!stmts.length) return [];
    this.stats.requests++;
    try {
      return (await this.client.batch(stmts)).flat();
    } catch (e) {
      throw new Error(`history: ${errText(e).trim().slice(0, 200)}`);
    }
  }

  /** One write chunk as one transaction: BEGIN CONCURRENT, retried on a clash; one writer at a time where refused. */
  async #commit(part: Stmt[]): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      this.stats.requests++;
      try {
        await this.client.batch(part, this.#mode);
        return;
      } catch (e) {
        if (this.#mode === "concurrent" && isNoConcurrent(e)) {
          this.#mode = "immediate";
          this.log("history: this database refuses concurrent transactions (Turso dashboard, Settings, General, concurrent writes); writing one transaction at a time");
          continue;
        }
        if (isConflict(e) && attempt < CONFLICT_TRIES) {
          this.stats.conflicts++;
          await new Promise((r) => setTimeout(r, 25 * 2 ** attempt + Math.floor(Math.random() * 25)));
          continue;
        }
        throw new Error(`history: ${errText(e).trim().slice(0, 200)}`);
      }
    }
  }

  #schema(): Promise<void> {
    this.#ready ??= this.run(SCHEMA.map((sql) => ({ sql }))).then(
      () => {},
      (e) => {
        this.#ready = null;
        throw e;
      },
    );
    return this.#ready;
  }

  /** Writes in chunks; logs a failure (at most once a minute) and never throws. */
  async #write(stmts: Stmt[]): Promise<void> {
    if (!stmts.length) return;
    try {
      await this.#schema();
      for (let i = 0; i < stmts.length; i += PIPELINE_CHUNK) {
        const part = stmts.slice(i, i + PIPELINE_CHUNK);
        await this.#commit(part);
        this.stats.rows += part.length;
      }
      // Once per process, so a short-lived host (a Vercel function) shows in its own log that history landed.
      if (!this.#wrote) {
        this.#wrote = true;
        this.log(`history: first write landed, ${stmts.length} row(s) into ${/INTO\s+(\w+)/i.exec(stmts[0]!.sql)?.[1] ?? "?"} as ${this.#mode} transactions`);
      }
    } catch (e) {
      this.stats.failures++;
      if (Date.now() - this.#lastError > 60_000) {
        this.#lastError = Date.now();
        this.log(`history write failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  verdicts(rows: Array<{ in: VerdictIn; rec: unknown }>) {
    return this.#write(
      rows.flatMap(({ in: v, rec }) => {
        const at = ms(v.at);
        return at == null ? [] : [{ sql: "INSERT OR IGNORE INTO verdicts (id, at_ms, coin, kind, verdict, side, p_target, rec) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", args: [v.id, at, v.coin, v.kind, v.verdict, v.side, v.pTarget ?? null, JSON.stringify(rec)] }];
      }),
    );
  }

  signals(rows: SignalIn[]) {
    return this.#write(
      rows.flatMap((s) => {
        const ts = ms(s.ts);
        return ts == null ? [] : [{ sql: "INSERT OR IGNORE INTO signals (id, ts_ms, coin, kind, severity, side, px, text, facts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", args: [s.id, ts, s.coin, s.kind, s.severity, s.side, s.px, cut(s.text, 400), json(s.facts)] }];
      }),
    );
  }

  docs(rows: DocIn[]) {
    return this.#write(rows.flatMap((d) => (d.value === undefined || d.value === null ? [] : [{ sql: "INSERT OR IGNORE INTO docs (key, at_ms, json) VALUES (?, ?, ?)", args: [d.key, Math.floor(d.at), JSON.stringify(d.value)] }])));
  }

  /** A read: schema first, rows back, a failure logged and turned into `fallback`. */
  async #read<T>(stmts: Stmt[], fallback: T, map: (rows: Row[]) => T): Promise<T> {
    try {
      await this.#schema();
      return map(await this.run(stmts));
    } catch (e) {
      this.log(`history read failed: ${e instanceof Error ? e.message : String(e)}`);
      return fallback;
    }
  }

  signalsSince(sinceMs: number): Promise<SignalOut[]> {
    return this.#read([{ sql: "SELECT id, ts_ms, coin, kind, severity, side, px, text, facts FROM signals WHERE ts_ms >= ? ORDER BY ts_ms DESC", args: [Math.floor(sinceMs)] }], [] as SignalOut[], (rows) =>
      rows.flatMap(([id, ts, coin, kind, severity, side, px, text, facts]) => {
        if (typeof id !== "string" || typeof ts !== "number") return [];
        let f: unknown = null;
        if (typeof facts === "string") {
          try {
            f = JSON.parse(facts);
          } catch {
            f = null;
          }
        }
        return [{ id, ts: new Date(ts).toISOString(), coin: String(coin ?? ""), kind: String(kind ?? ""), severity: String(severity ?? ""), side: typeof side === "string" ? side : null, px: typeof px === "number" ? px : null, text: typeof text === "string" ? text : null, facts: f }];
      }),
    );
  }

  docsList(): Promise<Array<{ key: string; at: number; bytes: number }>> {
    return this.#read([{ sql: "SELECT key, at_ms, LENGTH(json) FROM docs ORDER BY at_ms DESC, key" }], [] as Array<{ key: string; at: number; bytes: number }>, (rows) =>
      rows.flatMap(([key, at, bytes]) => (typeof key === "string" && typeof at === "number" ? [{ key, at, bytes: typeof bytes === "number" ? bytes : 0 }] : [])),
    );
  }

  async docAt(key: string, atMs?: number): Promise<DocOut | null> {
    await this.#schema();
    const [row] = await this.run([
      atMs == null
        ? { sql: "SELECT key, at_ms, json FROM docs WHERE key = ? ORDER BY at_ms DESC LIMIT 1", args: [key] }
        : { sql: "SELECT key, at_ms, json FROM docs WHERE key = ? AND at_ms <= ? ORDER BY at_ms DESC LIMIT 1", args: [key, Math.floor(atMs)] },
    ]);
    if (!row || typeof row[2] !== "string" || typeof row[1] !== "number") return null;
    return { key, at: row[1], value: JSON.parse(row[2]) as unknown };
  }

  verdictsSince(sinceMs: number): Promise<unknown[]> {
    return this.#read([{ sql: "SELECT rec FROM verdicts WHERE at_ms >= ? ORDER BY at_ms DESC", args: [Math.floor(sinceMs)] }], [] as unknown[], (rows) =>
      rows.flatMap(([rec]) => {
        try {
          return typeof rec === "string" ? [JSON.parse(rec) as unknown] : [];
        } catch {
          return [];
        }
      }),
    );
  }

  async maybePrune(now: number): Promise<number> {
    try {
      await this.#schema();
      const [last] = await this.run([{ sql: "SELECT at_ms FROM meta WHERE key = 'pruned'" }]);
      if (last && typeof last[0] === "number" && now - last[0] < PRUNE_EVERY_MS) return 0;
      const cutoff = Math.floor(now - this.keepMs);
      const counts = await this.run([...TIMED.map(([t, c]) => ({ sql: `SELECT COUNT(*) FROM ${t} WHERE ${c} < ?`, args: [cutoff] }))]);
      await this.run([...TIMED.map(([t, c]) => ({ sql: `DELETE FROM ${t} WHERE ${c} < ?`, args: [cutoff] })), { sql: "INSERT INTO meta (key, value, at_ms) VALUES ('pruned', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, at_ms = excluded.at_ms", args: [new Date(now).toISOString(), now] }]);
      const gone = counts.reduce((n, [c]) => n + (typeof c === "number" ? c : 0), 0);
      if (gone) this.log(`history: dropped ${gone} row(s) older than ${formatTimeframe(this.keepMs / 60_000)}`);
      return gone;
    } catch (e) {
      this.log(`history prune failed: ${e instanceof Error ? e.message : String(e)}`);
      return 0;
    }
  }

  async once(key: string, fn: () => Promise<void>): Promise<boolean> {
    try {
      await this.#schema();
      const got = await this.run([{ sql: "SELECT 1 FROM meta WHERE key = ?", args: [key] }]);
      if (got.length) return false;
      const failed = this.stats.failures;
      await fn();
      // A write inside fn is logged and swallowed; any such failure leaves the marker unset so the next run tries again.
      if (this.stats.failures > failed) throw new Error(`${this.stats.failures - failed} write(s) failed; will retry`);
      await this.run([{ sql: "INSERT OR IGNORE INTO meta (key, value, at_ms) VALUES (?, 'done', ?)", args: [key, Date.now()] }]);
      return true;
    } catch (e) {
      this.log(`history ${key} failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  async daily(key: string, now: number, fn: () => Promise<void>): Promise<boolean> {
    const day = utcDay(now);
    if (this.#dailyDone.get(key) === day) return false;
    try {
      await this.#schema();
      const [last] = await this.run([{ sql: "SELECT at_ms FROM meta WHERE key = ?", args: [key] }]);
      if (last && typeof last[0] === "number" && utcDay(last[0]) === day) {
        this.#dailyDone.set(key, day);
        return false;
      }
      const failed = this.stats.failures;
      await fn();
      if (this.stats.failures > failed) throw new Error(`${this.stats.failures - failed} write(s) failed; will retry`);
      await this.run([{ sql: "INSERT INTO meta (key, value, at_ms) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, at_ms = excluded.at_ms", args: [key, new Date(now).toISOString(), Math.floor(now)] }]);
      this.#dailyDone.set(key, day);
      return true;
    } catch (e) {
      this.log(`history ${key} failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }
}

/** The UTC day of a time, YYYY-MM-DD. */
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function historyFromEnv(env: Env, o: { client?: SqlClient; log?: (m: string) => void } = {}): History {
  const url = env.TURSO_DATABASE_URL?.trim();
  const token = env.TURSO_AUTH_TOKEN?.trim();
  if (!url || !token) return new OffHistory();
  if (!/^(libsql|turso|https):\/\/[a-z0-9.-]+(:\d+)?\/?$/i.test(url)) {
    (o.log ?? console.error)("history: TURSO_DATABASE_URL is not a libsql:// or https:// database address; history off");
    return new OffHistory();
  }
  return new TursoHistory(url, token, historyKeepMs(env), o.client ?? tursoClient(url, token), o.log);
}

let current: History | null = null;
/** The process's history store: set by the server from its env (stored secrets included), else read from process.env. */
export function configureHistory(env: Env, o: { client?: SqlClient; log?: (m: string) => void } = {}): History {
  current = historyFromEnv(env, o);
  return current;
}
export const history = (): History => (current ??= historyFromEnv(process.env));
/** Tests only. */
export const resetHistory = (h: History | null = null) => {
  current = h;
};
