// Final setup grades (src/desk/grade.ts) in one SQLite file on the server's volume: SETUP_GRADES_DB, default
// <DESK_STATE_DIR>/grades.db (state/desk/grades.db; /data/... on Ample). A grade is written once, when it is final, and
// read back by setup id so a later read skips that setup's candles. A grade written under older rules (GRADE_VERSION) is
// graded again while its setup is still in the log, and kept as it was once it is not: it still says what the setup did. Same pattern as src/stops/store.ts: bun:sqlite, no dependency, $0, nothing in Upstash; a
// fresh host starts empty and grades again from the candles.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { GRADE_VERSION, TRADE_HORIZON_H, type GradeCache, type SetupGrade } from "./grade.ts";

export const gradesDbPath = (env: Record<string, string | undefined>) =>
  env.SETUP_GRADES_DB?.trim() || join(env.DESK_STATE_DIR?.trim() || "state/desk", "grades.db");

export class GradeStore implements GradeCache {
  readonly db: Database;

  constructor(readonly path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS grades (
        id      TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        at_ms   INTEGER NOT NULL,
        grade   TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS grades_at ON grades (at_ms);
    `);
  }

  get(id: string): SetupGrade | null {
    const r = this.db.query<{ grade: string }, [string, number]>("SELECT grade FROM grades WHERE id = ? AND version = ?").get(id, GRADE_VERSION);
    return r ? (JSON.parse(r.grade) as SetupGrade) : null;
  }

  /** Final grades only; a grade that can still change is not kept. */
  put(g: SetupGrade): void {
    if (!g.final) return;
    this.db.prepare("INSERT OR REPLACE INTO grades (id, version, at_ms, grade) VALUES (?, ?, ?, ?)").run(g.id, GRADE_VERSION, Date.parse(g.at), JSON.stringify(g));
  }

  finals(sinceMs: number): SetupGrade[] {
    // Version 1 graded everything over 72h and kept no type: those are filled in on the way out.
    return this.db
      .query<{ grade: string }, [number]>("SELECT grade FROM grades WHERE at_ms >= ? ORDER BY at_ms DESC")
      .all(sinceMs)
      .map((r) => JSON.parse(r.grade) as SetupGrade)
      .map((g) => ({ ...g, type: g.type ?? g.source, horizonH: g.horizonH ?? TRADE_HORIZON_H }));
  }

  /** Grades of setups older than `beforeMs` go (the setups log keeps 500 records; this keeps what calibration reads). */
  prune(beforeMs: number): number {
    return this.db.prepare("DELETE FROM grades WHERE at_ms < ?").run(beforeMs).changes;
  }

  close(): void {
    this.db.close();
  }
}
