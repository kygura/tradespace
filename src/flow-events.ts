// Rare forced-flow events: the two that held in the forced-flow replay (backtest/flow-replay/events.ts, Binance perps
// Dec 2021 to Nov 2026, BTC ETH SOL and again on XRP DOGE ZEC HYPE). Both are long only, held 72h:
//
//   climax   an hourly close that moved 4+ sigma up (against the coin's last 30 days of hourly returns) on 6x its
//            30-day mean volume, with open interest not falling by 2% or more in that hour. Buy with the move.
//   flush    open interest down 12% or more over 24h while price fell over the same 24h. Buy the forced selling.
//
// Stop: 0.25 of the coin's daily path (14-day mean of the summed hourly ranges) under the last 24h low, as in the replay.
// Target: the event's median 72h favourable excursion in the replay. Out after 72h if neither is hit.
// Fading either of them, and every short-side event tested, lost in the replay, so there is no short here.
import { closedHourly } from "./auction.ts";
import type { Bar, OiPoint } from "./types.ts";

const H = 3_600_000;
/** A 30-day window of hourly bars for sigma and mean volume. */
export const SIGMA_BARS = 30 * 24;
export const CLIMAX_Z = 4;
export const CLIMAX_VOLUME_X = 6;
/** OI may fall less than this in the climax hour (a bigger drop is a cascade, which did not hold on the majors). */
export const CLIMAX_OI_FLOOR = -0.02;
export const FLUSH_OI_24H = -0.12;
/** The widest gap between scans ("5 1,3,5,7,9,13,17,21 * * *" in vercel.json), so a climax between scans is still read. */
export const CLIMAX_LOOKBACK_BARS = 4;
export const HOLD = "72h";
/** Median 72h favourable excursion in the replay (core coins): where the target sits. */
export const TARGET_PCT = { climax: 0.046, flush: 0.058 } as const;

export type FlowEvent = {
  kind: "climax" | "flush";
  /** Close time of the hour that fired. */
  t: number;
  /** climax: sigma of the hour's return; flush: 24h OI change as a fraction. */
  z: number;
  volumeX?: number;
  oiChg1h?: number | null;
  oiChg24h?: number;
  ret24h?: number;
  low24h: number;
  /** 14-day mean of the daily sum of hourly ranges. */
  dayPath: number;
};

export type FlowEventRead = { climax: FlowEvent | null; flush: FlowEvent | null };

/** OI at or before t, from points no older than 2h. */
function oiAt(points: OiPoint[], t: number): number | null {
  let v: OiPoint | undefined;
  for (const p of points) if (p.t <= t) v = p;
  return v && t - v.t <= 2 * H ? v.oi : null;
}

export function flowEventRead(bars1h: Bar[], oi: OiPoint[] | null, now: number): FlowEventRead {
  const bars = closedHourly(bars1h, now);
  const n = bars.length;
  const none: FlowEventRead = { climax: null, flush: null };
  if (n < SIGMA_BARS + 2 || n < 14 * 24 + 1) return none;
  const dayPath = bars.slice(-14 * 24).reduce((s, b) => s + (b.h - b.l), 0) / 14;
  const low24h = Math.min(...bars.slice(-24).map((b) => b.l));

  let climax: FlowEvent | null = null;
  for (let i = n - 1; i >= n - CLIMAX_LOOKBACK_BARS && i > SIGMA_BARS; i--) {
    const lr = (k: number) => Math.log(bars[k]!.c / bars[k - 1]!.c);
    const win: number[] = [];
    for (let k = i - SIGMA_BARS; k < i; k++) win.push(lr(k));
    const mu = win.reduce((a, b) => a + b, 0) / win.length;
    const sd = Math.sqrt(win.reduce((a, b) => a + (b - mu) ** 2, 0) / win.length);
    const z = sd > 0 ? lr(i) / sd : 0;
    const vMean = bars.slice(i - SIGMA_BARS, i).reduce((a, b) => a + b.v, 0) / SIGMA_BARS;
    const volumeX = vMean > 0 ? bars[i]!.v / vMean : 0;
    if (z < CLIMAX_Z || volumeX < CLIMAX_VOLUME_X || !oi?.length) continue;
    const close = bars[i]!.t + H;
    const a = oiAt(oi, close), b = oiAt(oi, close - H);
    const oiChg1h = a != null && b != null ? a / b - 1 : null;
    if (oiChg1h == null || oiChg1h <= CLIMAX_OI_FLOOR) continue;
    climax = { kind: "climax", t: close, z, volumeX, oiChg1h, low24h, dayPath };
    break;
  }

  let flush: FlowEvent | null = null;
  if (oi?.length && n > 24) {
    const close = bars[n - 1]!.t + H;
    const a = oiAt(oi, close), b = oiAt(oi, close - 24 * H);
    const ret24h = bars[n - 1]!.c / bars[n - 25]!.c - 1;
    if (a != null && b != null) {
      const oiChg24h = a / b - 1;
      if (oiChg24h <= FLUSH_OI_24H && ret24h < 0) flush = { kind: "flush", t: close, z: oiChg24h, oiChg24h, ret24h, low24h, dayPath };
    }
  }
  return { climax, flush };
}
