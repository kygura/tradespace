// How a coin's volume usually spreads over the day, for the VWAP schedule: the median of each New York half hour over the
// last eight weeks, weekdays, Saturdays and Sundays apart. A day runs from 8 PM to 8 PM there. No half hour counts for less
// than a tenth of an average one, so a quiet hour still gets its clip.
import type { Bar } from "../types.ts";

const HALF = 30 * 60_000;
export const VOLUME_WEEKS = 8;
const SLOTS = 48;
const ET = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

type Day = "week" | "sat" | "sun";
/** The New York half hour `t` falls in, and the kind of day it belongs to. */
export function slotOf(t: number): { day: Day; slot: number } {
  // Four hours on, 8 PM is midnight: the weekday of that moment is the trading day's.
  const parts = (x: number) => Object.fromEntries(ET.formatToParts(x).map((p) => [p.type, p.value]));
  const p = parts(t);
  const slot = Number(p.hour) * 2 + (Number(p.minute) >= 30 ? 1 : 0);
  const wd = parts(t + 4 * 3_600_000).weekday;
  return { day: wd === "Sat" ? "sat" : wd === "Sun" ? "sun" : "week", slot };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** The share of the volume expected in each half hour from `start`, summing to 1. Throws with less than a week of history. */
export function volumeWeights(bars: Bar[], start: number, minutes: number): number[] {
  const seen: Record<Day, number[][]> = { week: Array.from({ length: SLOTS }, () => []), sat: Array.from({ length: SLOTS }, () => []), sun: Array.from({ length: SLOTS }, () => []) };
  for (const b of bars) {
    if (b.t + HALF > start) continue;
    const { day, slot } = slotOf(b.t);
    seen[day][slot]!.push(b.v ?? 0);
  }
  const short = (d: Day, n: number) => seen[d].some((x) => x.length < n);
  if (short("week", 5) || short("sat", 1) || short("sun", 1)) throw new Error("vwap needs at least a week of half-hour volume for the coin");
  const typical = Object.fromEntries((Object.keys(seen) as Day[]).map((d) => [d, seen[d].map(median)])) as Record<Day, number[]>;
  const mean = [...typical.week, ...typical.week, ...typical.week, ...typical.week, ...typical.week, ...typical.sat, ...typical.sun].reduce((a, b) => a + b, 0) / (7 * SLOTS);
  if (!(mean > 0)) throw new Error("the coin has no volume history to pace a vwap by");
  const at = (t: number) => {
    const { day, slot } = slotOf(t);
    return Math.max(typical[day][slot]!, mean / 10);
  };
  const end = start + minutes * 60_000;
  const out: number[] = [];
  for (let t = start; t < end; t += HALF) {
    // The start is rarely on the half hour: each piece is weighed by the two slots it covers.
    const edge = Math.floor(t / HALF) * HALF + HALF;
    const stop = Math.min(t + HALF, end);
    out.push((at(t) * (Math.min(edge, stop) - t) + (stop > edge ? at(edge) * (stop - edge) : 0)) / HALF);
  }
  const sum = out.reduce((a, b) => a + b, 0);
  return out.map((x) => x / sum);
}
