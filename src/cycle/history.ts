// Bitcoin's past cycles beside the current one, each with its own figures (docs/cycle.md). Every high, low and date is
// found in the price history on each read; none is typed here. Context for the reader: no score, size, limit or order
// reads it. Pure.
import { DAY } from "./indicators.ts";
import type { HtfPhase, HtfPoint } from "./htf.ts";

/** A cycle high is an all-time high (daily close) no later close passed for this many days. */
export const STOOD_DAYS = 365;
/** "Near the low" is a close within this share above it. */
export const NEAR_LOW = 0.25;
/** Volatility is read this many days either side of the low. */
export const VOL_SIDE_DAYS = 90;
/** The drawn fall keeps one close in this many, plus the low and the last. */
const DRAW_EVERY = 7;

export type Cycle = {
  /** `date` is a UTC day, `price` that day's close. */
  high: { date: string; price: number };
  low: { date: string; price: number };
  /** The low against the high: -0.77 is 77% below. */
  fall: number;
  highToLow: number;
  /** Closes within NEAR_LOW of the low, and how many days after the low the last of them came. */
  nearLow: { closes: number; lastAfter: number };
  /** 30-day realized volatility, a year's rate, before, at and after the low. Null where there is no such day yet. */
  vol: { before: number | null; at: number | null; after: number | null };
  /** Days from the low to the first close above the high; null while that hasn't happened. */
  lowToNewHigh: number | null;
  /** [days since the high, fall from it], for the drawing. */
  line: [number, number][];
};

export type CycleHistory = {
  /** The last closed UTC day read. */
  asOf: string;
  since: string;
  past: Cycle[];
  /** The latest all-time high and the lowest close since: a low so far, not a finished one. */
  now: Cycle & { price: number; fallNow: number; daysSinceHigh: number; daysSinceLow: number; phase: HtfPhase | null; phaseSince: string | null };
};

const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const round = (x: number, d = 4) => Number(x.toFixed(d));

/** The cycle from the high at `h` up to, not including, `end`. */
function cycleAt(p: HtfPoint[], h: number, end: number): Cycle {
  const top = p[h]!.c;
  let lo = h;
  for (let i = h; i < end; i++) if (p[i]!.c < p[lo]!.c) lo = i;
  const low = p[lo]!.c;
  let closes = 0;
  let last = lo;
  const line: [number, number][] = [];
  for (let i = h; i < end; i++) {
    if (p[i]!.c <= low * (1 + NEAR_LOW)) {
      closes++;
      last = i;
    }
    if ((i - h) % DRAW_EVERY === 0 || i === lo || i === end - 1) line.push([i - h, round(p[i]!.c / top - 1, 3)]);
  }
  const vol = (i: number) => {
    const v = p[i]?.rv30;
    return v == null ? null : round(v);
  };
  return {
    high: { date: iso(p[h]!.t), price: top },
    low: { date: iso(p[lo]!.t), price: low },
    fall: round(low / top - 1),
    highToLow: lo - h,
    nearLow: { closes, lastAfter: Math.max(0, last - lo) },
    vol: { before: vol(lo - VOL_SIDE_DAYS), at: vol(lo), after: vol(lo + VOL_SIDE_DAYS) },
    lowToNewHigh: end < p.length ? end - lo : null,
    line,
  };
}

/** `p` is computeHtf's gap-free daily series, so an index step is a day. */
export function cycleHistory(p: HtfPoint[]): CycleHistory | null {
  if (!p.length) return null;
  const past: Cycle[] = [];
  let h = 0;
  for (let i = 1; i < p.length; i++) {
    if (p[i]!.c <= p[h]!.c) continue;
    if (i - h >= STOOD_DAYS) past.push(cycleAt(p, h, i));
    h = i;
  }
  const L = p.length - 1;
  const cur = cycleAt(p, h, p.length);
  let s = L;
  while (s > 0 && p[s - 1]!.phase === p[L]!.phase) s--;
  const phase = p[L]!.phase;
  return {
    asOf: iso(p[L]!.t),
    since: iso(p[0]!.t),
    past,
    now: {
      ...cur,
      price: p[L]!.c,
      fallNow: round(p[L]!.c / p[h]!.c - 1),
      daysSinceHigh: L - h,
      daysSinceLow: Math.round((p[L]!.t - Date.parse(cur.low.date)) / DAY),
      phase,
      phaseSince: phase ? iso(p[s]!.t) : null,
    },
  };
}
