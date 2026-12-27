// One chart read on its own: the last closed bars of 15m, 4h, 1d or 1w, and the ideas they give. Nothing from a faster
// chart gets in except the live price an idea would enter at, so an hour's noise cannot make or lift a daily idea. The
// 1h chart is the scan's own hourly read (src/features.ts, src/setups.ts buildIdeas). Pure: bars in, numbers out.
import type { Config } from "../config.ts";
import { resample, sweepRead, type SweepRead } from "../levels.ts";
import { finish, fmt } from "../setups.ts";
import { sweepSignal } from "../signals.ts";
import { atr, median, spanReturns, zRobust } from "../stats.ts";
import { TF_HOURS, type Timeframe } from "../timeframe.ts";
import type { Bar, Idea, LiqSummary, Signal } from "../types.ts";
import { barOpen, type ChartSettings } from "./settings.ts";

const H = 3_600_000;
const D = 24 * H;
/** Past moves sampled for a z, about: enough to rank against without using the same bars over and over. */
const SAMPLES = 40;
const MIN_SAMPLES = 20;
/** A stop is never closer than one ATR of its own chart, the desk's own floor for a setup (DESK_MIN_STOP_ATR). */
const MIN_STOP_ATR = 1;

export type ChartRead = {
  tf: Timeframe;
  /** When the last bar read closed. */
  closedAt: string;
  close: number;
  atr: number;
  /** Highest high and lowest low of the longest move measured. */
  hi: number;
  lo: number;
  moves: Array<{ bars: number; pct: number; z: number | null }>;
  range: { bars: number; lo: number; hi: number; mid: number; z: number | null } | null;
  sweep: SweepRead | null;
};

/** Whole weeks (Monday to Sunday, UTC) from closed daily bars; a week with a day missing is left out. */
export function weeks(days: Bar[]): Bar[] {
  const by = new Map<number, Bar[]>();
  for (const b of days) by.set(barOpen("1w", b.t), [...(by.get(barOpen("1w", b.t)) ?? []), b]);
  return [...by].filter(([, bs]) => bs.length === 7).sort((a, b) => a[0] - b[0]).map(([t, bs]) => ({ t, o: bs[0]!.o, h: Math.max(...bs.map((b) => b.h)), l: Math.min(...bs.map((b) => b.l)), c: bs.at(-1)!.c, v: bs.reduce((s, b) => s + b.v, 0) }));
}

/** A chart's closed bars from what the scan holds: the 1h history, and the closed days when they were read. */
export function chartBars(tf: Timeframe, s: { bars1h: Bar[]; days?: Bar[]; fast?: Bar[] }, now: number): Bar[] {
  const days = s.days?.length ? s.days.filter((b) => b.t + D <= now) : resample(s.bars1h, D, now);
  if (tf === "1w") return weeks(days);
  if (tf === "1d") return days;
  if (tf === "15m") return (s.fast ?? []).filter((b) => b.t + TF_HOURS["15m"] * H <= now);
  return resample(s.bars1h, TF_HOURS[tf] * H, now);
}

/** The chart as its last closed bar left it. Null with too few bars for an ATR. */
export function readChart(tf: Timeframe, set: ChartSettings, src: { bars1h: Bar[]; days?: Bar[]; fast?: Bar[]; liq?: LiqSummary | null }, now: number): ChartRead | null {
  const bars = chartBars(tf, src, now);
  const last = bars.at(-1);
  const a = atr(bars, 14);
  // A chart whose last bar is old (a halted or delisted market) is not read as if it were current.
  if (!last || !a || last.t + 2 * TF_HOURS[tf] * H <= barOpen(tf, now)) return null;
  const closes = bars.map((b) => b.c);
  const n = closes.length;
  const moves = set.moveBars.filter((k) => n > k).map((k) => {
    const r = Math.log(last.c / closes[n - 1 - k]!);
    return { bars: k, pct: (Math.exp(r) - 1) * 100, z: zRobust(r, spanReturns(closes, k, Math.max(1, Math.floor((n - k) / SAMPLES))), 1e-3, MIN_SAMPLES) };
  });
  let range: ChartRead["range"] = null;
  if (n > set.rangeBars) {
    const win = bars.slice(-1 - set.rangeBars, -1);
    const mid = median(win.map((b) => b.c));
    const dist = (i: number) => Math.log(closes[i]! / median(closes.slice(i - set.rangeBars, i)));
    const step = Math.max(1, Math.floor((n - 1 - set.rangeBars) / SAMPLES));
    const past: number[] = [];
    for (let i = n - 1 - step; i >= set.rangeBars; i -= step) past.push(dist(i));
    range = { bars: set.rangeBars, lo: Math.min(...win.map((b) => b.l)), hi: Math.max(...win.map((b) => b.h)), mid, z: zRobust(dist(n - 1), past, 1e-3, MIN_SAMPLES) };
  }
  const recent = bars.slice(-Math.max(...set.moveBars));
  return {
    tf,
    closedAt: new Date(last.t + TF_HOURS[tf] * H).toISOString(),
    close: last.c,
    atr: a,
    hi: Math.max(...recent.map((b) => b.h)),
    lo: Math.min(...recent.map((b) => b.l)),
    moves,
    range,
    sweep: (tf === "4h" || tf === "1d") && set.setups.includes("sweep_reclaim") ? sweepRead(src.bars1h, now, src.liq ?? null, [tf]) : null,
  };
}

const zs = (z: number) => `${z >= 0 ? "+" : ""}${z.toFixed(1)}σ`;
const pct = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(1)}%`;

/** How the chart's stretch reads, when a move or the distance from its range is unusual for the coin on this chart. */
function stretch(r: ChartRead, cfg: Config): Signal | null {
  const t = cfg.thresholds;
  const hits = [...r.moves.filter((m) => m.z != null && Math.abs(m.z) >= t.returnZ).map((m) => m.z!), ...(r.range?.z != null && Math.abs(r.range.z) >= t.rangeZ ? [r.range.z] : [])];
  if (!hits.length) return null;
  const z = hits.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a));
  const bits = [...r.moves.filter((m) => m.z != null).map((m) => `${m.bars} bars ${pct(m.pct)} (${zs(m.z!)})`), ...(r.range?.z != null ? [`${zs(r.range.z)} from its ${r.range.bars}-bar range`] : [])];
  return { kind: "price_deviation", source: "price", z, text: `Extreme move on the ${r.tf} chart: ${bits.join(", ")}` };
}

/** The chart's ideas at the live price, each scored on this chart's own signal only. The daily pullback, read
 * from the hourly bars, comes from src/setups.ts trendIdeas and carries its chart too. */
export function chartIdeas(coin: string, r: ChartRead, mark: number, set: ChartSettings, cfg: Config): Idea[] {
  const out: Idea[] = [];
  const on = (s: Idea["setup"]) => set.setups.includes(s);
  const put = (i: Idea | null) => void (i && out.push(i));
  const dev = on("fade_extension") ? stretch(r, cfg) : null;
  if (dev && r.range) {
    const up = dev.z! > 0;
    const edge = up ? Math.max(r.hi, mark) : Math.min(r.lo, mark);
    // Off the extreme by half an ATR of this chart: a move still running has no edge to put a stop behind.
    if (up ? mark <= edge - 0.5 * r.atr : mark >= edge + 0.5 * r.atr) {
      const stop = up ? edge + 0.5 * r.atr : edge - 0.5 * r.atr;
      put(finish({
        coin, side: up ? "short" : "long", setup: "fade_extension", tf: r.tf, entry: mark, zone: edge, stop, target: r.range.mid,
        thesis: `Stretched ${up ? "up" : "down"} on the ${r.tf} chart and already off the extreme; the first level back is the ${r.range.bars}-bar midpoint.`,
        invalidation: `Acceptance ${up ? "above" : "below"} ${fmt(stop)} (the ${r.tf} extreme and half an ATR).`,
      }, r.atr, [dev], MIN_STOP_ATR));
    }
  }
  const sw = r.sweep;
  if (sw && r.range) {
    const long = sw.side === "low";
    const stop = long ? sw.extreme - 0.25 * r.atr : sw.extreme + 0.25 * r.atr;
    const base = {
      coin, side: long ? "long" as const : "short" as const, setup: "sweep_reclaim" as const, tf: r.tf, entry: mark, zone: sw.level.px, stop,
      thesis: `Swept the ${sw.level.key} ${fmt(sw.level.px)} on the ${r.tf} chart and closed back ${long ? "above" : "below"} it; the stops ${long ? "under" : "over"} it are cleared, and a reclaim trades back into the ${r.range.bars}-bar range.`,
      invalidation: `Trade ${long ? "under the sweep low" : "over the sweep high"} ${fmt(stop)} (the wick and a quarter of an ATR).`,
    };
    const tries = [r.range.mid, long ? r.range.hi : r.range.lo].map((target) => finish({ ...base, target }, r.atr, [sweepSignal(sw)], MIN_STOP_ATR)).filter((i): i is Idea => i != null);
    put(tries.find((i) => i.rr >= cfg.minRR) ?? tries.sort((a, b) => b.rr - a.rr)[0] ?? null);
  }
  return out;
}

/** The chart in one line, for its reader and the log. */
export function chartLine(coin: string, r: ChartRead): string {
  const m = r.moves.map((x) => `${x.bars} bars ${pct(x.pct)}${x.z == null ? "" : ` (${zs(x.z)})`}`);
  return `${coin} ${r.tf} close ${fmt(r.close)}, ATR ${((r.atr / r.close) * 100).toFixed(1)}%, ${m.join(", ")}${r.range ? `, ${r.range.bars}-bar range ${fmt(r.range.lo)} to ${fmt(r.range.hi)}, mid ${fmt(r.range.mid)}${r.range.z == null ? "" : ` (${zs(r.range.z)})`}` : ", too few bars for its range"}`;
}

