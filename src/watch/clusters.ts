// Estimated liquidation clusters from public data. Pure.
//
// No venue publishes where open positions get liquidated. This is the estimate every heatmap uses, and the watch's own
// source; hypertrade's tracked board (src/sources/hypertrade.ts, only when HYPERTRADE_URL is set) is shown beside it,
// never instead of it: OI added in an hour is assumed opened
// at that hour's typical price, split evenly between longs and shorts, across a leverage mix, and each slice gets the
// price it would be liquidated at. OI that leaves shrinks every cell pro rata; a cell that price has traded through is
// gone. The result says where forced flow probably rests, not how much: heatmaps overstate (the Nov 21 flush realized
// about a fifth of a modelled $6.5B). The 25 bp grid and the nearest-cluster rule are ported
// from hypertrade's platform/liqmap.ts and live here; nothing in the watch needs hypertrade to run.
import type { Bar, OiPoint } from "../types.ts";
import type { Cluster } from "./types.ts";

/** Share of new OI at each leverage. A guess; the cluster's place matters more than its size. */
export const LEVERAGE_MIX: Array<[number, number]> = [
  [5, 0.1],
  [10, 0.3],
  [20, 0.25],
  [50, 0.25],
  [100, 0.1],
];
/** Maintenance margin, as a fraction of entry. */
const MM = 0.005;
export const BUCKET_BPS = 25;
const MIN_CLUSTER_USD = 250_000;

export const bucketIndex = (px: number, bps = BUCKET_BPS) => Math.floor(Math.log(px) / Math.log(1 + bps / 1e4));
export const bucketBounds = (idx: number, bps = BUCKET_BPS) => ({ priceLo: (1 + bps / 1e4) ** idx, priceHi: (1 + bps / 1e4) ** (idx + 1) });

export type Cell = { idx: number; priceLo: number; priceHi: number; longUsd: number; shortUsd: number };

/** Liquidation price of a position opened at `px` with leverage `lev`. */
export const liqPx = (px: number, lev: number, side: "long" | "short") => (side === "long" ? px * (1 - 1 / lev + MM) : px * (1 + 1 / lev - MM));

/** The modelled map at `mark`, cells sorted by price, within mark × (1 ± rangePct). */
export function estimateMap(bars1h: Bar[], oi1h: OiPoint[], mark: number, rangePct = 0.15): Cell[] {
  const oiAt = new Map<number, number>();
  for (const p of oi1h) oiAt.set(Math.round(p.t / 3_600_000), p.oi);
  const long = new Map<number, number>();
  const short = new Map<number, number>();
  let prev: number | null = null;
  for (const b of bars1h) {
    // Clear what this bar traded through: longs liquidate on the low, shorts on the high.
    for (const [idx] of long) if (bucketBounds(idx).priceLo >= b.l) long.delete(idx);
    for (const [idx] of short) if (bucketBounds(idx).priceHi <= b.h) short.delete(idx);
    const oi = oiAt.get(Math.round(b.t / 3_600_000)) ?? oiAt.get(Math.round(b.t / 3_600_000) + 1);
    if (oi == null || !(oi > 0)) continue;
    if (prev != null) {
      const d = oi - prev;
      if (d > 0) {
        const px = (b.h + b.l + b.c) / 3;
        const half = (d * px) / 2;
        for (const [lev, w] of LEVERAGE_MIX) {
          const li = bucketIndex(liqPx(px, lev, "long"));
          const si = bucketIndex(liqPx(px, lev, "short"));
          long.set(li, (long.get(li) ?? 0) + half * w);
          short.set(si, (short.get(si) ?? 0) + half * w);
        }
      } else if (d < 0 && prev > 0) {
        const k = oi / prev;
        for (const m of [long, short]) for (const [idx, v] of m) m.set(idx, v * k);
      }
    }
    prev = oi;
  }
  const lo = mark * (1 - rangePct);
  const hi = mark * (1 + rangePct);
  const cells = new Map<number, Cell>();
  const put = (idx: number, key: "longUsd" | "shortUsd", v: number) => {
    const c = cells.get(idx) ?? { idx, ...bucketBounds(idx), longUsd: 0, shortUsd: 0 };
    c[key] += v;
    cells.set(idx, c);
  };
  for (const [idx, v] of long) {
    const { priceHi, priceLo } = bucketBounds(idx);
    if (priceHi <= mark && priceLo >= lo && v > 0) put(idx, "longUsd", v);
  }
  for (const [idx, v] of short) {
    const { priceHi, priceLo } = bucketBounds(idx);
    if (priceLo >= mark && priceHi <= hi && v > 0) put(idx, "shortUsd", v);
  }
  return [...cells.values()].sort((a, b) => a.idx - b.idx);
}

const asCluster = (c: Cell, key: "longUsd" | "shortUsd", mark: number): Cluster => {
  const edge = key === "longUsd" ? c.priceHi : c.priceLo;
  return { priceLo: round(c.priceLo), priceHi: round(c.priceHi), distancePct: round((Math.abs(mark - edge) / mark) * 100, 2), notionalUsd: Math.round(c[key]) };
};

/** The nearest-cluster rule (ported from hypertrade): the cell nearest the mark holding ≥ 1% of its side and ≥ $250k. Plus the biggest cell each side. */
export function clustersOf(cells: Cell[], mark: number): { long: Cluster | null; short: Cluster | null; biggestLong: Cluster | null; biggestShort: Cluster | null } {
  const side = (key: "longUsd" | "shortUsd") => {
    const total = cells.reduce((a, c) => a + c[key], 0);
    const min = Math.max(total * 0.01, MIN_CLUSTER_USD);
    const near = key === "longUsd" ? [...cells].reverse() : cells;
    const nearest = near.find((c) => c[key] >= min);
    const biggest = cells.reduce<Cell | null>((m, c) => (c[key] > (m?.[key] ?? 0) ? c : m), null);
    return { nearest: nearest ? asCluster(nearest, key, mark) : null, biggest: biggest && biggest[key] >= min ? asCluster(biggest, key, mark) : null };
  };
  const l = side("longUsd");
  const s = side("shortUsd");
  return { long: l.nearest, short: s.nearest, biggestLong: l.biggest, biggestShort: s.biggest };
}

function round(x: number, dp?: number): number {
  const d = dp ?? (x >= 1000 ? 0 : x >= 1 ? 2 : 6);
  const f = 10 ** d;
  return Math.round(x * f) / f;
}
