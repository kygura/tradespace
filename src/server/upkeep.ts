// The server's hourly upkeep (src/server/main.ts runs it at start and every hour):
//   every server     once per UTC day, drop signal payloads whose item left the queue (src/watch/queue.ts,
//                    pruneOrphanPayloads; the hourly ledger export used to, and it is off)
//   with Turso on    the history's first fill (once per database), the daily snapshot of the key store documents
//                    (src/history/docs.ts), the 90-day prune (once a day) and one log line of what was written
import type { Kv } from "../journal/store.ts";
import { backfillHistory } from "../history/backfill.ts";
import { snapshotDocs } from "../history/docs.ts";
import { TursoHistory, utcDay, type History } from "../history/turso.ts";
import type { FileMirror } from "./mirror.ts";
import { pruneOrphanPayloads } from "../watch/queue.ts";

/** A snapshot this late is told to the owner, and told again every week it stays so. No backup set up: once a month. */
const BACKUP_LATE_MS = 36 * 3_600_000;
const TELL_LATE_MS = 7 * 86_400_000;
const TELL_OFF_MS = 30 * 86_400_000;
export const BACKUP_KEY = "server:backup";
type Backup = { ok: number | null; since: number; told: number | null };

/** Keeps when the last snapshot landed, and says when there is none or it is late. */
async function watchBackup(kv: Kv, on: boolean, landed: boolean, t: number, tell: (text: string) => Promise<void>): Promise<void> {
  const was = (await kv.get(BACKUP_KEY)) as Backup | null;
  const b: Backup = was ?? { ok: null, since: t, told: null };
  if (landed) return void (await kv.set(BACKUP_KEY, { ok: t, since: t, told: null }));
  const last = b.ok ?? b.since;
  const due = b.told == null || t - b.told >= (on ? TELL_LATE_MS : TELL_OFF_MS);
  if (due && (!on || t - last >= BACKUP_LATE_MS)) {
    await tell(on ? `The off-server backup is late: ${b.ok ? `the last snapshot landed ${new Date(b.ok).toISOString().slice(0, 16)}Z` : "no snapshot has landed yet"}` : "No off-server backup is set up: the journal, theses and desk records exist only on the server's disk (docs/server.md, /setup/turso)");
    b.told = t;
  } else if (was) return;
  await kv.set(BACKUP_KEY, b);
}

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function makeUpkeep(o: { kv: Kv; hist: History; log: (m: string) => void; now?: () => number; /** The desk's files, copied to the store so the snapshot has them. */ files?: Pick<FileMirror, "flush"> | null; /** Tells the owner the backup is missing or late. */ tell?: (text: string) => Promise<void> }): () => Promise<void> {
  const now = o.now ?? Date.now;
  let orphansDay: string | null = null;
  return async () => {
    const t = now();
    if (orphansDay !== utcDay(t)) {
      try {
        const n = await pruneOrphanPayloads(o.kv);
        orphansDay = utcDay(t);
        if (n) o.log(`queue: dropped ${n} orphan signal payload(s)`);
      } catch (e) {
        o.log(`queue: orphan payload prune failed (${why(e)})`);
      }
    }
    const h = o.hist;
    const backup = (landed: boolean) => (o.tell ? watchBackup(o.kv, h.on, landed, t, o.tell).catch((e) => o.log(`backup check failed (${why(e)})`)) : undefined);
    if (!h.on) return void (await backup(false));
    await backfillHistory(h, { kv: o.kv }, o.log).catch((e) => o.log(`history: first fill failed (${why(e)})`));
    await o.files?.flush().catch((e) => o.log(`history: desk files not copied (${why(e)})`));
    const kept = await snapshotDocs(h, o.kv, t, o.log).catch((e) => (o.log(`history: document snapshot failed (${why(e)})`), null));
    await backup(kept != null);
    await h.maybePrune(t);
    const st = h.stats;
    const mode = h instanceof TursoHistory ? `, ${h.writeMode} writes` : "";
    const clash = "conflicts" in st && st.conflicts ? `, ${st.conflicts} clash(es) retried` : "";
    o.log(`history: ${st.rows} row(s) written in ${st.requests} request(s) since start${mode}${clash}${st.failures ? `, ${st.failures} failed` : ""}`);
  };
}
