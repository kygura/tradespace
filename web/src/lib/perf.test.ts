import { describe, expect, test } from "bun:test";
import { belowPeak, byCoin, byDay, byHold, byNote, bySession, bySide, byWeekday, closedRows, drawdown, equityCurve, lastDays, monthDays, perfStats, rBuckets, rCurve, ticks } from "./perf";
import type { Row } from "./types";

let n = 0;
/** A closed row; closed on consecutive days from Mon 2 Nov 2026 unless given. */
function row(p: Partial<Row>): Row {
  n++;
  return {
    id: "t" + n, account: "propr", pair: "BTC", side: "long", order: null, entry: 100, stop: 99, target: 102, risk_pct: 0.5, leverage: null, status: "closed", exit: 101, result_pct: null,
    opened: `2026-11-0${Math.min(9, n)}T08:00:00.000Z`, closed: `2026-11-0${Math.min(9, n)}T12:00:00.000Z`, source: "manual", propr_key: null, line: "", note: "", gate: null,
    n, stop_pct: 1, planned_rr: 2, realized_r: 1, pnl_pct: 0.5, pnl_usd: 50, size_usd: 5000, prior: false, flags: [],
    ...p,
  };
}
const day = (d: number) => ({ opened: `2026-11-0${d}T08:00:00.000Z`, closed: `2026-11-0${d}T12:00:00.000Z` });

const SAMPLE: Row[] = [
  row({ ...day(2), realized_r: 2, pnl_usd: 100 }),
  row({ ...day(3), realized_r: -1, pnl_usd: -50, pair: "ETH" }),
  row({ ...day(4), realized_r: -1, pnl_usd: -50, pair: "ETH", account: "breakout" }),
  row({ ...day(5), realized_r: 3, pnl_usd: 150 }),
  row({ ...day(6), status: "open", closed: null, realized_r: null, pnl_usd: null }),
  row({ ...day(6), status: "blocked", closed: null, realized_r: null, pnl_usd: null }),
];

describe("closedRows", () => {
  test("keeps closed rows only, oldest close first, whatever order they arrive in", () => {
    const rows = closedRows([...SAMPLE].reverse());
    expect(rows.map((r) => r.pnl_usd)).toEqual([100, -50, -50, 150]);
  });
  test("filters by account", () => {
    expect(closedRows(SAMPLE, "breakout")).toHaveLength(1);
    expect(closedRows(SAMPLE, "propr")).toHaveLength(3);
  });
});

describe("equityCurve", () => {
  test("starts at the starting size and adds each closed trade's P&L in closing order", () => {
    const eq = equityCurve(SAMPLE, 20000);
    expect(eq.map((p) => p.value)).toEqual([20000, 20100, 20050, 20000, 20150]);
    expect(eq[0]!.ts).toBe(Date.parse("2026-11-02T08:00:00.000Z"));
    expect(eq.at(-1)!.ts).toBe(Date.parse("2026-11-05T12:00:00.000Z"));
  });
  test("is empty with no closed trades, and skips a trade with no P&L", () => {
    expect(equityCurve([], 10000)).toEqual([]);
    expect(equityCurve([row({ ...day(2), pnl_usd: null })], 10000)).toEqual([]);
  });
  test("timestamps strictly increase even when two trades close at the same instant", () => {
    const eq = equityCurve([row({ ...day(2) }), row({ ...day(2) })], 1000);
    expect(eq[2]!.ts).toBeGreaterThan(eq[1]!.ts);
    expect(eq[2]!.value).toBe(1100);
  });
});

describe("drawdown", () => {
  test("is the percent below the running high, zero at a new high", () => {
    const dd = drawdown([{ ts: 1, value: 100 }, { ts: 2, value: 110 }, { ts: 3, value: 99 }, { ts: 4, value: 120 }]);
    expect(dd.map((p) => Math.round(p.value * 100) / 100)).toEqual([0, 0, -10, 0]);
  });
});

describe("rBuckets", () => {
  test("counts each R in its range; edges belong to the range above", () => {
    const b = rBuckets([-2.5, -2, -1, -0.5, 0, 0.99, 1, 2.2, 3, 7]);
    expect(b.map((x) => x.label)).toEqual(["< −2", "−2 to −1", "−1 to 0", "0 to 1", "1 to 2", "2 to 3", "≥ 3"]);
    expect(b.map((x) => x.count)).toEqual([1, 1, 2, 2, 1, 1, 2]);
    expect(b.map((x) => x.loss)).toEqual([true, true, true, false, false, false, false]);
  });
  test("ignores values that are not numbers", () => {
    expect(rBuckets([NaN, Infinity]).reduce((t, x) => t + x.count, 0)).toBe(0);
  });
});

describe("perfStats", () => {
  const s = perfStats(SAMPLE);
  test("win rate, average R and total R", () => {
    expect(s.closed).toBe(4);
    expect(s.wins).toBe(2);
    expect(s.losses).toBe(2);
    expect(s.winRate).toBe(50);
    expect(s.avgR).toBe(0.75);
    expect(s.totalR).toBe(3);
  });
  test("expectancy equals win rate × average win + loss rate × average loss", () => {
    expect(s.avgWinR).toBe(2.5);
    expect(s.avgLossR).toBe(-1);
    expect(s.expectancyR).toBeCloseTo(0.5 * 2.5 + 0.5 * -1, 9);
  });
  test("profit factor is dollars won over dollars lost", () => {
    expect(s.profitFactor).toBe(2.5);
    expect(s.pnlUsd).toBe(150);
    expect(perfStats([row({ ...day(2), pnl_usd: 40 })]).profitFactor).toBeNull();
  });
  test("best, worst and the longest losing streak", () => {
    expect(s.best!.pnl_usd).toBe(150);
    expect(s.worst!.pnl_usd).toBe(-50);
    expect(s.longestLosingStreak).toBe(2);
  });
  test("per account", () => {
    const b = perfStats(SAMPLE, "breakout");
    expect(b.closed).toBe(1);
    expect(b.winRate).toBe(0);
    expect(b.longestLosingStreak).toBe(1);
  });
  test("no closed trades: nulls and zeros, nothing thrown", () => {
    const e = perfStats([]);
    expect(e).toMatchObject({ closed: 0, winRate: null, avgR: null, totalR: null, profitFactor: null, pnlUsd: 0, best: null, worst: null, longestLosingStreak: 0 });
  });
  test("a trade with no stop has no R but still counts as a win or loss by its dollars", () => {
    const x = perfStats([row({ ...day(2), realized_r: null, pnl_usd: -30 })]);
    expect(x.withR).toBe(0);
    expect(x.losses).toBe(1);
    expect(x.avgR).toBeNull();
  });
});

describe("groups", () => {
  test("by coin, biggest absolute P&L first", () => {
    expect(byCoin(SAMPLE).map((g) => [g.key, g.trades, g.wins, g.pnlUsd, g.totalR])).toEqual([["BTC", 2, 2, 250, 5], ["ETH", 2, 0, -100, -2]]);
  });
  test("by something written down: best first, and what has nothing written last", () => {
    const of = (r: Row) => (r.pair === "ETH" ? "retest" : null);
    expect(byNote(SAMPLE, of).map((g) => [g.key, g.totalR])).toEqual([["retest", -2], ["Not written down", 5]]);
  });
  test("by weekday of the close in UTC, Monday first, all seven days", () => {
    const d = byWeekday(SAMPLE);
    expect(d.map((g) => g.key)).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
    expect(d.map((g) => g.pnlUsd)).toEqual([100, -50, -50, 150, 0, 0, 0]);
  });
});

describe("the Journal's pictures", () => {
  test("the running R starts at 0 and adds each closed trade", () => {
    expect(rCurve(SAMPLE).map((p) => p.value)).toEqual([0, 2, 1, 0, 3]);
    expect(rCurve([])).toEqual([]);
  });
  test("below the peak is in the curve's own unit", () => {
    expect(belowPeak(rCurve(SAMPLE)).map((p) => p.value)).toEqual([0, 0, -1, -2, 0]);
  });
  test("a window starts at its edge with the value it had then", () => {
    const d = 86_400_000;
    const pts = [{ ts: 0, value: 1 }, { ts: 5 * d, value: 2 }, { ts: 9 * d, value: 3 }];
    expect(lastDays(pts, 6, 10 * d)).toEqual([{ ts: 4 * d, value: 1 }, { ts: 5 * d, value: 2 }, { ts: 9 * d, value: 3 }]);
    expect(lastDays(pts, null, 10 * d)).toEqual(pts);
    expect(lastDays(pts, 1, 20 * d)).toEqual([{ ts: 19 * d, value: 3 }, { ts: 20 * d, value: 3 }]);
  });
  test("days add up by the UTC day they closed on", () => {
    expect([...byDay(SAMPLE, (r) => r.realized_r)]).toEqual([["2026-11-02", 2], ["2026-11-03", -1], ["2026-11-04", -1], ["2026-11-05", 3]]);
  });
  test("a month starts under its weekday, Monday first", () => {
    const nov = monthDays(2026, 10);
    expect(nov.slice(0, 7)).toEqual([null, null, null, null, null, null, "2026-11-01"]);
    expect(nov.at(-1)).toBe("2026-11-30");
  });
  test("axis steps are round and inside the range", () => {
    expect(ticks(-2, 13, 6)).toEqual([0, 2.5, 5, 7.5, 10, 12.5]);
    expect(ticks(9400, 10200, 4)).toEqual([9400, 9600, 9800, 10000, 10200]);
    expect(ticks(1, 1)).toEqual([1]);
  });
});

describe("side, hold time and session", () => {
  const counts = (g: { key: string; trades: number }[]) => g.map((x) => [x.key, x.trades]);
  test("by side", () => {
    expect(counts(bySide([row({ side: "short" }), row({}), row({ side: "short" })]))).toEqual([["Long", 1], ["Short", 2]]);
  });
  test("by hold time, shortest first; an edge counts as the longer one and a row without an entry time is named", () => {
    const held = (h: number) => row({ opened: "2026-11-02T00:00:00.000Z", closed: new Date(Date.UTC(2026, 10, 2) + h * 3_600_000).toISOString() });
    expect(counts(byHold([held(100), held(0.5), held(1), held(24), held(5), row({ opened: null })]))).toEqual([["Under 1 h", 1], ["1 to 4 h", 1], ["4 to 24 h", 1], ["1 to 3 days", 1], ["Over 3 days", 1], ["No entry time", 1]]);
  });
  test("by session of the entry, following daylight saving", () => {
    const at = (opened: string) => row({ opened, closed: "2026-12-01T00:00:00.000Z" });
    // New York opens 13:30 UTC in July and 14:30 in November; Saturday has no session.
    const rows = ["2026-07-07T14:00:00Z", "2026-11-03T14:00:00Z", "2026-11-03T15:00:00Z", "2026-11-04T03:00:00Z", "2026-11-07T15:00:00Z"].map(at);
    expect(counts(bySession(rows))).toEqual([["Asia", 1], ["Europe", 1], ["US", 2], ["Markets shut", 1]]);
  });
});
