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

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function makeUpkeep(o: { kv: Kv; hist: History; log: (m: string) => void; now?: () => number; /** The desk's files, copied to the store so the snapshot has them. */ files?: Pick<FileMirror, "flush"> | null }): () => Promise<void> {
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
    if (!h.on) return;
    await backfillHistory(h, { kv: o.kv }, o.log).catch((e) => o.log(`history: first fill failed (${why(e)})`));
    await o.files?.flush().catch((e) => o.log(`history: desk files not copied (${why(e)})`));
    await snapshotDocs(h, o.kv, t, o.log).catch((e) => o.log(`history: document snapshot failed (${why(e)})`));
    await h.maybePrune(t);
    const st = h.stats;
    const mode = h instanceof TursoHistory ? `, ${h.writeMode} writes` : "";
    const clash = "conflicts" in st && st.conflicts ? `, ${st.conflicts} clash(es) retried` : "";
    o.log(`history: ${st.rows} row(s) written in ${st.requests} request(s) since start${mode}${clash}${st.failures ? `, ${st.failures} failed` : ""}`);
  };
}
