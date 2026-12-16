// The sector rows' store (docs/radar-watch.md § Sectors): one SQLite file on the watch's disk (SECTORS_DB, default
// sectors.db in RADAR_STATE_DIR, so /data/watch/sectors.db on Ample). bun:sqlite as src/stops/store.ts: no dependency,
// no service, no shared-store command. Two tables:
//   rows   one row per basket coin per breadth run (hourly): price, OI in contracts, hourly funding
//   meta   small JSON documents: the committed stage per sector, the taxonomy the rows were kept for
// Rows older than SECTORS_RETENTION (a timeframe, default 90d: the 24h z-score reads 90 days) go on every prune, and the file is held under
// SECTORS_MAX_MB by dropping the oldest tenth of rows. Nothing is mirrored to the shared store: a fresh host starts
// empty and every stage reads unknown until 7 days of rows have filled.
import { Database } from "bun:sqlite";
import { mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { tfEnv } from "../timeframe.ts";
import type { SectorRow } from "./sectors.ts";

type Env = Record<string, string | undefined>;

export const SECTORS_RETENTION_DEFAULT = "90d";

export type SectorStoreConfig = { dbPath: string; retentionMs: number; maxBytes: number };

/** SECTORS_DB, SECTORS_RETENTION (a timeframe: 30d, 6w; 7d to 120d), SECTORS_MAX_MB (5 to 500, default 50). */
export function sectorStoreConfig(env: Env, stateDir: string): SectorStoreConfig {
  const mb = Number(env.SECTORS_MAX_MB);
  return {
    dbPath: env.SECTORS_DB?.trim() || join(stateDir, "sectors.db"),
    retentionMs: tfEnv(env, ["SECTORS_RETENTION"], 90 * 1440, 7 * 1440, 120 * 1440) * 60_000,
    maxBytes: (Number.isFinite(mb) && mb > 0 ? Math.min(500, Math.max(5, mb)) : 50) * 1024 * 1024,
  };
}

export class SectorStore {
  readonly db: Database;
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rows (
        coin    TEXT NOT NULL,
        ts      INTEGER NOT NULL,
        price   REAL NOT NULL,
        oi      REAL,
        funding REAL,
        PRIMARY KEY (coin, ts)
      );
      CREATE INDEX IF NOT EXISTS rows_ts ON rows (ts);
      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        at    INTEGER NOT NULL
      );
    `);
  }

  /** One breadth run's rows (the same ts each); a coin written twice for one ts keeps the last. */
  append(rows: SectorRow[]): number {
    const q = this.db.prepare("INSERT OR REPLACE INTO rows (coin, ts, price, oi, funding) VALUES (?, ?, ?, ?, ?)");
    let n = 0;
    this.db.transaction(() => {
      for (const r of rows) {
        if (!(r.price > 0) || !Number.isFinite(r.ts)) continue;
        q.run(r.coin, r.ts, r.price, r.oi != null && Number.isFinite(r.oi) ? r.oi : null, r.funding != null && Number.isFinite(r.funding) ? r.funding : null);
        n++;
      }
    })();
    return n;
  }

  /** Each coin's rows in [from, to], ascending. */
  rows(coins: string[], from: number, to: number): Map<string, SectorRow[]> {
    const q = this.db.query<{ coin: string; ts: number; price: number; oi: number | null; funding: number | null }, [string, number, number]>(
      "SELECT coin, ts, price, oi, funding FROM rows WHERE coin = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC",
    );
    return new Map(coins.map((c) => [c, q.all(c, from, to)]));
  }

  /** The latest run's time (ms), null when empty. */
  latestTs(): number | null {
    return this.db.query<{ ts: number | null }, []>("SELECT MAX(ts) AS ts FROM rows").get()?.ts ?? null;
  }

  getMeta<T>(key: string): T | null {
    const r = this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key);
    if (!r) return null;
    try {
      return JSON.parse(r.value) as T;
    } catch {
      return null;
    }
  }

  setMeta(key: string, value: unknown, now: number): void {
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value, at) VALUES (?, ?, ?)").run(key, JSON.stringify(value), now);
  }

  /** Bytes on disk (main file plus WAL). */
  sizeBytes(): number {
    if (this.path === ":memory:") {
      const pages = this.db.query<{ page_count: number }, []>("PRAGMA page_count").get()?.page_count ?? 0;
      const size = this.db.query<{ page_size: number }, []>("PRAGMA page_size").get()?.page_size ?? 4096;
      return pages * size;
    }
    const at = (p: string) => {
      try {
        return statSync(p).size;
      } catch {
        return 0;
      }
    };
    return at(this.path) + at(`${this.path}-wal`);
  }

  /** Rows older than `retentionMs`; then, while the file is over `maxBytes`, the oldest tenth. Returns what went. */
  prune(now: number, o: { retentionMs: number; maxBytes: number }): { rows: number; bytes: number } {
    let gone = this.db.prepare("DELETE FROM rows WHERE ts < ?").run(now - o.retentionMs).changes;
    this.compact();
    for (let i = 0; i < 10 && this.sizeBytes() > o.maxBytes; i++) {
      const n = this.count();
      if (!n) break;
      const cut = this.db.query<{ ts: number }, [number]>("SELECT ts FROM rows ORDER BY ts ASC LIMIT 1 OFFSET ?").get(Math.max(0, Math.floor(n / 10)));
      if (!cut) break;
      gone += this.db.prepare("DELETE FROM rows WHERE ts <= ?").run(cut.ts).changes;
      this.compact();
    }
    return { rows: gone, bytes: this.sizeBytes() };
  }

  count(): number {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM rows").get()?.n ?? 0;
  }

  close(): void {
    this.db.close();
  }

  private compact(): void {
    this.db.exec("PRAGMA incremental_vacuum");
    if (this.path !== ":memory:") this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
}
