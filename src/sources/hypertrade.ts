// hypertrade's liquidation-map board (GET {HYPERTRADE_URL}/liqmap/board, HYPERTRADE_URL being its /api/platform base):
// per coin, the nearest long and short liquidation clusters its crawler tracks. Optional and read-only; the board
// publishes no buckets, so a sweep can only be paired with the nearest cluster on its side, not the $ it cleared.
import { getJson, type Fetch } from "../http.ts";
import type { BoardCluster } from "../levels.ts";

export type BoardRow = { coin: string; nearestLong: BoardCluster | null; nearestShort: BoardCluster | null };

const cluster = (x: unknown): BoardCluster | null => {
  const c = x as Partial<BoardCluster> | null;
  return c && [c.priceLo, c.priceHi, c.distancePct, c.notionalUsd].every((v) => typeof v === "number" && Number.isFinite(v))
    ? { priceLo: c.priceLo!, priceHi: c.priceHi!, distancePct: c.distancePct!, notionalUsd: c.notionalUsd! }
    : null;
};

/** The board by coin. HYPERTRADE_TOKEN, when set, goes as the read bearer hypertrade's GETs accept. */
export async function hypertradeBoard(base: string, token: string | undefined, fetchFn?: Fetch): Promise<Map<string, BoardRow>> {
  const r = await getJson<{ rows?: unknown }>(`${base.replace(/\/+$/, "")}/liqmap/board`, token ? { headers: { authorization: `Bearer ${token}` } } : {}, fetchFn);
  if (!Array.isArray(r?.rows)) throw new Error("hypertrade: board without rows");
  const out = new Map<string, BoardRow>();
  for (const x of r.rows as Array<Record<string, unknown>>) {
    if (typeof x?.coin === "string") out.set(x.coin, { coin: x.coin, nearestLong: cluster(x.nearestLong), nearestShort: cluster(x.nearestShort) });
  }
  return out;
}
