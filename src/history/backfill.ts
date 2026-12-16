// The history's first fill and its daily upkeep, run by the server that holds the local SQLite files (Ample):
// once per database, copy what the live stores already hold (the verdict record, the stop and liquidation maps,
// the sector rows) so the year starts from what exists today, not from the day Turso was switched on.
import type { Kv } from "../journal/store.ts";
import type { StopStore } from "../stops/store.ts";
import { readVerdicts } from "../verdicts/record.ts";
import type { SectorStore } from "../watch/sector-store.ts";
import type { History } from "./turso.ts";

export const BACKFILL_KEY = "backfill:v2"; // v1 ran on 2026-12-16 while float values were refused, so it wrote nothing; v2 fills again (inserts ignore repeats)
/** Rows read from a local file per batch. */
const BATCH = 500;

export type BackfillSources = { kv: Kv; stops?: { store: StopStore; coins: string[] } | null; sectors?: { store: SectorStore; coins: string[] } | null };

/** What the backfill copied, by table. */
export async function backfillHistory(h: History, src: BackfillSources, log: (m: string) => void = () => {}): Promise<{ verdicts: number; stopMaps: number; sectorRows: number } | null> {
  const n = { verdicts: 0, stopMaps: 0, sectorRows: 0 };
  const ran = await h.once(BACKFILL_KEY, async () => {
    const doc = await readVerdicts(src.kv);
    await h.verdicts(doc.items.map((x) => ({ in: { id: x.id, at: x.at, coin: x.coin, kind: x.kind, verdict: x.verdict, side: x.side, pTarget: x.pTarget ?? null }, rec: x })));
    n.verdicts = doc.items.length;
    if (src.stops) {
      for (const coin of src.stops.coins) {
        for (const map of ["stops", "liq"] as const) {
          let before: number | undefined;
          for (;;) {
            const rows = map === "stops" ? src.stops.store.snapshots(coin, BATCH, before) : src.stops.store.liqSnapshots(coin, BATCH, before);
            if (!rows.length) break;
            await h.stopMaps(rows.map((x) => {
              const { coin: c, ts, mark, oi, bucketBps, cells, ...extra } = x;
              return { coin: c, map, ts, mark, oi, bucketBps, cells, extra };
            }));
            n.stopMaps += rows.length;
            before = rows.at(-1)!.ts;
            if (rows.length < BATCH) break;
          }
        }
      }
    }
    if (src.sectors) {
      for (const [, rows] of src.sectors.store.rows(src.sectors.coins, 0, Date.now())) {
        for (let i = 0; i < rows.length; i += BATCH) await h.sectorRows(rows.slice(i, i + BATCH));
        n.sectorRows += rows.length;
      }
    }
  });
  if (!ran) return null;
  log(`history: first fill copied ${n.verdicts} verdict(s), ${n.stopMaps} stop/liquidation map(s), ${n.sectorRows} sector row(s)`);
  return n;
}
