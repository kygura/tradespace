// A climax: an hour that was the coin's largest move of the last 30 days, on volume in the top 1% of those hours, with
// open interest not leaving unusually fast. Everything is measured against the coin's own last weeks, and up and down
// hours are read the same way. Nothing here says the move goes on or comes back: the scan proposes it as a trade with the
// move (src/setups.ts flowEventIdeas) next to the fade it already proposes, and what follows decides which one was right.
import { closedHourly } from "./auction.ts";
import { median, zRobust } from "./stats.ts";
import type { Bar, OiPoint } from "./types.ts";

const H = 3_600_000;
/** The window each hour is compared with: 30 days of hourly bars. */
export const WINDOW_BARS = 30 * 24;
/** The hour's volume ranks at or above this share of the window's hours. */
export const VOLUME_RANK = 0.99;
/** Robust sigmas of the coin's own hourly OI changes: a drop past this is positions closing, not a climax. */
export const OI_LEAVING_Z = -2;
/** The widest gap between scans ("5 1,3,5,7,9,13,17,21 * * *" in vercel.json), so a climax between scans is still read. */
export const CLIMAX_LOOKBACK_BARS = 4;
export const HOLD = "72h";
const HOLD_BARS = 72;

export type FlowEvent = {
  kind: "climax";
  /** The hour's direction. */
  side: "long" | "short";
  /** Close time of the hour that fired. */
  t: number;
  /** Robust z of the hour's return in the coin's own hours, signed. */
  z: number;
  /** The hour's volume over the window's median hour. */
  volumeX: number;
  oiChg1h: number;
  low24h: number;
  high24h: number;
  /** 14-day mean of the daily sum of hourly ranges. */
  dayPath: number;
  /** The coin's own median excursion over 72h (fraction), both directions pooled, over the bars held. */
  run72h: number;
};

export type FlowEventRead = { climax: FlowEvent | null };

/** OI at or before t, from points no older than 2h. */
function oiAt(points: OiPoint[], t: number): number | null {
  let v: OiPoint | undefined;
  for (const p of points) if (p.t <= t) v = p;
  return v && t - v.t <= 2 * H ? v.oi : null;
}

/** Median of how far price ran up and how far it ran down over every 72h window (one every 6h). */
function medianRun(bars: Bar[]): number | null {
  const runs: number[] = [];
  for (let i = 0; i + HOLD_BARS < bars.length; i += 6) {
    const w = bars.slice(i + 1, i + 1 + HOLD_BARS);
    const c = bars[i]!.c;
    runs.push(Math.max(0, Math.max(...w.map((b) => b.h)) / c - 1), Math.max(0, 1 - Math.min(...w.map((b) => b.l)) / c));
  }
  return runs.length >= 40 ? median(runs) : null;
}

export function flowEventRead(bars1h: Bar[], oi: OiPoint[] | null, now: number): FlowEventRead {
  const bars = closedHourly(bars1h, now);
  const n = bars.length;
  if (n < WINDOW_BARS + 2 || !oi?.length) return { climax: null };
  const lr = (k: number) => Math.log(bars[k]!.c / bars[k - 1]!.c);
  for (let i = n - 1; i >= n - CLIMAX_LOOKBACK_BARS && i > WINDOW_BARS; i--) {
    const win: number[] = [];
    for (let k = i - WINDOW_BARS; k < i; k++) win.push(lr(k));
    const ret = lr(i);
    if (win.some((x) => Math.abs(x) >= Math.abs(ret))) continue;
    const vols = bars.slice(i - WINDOW_BARS, i).map((b) => b.v);
    if (vols.filter((v) => v < bars[i]!.v).length / vols.length < VOLUME_RANK) continue;
    const close = bars[i]!.t + H;
    const chg = (t: number) => {
      const a = oiAt(oi, t), b = oiAt(oi, t - H);
      return a && b ? a / b - 1 : null;
    };
    const oiChg1h = chg(close);
    if (oiChg1h == null) continue;
    const hist: number[] = [];
    for (let t = close - H; t - H >= oi[0]!.t; t -= H) {
      const x = chg(t);
      if (x != null) hist.push(x);
    }
    const oiZ = zRobust(oiChg1h, hist, 1e-3, 48);
    const z = zRobust(ret, win, 1e-4, WINDOW_BARS);
    const run72h = medianRun(bars);
    if (oiZ == null || oiZ <= OI_LEAVING_Z || z == null || !run72h) continue;
    const day = bars.slice(-24);
    const climax: FlowEvent = {
      kind: "climax", side: ret > 0 ? "long" : "short", t: close, z, volumeX: bars[i]!.v / (median(vols) || 1), oiChg1h,
      low24h: Math.min(...day.map((b) => b.l)), high24h: Math.max(...day.map((b) => b.h)),
      dayPath: bars.slice(-14 * 24).reduce((s, b) => s + (b.h - b.l), 0) / 14, run72h,
    };
    return { climax };
  }
  return { climax: null };
}
