// A stand-in for Turso behind the history's SqlClient: a real in-memory SQLite, so the history's SQL runs for real.
// It keeps the transaction modes it was asked for, and can play a concurrent clash or a database that refuses
// concurrent transactions.
import { Database } from "bun:sqlite";
import type { Row, SqlClient, Stmt, WriteMode } from "../../src/history/turso.ts";

export function fakeTurso(o: { fail?: boolean; clashes?: number; noConcurrent?: boolean; refuse?: (stmts: Stmt[]) => boolean } = {}) {
  const db = new Database(":memory:");
  const modes: Array<WriteMode | "none"> = [];
  const batches: Stmt[][] = [];
  let clashes = o.clashes ?? 0;
  const client: SqlClient = {
    async batch(stmts, mode) {
      modes.push(mode ?? "none");
      batches.push(stmts);
      if (o.fail) throw new Error("HTTP error! status: 503");
      if (o.refuse?.(stmts)) throw new Error("HTTP error! status: 400");
      if (mode === "concurrent" && o.noConcurrent) throw new Error("SQL_PARSE_ERROR: BEGIN CONCURRENT requires MVCC journal mode");
      if (mode === "concurrent" && clashes > 0) {
        clashes--;
        throw Object.assign(new Error("database is busy: write-write conflict"), { code: "SQLITE_BUSY" });
      }
      const exec = () =>
        stmts.map((s): Row[] => {
          const q = db.query(s.sql);
          const args = (s.args ?? []) as Array<string | number | null>;
          return /^\s*select/i.test(s.sql) ? (q.values(...args) as Row[]) : (q.run(...args), []);
        });
      return mode ? db.transaction(exec)() : exec();
    },
  };
  return { client, db, modes, batches };
}
