// Dependency-free robust statistics, ported from hypertrade's src/shared/signalMath.ts.

export const MAD_SCALE = 1.4826;

export function mean(xs: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < xs.length; i++) s += xs[i]!;
  return s / xs.length;
}

export function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function mad(xs: number[]): number {
  const m = median(xs);
  return median(xs.map((x) => Math.abs(x - m)));
}

export function robustSigma(xs: number[], floor: number): number {
  return Math.max(floor, mad(xs) * MAD_SCALE);
}

/** Robust z: (x − median) / max(floor, MAD · 1.4826). Null below `minN` samples. */
export function zRobust(x: number, base: number[], floor: number, minN = 10): number | null {
  const b = base.filter(Number.isFinite);
  if (b.length < minN || !Number.isFinite(x)) return null;
  return (x - median(b)) / robustSigma(b, floor);
}

/** Hourly funding rate → annualized percent. */
export const aprFromHourly = (hourly: number): number => hourly * 24 * 365 * 100;

/** Average true range over the last `period` bars; null until there are period + 1 bars. */
export function atr(bars: Array<{ h: number; l: number; c: number }>, period = 14): number | null {
  if (bars.length <= period) return null;
  let s = 0;
  for (let i = bars.length - period; i < bars.length; i++) {
    const b = bars[i]!;
    const pc = bars[i - 1]!.c;
    s += Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
  }
  return s / period;
}

/** Log returns over `span` bars, sampled every `step` bars walking back from the last close (overlap when step < span). */
export function spanReturns(closes: number[], span: number, step: number): number[] {
  const out: number[] = [];
  for (let end = closes.length - 1 - step; end - span >= 0; end -= step) {
    const a = closes[end - span]!;
    const b = closes[end]!;
    if (a > 0 && b > 0) out.push(Math.log(b / a));
  }
  return out;
}

export const round = (x: number, dp = 4): number => {
  const f = 10 ** dp;
  return Math.round(x * f) / f;
};

/** Below this many clusters a 95% interval is not quoted (null): a thin sample reads as thin. */
export const CI_MIN_CLUSTERS = 5;
// Two-sided 95% t critical values, df 4..30; 1.96 above.
const T95 = [2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042];
const tCrit = (df: number) => (df > 30 ? 1.96 : T95[df - 4]!);

export type ClusterStats = { n: number; clusters: number; hitRate: number | null; mean: number | null; ci95: [number, number] | null };

/** The UTC day of a time: one market move fires many coins at once, so a day is one cluster. */
export const dayBucket = (atMs: number) => Math.floor(atMs / 86_400_000);

/**
 * Ported from hypertrade's platform/stats.ts clusterStats. Values of one `bucket` are one cluster (correlated, not
 * independent): `mean` and the 95% t-interval run over cluster means, the interval null under CI_MIN_CLUSTERS
 * clusters. n and hitRate (x > 0, strictly) stay per value.
 */
export function clusterStats(xs: ReadonlyArray<{ x: number; bucket: number }>): ClusterStats {
  if (!xs.length) return { n: 0, clusters: 0, hitRate: null, mean: null, ci95: null };
  const cl = new Map<number, number[]>();
  for (const { x, bucket } of xs) cl.set(bucket, [...(cl.get(bucket) ?? []), x]);
  const ms = [...cl.values()].map((v) => mean(v));
  const k = ms.length;
  const m = mean(ms);
  let ci95: [number, number] | null = null;
  if (k >= CI_MIN_CLUSTERS) {
    const sd = Math.sqrt(ms.reduce((a, x) => a + (x - m) ** 2, 0) / (k - 1));
    const h = (tCrit(k - 1) * sd) / Math.sqrt(k);
    ci95 = [m - h, m + h];
  }
  return { n: xs.length, clusters: k, hitRate: xs.filter((v) => v.x > 0).length / xs.length, mean: m, ci95 };
}

/** Confluence weight from hypertrade's intel/diff.ts: 1 for a lone signal, +0.25 per further independent source, capped at 1.5. */
export const confluence = (k: number): number => Math.min(1.5, 1 + 0.25 * (Math.max(1, k) - 1));
