// The setup edge (src/desk/edge.ts): R:R after each firm's fees for the full ladder and the nearest rung, read
// from the levels alone. No probability enters, and no R:R blocks a setup.
import { describe, expect, test } from "bun:test";
import { edgeOf, nearestRung, rrAfterFees } from "../src/desk/edge.ts";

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
  test("no field for a probability, an expected R or odds: code measures the levels and nothing else", () => {
    expect(Object.keys(edgeOf(C)).sort()).toEqual(["firms", "warnings"]);
    expect(edgeOf(C).warnings).toEqual([]);
  });
  test("under 2:1 is never refused, and a target inside the fees warns", () => {
    expect(edgeOf({ side: "long", entries: [100], stop: 95, targets: [109.2] }).warnings).toEqual([]);
    expect(edgeOf({ side: "long", entries: [100], stop: 95, targets: [100.05] }).warnings.join()).toContain("fees");
  });
  test("no take-profit: no R:R, and it says who decides the exit", () => {
    const e = edgeOf({ side: "long", entries: [100], stop: 95, targets: [] });
    expect(e.firms.propr.rr).toBeNull();
    expect(e.warnings.join()).toContain("the owner decides when to sell");
  });
  test("a market entry is measured from the mark when given, else not at all", () => {
    const m = { side: "short" as const, entries: [], stop: 50_300, targets: [47_050] };
    expect(edgeOf(m).firms.breakout.rr).toBeNull();
    expect(edgeOf(m, { mid: 48_560 }).firms.breakout.rr!).toBeLessThan(1);
  });
});
