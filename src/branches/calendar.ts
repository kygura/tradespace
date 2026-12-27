// Calendar view of a branch: one branch replayed from January 2025 to today so its days and
// months can be laid out as a calendar. The branch's own config is kept; only its dates move: the start is clamped into
// the window (moves dated before it fold into the starting holdings), the end becomes today, and the rolling
// windows and the projection are left out because the calendar shows neither. Pure: no I/O.
import calendar from "../../backtest/2025-short-long/branch-calendar.json" with { type: "json" };
import capFixed from "../../backtest/2025-short-long/branch-cap-fixed.json" with { type: "json" };
import capHalf from "../../backtest/2025-short-long/branch-cap-half-equity.json" with { type: "json" };
import hindsight from "../../backtest/2025-short-long/branch-hindsight.json" with { type: "json" };
import { parseBranchConfig, type BranchConfig } from "./config.ts";
import type { SimResult } from "./sim.ts";

export const CALENDAR_FROM = "2025-01-01";
/** The window ends on the day it is read. */
export const calendarTo = (now: number) => new Date(now).toISOString().slice(0, 10);

/** The branches the 2025 flip backtest wrote (backtest/2025-short-long, PR 66). The first is the headline run. */
const BACKTEST: { key: string; name: string; raw: unknown }[] = [
  { key: "flip-calendar", name: "2025 flip, calendar timing", raw: calendar },
  { key: "flip-cap-fixed", name: "2025 flip, $1.25M margin cap", raw: capFixed },
  { key: "flip-cap-half", name: "2025 flip, half equity as margin", raw: capHalf },
  { key: "flip-hindsight", name: "2025 flip, hindsight timing", raw: hindsight },
];

export type CalendarSource = { id: string; name: string; source: "backtest" | "saved"; config: BranchConfig };

/** The backtest branches, parsed with the same rules a saved branch goes through. */
export function backtestBranches(): CalendarSource[] {
  return BACKTEST.flatMap((b) => {
    const c = parseBranchConfig(b.raw);
    return c.ok ? [{ id: `backtest:${b.key}`, name: b.name, source: "backtest" as const, config: c.config }] : [];
  });
}

const day = (s: string) => s.slice(0, 10);

/** The branch's config moved onto the window. A start before the window opens on the window's first day, holding what
 * the branch held by then (the last move dated before it); a start inside the window stays. */
export function windowConfig(c: BranchConfig, now: number, from = CALENDAR_FROM, to = calendarTo(now)): BranchConfig {
  const start = day(c.startDate) < from ? from : day(c.startDate);
  const steps = [...(c.schedule ?? [])].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  // A move whose fill window ends before the start has already happened: its holdings are the starting ones.
  const past = steps.filter((s) => day(s.until ?? s.date) < start);
  const ahead = steps.filter((s) => day(s.until ?? s.date) >= start);
  const out: BranchConfig = { ...c, startDate: start, endDate: to, rollingWindowDays: 0 };
  delete out.scenario;
  if (past.length) out.allocations = past.at(-1)!.allocations;
  if (ahead.length) out.schedule = ahead.map((s) => (day(s.date) < start ? { ...s, date: start } : s));
  else delete out.schedule;
  return out;
}

/** What the calendar page needs from a run: the daily curve (time-weighted when cash moves in or out, so a deposit
 * doesn't read as a gain), BTC held over the same days, the months, the moves and the headline stats. */
export function calendarPayload(src: CalendarSource, config: BranchConfig, result: SimResult, notes: string[], now: number) {
  return {
    id: src.id,
    name: src.name,
    source: src.source,
    from: CALENDAR_FROM,
    to: config.endDate ?? calendarTo(now),
    computed_at: new Date(now).toISOString(),
    config,
    equity: result.equity,
    ...(result.twr && { twr: result.twr }),
    btc: result.benchmarks.btc,
    monthly: result.monthly,
    moves: result.moves ?? [],
    stats: result.stats,
    notes: [...notes, ...result.warnings],
  };
}
