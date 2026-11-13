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

/** Confluence weight from hypertrade's intel/diff.ts: 1 for a lone signal, +0.25 per further independent source, capped at 1.5. */
export const confluence = (k: number): number => Math.min(1.5, 1 + 0.25 * (Math.max(1, k) - 1));
