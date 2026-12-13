// The measured liquidation map (docs/stops.md), ported from hypertrade's src/server/platform/liqmap.ts (aggregate,
// coverage). Pure: no network, no disk.
//
// The crawler already keeps every polled holder's liquidation price (positions.liq_px). Summed on the 25 bp grid of
// src/watch/clusters.ts, they say where forced flow rests among the wallets the server has seen, measured instead of
// modelled. Like the stop map it is a sample: read it with its coverage figure.
import { bucketBounds, bucketIndex, type Cell } from "../watch/clusters.ts";
import { coverage } from "./crawl.ts";

export interface LiqPosition {
  address: string;
  /** Signed size in coins: positive long, negative short. */
  szi: number;
  positionValue: number;
  liqPx: number | null;
  /** ms */
  polledAt: number;
}

/**
 * hypertrade's aggregate: liquidation notional per 25 bp cell. Longs liquidate below mark, shorts above; a position with
 * no liquidation price (cross margin with room to spare), one on the wrong side of mark (stale: price already went
 * through it) or outside mark × (1 ± rangePct) is left out. Cells sorted by idx.
 */
export function aggregateLiq(positions: Array<Pick<LiqPosition, "szi" | "positionValue" | "liqPx">>, o: { mark: number; bucketBps: number; rangePct: number }): Cell[] {
  const { mark, bucketBps, rangePct } = o;
  if (!(mark > 0) || !(bucketBps > 0) || !(rangePct > 0) || !Number.isFinite(mark + bucketBps + rangePct)) return [];
  const lo = mark * (1 - rangePct);
  const hi = mark * (1 + rangePct);
  const cells = new Map<number, Cell>();
  for (const p of positions) {
    const px = p.liqPx;
    if (px == null || !Number.isFinite(px) || !(px > 0) || !Number.isFinite(p.positionValue) || !(p.positionValue >= 0) || px < lo || px > hi || p.szi === 0) continue;
    const long = p.szi > 0;
    if (long ? px >= mark : px <= mark) continue;
    const idx = bucketIndex(px, bucketBps);
    const c = cells.get(idx) ?? { idx, ...bucketBounds(idx, bucketBps), longUsd: 0, shortUsd: 0 };
    if (long) c.longUsd += p.positionValue;
    else c.shortUsd += p.positionValue;
    cells.set(idx, c);
  }
  return [...cells.values()].sort((a, b) => a.idx - b.idx);
}

export interface LiqCoverage {
  /** Notional of every fresh crawled position in the coin, liquidation price or not. */
  trackedUsd: number;
  /** trackedUsd over both sides of OI (2 × OI × mark), capped at 1; null without OI (unknown, never 0). */
  ratio: number | null;
  positions: number;
  wallets: number;
  /** How old the polls behind the map are, in seconds (nearest-rank percentiles); null without positions. */
  pollAgeP50Sec: number | null;
  pollAgeP90Sec: number | null;
}

/** Nearest-rank percentile of a sorted array. */
const pct = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;

/** hypertrade's coverage, on the stop map's coverage rule (crawl.ts coverage: OI counts one side of each trade). */
export function liqCoverage(positions: Array<Pick<LiqPosition, "address" | "positionValue" | "polledAt">>, oiCoins: number, mark: number, now: number): LiqCoverage {
  const trackedUsd = positions.reduce((a, p) => a + (Number.isFinite(p.positionValue) && p.positionValue > 0 ? p.positionValue : 0), 0);
  const ages = positions
    .map((p) => (now - p.polledAt) / 1000)
    .filter((a) => Number.isFinite(a) && a >= 0)
    .sort((a, b) => a - b);
  return {
    trackedUsd,
    ratio: coverage(trackedUsd, oiCoins, mark),
    positions: positions.length,
    wallets: new Set(positions.map((p) => p.address)).size,
    pollAgeP50Sec: ages.length ? Math.round(pct(ages, 0.5)) : null,
    pollAgeP90Sec: ages.length ? Math.round(pct(ages, 0.9)) : null,
  };
}
