// The setup edge (src/desk/edge.ts): R:R after each firm's fees for the full ladder and the nearest rung, expected R
// from the routine's p_target, and the ranking. Nothing in it blocks a setup.
import { describe, expect, test } from "bun:test";
import { byExpectedR, edgeOf, expectedR, nearestRung, rrAfterFees } from "../src/desk/edge.ts";

// The 9 Dec BTC short: two rungs, stop 50,300, TP1 47,050.
const C = { side: "short" as const, entries: [49_350, 49_550], stop: 50_300, targets: [47_050, 46_000, 44_600] };

describe("rrAfterFees", () => {
  test("fees shrink the reward and grow the risk", () => {
    const gross = (49_450 - 47_050) / (50_300 - 49_450);
    const net = rrAfterFees("short", 49_450, 50_300, 47_050, 0.08)!;
    expect(net).toBeLessThan(gross);
    expect(net).toBeCloseTo(2.5, 1);
  });
  test("a long mirrors a short", () => {
    expect(rrAfterFees("long", 100, 90, 120, 0)).toBeCloseTo(2, 6);
    expect(rrAfterFees("short", 100, 110, 80, 0)).toBeCloseTo(2, 6);
  });
  test("a stop on the entry is still a trade once fees count", () => {
    expect(rrAfterFees("long", 100, 100, 110, 0.1)).not.toBeNull();
    expect(rrAfterFees("long", 100, 100, 110, 0)).toBeNull();
  });
});

describe("edgeOf", () => {
  test("per firm, full ladder and nearest rung; Propr's higher fee pays a little less", () => {
    const e = edgeOf(C);
    expect(e.firms.breakout.rr).toBeCloseTo(2.5, 1);
    expect(e.firms.breakout.rrFirstRung).toBeCloseTo(2.16, 1);
    expect(e.firms.propr.rr!).toBeLessThan(e.firms.breakout.rr!);
    expect(e.firms.propr.rrFirstRung!).toBeLessThan(e.firms.propr.rr!);
  });
  test("the nearest rung is the one price reaches first", () => {
    expect(nearestRung("short", [49_350, 49_550])).toBe(49_350);
    expect(nearestRung("long", [99_000, 99_500])).toBe(99_500);
  });
  test("without p_target there is no expected R, and it says why", () => {
    const e = edgeOf(C);
    expect(e.p).toBeNull();
    expect(e.expectedR).toBeNull();
    expect(e.warnings.join(" ")).toContain("no p_target");
  });
  test("expected R is p × R:R − (1 − p), the lowest across firms", () => {
    const e = edgeOf({ ...C, pTarget: 0.4 });
    expect(e.firms.breakout.expectedR).toBeCloseTo(expectedR(0.4, e.firms.breakout.rr!), 1);
    expect(e.expectedR).toBe(Math.min(e.firms.breakout.expectedR!, e.firms.propr.expectedR!));
    expect(e.warnings).toEqual([]);
  });
  test("under 2:1 is never refused: a likely 1.8 to 1 shows positive expected R and no warning", () => {
    const e = edgeOf({ side: "long", entries: [100], stop: 95, targets: [109.2], pTarget: 0.45 });
    expect(e.firms.breakout.rr!).toBeLessThan(2);
    expect(e.expectedR!).toBeGreaterThan(0);
    expect(e.warnings).toEqual([]);
  });
  test("a long shot at a big R:R warns when the odds don't pay for it", () => {
    const e = edgeOf({ side: "long", entries: [100], stop: 95, targets: [112.5], pTarget: 0.25 });
    expect(e.firms.breakout.rr!).toBeGreaterThan(2);
    expect(e.expectedR!).toBeLessThanOrEqual(0);
    expect(e.warnings.join(" ")).toContain("expected R");
  });
  test("a market entry is measured from the mark when given, else not at all", () => {
    const m = { side: "short" as const, entries: [], stop: 50_300, targets: [47_050] };
    expect(edgeOf(m).firms.breakout.rr).toBeNull();
    expect(edgeOf(m, { mid: 48_560 }).firms.breakout.rr!).toBeLessThan(1);
  });
});

describe("byExpectedR", () => {
  test("best expected R first, setups without one last, newest first among equals", () => {
    const mk = (id: string, p: number | null, tp: number) => ({ id, edge: edgeOf({ side: "long", entries: [100], stop: 95, targets: [tp], pTarget: p }) });
    const likely18 = mk("likely-1.8", 0.45, 109.2);
    const long25 = mk("longshot-2.5", 0.3, 112.6);
    const none = mk("unread", null, 120);
    expect(byExpectedR([none, long25, likely18]).map((x) => x.id)).toEqual(["likely-1.8", "longshot-2.5", "unread"]);
  });
});
