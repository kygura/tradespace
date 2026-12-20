// What the agent API tools (src/agent/tools.ts: REST /api/v1/thesis*, MCP thesis_*) and the desk's operator routes
// (src/journal/app.ts: /api/thesis*) share, so both parse, stamp and read the same way. The author is never taken from
// the body: a bearer key is `agent`, the desk's session is `operator`.
import { journalVersion, normalize, type JournalData, type Kv } from "../journal/store.ts";
import { parseCloseInput, parseListArgs, parseRevisionInput, parseSubject, ThesisInputError, type ThesisAuthor } from "./contract.ts";
import { closeThesis, LEDGER_STATUS, LedgerError, listTheses, readMemory, revise } from "./ledger.ts";
import { syncLegacy } from "./legacy.ts";
import { docKey, INDEX_KEY, ThesisStore } from "./store.ts";

/** The journal version the legacy migration last ran at (journalVersion), so a read migrates only when the journal
 * moved since: the migration reads the whole journal. */
export const MIGRATED_KEY = "thesis:migrated-ver";
/** Per store, in this process: the journal version migrated at, and the index's version with its document keys. */
const migratedAt = new WeakMap<Kv, number>();
const indexSeen = new WeakMap<Kv, { ver: number; keys: string[] }>();

export function thesisService(kv: Kv, now: () => number = Date.now) {
  const store = new ThesisStore(kv);
  const deps = { now: () => new Date(now()) };
  /** The lazy migration of the old per-coin theses (src/thesis/legacy.ts), unconditional (the recheck, the CLI). */
  const migrate = async () => syncLegacy(store, normalize((await kv.get("journal")) as Partial<JournalData> | null).theses, deps);
  /** The migration, only when the journal moved since it last ran. `jv`: the journal version already read for this
   * request (read before the journal, so a write landing in between is migrated again next time). */
  const migrateIfMoved = async (jv?: number) => {
    const v = jv ?? (await journalVersion(kv));
    if (migratedAt.get(kv) === v) return;
    if ((await kv.get(MIGRATED_KEY).catch(() => null)) !== v) {
      await migrate();
      await kv.set(MIGRATED_KEY, v).catch(() => {});
    }
    migratedAt.set(kv, v);
  };
  const loadIndex = async () => {
    const { value, version } = await kv.getVersioned(INDEX_KEY);
    const ids = Object.keys((value as { subjects?: Record<string, unknown> } | null)?.subjects ?? {}).sort();
    const seen = { ver: version, keys: ids.map((id) => `thesis:s:${id}`) };
    indexSeen.set(kv, seen);
    return seen;
  };
  return {
    store,
    migrate,
    migrateIfMoved,
    /** What a list answer depends on, for its ETag (src/journal/etag.ts): the journal version (the migration) and
     * the versions of the index and every subject document, in one versions() call while the index is as last seen. */
    async listTag(args: Record<string, unknown>): Promise<{ jv: number; parts: unknown[] }> {
      const a = parseListArgs(args);
      const jv = await journalVersion(kv);
      let seen = indexSeen.get(kv) ?? (await loadIndex());
      let [iv, ...dv] = await kv.versions([INDEX_KEY, ...seen.keys]);
      if (iv !== seen.ver) {
        seen = await loadIndex();
        iv = seen.ver;
        dv = await kv.versions(seen.keys);
      }
      return { jv, parts: ["thesis-list", jv, iv, dv, a.status ?? null, a.limit ?? null] };
    },
    /** What one subject's answer depends on, for its ETag: the journal version and the subject document's version. */
    async readTag(kind: unknown, key: unknown): Promise<{ jv: number; parts: unknown[] }> {
      const subject = parseSubject(kind, key);
      const [jv, dv] = await Promise.all([journalVersion(kv), kv.version(docKey(subject))]);
      return { jv, parts: ["thesis-read", jv, subject.kind, subject.key, dv] };
    },
    async list(args: Record<string, unknown>, jv?: number) {
      const a = parseListArgs(args);
      await migrateIfMoved(jv);
      return listTheses(store, a);
    },
    async read(kind: unknown, key: unknown, jv?: number) {
      const subject = parseSubject(kind, key);
      await migrateIfMoved(jv);
      const m = await readMemory(store, subject);
      if (!m) throw new LedgerError("not_found", `${subject.kind} ${subject.key} has no thesis`);
      return m;
    },
    async revise(kind: unknown, key: unknown, body: unknown, author: Exclude<ThesisAuthor, "system">) {
      const subject = parseSubject(kind, key);
      const input = parseRevisionInput(body, author);
      await migrateIfMoved();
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
