// Read-time grading of the routine's verdicts and of the raw signals they answer (docs/radar-watch.md "Verdicts"). Pure:
// candles in, numbers out; src/verdicts/read.ts fetches. Ported from hypertrade's extremes/grade.ts,
// shared/firstTouch.ts and moves/agentGrade.ts, on Hyperliquid 1h candles instead of stored snapshots. No LLM.
//
//   start      a verdict: its time and the live mark stamped at the ack; a raw signal: its time and its snapshot mark
//              (the coin's last 1h close before it when the snapshot had none)
//   side       a verdict's own side (a pass too: the side it passed on, so a pass gets an outcome); a raw signal: the
//              side its kind sets up (signalSide), none for funding_spread and narrative_crowded (counted, not graded)
//   horizons   4h, 24h, 72h: the close of the last 1h bar closed at or before start + h (at most an hour stale), signed
//              by the side; vs BTC subtracts BTC's move over the same span (null for BTC itself)
//   touch      a verdict with a kill: the first closed 1h bar opening at or after the start, within 72h, whose range
//              reaches the kill or the target. The kill wins a bar that holds both (`ambiguous`), and fills at the open
//              when the bar gapped through it. `open` while the 72h are not over, `none` after.
// Known limits: the bar holding the start is not read for touches (part of it is before the verdict), and 1h ranges
// see every wick but not their order inside the hour. Gross returns: no fees, no funding.
import { clusterStats, dayBucket, type ClusterStats } from "../stats.ts";
import type { Bar } from "../types.ts";
import type { RadarEvent, Side } from "../watch/types.ts";

const H = 3_600_000;
export const HORIZONS = [
  { horizon: "4h", h: 4 },
  { horizon: "24h", h: 24 },
  { horizon: "72h", h: 72 },
] as const;
export type Horizon = (typeof HORIZONS)[number]["horizon"];
export const TOUCH_WINDOW_H = 72;

export type BarTouch = { exit: "stop" | "target"; px: number; ambiguous: boolean };

/** hypertrade's shared/firstTouch.ts. `dir` 1 = long, -1 = short. The stop wins when both levels are inside the bar
 * (the order within a bar is unknown, so the worse is assumed); it fills at the stop, or at the open when the bar gapped
 * through it. A target fills at the target. Null when neither is touched. */
export function barTouch(dir: 1 | -1, stop: number, target: number | null, bar: { o: number; h: number; l: number }): BarTouch | null {
  const stopHit = dir > 0 ? bar.l <= stop : bar.h >= stop;
  const tgtHit = target != null && (dir > 0 ? bar.h >= target : bar.l <= target);
  if (stopHit) return { exit: "stop", px: dir > 0 ? Math.min(stop, bar.o) : Math.max(stop, bar.o), ambiguous: tgtHit };
  return tgtHit ? { exit: "target", px: target!, ambiguous: false } : null;
}

/** The close of the last 1h bar that closed at or before `t`, when it closed less than an hour before; else null. */
export function pxAt(bars: Bar[], t: number): number | null {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (bars[m]!.t + H <= t) lo = m + 1;
    else hi = m;
  }
  const b = bars[lo - 1];
  return b && t - (b.t + H) < H && b.c > 0 ? b.c : null;
}

export type GradeInput = { coin: string; side: Side; t0: number; entry: number | null; kill: number | null; target: number | null };
export type Touch = { first: "kill" | "target" | "none" | "open"; px: number | null; at: string | null; ambiguous: boolean };
export type Grade = { entry: number | null; horizons: Array<{ horizon: Horizon; ret: number | null; vsBtc: number | null }>; touch: Touch | null };

/** One verdict or signal on its coin's 1h bars (sorted by open time) and BTC's, as of `now`. */
export function gradeOne(g: GradeInput, bars: Bar[], btc: Bar[] | null, now: number): Grade {
  const sign = g.side === "long" ? 1 : -1;
  const entry = g.entry != null && g.entry > 0 ? g.entry : pxAt(bars, g.t0);
  const isBtc = g.coin === "BTC";
  const b0 = btc && !isBtc ? pxAt(btc, g.t0) : null;
  const horizons = HORIZONS.map(({ horizon, h }) => {
    const end = g.t0 + h * H;
    const exit = end <= now && entry ? pxAt(bars, end) : null;
    if (exit == null || !entry) return { horizon, ret: null, vsBtc: null };
    const raw = exit / entry - 1;
    const b1 = b0 != null ? pxAt(btc!, end) : null;
    return { horizon, ret: sign * raw, vsBtc: b0 != null && b1 != null ? sign * (raw - (b1 / b0 - 1)) : null };
  });
  let touch: Touch | null = null;
  if (g.kill != null) {
    const end = g.t0 + TOUCH_WINDOW_H * H;
    touch = { first: end <= now ? "none" : "open", px: null, at: null, ambiguous: false };
    for (const b of bars) {
      if (b.t < g.t0 || b.t >= end || b.t + H > now) continue;
      const hit = barTouch(sign, g.kill, g.target, b);
      if (hit) {
        touch = { first: hit.exit === "stop" ? "kill" : "target", px: hit.px, at: new Date(b.t).toISOString(), ambiguous: hit.ambiguous };
        break;
      }
    }
  }
  return { entry, horizons, touch };
}

const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
const flip = (s: Side): Side => (s === "long" ? "short" : "long");

/**
 * The side a raw signal sets up, so it can be graded without a verdict (hypertrade graded unanswered extremes on their
 * fade side). Zones, sweeps and level sweeps: the event's side (the trade the zone sets up). A liquidation burst: the
 * side flushed (longs liquidated: long). A funding extreme: against the side paying. A 2-sigma move and an OI drop:
 * against the move. A line close: the way it closed. A funding spread and a crowded narrative: none.
 */
export function signalSide(e: Pick<RadarEvent, "kind" | "side" | "facts">): Side | null {
  const f = (e.facts ?? {}) as Record<string, unknown>;
  switch (e.kind) {
    case "edge":
    case "sweep_a":
    case "sweep_b":
    case "sweep_c":
    case "sweep_abc":
    case "level_sweep":
    case "range_break":
    case "liq_burst":
      return e.side ?? null;
    case "funding_extreme":
      return e.side ? flip(e.side) : null;
    case "move_2sigma": {
      const z = num(f.z);
      return z == null || z === 0 ? null : z > 0 ? "short" : "long";
    }
    case "oi_drop": {
      const chg = (f.chg ?? {}) as Record<string, unknown>;
      const v = num(f.window === "4h" ? chg.h4 : chg.h1);
      return v == null || v === 0 ? null : v > 0 ? "short" : "long";
    }
    case "line_close": {
      const when = ((f.line ?? {}) as Record<string, unknown>).when;
      return when === "close_above" ? "long" : when === "close_below" ? "short" : null;
    }
    default:
      return null;
  }
}

export type GroupRow = {
  group: string;
  n: number;
  /** Rows with a 24h return. */
  graded: number;
  /** Per horizon, absolute and vs BTC: n, UTC-day clusters, hit rate (return > 0), mean over day means, 95% interval
   * (null under 5 clusters). Returns are fractions (0.04 = 4%). */
  horizons: Array<{ horizon: Horizon; abs: ClusterStats; vsBtc: ClusterStats }>;
  /** First touch over the rows with a kill; null when the group has none. */
  touch: { kill: number; target: number; none: number; open: number } | null;
};

/** One row per group: the groups in `order` first (shown even when empty), then the rest by size. */
export function summarize(rows: Array<{ group: string; atMs: number; grade: Grade | null }>, order: readonly string[] = []): GroupRow[] {
  const rest = [...new Set(rows.map((r) => r.group))].filter((g) => !order.includes(g));
  const size = (g: string) => rows.filter((r) => r.group === g).length;
  rest.sort((a, b) => size(b) - size(a) || (a < b ? -1 : a > b ? 1 : 0));
  return [...order, ...rest].map((group) => {
    const xs = rows.filter((r) => r.group === group);
    const stat = (horizon: Horizon, k: "ret" | "vsBtc") =>
      clusterStats(xs.flatMap((r) => {
        const v = r.grade?.horizons.find((h) => h.horizon === horizon)?.[k];
        return v == null ? [] : [{ x: v, bucket: dayBucket(r.atMs) }];
      }));
    const touched = xs.flatMap((r) => (r.grade?.touch ? [r.grade.touch.first] : []));
    return {
      group,
      n: xs.length,
      graded: xs.filter((r) => r.grade?.horizons.find((h) => h.horizon === "24h")?.ret != null).length,
      horizons: HORIZONS.map(({ horizon }) => ({ horizon, abs: stat(horizon, "ret"), vsBtc: stat(horizon, "vsBtc") })),
      touch: touched.length ? { kill: touched.filter((x) => x === "kill").length, target: touched.filter((x) => x === "target").length, none: touched.filter((x) => x === "none").length, open: touched.filter((x) => x === "open").length } : null,
    };
  });
}
