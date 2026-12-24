import { describe, expect, test } from "bun:test";
import { ladderRungs, narrativeBadge, narrativeLine, planStage, pnlFromRoom, regimeTitle, stopLean, todayIdeas, volatilityLine } from "./ideas";
import type { Idea, Run } from "./types";

const idea = (coin: string, side: "long" | "short" = "long", setup = "range_low"): Idea => ({ coin, side, setup, entry: 100, stop: 98, target: 106, rr: 3 });
const run = (at: string, ideas: Idea[], extra: object = {}): Run => ({ generated_at: at, mode: "dry_run", report: { ideas, execution: { mode: "dry_run", previews: [], decisions: [], ...extra } } });

describe("todayIdeas", () => {
  test("one per coin, side and setup, the newest kept, from the 24 hours before the newest run", () => {
    const rows = todayIdeas([
      run("2026-11-16T12:00:00Z", [idea("BTC"), idea("ETH", "short")]),
      run("2026-11-16T06:00:00Z", [idea("BTC"), idea("SOL")]),
      run("2026-11-15T11:00:00Z", [idea("HYPE")]),
    ]);
    expect(rows.map((r) => [r.idea.coin, r.at])).toEqual([["BTC", "2026-11-16T12:00:00Z"], ["ETH", "2026-11-16T12:00:00Z"], ["SOL", "2026-11-16T06:00:00Z"]]);
  });
  test("attaches the executor's preview and decision for the same coin, side and setup", () => {
    const p = { coin: "BTC", side: "long" as const, setup: "range_low", auto: true, plan: { rungs: [{ px: 100 }, { px: 99 }] } };
    const d = { coin: "BTC", side: "long" as const, setup: "range_low", status: "would_place" };
    const [x] = todayIdeas([run("2026-11-16T12:00:00Z", [idea("BTC")], { previews: [p], decisions: [d] })]);
    expect(x!.preview).toBe(p);
    expect(x!.decision).toBe(d);
    expect(x!.mode).toBe("dry_run");
  });
  test("no runs, no ideas", () => {
    expect(todayIdeas([])).toEqual([]);
  });
});

test("ladder rungs: the plan's prices, or the idea's entry when there is no ladder", () => {
  expect(ladderRungs(idea("BTC"), { rungs: [{ px: 100 }, { px: 99.5 }, { px: 99 }] })).toEqual([100, 99.5, 99]);
  expect(ladderRungs(idea("BTC"))).toEqual([100]);
  expect(ladderRungs(idea("BTC"), { rungs: [] })).toEqual([100]);
});

test("regime title", () => {
  expect(regimeTitle({ label: "range", zone: "low" })).toBe("Range, low part");
  expect(regimeTitle({ label: "trend_up" })).toBe("Uptrend");
});

test("plan stage follows the account sizes", () => {
  const acct = (size: number) => ({ size, plan: "pro" as const, split: 80, stage: "eval" as const, since: null });
  expect(planStage({ breakout: acct(10000), propr: acct(10000) })).toBe(1);
  expect(planStage({ breakout: acct(50000), propr: acct(10000) })).toBe(2);
  expect(planStage({ breakout: acct(50000), propr: acct(25000) })).toBe(3);
  expect(planStage({ breakout: acct(100000), propr: acct(100000) })).toBe(6);
});

test("day P&L from the room the server reports, and its share of the stop", () => {
  // Stop 1.5%, lost 0.5% today, 0.25% at risk in open trades: room = 1.5 − 0.5 − 0.25 = 0.75.
  expect(pnlFromRoom(0.75, 1.5, 0.25)).toBe(-0.5);
  expect(pnlFromRoom(1.5, 1.5, 0)).toBe(0);
  expect(stopLean(-0.75, 1.5)).toBe(-0.5);
  expect(stopLean(-3, 1.5)).toBe(-1);
  expect(stopLean(4, 1.5)).toBe(1);
  expect(stopLean(1, 0)).toBe(0);
});

describe("narratives on an idea", () => {
  const tag = (over: object = {}) => ({ slug: "fed", title: "Fed cuts in December", odds: 0.9, expected: "up" as const, expectedBy: "2026-12-10", alignment: "with" as const, crowd: null, ...over });
  test("badge: the overall stance, with the odds when there is one narrative", () => {
    expect(narrativeBadge(undefined)).toBeNull();
    expect(narrativeBadge({ tags: [], alignment: "none" })).toBeNull();
    expect(narrativeBadge({ tags: [tag()], alignment: "with" })).toEqual({ label: "With narrative 90%", tone: "green" });
    expect(narrativeBadge({ tags: [tag({ alignment: "against" })], alignment: "against" })).toEqual({ label: "Against narrative 90%", tone: "red" });
    expect(narrativeBadge({ tags: [tag(), tag({ slug: "b", alignment: "against" })], alignment: "none" })).toEqual({ label: "Narratives split", tone: "gray" });
  });
  test("line: stance, title, odds, move, date and the crowd", () => {
    expect(narrativeLine(tag())).toBe("With “Fed cuts in December” (90%, expects up by 2026-12-10)");
    expect(narrativeLine(tag({ crowd: "with" }))).toBe("With “Fed cuts in December” (90%, expects up by 2026-12-10). Crowd already long for it");
    expect(narrativeLine(tag({ alignment: "against", expected: "down", crowd: "against", expectedBy: null }))).toBe("Against “Fed cuts in December” (90%, expects down). Crowd long against it");
  });
});

describe("volatilityLine", () => {
  test("the newest run's line for the coin, null when it has none", () => {
    const r = run("2026-11-16T12:00:00Z", []);
    const withVol: Run = { ...r, report: { ...r.report, dayVol: { BTC: "BTC normal 1d range 4.0%" } } };
    expect(volatilityLine([withVol, r], "BTC")).toBe("BTC normal 1d range 4.0%");
    expect(volatilityLine([withVol], "SOL")).toBeNull();
    expect(volatilityLine([r, withVol], "BTC")).toBeNull();
    expect(volatilityLine([], "BTC")).toBeNull();
  });
});
