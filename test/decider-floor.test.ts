import { describe as group, expect, test } from "bun:test";
import { MIN_RR } from "../src/plan/gate.ts";
import { gateRR, rulesCfg } from "../src/desk/decider.ts";

group("desk decider floor", () => {
  test("SETUP_RULES_MIN_RR can raise the bar but never lower it under 2", () => {
    expect(rulesCfg({}).minRR).toBe(MIN_RR);
    expect(rulesCfg({ SETUP_RULES_MIN_RR: "1.2" }).minRR).toBe(MIN_RR);
    expect(rulesCfg({ SETUP_RULES_MIN_RR: "3" }).minRR).toBe(3);
  });
  test("gateRR is after fees and at the worst partial fill", () => {
    // 2.0 before fees on one rung
    expect(gateRR({ side: "short", entries: [49500], stop: 50000, targets: [48500] }, 49000)!).toBeLessThan(2);
    // rung 1 alone 1.0R before fees: the ladder's average does not hide it
    expect(gateRR({ side: "short", entries: [49000, 51000], stop: 52000, targets: [46000] }, 48000)!).toBeLessThan(1.1);
    expect(gateRR({ side: "short", entries: [49350, 49550], stop: 50300, targets: [47050] }, 48560)!).toBeGreaterThanOrEqual(2);
    // a market short now (48,560) to the same stop is well under 2:1: the mark is the entry
    expect(gateRR({ side: "short", entries: [], stop: 50300, targets: [47050] }, 48560)!).toBeLessThan(1);
    expect(gateRR({ side: "short", entries: [49350], stop: 50300, targets: [] }, 48560)).toBeNull();
  });
});
