// The charts the desk reads for ideas, from radar/timeframes.json: which are on, what each looks for and what makes its
// reader run. The file is the one home of these settings: a commit to it changes the next scan (src/charts/load.ts reads it
// from GitHub like the narratives), and the copy built into the code is only what is used when nothing else can be read.
//
//   on          read this chart or not
//   read_on     what makes its reader run: "bar" (one of its bars closed since the last read), "event" (a signal on it)
//   setups      which setups it proposes (SETUPS_ON says which a chart can carry)
//   move_bars   the moves measured, in its own bars, each against the coin's own past moves of that length
//   range_bars  the range it reads price against, in its own bars
//   hold_bars   how long the replay holds an idea that reached neither its stop nor its first level
//   exit        "target": the idea names its exit. "owner": the first level is only a mark on the way, the exit is his
//   note        why it is set this way; nothing reads it
//
// The 1h chart is the scan's own hourly read (src/features.ts), windows included, with the week of funding and open
// interest that only that chart has: move_bars and range_bars do not apply to it.
import file from "../../radar/timeframes.json" with { type: "json" };
import { TF_HOURS, TIMEFRAMES, type Timeframe } from "../timeframe.ts";
import type { Idea } from "../types.ts";

export type ReadOn = "bar" | "event";
export type ChartSettings = { on: boolean; readOn: ReadOn[]; setups: Idea["setup"][]; moveBars: number[]; rangeBars: number; holdBars: number; exit: "target" | "owner" };
export type Charts = Partial<Record<Timeframe, ChartSettings>>;

const HOURLY: Idea["setup"][] = ["fade_extension", "flush_reversion", "squeeze_exhaustion", "short_squeeze_loading", "long_squeeze_loading", "climax_follow"];
/** What each chart can carry. The positioning setups need funding and open interest, which reach back a week: 1h only.
 * Sweeps are read on 4h and 1d bars. */
export const SETUPS_ON: Record<Timeframe, Idea["setup"][]> = {
  "15m": ["fade_extension"],
  "1h": HOURLY,
  "4h": ["fade_extension", "sweep_reclaim"],
  "1d": ["fade_extension", "sweep_reclaim", "trend_pullback"],
  "1w": ["fade_extension"],
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const whole = (v: unknown, lo: number, hi: number): v is number => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;

/** The settings, checked. A chart with a bad field is left out and named, so a typo can't make it read something else;
 * a setup a chart can't carry is dropped and named. Throws when nothing usable is left. */
export function parseCharts(raw: unknown): { charts: Charts; dropped: string[] } {
  const charts: Charts = {};
  const dropped: string[] = [];
  for (const [name, v] of Object.entries(obj(obj(raw).charts))) {
    const tf = TIMEFRAMES.find((t) => t === name);
    if (!tf) {
      dropped.push(`${name} (not a chart the desk knows: ${TIMEFRAMES.join(", ")})`);
      continue;
    }
    const c = obj(v);
    const list = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []);
    const setups = list(c.setups).filter((s): s is Idea["setup"] => (SETUPS_ON[tf] as string[]).includes(s) || (dropped.push(`${tf}.${s} (not read on this chart)`), false));
    const readOn = list(c.read_on);
    const own = tf !== "1h";
    const moves = own ? c.move_bars : [4, 24];
    const range = own ? c.range_bars : 72;
    const bad = [
      typeof c.on !== "boolean" && "on",
      (!readOn.length || readOn.some((x) => x !== "bar" && x !== "event")) && "read_on",
      (!Array.isArray(moves) || !moves.length || !moves.every((x) => whole(x, 1, 200))) && "move_bars",
      !whole(range, 10, 400) && "range_bars",
      !whole(c.hold_bars, 1, 400) && "hold_bars",
      c.exit !== "target" && c.exit !== "owner" && "exit",
    ].filter(Boolean);
    if (bad.length) {
      dropped.push(`${tf} (${bad.join(", ")})`);
      continue;
    }
    charts[tf] = { on: c.on as boolean, readOn: readOn as ReadOn[], setups, moveBars: moves as number[], rangeBars: range as number, holdBars: c.hold_bars as number, exit: c.exit as "target" | "owner" };
  }
  if (!Object.keys(charts).length) throw new Error(`no usable chart${dropped.length ? `; dropped ${dropped.join(", ")}` : ""}`);
  return { charts, dropped };
}

/** The settings as built into this copy of the code. */
export const BUILT_CHARTS: Charts = parseCharts(file).charts;

/** The charts that are on, slowest first. */
export const chartsOn = (c: Charts): Timeframe[] => TIMEFRAMES.filter((t) => c[t]?.on).reverse();

/** The chart an idea is read on: its `tf`, or the first chart named in it ("1h trigger, 72h hold"); 1h when it names none. */
export function chartOf(i: { tf?: string | null }): Timeframe {
  const m = /\b(15m|1h|4h|1d|1w)\b/i.exec(i.tf ?? "");
  return (m?.[1]?.toLowerCase() as Timeframe | undefined) ?? "1h";
}

/** One name for an idea wherever it is matched or remembered: two charts can hold the same setup on the same coin. */
export const ideaKey = (i: { coin: string; side: string; setup: string; tf?: string | null }): string => `${i.coin}:${i.side}:${i.setup}${chartOf(i) === "1h" ? "" : `:${chartOf(i)}`}`;

const H = 3_600_000;
/** 1970-01-05, a Monday: weeks open on Monday 00:00 UTC. */
const MONDAY = 4 * 24 * H;
/** When the chart's current bar opened, which is when its last one closed. */
export function barOpen(tf: Timeframe, now: number): number {
  const span = TF_HOURS[tf] * H;
  const off = tf === "1w" ? MONDAY : 0;
  return Math.floor((now - off) / span) * span + off;
}
export const nextBar = (tf: Timeframe, now: number): number => barOpen(tf, now) + TF_HOURS[tf] * H;
