// Higher-timeframe (daily) phase model, ported from hl-cycles (backend/src/model/htf.ts, MODEL section 1). Pure functions.
import { clamp, commitWithHysteresis, DAY, percentileRank, realizedVol, roc, sma } from "./indicators.ts";

/** One daily close. `t` is the UTC day start in ms. */
export type Bar = { t: number; c: number };

export type HtfPhase = "accumulation" | "expansion" | "euphoria" | "distribution" | "markdown" | "capitulation";

export type HtfPoint = Bar & {
  sma200: number | null;
  sma50: number | null;
  mayer: number | null;
  mayerPct: number | null;
  drawdown: number | null;
  sma200Slope30: number | null;
  roc30: number | null;
  roc365: number | null;
  rv30: number | null;
  rv30Pct: number | null;
  daysSinceLow365: number;
  trend: number | null; // T
  heat: number | null; // H
  rawPhase: HtfPhase | null;
  phase: HtfPhase | null; // committed
};

/** Floor to UTC day and forward-fill missing days (MODEL 1.1). */
function fillGaps(bars: Bar[]): Bar[] {
  const out: Bar[] = [];
  for (const raw of bars) {
    const cur = { t: Math.floor(raw.t / DAY) * DAY, c: raw.c };
    if (out.length === 0) {
      out.push(cur);
      continue;
    }
    let prev = out[out.length - 1]!;
    while (prev.t + DAY < cur.t) {
      out.push({ t: prev.t + DAY, c: prev.c });
      prev = out[out.length - 1]!;
    }
    out.push(cur);
  }
  return out;
}

function rawPhaseOf(p: { T: number | null; H: number | null; c: number; sma50: number | null; drawdown: number; roc30: number | null; daysSinceLow365: number }): HtfPhase | null {
  const { T, H, c, sma50, drawdown, roc30, daysSinceLow365 } = p;
  if (T == null || H == null) return null;
  if ((H <= -0.6 && daysSinceLow365 <= 30) || (roc30 != null && roc30 <= -0.3 && drawdown <= -0.5 && T < 0)) return "capitulation";
  if (H >= 0.75 && T >= 0.3) return "euphoria";
  if (H <= -0.35 && daysSinceLow365 > 30) return "accumulation";
  if (H >= 0.2 && sma50 != null && c < sma50 && T > -0.25) return "distribution";
  if (T >= 0.25) return "expansion";
  if (T <= -0.25) return "markdown";
  return H > 0 ? "distribution" : "accumulation";
}

/**
 * The daily model over ascending closes. A bar counts only once its day has ended (t + DAY <= now); missing days are
 * forward-filled. The first returned row is the first close given, so the spine is the returned `t` column.
 */
export function computeHtf(daily: Bar[], now: number): HtfPoint[] {
  const filled = fillGaps(daily.filter((x) => x.t + DAY <= now));
  const n = filled.length;
  const c = filled.map((x) => x.c);

  const sma50 = sma(c, 50);
  const sma200 = sma(c, 200);
  const mayer = c.map((x, i) => (sma200[i] == null ? null : x / (sma200[i] as number)));
  const mayerPct = percentileRank(mayer, 1460, 365);

  let ath = -Infinity;
  const drawdown = c.map((x) => {
    ath = Math.max(ath, x);
    return x / ath - 1;
  });

  const sma200Slope30 = sma200.map((v, i) => (i >= 30 && v != null && sma200[i - 30] != null ? (v as number) / (sma200[i - 30] as number) - 1 : null));
  const roc30 = roc(c, 30);
  const roc365 = roc(c, 365);
  const rv30 = realizedVol(c, 30, 365);
  const rv30Pct = percentileRank(rv30, 1460, 365);

  const daysSinceLow365 = c.map((_, i) => {
    let b = i;
    for (let j = Math.max(0, i - 364); j <= i; j++) if (c[j]! <= c[b]!) b = j;
    return i - b;
  });

  const tMayer = mayer.map((m) => (m == null ? null : Math.tanh(Math.log(m) / 0.15)));
  const tSlope = sma200Slope30.map((s) => (s == null ? null : Math.tanh(s / 0.04)));
  const tCross = sma50.map((s50, i) => (s50 == null || sma200[i] == null ? null : Math.tanh(Math.log((s50 as number) / (sma200[i] as number)) / 0.1)));
  const T = c.map((_, i) => {
    const a = tMayer[i];
    const b = tSlope[i];
    const e = tCross[i];
    return a == null || b == null || e == null ? null : 0.35 * a + 0.35 * b + 0.3 * e;
  });

  const hMayer = mayerPct.map((p) => (p == null ? null : 2 * p - 1));
  const hDrawdown = drawdown.map((d) => clamp(1 + d / 0.4));
  const hRoc365 = roc365.map((r) => (r == null ? null : Math.tanh(Math.log(1 + r) / 1.0)));
  const H = c.map((_, i) => {
    const a = hMayer[i];
    const b = hDrawdown[i];
    const e = hRoc365[i];
    return a == null || b == null || e == null ? null : 0.5 * a + 0.25 * b + 0.25 * e;
  });

  const rawPhase = c.map((x, i) => rawPhaseOf({ T: T[i]!, H: H[i]!, c: x, sma50: sma50[i]!, drawdown: drawdown[i]!, roc30: roc30[i]!, daysSinceLow365: daysSinceLow365[i]! }));
  const committed = commitWithHysteresis(rawPhase, (r) => (r === "euphoria" || r === "capitulation" ? 5 : 14), 28) as (HtfPhase | null)[];

  const points: HtfPoint[] = [];
  for (let i = 0; i < n; i++) {
    points.push({
      ...filled[i]!,
      sma200: sma200[i]!,
      sma50: sma50[i]!,
      mayer: mayer[i]!,
      mayerPct: mayerPct[i]!,
      drawdown: drawdown[i]!,
      sma200Slope30: sma200Slope30[i]!,
      roc30: roc30[i]!,
      roc365: roc365[i]!,
      rv30: rv30[i]!,
      rv30Pct: rv30Pct[i]!,
      daysSinceLow365: daysSinceLow365[i]!,
      trend: T[i]!,
      heat: H[i]!,
      rawPhase: rawPhase[i]!,
      phase: committed[i]!,
    });
  }
  return points;
}
