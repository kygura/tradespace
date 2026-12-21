// The history's first fill, run by the server that holds the live store (Ample): once per database, copy the verdict
// record the live store already holds, so the window starts from what exists today, not from the day Turso was
// switched on. (Earlier fills also copied the stop and liquidation maps and the sector rows; those tables are no longer
// written: the server's own stops.db and sectors.db serve every read.)
import type { Kv } from "../journal/store.ts";
import { hydrateVerdicts, readVerdicts } from "../verdicts/record.ts";
import type { History } from "./turso.ts";

export const BACKFILL_KEY = "backfill:v2"; // v1 ran on 2026-12-16 while float values were refused, so it wrote nothing; v2 fills again (inserts ignore repeats)

export type BackfillSources = { kv: Kv };

/** What the backfill copied, by table. */
export async function backfillHistory(h: History, src: BackfillSources, log: (m: string) => void = () => {}): Promise<{ verdicts: number } | null> {
  const n = { verdicts: 0 };
  const ran = await h.once(BACKFILL_KEY, async () => {
    const doc = await readVerdicts(src.kv);
    // Full records, crowd readings put back, like the ack's own write (src/verdicts/record.ts).
    const items = await hydrateVerdicts(src.kv, doc.items);
    await h.verdicts(items.map((x) => ({ in: { id: x.id, at: x.at, coin: x.coin, kind: x.kind, verdict: x.verdict, side: x.side, pTarget: x.pTarget ?? null }, rec: x })));
    n.verdicts = items.length;
  });
  if (!ran) return null;
  log(`history: first fill copied ${n.verdicts} verdict(s)`);
  return n;
}
