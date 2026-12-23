// Durations written the way the desk talks about timeframes: "15m", "30m", "1h", "4h", "1d", "1w",
// "15 minutes", "1 hour", "4 hours", "2 days", "1h30m". A bare number is minutes (the old *_MINUTES settings).
// Plus the review schedule: a cron line or a list of UTC slots, so a cadence can follow the scan's schedule.

import { DEFAULT_SCAN_TIMES, parseTimes } from "./schedule.ts";

/** The chart a setup or a goal's proposal is read on. A setup's stop is measured against this chart's ATR. */
export const TIMEFRAMES = ["15m", "1h", "4h", "1d", "1w"] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];
/** Hours in one candle of each. */
export const TF_HOURS: Record<Timeframe, number> = { "15m": 0.25, "1h": 1, "4h": 4, "1d": 24, "1w": 168 };
/** A chart name as written ("1D", "4h") when it is exactly one of them, else null ("1D trend, 4h entry"). */
export const asTimeframe = (s: string | null | undefined): Timeframe | null => TIMEFRAMES.find((t) => t === s?.trim().toLowerCase()) ?? null;

type Env = Record<string, string | undefined>;

const UNIT_MIN: Record<string, number> = {
  m: 1, min: 1, mins: 1, minute: 1, minutes: 1,
  h: 60, hr: 60, hrs: 60, hour: 60, hours: 60,
  d: 1440, day: 1440, days: 1440,
  w: 10_080, wk: 10_080, week: 10_080, weeks: 10_080,
};

/** Minutes in a timeframe string, or null when it isn't one. */
export function parseTimeframe(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s) > 0 ? Number(s) : null;
  const re = /(\d+(?:\.\d+)?)\s*([a-z]+)/g;
  let total = 0;
  let used = 0;
  for (const m of s.matchAll(re)) {
    const per = UNIT_MIN[m[2]!];
    if (!per) return null;
    total += Number(m[1]) * per;
    used += m[0].length;
  }
  // everything but spaces and "and"/"," joiners must have been read
  const rest = s.replace(re, "").replace(/\band\b|,/g, "").trim();
  if (!used || rest) return null;
  return total > 0 ? total : null;
}

/** 240 → "4h", 90 → "1h30m", 1440 → "1d", 10080 → "1w". */
export function formatTimeframe(min: number): string {
  let m = Math.round(min);
  if (m <= 0) return "0m";
  const parts: string[] = [];
  for (const [u, per] of [["w", 10_080], ["d", 1440], ["h", 60], ["m", 1]] as const) {
    if (m >= per) {
      parts.push(`${Math.floor(m / per)}${u}`);
      m %= per;
    }
  }
  return parts.join("");
}

/** A timeframe setting: the new name first (a timeframe string), then the old *_MINUTES name, then the default.
 *  A value that doesn't parse is ignored with a warning, never guessed at. */
export function tfEnv(env: Env, keys: string[], def: number, min: number, max: number, warn: (m: string) => void = console.warn): number {
  for (const k of keys) {
    const v = env[k]?.trim();
    if (!v) continue;
    const n = parseTimeframe(v);
    if (n === null) {
      warn(`${k}="${v}" is not a timeframe (try 15m, 1h, 4h, "4 hours", 1d); using ${formatTimeframe(def)}`);
      continue;
    }
    return Math.min(max, Math.max(min, n));
  }
  return def;
}

// ---- schedules ---------------------------------------------------------------------------------------------

/** One cron field (minute or hour) → its values: "*", "5", "1,3,5", "1-5", "*\/4", "0-12/3". */
function cronField(f: string, lo: number, hi: number): number[] | null {
  const out = new Set<number>();
  for (const part of f.split(",")) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) return null;
    const step = m[2] ? Number(m[2]) : 1;
    let [a, b] = m[1] === "*" ? [lo, hi] : m[1]!.split("-").map(Number) as [number, number?];
    if (b === undefined) b = m[2] ? hi : a;
    if (!(a >= lo && b <= hi && a <= b && step > 0)) return null;
    for (let v = a; v <= b; v += step) out.add(v);
  }
  return [...out];
}

/** UTC slots (minutes after midnight) of a daily cron line, "5 1,3,5,7,9,13,17,21 * * *". Day fields must be "*". */
export function cronSlots(spec: string): number[] | null {
  const f = spec.trim().split(/\s+/);
  if (f.length !== 5 || f.slice(2).some((x) => x !== "*")) return null;
  const mins = cronField(f[0]!, 0, 59);
  const hours = cronField(f[1]!, 0, 23);
  if (!mins || !hours) return null;
  return hours.flatMap((h) => mins.map((m) => h * 60 + m)).sort((a, b) => a - b);
}

/** A review cadence: off, a fixed timeframe, or the UTC slots of a schedule. */
export type Cadence = { kind: "off" } | { kind: "every"; min: number } | { kind: "slots"; slots: number[]; source: string };

/** SETUP_REVIEW_EVERY:
 *   unset or "schedule"   follow the scan's schedule (SCAN_TIMES, else the scan cron 01:05 … 21:05 UTC)
 *   "off"                 no review wakes
 *   "4h", "30 minutes"    a fixed timeframe
 *   "5 *\/4 * * *"         a cron line of its own, or "HH:MM,HH:MM" slots
 *  The old SETUP_REVIEW_MINUTES still counts when the new name isn't set. */
export function reviewCadence(env: Env, warn: (m: string) => void = console.warn): Cadence {
  const v = env.SETUP_REVIEW_EVERY?.trim();
  const legacy = env.SETUP_REVIEW_MINUTES?.trim();
  if (!v && legacy) {
    const n = parseTimeframe(legacy);
    if (legacy === "0") return { kind: "off" };
    if (n) return { kind: "every", min: Math.min(10_080, Math.max(15, n)) };
  }
  const sched = () => {
    const spec = env.SCAN_TIMES?.trim() || DEFAULT_SCAN_TIMES;
    try {
      return { kind: "slots", slots: parseTimes(spec), source: "the scan schedule" } as const;
    } catch {
      return { kind: "slots", slots: parseTimes(DEFAULT_SCAN_TIMES), source: "the scan schedule" } as const;
    }
  };
  if (!v || /^(schedule|scan|cron|default)$/i.test(v)) return sched();
  if (/^(off|none|no|0|false)$/i.test(v)) return { kind: "off" };
  const tf = parseTimeframe(v);
  if (tf !== null) return { kind: "every", min: Math.min(10_080, Math.max(15, tf)) };
  const cron = cronSlots(v);
  if (cron?.length) return { kind: "slots", slots: cron, source: v };
  if (/^\d{1,2}:\d{2}(\s*,\s*\d{1,2}:\d{2})*$/.test(v)) {
    try {
      return { kind: "slots", slots: parseTimes(v), source: v };
    } catch { /* fall through */ }
  }
  warn(`SETUP_REVIEW_EVERY="${v}" is not a timeframe, a cron line or HH:MM slots; following the scan schedule`);
  return sched();
}

/** The longest wait between two reviews, in minutes; null when off. */
export function longestGap(c: Cadence): number | null {
  if (c.kind === "off") return null;
  if (c.kind === "every") return c.min;
  const s = c.slots;
  if (s.length === 1) return 1440;
  let gap = 1440 - s[s.length - 1]! + s[0]!;
  for (let i = 1; i < s.length; i++) gap = Math.max(gap, s[i]! - s[i - 1]!);
  return gap;
}

/** The latest slot at or before `now`, as a timestamp. */
export function lastSlot(now: number, slots: number[]): number {
  const d = new Date(now);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  for (const day of [0, -1]) {
    for (let i = slots.length - 1; i >= 0; i--) {
      const at = midnight + day * 86_400_000 + slots[i]! * 60_000;
      if (at <= now) return at;
    }
  }
  return midnight - 86_400_000;
}

/** Is a review wake due now, given the last one? */
export function reviewDue(c: Cadence, now: number, lastAt: number | null): boolean {
  if (c.kind === "off") return false;
  if (c.kind === "every") return lastAt === null || now - lastAt >= c.min * 60_000;
  return lastAt === null ? true : lastSlot(now, c.slots) > lastAt;
}

/** How the cadence reads in a wake or a log line: "every 4h", "at the scan schedule's slots (2h to 4h apart)". */
export function describeCadence(c: Cadence): string {
  if (c.kind === "off") return "off";
  if (c.kind === "every") return `every ${formatTimeframe(c.min)}`;
  const gaps = new Set<number>();
  const s = c.slots;
  for (let i = 1; i < s.length; i++) gaps.add(s[i]! - s[i - 1]!);
  gaps.add(1440 - s[s.length - 1]! + s[0]!);
  const g = [...gaps].sort((a, b) => a - b);
  const span = g.length === 1 ? `every ${formatTimeframe(g[0]!)}` : `${formatTimeframe(g[0]!)} to ${formatTimeframe(g[g.length - 1]!)} apart`;
  return `on ${c.source} (${span})`;
}
