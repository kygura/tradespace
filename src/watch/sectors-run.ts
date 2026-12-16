// The sector pass and its read (docs/radar-watch.md § Sectors). The watch calls sectorPass once per breadth sweep (the
// UTC hour) with the metaAndAssetCtxs answers the tick already holds: no new Hyperliquid weight, no shared-store
// command. GET /api/sectors and the sectors_read tool call sectorsRead, which computes every basket at read time from
// the stored rows, as of the latest run.
import type { HlCtx } from "../types.ts";
import { history } from "../history/turso.ts";
import { deskItem, type QueuedSignal } from "./queue.ts";
import type { SectorStore } from "./sector-store.ts";
import { sectorCoins, sectorFlows, sectorsTf, stageLine, stageTransitions, type SectorFlow, type SectorRow, type SectorsFile, type StageState, type StageStates } from "./sectors.ts";

export const STAGES_META = "stages";
export const TAXONOMY_META = "taxonomy";

/** One run's rows: every taxonomy coin (and BTC) the markets carry with a mark. OI and funding null when not finite. */
export function rowsFrom(markets: HlCtx[], file: SectorsFile, ts: number): SectorRow[] {
  const want = new Set(sectorCoins(file));
  return markets
    .filter((m) => want.has(m.coin) && m.mark > 0)
    .map((m) => ({ coin: m.coin, ts, price: m.mark, oi: Number.isFinite(m.oi) && m.oi > 0 ? m.oi : null, funding: Number.isFinite(m.funding) ? m.funding : null }));
}

export type SectorPass = {
  flows: SectorFlow[];
  /** Low `sector_stage` items for the committed changes outside the cooldown and the return rule. */
  items: QueuedSignal[];
  /** Writes the next stage state: call it once the items are queued (a failed queue write leaves the change to the next
   * run, whose items carry the same ids, so the queue keeps one). */
  commit: () => void;
  note: string;
};

/** Store this run's rows, read every basket, and decide the stage changes. */
export function sectorPass(store: SectorStore, file: SectorsFile, markets: HlCtx[], now: number, retention: { retentionMs: number; maxBytes: number }): SectorPass {
  const iso = new Date(now).toISOString();
  const fresh = rowsFrom(markets, file, now);
  const wrote = store.append(fresh);
  // The year of history (src/history/turso.ts); never throws, a no-op without Turso.
  void history().sectorRows(fresh);
  store.setMeta(TAXONOMY_META, file, now);
  store.prune(now, retention);
  const rows = store.rows(sectorCoins(file), now - sectorsTf.lookbackMs(), now);
  const flows = sectorFlows(file, rows, now);
  const prev = store.getMeta<StageStates>(STAGES_META) ?? {};
  const { next, changes } = stageTransitions(prev, flows, iso);
  const items = changes.flatMap((ch) => {
    if (!ch.alert) return [];
    const f = flows.find((x) => x.id === ch.id)!;
    return [
      deskItem({
        kind: "sector_stage",
        severity: "low",
        coin: "",
        text: `Sector ${stageLine(f, ch.from)}`,
        at: iso,
        detail: { sector: f.id, from: ch.from, to: ch.to, since: ch.since, htf: f.htf, ltf: f.ltf, alignment: f.alignment, covered: f.covered, missing: f.missing, oiUsd: f.oiUsd },
        id: `sector|${ch.id}|${ch.to}|${ch.since}`,
      }),
    ];
  });
  const known = flows.filter((f) => f.stage !== "unknown");
  const note = `${wrote} rows, ${known.length}/${flows.length} staged${known.length ? ` (${known.map((f) => `${f.id} ${f.stage}`).join(", ")})` : ""}${changes.length ? `, ${changes.length} change(s), ${items.length} queued` : ""}`;
  return { flows, items, commit: () => store.setMeta(STAGES_META, next, now), note };
}

export type SectorsView = {
  /** The latest run the baskets are read at, null before the first. */
  asOf: string | null;
  stale: boolean;
  sectors: Array<SectorFlow & { committed: StageState | null }>;
  note?: string;
};

/** Every basket as of the latest stored run, with its committed stage. `fallback`: the taxonomy when the store has none
 * yet (radar/sectors.json as deployed). */
export function sectorsRead(store: SectorStore, now: number, fallback: SectorsFile | null = null): SectorsView {
  const file = store.getMeta<SectorsFile>(TAXONOMY_META) ?? fallback;
  const at = store.latestTs();
  if (!file?.sectors?.length) return { asOf: null, stale: true, sectors: [], note: "no sector taxonomy (radar/sectors.json)" };
  if (at == null) return { asOf: null, stale: true, sectors: [], note: "no rows yet: the watch stores one per basket coin each hour; stages read unknown until 7 days have filled" };
  const states = store.getMeta<StageStates>(STAGES_META) ?? {};
  const flows = sectorFlows(file, store.rows(sectorCoins(file), at - sectorsTf.lookbackMs(), at), at);
  const stale = now - at > sectorsTf.staleMs();
  return {
    asOf: new Date(at).toISOString(),
    stale,
    sectors: flows.map((f) => ({ ...f, committed: states[f.id] ?? null })),
    ...(flows.every((f) => f.stage === "unknown") ? { note: "every stage unknown: under 7 days of rows" } : stale ? { note: "the latest rows are stale: is the watch running here?" } : {}),
  };
}
