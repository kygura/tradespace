// Turso's SQL-over-HTTP API (POST /v2/pipeline) backed by a real in-memory SQLite, so the history's SQL runs for real.
import { Database } from "bun:sqlite";

type Arg = { type: string; value?: string };
const val = (a: Arg) => (a.type === "null" ? null : a.type === "integer" ? Number(a.value) : a.type === "float" ? Number(a.value) : a.value!);
const cell = (v: unknown) => (v == null ? { type: "null" } : typeof v === "number" ? (Number.isInteger(v) ? { type: "integer", value: String(v) } : { type: "float", value: v }) : { type: "text", value: String(v) });

export function fakeTurso(o: { fail?: boolean } = {}) {
  const db = new Database(":memory:");
  const bodies: string[] = [];
  const auth: string[] = [];
  const f = (async (_url: string, init: RequestInit = {}) => {
    if (o.fail) return new Response("down", { status: 503 });
    bodies.push(String(init.body));
    auth.push(String((init.headers as Record<string, string>)?.authorization ?? ""));
    const { requests } = JSON.parse(String(init.body)) as { requests: Array<{ type: string; stmt?: { sql: string; args?: Arg[] } }> };
    const results = requests.map((r) => {
      if (r.type === "close") return { type: "ok", response: { type: "close" } };
      try {
        const q = db.query(r.stmt!.sql);
        const args = (r.stmt!.args ?? []).map(val) as Array<string | number | null>;
        const rows = /^\s*select/i.test(r.stmt!.sql) ? (q.values(...args) as unknown[][]) : (q.run(...args), []);
        return { type: "ok", response: { type: "execute", result: { cols: [], rows: rows.map((row) => row.map(cell)), affected_row_count: 0 } } };
      } catch (e) {
        return { type: "error", error: { message: (e as Error).message } };
      }
    });
    return new Response(JSON.stringify({ baton: null, results }));
  }) as unknown as typeof fetch;
  return { f, db, bodies, auth };
}
