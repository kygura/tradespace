// The setup edge (src/desk/edge.ts): R:R after each firm's fees for the full ladder and the nearest rung, expected R
// from the routine's p_target, the odds test (p against the break-even odds) and the ranking. No R:R blocks a setup.
import { describe, expect, test } from "bun:test";
import { FEE } from "../src/journal/firms.ts";
import { breakEvenOdds, byExpectedR, edgeOf, expectedR, nearestRung, oddsGate, rrAfterFees } from "../src/desk/edge.ts";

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

describe("oddsGate: p against the break-even odds of the trade's own R:R after fees", () => {
  const long = { side: "long" as const, entry: 100, stop: 95, target: 109 }; // 1.8 to 1 before fees
  test("a probability test, not an R:R cutoff: a likely 1.8 to 1 passes, a long-shot 3 to 1 does not", () => {
    const likely = oddsGate({ ...long, p: 0.5 });
    expect(likely.ok).toBe(true);
    expect(likely.rr!).toBeLessThan(1.8);
    expect(oddsGate({ ...long, target: 115, p: 0.2 }).ok).toBe(false);
    expect(oddsGate({ ...long, target: 102, p: 0.9 }).ok).toBe(true); // 0.4 to 1, very likely: still a yes
  });
  test("break-even is 1 / (1 + R:R), judged at the firm with the highest fees; at the line is not over it", () => {
    expect(breakEvenOdds(1)).toBe(0.5);
    const o = oddsGate({ ...long, p: 0.5 });
    const worst = Math.min(rrAfterFees("long", 100, 95, 109, FEE.breakout)!, rrAfterFees("long", 100, 95, 109, FEE.propr)!);
    expect(o.rr).toBe(worst);
    expect(o.breakEven!).toBeCloseTo(1 / (1 + worst), 12);
    expect(expectedR(o.breakEven!, worst)).toBeCloseTo(0, 12);
    expect(oddsGate({ ...long, p: o.breakEven! }).ok).toBe(false);
    expect(oddsGate({ ...long, p: o.breakEven! + 0.001 }).ok).toBe(true);
  });
  test("fees count: a p that beats the gross R:R's odds but not the net one's fails", () => {
    const gross = breakEvenOdds(9 / 5), net = oddsGate({ ...long, p: 0.5 }).breakEven!;
    expect(net).toBeGreaterThan(gross);
    expect(oddsGate({ ...long, p: (gross + net) / 2 }).ok).toBe(false);
  });
  test("longs and shorts alike: the same distances give the same answer at the same p", () => {
    for (const p of [0.2, 0.3, 0.35, 0.4, 0.6]) expect(oddsGate({ side: "short", entry: 100, stop: 105, target: 91, p }).ok).toBe(oddsGate({ ...long, p }).ok);
  });
  test("the reason carries the figures; the odds to beat never print under a p that failed", () => {
    const r = oddsGate({ ...long, p: 0.36 }).reason;
    expect(r).toContain("p_target 0.36 does not beat the break-even odds 0.3");
    expect(Number(/odds ([\d.]+)/.exec(r)![1])).toBeGreaterThan(0.36);
  });
  test("no p, no target, or nothing left after fees: never a yes", () => {
    expect(oddsGate({ ...long, p: null })).toMatchObject({ ok: false, reason: expect.stringContaining("no p_target") });
    expect(oddsGate({ ...long, target: null, p: 0.9 })).toMatchObject({ ok: false, reason: expect.stringContaining("no target") });
    expect(oddsGate({ ...long, target: 100.05, p: 0.99 })).toMatchObject({ ok: false, reason: expect.stringContaining("fees") });
  });
  test("edgeOf shows the odds to beat, and warns exactly when the test fails, even where expected R rounds to zero", () => {
    const at = (p: number) => edgeOf({ side: "long", entries: [100], stop: 95, targets: [109], pTarget: p });
    const be = at(0.5).breakEven!;
    expect(be).toBeCloseTo(oddsGate({ ...long, p: 0.5 }).breakEven!, 3);
    expect(at(be + 0.001).expectedR).toBe(0);
    expect(at(be + 0.001).warnings).toEqual([]);
    expect(at(be - 0.001).warnings.join()).toContain("the desk holds it");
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
