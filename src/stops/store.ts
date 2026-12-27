// The stop map's store (docs/stops.md): one SQLite file on the server's volume (STOPS_DB, /data/stops/stops.db on Ample).
// bun:sqlite is built into Bun: no dependency, no database service, $0. Four tables:
//   addresses      every wallet seen trading the tracked coins, with its crawl state
//   positions      the latest polled position per (address, coin), tracked coins only
//   snapshots      one stop map per coin every cycle (15 min): the 25 bp cells, mark, OI and coverage
//   liq_snapshots  one measured liquidation map per coin every cycle, from positions.liq_px (src/stops/liqmap.ts)
// Every table is CREATE IF NOT EXISTS, so a file from before a table existed gains it on open with its data kept.
// Snapshots older than THIN_AFTER_DAYS are thinned to one an hour, and go after STOPS_RETENTION_DAYS; idle wallets after 14 days unseen, and the file is held under
// STOPS_MAX_MB by dropping the oldest snapshots first. Nothing here is mirrored to the shared store: a fresh host starts
// an empty map and fills it within a cycle or two.
import { Database } from "bun:sqlite";
import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { Cell } from "../watch/clusters.ts";
import type { Candidate, PolledPosition } from "./crawl.ts";

const HOUR = 3_600_000;
/** Snapshots older than this keep one an hour: the last one, so an hourly bar's open still has a map minutes before it
 * and any other bar has one about an hour old at most (src/watch/sweep-fuel.ts). */
export const THIN_AFTER_DAYS = 30;

export interface Snapshot {
  coin: string;
  /** ms */
  ts: number;
  mark: number;
  /** Open interest in coins at the snapshot. */
  oi: number;
  bucketBps: number;
  cells: Cell[];
  /** Polled wallets holding the coin (cells empty with wallets > 0: no stops seen). */
  wallets: number;
  /** Notional of the polled wallets in this coin. */
  stopWalletsUsd: number;
  /** Notional of every fresh crawled position in this coin. */
  trackedUsd: number;
}

/** One measured liquidation map: the crawled positions' liquidation prices on the 25 bp grid, with their coverage. */
export interface LiqSnapshot {
  coin: string;
  /** ms */
  ts: number;
  mark: number;
  /** Open interest in coins at the snapshot. */
  oi: number;
  bucketBps: number;
  cells: Cell[];
  /** Fresh crawled positions in the coin, and the wallets holding them. */
  positions: number;
  wallets: number;
  /** Their notional, liquidation price or not. */
  trackedUsd: number;
  pollAgeP50Sec: number | null;
  pollAgeP90Sec: number | null;
}

const IDLE_DROP_MS = 14 * 86_400_000;

export class StopStore {
  readonly db: Database;
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    // auto_vacuum must be set before the first table; on an existing file it is a no-op, which is fine.
    this.db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS addresses (
        address        TEXT PRIMARY KEY,
        last_seen      INTEGER NOT NULL,
        polled_at      INTEGER,
        notional_usd   REAL NOT NULL DEFAULT 0,
        position_count INTEGER NOT NULL DEFAULT 0,
        min_liq_dist   REAL
      );
      CREATE INDEX IF NOT EXISTS addresses_polled ON addresses (polled_at);
      CREATE TABLE IF NOT EXISTS positions (
        address        TEXT NOT NULL,
        coin           TEXT NOT NULL,
        szi            REAL NOT NULL,
        entry_px       REAL NOT NULL,
        position_value REAL NOT NULL,
        liq_px         REAL,
        polled_at      INTEGER NOT NULL,
        PRIMARY KEY (address, coin)
      );
      CREATE INDEX IF NOT EXISTS positions_coin ON positions (coin, position_value);
      CREATE TABLE IF NOT EXISTS snapshots (
        coin             TEXT NOT NULL,
        ts               INTEGER NOT NULL,
        mark             REAL NOT NULL,
        oi               REAL NOT NULL,
        bucket_bps       REAL NOT NULL,
        cells            TEXT NOT NULL,
        wallets          INTEGER NOT NULL,
        stop_wallets_usd REAL NOT NULL,
        tracked_usd      REAL NOT NULL,
        PRIMARY KEY (coin, ts)
      );
      CREATE INDEX IF NOT EXISTS snapshots_ts ON snapshots (ts);
      CREATE TABLE IF NOT EXISTS liq_snapshots (
        coin             TEXT NOT NULL,
        ts               INTEGER NOT NULL,
        mark             REAL NOT NULL,
        oi               REAL NOT NULL,
        bucket_bps       REAL NOT NULL,
        cells            TEXT NOT NULL,
        positions        INTEGER NOT NULL,
        wallets          INTEGER NOT NULL,
        tracked_usd      REAL NOT NULL,
        poll_age_p50     REAL,
        poll_age_p90     REAL,
        PRIMARY KEY (coin, ts)
      );
      CREATE INDEX IF NOT EXISTS liq_snapshots_ts ON liq_snapshots (ts);
    `);
  }

  /** Wallets seen trading at `now`: new ones are added, known ones get last_seen bumped. */
  seen(addresses: Iterable<string>, now: number): number {
    const q = this.db.prepare("INSERT INTO addresses (address, last_seen) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET last_seen = excluded.last_seen");
    let n = 0;
    this.db.transaction(() => {
      for (const a of addresses) {
        q.run(a, now);
        n++;
      }
    })();
    return n;
  }

  /** Crawl candidates: never polled, active (positions or traded since the poll), or idle and due. At most `limit`. */
  candidates(now: number, limit = 1000, idleMs = 60 * 60_000): Candidate[] {
    const rows = this.db
      .query<{ address: string; last_seen: number; polled_at: number | null; notional_usd: number; position_count: number; min_liq_dist: number | null }, [number, number]>(
        `SELECT * FROM addresses
         WHERE polled_at IS NULL OR position_count > 0 OR last_seen > polled_at OR polled_at < ?
         ORDER BY (polled_at IS NULL) DESC, notional_usd DESC, last_seen DESC
         LIMIT ?`,
      )
      .all(now - idleMs, limit);
    return rows.map((r) => ({ address: r.address, lastSeen: r.last_seen, polledAt: r.polled_at, notionalUsd: r.notional_usd, positionCount: r.position_count, minLiqDist: r.min_liq_dist }));
  }

  /** One clearinghouseState answer: the wallet's tracked-coin positions are replaced and its crawl state updated. */
  savePoll(address: string, now: number, positions: PolledPosition[], coins: ReadonlySet<string>, marks: ReadonlyMap<string, number>): void {
    const mine = positions.filter((p) => coins.has(p.coin));
    let notional = 0;
    let minDist: number | null = null;
    for (const p of mine) {
      notional += p.positionValue;
      const mark = marks.get(p.coin);
      if (p.liquidationPx && mark && mark > 0) {
        const d = Math.abs(mark - p.liquidationPx) / mark;
        minDist = minDist == null ? d : Math.min(minDist, d);
      }
    }
    const del = this.db.prepare("DELETE FROM positions WHERE address = ?");
    const ins = this.db.prepare("INSERT INTO positions (address, coin, szi, entry_px, position_value, liq_px, polled_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const upd = this.db.prepare(
      `INSERT INTO addresses (address, last_seen, polled_at, notional_usd, position_count, min_liq_dist) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(address) DO UPDATE SET polled_at = excluded.polled_at, notional_usd = excluded.notional_usd,
         position_count = excluded.position_count, min_liq_dist = excluded.min_liq_dist`,
    );
    this.db.transaction(() => {
      del.run(address);
      for (const p of mine) ins.run(address, p.coin, p.szi, p.entryPx, p.positionValue, p.liquidationPx, now);
      upd.run(address, now, now, notional, mine.length, minDist);
    })();
  }

  /** Positions polled after `since` (ms), for the order pass, the liquidation map and coverage. */
  positions(since: number): Array<{ address: string; coin: string; szi: number; positionValue: number; liqPx: number | null; polledAt: number }> {
    return this.db
      .query<{ address: string; coin: string; szi: number; position_value: number; liq_px: number | null; polled_at: number }, [number]>(
        "SELECT address, coin, szi, position_value, liq_px, polled_at FROM positions WHERE polled_at >= ?",
      )
      .all(since)
      .map((r) => ({ address: r.address, coin: r.coin, szi: r.szi, positionValue: r.position_value, liqPx: r.liq_px, polledAt: r.polled_at }));
  }

  saveSnapshots(rows: Snapshot[]): void {
    const q = this.db.prepare(
      "INSERT OR REPLACE INTO snapshots (coin, ts, mark, oi, bucket_bps, cells, wallets, stop_wallets_usd, tracked_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.db.transaction(() => {
      for (const s of rows) {
        q.run(s.coin, s.ts, s.mark, s.oi, s.bucketBps, packCells(s.cells), s.wallets, s.stopWalletsUsd, s.trackedUsd);
      }
    })();
  }

  /** Newest first, at most `limit`, optionally before `before` (ms). */
  snapshots(coin: string, limit = 1, before?: number): Snapshot[] {
    const rows = this.db
      .query<{ coin: string; ts: number; mark: number; oi: number; bucket_bps: number; cells: string; wallets: number; stop_wallets_usd: number; tracked_usd: number }, [string, number, number]>(
        "SELECT * FROM snapshots WHERE coin = ? AND ts < ? ORDER BY ts DESC LIMIT ?",
      )
      .all(coin, before ?? Number.MAX_SAFE_INTEGER, Math.max(1, Math.min(2000, limit)));
    return rows.map((r) => ({
      coin: r.coin,
      ts: r.ts,
      mark: r.mark,
      oi: r.oi,
      bucketBps: r.bucket_bps,
      cells: unpackCells(r.cells, r.bucket_bps),
      wallets: r.wallets,
      stopWalletsUsd: r.stop_wallets_usd,
      trackedUsd: r.tracked_usd,
    }));
  }

  saveLiqSnapshots(rows: LiqSnapshot[]): void {
    const q = this.db.prepare(
      "INSERT OR REPLACE INTO liq_snapshots (coin, ts, mark, oi, bucket_bps, cells, positions, wallets, tracked_usd, poll_age_p50, poll_age_p90) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.db.transaction(() => {
      for (const s of rows) q.run(s.coin, s.ts, s.mark, s.oi, s.bucketBps, packCells(s.cells), s.positions, s.wallets, s.trackedUsd, s.pollAgeP50Sec, s.pollAgeP90Sec);
    })();
  }

  /** Measured liquidation maps, newest first, at most `limit`, optionally before `before` (ms). */
  liqSnapshots(coin: string, limit = 1, before?: number): LiqSnapshot[] {
    const rows = this.db
      .query<
        { coin: string; ts: number; mark: number; oi: number; bucket_bps: number; cells: string; positions: number; wallets: number; tracked_usd: number; poll_age_p50: number | null; poll_age_p90: number | null },
        [string, number, number]
      >("SELECT * FROM liq_snapshots WHERE coin = ? AND ts < ? ORDER BY ts DESC LIMIT ?")
      .all(coin, before ?? Number.MAX_SAFE_INTEGER, Math.max(1, Math.min(2000, limit)));
    return rows.map((r) => ({
      coin: r.coin,
      ts: r.ts,
      mark: r.mark,
      oi: r.oi,
      bucketBps: r.bucket_bps,
      cells: unpackCells(r.cells, r.bucket_bps),
      positions: r.positions,
      wallets: r.wallets,
      trackedUsd: r.tracked_usd,
      pollAgeP50Sec: r.poll_age_p50,
      pollAgeP90Sec: r.poll_age_p90,
    }));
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

  /**
   * Retention: snapshots (stop and liquidation maps) older than THIN_AFTER_DAYS keep only the last of each clock hour
   * per coin; those older than `retentionDays` go, as do wallets idle and unseen for 14 days with
   * their positions; then, while the file is over `maxBytes`, the oldest tenth of snapshots. Returns what went (both
   * kinds of snapshot counted together).
   */
  prune(now: number, o: { retentionDays: number; maxBytes: number }): { snapshots: number; addresses: number; bytes: number } {
    const cutoff = now - o.retentionDays * 86_400_000;
    let snaps = this.db.prepare("DELETE FROM snapshots WHERE ts < ?").run(cutoff).changes + this.db.prepare("DELETE FROM liq_snapshots WHERE ts < ?").run(cutoff).changes;
    const thinBefore = Math.floor((now - THIN_AFTER_DAYS * 86_400_000) / HOUR) * HOUR;
    for (const t of ["snapshots", "liq_snapshots"])
      snaps += this.db.prepare(`DELETE FROM ${t} WHERE ts < ?1 AND EXISTS (SELECT 1 FROM ${t} AS later WHERE later.coin = ${t}.coin AND later.ts > ${t}.ts AND later.ts < (${t}.ts / ${HOUR} + 1) * ${HOUR})`).run(thinBefore).changes;
    const idle = this.db.prepare("DELETE FROM addresses WHERE position_count = 0 AND last_seen < ?").run(now - IDLE_DROP_MS).changes;
    this.db.prepare("DELETE FROM positions WHERE address NOT IN (SELECT address FROM addresses)").run();
    this.compact();
    for (let i = 0; i < 10 && this.sizeBytes() > o.maxBytes; i++) {
      const all = "SELECT ts FROM snapshots UNION ALL SELECT ts FROM liq_snapshots";
      const n = this.db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM (${all})`).get()?.n ?? 0;
      if (!n) break;
      const cut = this.db.query<{ ts: number }, [number]>(`SELECT ts FROM (${all}) ORDER BY ts ASC LIMIT 1 OFFSET ?`).get(Math.max(0, Math.floor(n / 10)));
      if (!cut) break;
      snaps += this.db.prepare("DELETE FROM snapshots WHERE ts <= ?").run(cut.ts).changes + this.db.prepare("DELETE FROM liq_snapshots WHERE ts <= ?").run(cut.ts).changes;
      this.compact();
    }
    return { snapshots: snaps, addresses: idle, bytes: this.sizeBytes() };
  }

  counts(): { addresses: number; polled: number; positions: number; snapshots: number; liqSnapshots: number } {
    const n = (sql: string) => this.db.query<{ n: number }, []>(sql).get()?.n ?? 0;
    return {
      addresses: n("SELECT COUNT(*) AS n FROM addresses"),
      polled: n("SELECT COUNT(*) AS n FROM addresses WHERE polled_at IS NOT NULL"),
      positions: n("SELECT COUNT(*) AS n FROM positions"),
      snapshots: n("SELECT COUNT(*) AS n FROM snapshots"),
      liqSnapshots: n("SELECT COUNT(*) AS n FROM liq_snapshots"),
    };
  }

  close(): void {
    this.db.close();
  }

  private compact(): void {
    this.db.exec("PRAGMA incremental_vacuum");
    if (this.path !== ":memory:") this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
}

// Cells as [idx, longUsd, shortUsd]: bounds follow from idx and bucket_bps, so the file stays small.
const packCells = (cells: Cell[]) => JSON.stringify(cells.map((c) => [c.idx, Math.round(c.longUsd), Math.round(c.shortUsd)]));
const unpackCells = (json: string, bps: number): Cell[] => {
  const k = 1 + bps / 1e4;
  return (JSON.parse(json) as Array<[number, number, number]>).map(([idx, longUsd, shortUsd]) => ({ idx, priceLo: k ** idx, priceHi: k ** (idx + 1), longUsd, shortUsd }));
};
