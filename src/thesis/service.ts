// What the agent API tools (src/agent/tools.ts: REST /api/v1/thesis*, MCP thesis_*) and the desk's operator routes
// (src/journal/app.ts: /api/thesis*) share, so both parse, stamp and read the same way. The author is never taken from
// the body: a bearer key is `agent`, the desk's session is `operator`.
import { normalize, type JournalData, type Kv } from "../journal/store.ts";
import { parseCloseInput, parseListArgs, parseRevisionInput, parseSubject, ThesisInputError, type ThesisAuthor } from "./contract.ts";
import { closeThesis, LEDGER_STATUS, LedgerError, listTheses, readMemory, revise } from "./ledger.ts";
import { syncLegacy } from "./legacy.ts";
import { ThesisStore } from "./store.ts";

export function thesisService(kv: Kv, now: () => number = Date.now) {
  const store = new ThesisStore(kv);
  const deps = { now: () => new Date(now()) };
  /** The lazy migration of the old per-coin theses (src/thesis/legacy.ts), before any read. */
  const migrate = async () => syncLegacy(store, normalize((await kv.get("journal")) as Partial<JournalData> | null).theses, deps);
  return {
    store,
    migrate,
    async list(args: Record<string, unknown>) {
      const a = parseListArgs(args);
      await migrate();
      return listTheses(store, a);
    },
    async read(kind: unknown, key: unknown) {
      const subject = parseSubject(kind, key);
      await migrate();
      const m = await readMemory(store, subject);
      if (!m) throw new LedgerError("not_found", `${subject.kind} ${subject.key} has no thesis`);
      return m;
    },
    async revise(kind: unknown, key: unknown, body: unknown, author: Exclude<ThesisAuthor, "system">) {
      const subject = parseSubject(kind, key);
      const input = parseRevisionInput(body, author);
      await migrate();
      return revise(store, subject, input, deps);
    },
    async close(thesisId: unknown, body: unknown) {
      const { reason } = parseCloseInput(body);
      if (typeof thesisId !== "string" || !thesisId) throw new LedgerError("not_found", "no such thesis");
      return { thesis: await closeThesis(store, thesisId, reason, { ...deps, author: "operator" }) };
    },
  };
}

/** A ledger or input error as the HTTP answer both route families give: 400 {error, field} or 4xx {error, code}. */
export function thesisErrorResponse(e: unknown): { status: number; body: { error: string; field?: string; code?: string } } | null {
  if (e instanceof LedgerError) return { status: LEDGER_STATUS[e.code], body: { error: e.message, code: e.code } };
  if (e instanceof ThesisInputError) return { status: 400, body: { error: e.message, field: e.field } };
  return null;
}
