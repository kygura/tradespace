// Longer history in Turso (hosted SQLite, free plan), beside the live store in Upstash. Upstash keeps the hot window
// (the queue, the inbox, locks, the last day or so of everything); this keeps a year of what no API can give back:
//   verdicts     the routine's take / watch / pass, one row per verdict (calibration reads these)
//   signals      one short row per queued signal: coin, kind, severity, side, mark, the event's facts
//   stop_maps    the stops loop's stop and liquidation maps, one row per coin per map per 15m cycle
//   sector_rows  the watch's hourly price / OI / funding per basket coin (Hyperliquid keeps no OI history)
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

/** How long history is kept: HISTORY_KEEP, a timeframe (default 365d, 30d to 3y). */
export const HISTORY_KEEP_DEFAULT_MIN = 365 * 1440;
export const historyKeepMs = (env: Env) => tfEnv(env, ["HISTORY_KEEP"], HISTORY_KEEP_DEFAULT_MIN, 30 * 1440, 3 * 365 * 1440) * 60_000;
/** One request's limit. The database is in Ireland and the server in US West; a chunk of stop maps runs to a few hundred KB. */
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
  "CREATE TABLE IF NOT EXISTS stop_maps (coin TEXT NOT NULL, map TEXT NOT NULL, ts_ms INTEGER NOT NULL, mark REAL, oi REAL, bucket_bps REAL, cells TEXT, extra TEXT, PRIMARY KEY (coin, map, ts_ms))",
  "CREATE INDEX IF NOT EXISTS stop_maps_ts ON stop_maps (ts_ms)",
  "CREATE TABLE IF NOT EXISTS sector_rows (coin TEXT NOT NULL, ts_ms INTEGER NOT NULL, price REAL, oi REAL, funding REAL, PRIMARY KEY (coin, ts_ms))",
  "CREATE INDEX IF NOT EXISTS sector_rows_ts ON sector_rows (ts_ms)",
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT, at_ms INTEGER)",
];

/** The tables a prune walks, with their time column. */
const TIMED: Array<[string, string]> = [
  ["verdicts", "at_ms"],
  ["signals", "ts_ms"],
  ["stop_maps", "ts_ms"],
  ["sector_rows", "ts_ms"],
];

/** A verdict as the history needs it: the record itself (already slim) plus the columns calibration filters on. */
export type VerdictIn = { id: string; at: string; coin: string; kind: string; verdict: string; side: string; pTarget?: number | null };
export type SignalIn = { id: string; ts: string; coin: string; kind: string; severity: string; side: string | null; px: number | null; text: string; facts: unknown };
export type StopMapIn = { coin: string; map: "stops" | "liq"; ts: number; mark: number | null; oi: number | null; bucketBps: number | null; cells: unknown; extra?: unknown };
export type SectorRowIn = { coin: string; ts: number; price: number; oi: number | null; funding: number | null };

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
  stopMaps(rows: StopMapIn[]): Promise<void>;
  sectorRows(rows: SectorRowIn[]): Promise<void>;
  /** Verdict records at or after `sinceMs`, newest first ([] when off or on a failed read). */
  verdictsSince(sinceMs: number): Promise<unknown[]>;
  /** Rows older than the window go, at most once a day. Returns rows dropped (0 when not due). */
  maybePrune(now: number): Promise<number>;
  /** Run `fn` once per database (a `meta` marker), e.g. a backfill. True when it ran. */
  once(key: string, fn: () => Promise<void>): Promise<boolean>;
  /** Rows written and requests made by this process, for the hourly log line. */
  readonly stats: { requests: number; rows: number; failures: number };
}

export class OffHistory implements History {
  readonly on = false;
  readonly stats = { requests: 0, rows: 0, failures: 0 };
  async verdicts(_rows: Array<{ in: VerdictIn; rec: unknown }>) {}
  async signals(_rows: SignalIn[]) {}
  async stopMaps(_rows: StopMapIn[]) {}
  async sectorRows(_rows: SectorRowIn[]) {}
  async verdictsSince(_sinceMs: number): Promise<unknown[]> {
    return [];
  }
  async maybePrune(_now: number) {
    return 0;
  }
  async once(_key: string, _fn: () => Promise<void>) {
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

  stopMaps(rows: StopMapIn[]) {
    return this.#write(rows.map((m) => ({ sql: "INSERT OR IGNORE INTO stop_maps (coin, map, ts_ms, mark, oi, bucket_bps, cells, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", args: [m.coin, m.map, m.ts, m.mark, m.oi, m.bucketBps, JSON.stringify(m.cells ?? null), m.extra == null ? null : JSON.stringify(m.extra)] })));
  }

  sectorRows(rows: SectorRowIn[]) {
    return this.#write(rows.map((r) => ({ sql: "INSERT OR IGNORE INTO sector_rows (coin, ts_ms, price, oi, funding) VALUES (?, ?, ?, ?, ?)", args: [r.coin, r.ts, r.price, r.oi, r.funding] })));
  }

  async verdictsSince(sinceMs: number): Promise<unknown[]> {
    try {
      await this.#schema();
      const rows = await this.run([{ sql: "SELECT rec FROM verdicts WHERE at_ms >= ? ORDER BY at_ms DESC", args: [Math.floor(sinceMs)] }]);
      return rows.flatMap(([rec]) => {
        try {
          return typeof rec === "string" ? [JSON.parse(rec) as unknown] : [];
        } catch {
          return [];
        }
      });
    } catch (e) {
      this.log(`history read failed: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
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
}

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
