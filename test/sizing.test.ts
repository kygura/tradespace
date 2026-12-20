// The sizing kernel (src/orders/sizing.ts) that the agent's ladders and the scan executor both size through.
import { describe, expect, test } from "bun:test";
import { floorRoom, sizeRungs } from "../src/orders/sizing.ts";
import { planLadder, RISK_DEFAULTS, type RiskAccount } from "../src/core/risk.ts";

describe("sizeRungs", () => {
  test("equal quantity per rung: a full fill to the stop loses the budget, rounded down", () => {
    const s = sizeRungs({ prices: [100, 99, 98], stop: 95, budgetUsd: 120, szDecimals: 2 });
    // distances 5 + 4 + 3 = 12, so 10 per rung
    expect([s.each, s.qty, s.riskUsd, s.notionalUsd, s.sizedBy, s.smallestUsd]).toEqual([10, 30, 120, 2970, "risk", 980]);
    expect(sizeRungs({ prices: [100], stop: 97, budgetUsd: 10, szDecimals: 2 }).each).toBe(3.33);
  });
  test("the smallest of the budget, the ceiling and the set leverage wins, and says which", () => {
    const base = { prices: [100, 98], stop: 95, budgetUsd: 1000, szDecimals: 3 };
    expect(sizeRungs(base).sizedBy).toBe("risk");
    expect(sizeRungs({ ...base, ceilingUsd: 1980 })).toMatchObject({ each: 10, sizedBy: "ceiling" });
    expect(sizeRungs({ ...base, ceilingUsd: 5000, leverageUsd: 990 })).toMatchObject({ each: 5, sizedBy: "leverage" });
  });
});

describe("floorRoom", () => {
  const x = { equity: 25_000, dayStartBalance: 25_000, startingBalance: 25_000, dailyFloorUsd: 24_250, drawdownFloorUsd: 23_500, openRiskUsd: 0, pendingRiskUsd: 0, worstUsd: 100, dailyBufferPct: 1, floorBufferPct: 1.5 };
  test("room after everything open stops out, against each buffer", () => {
    expect(floorRoom(x)).toEqual({ reasons: [], dailyUsd: 650, drawdownUsd: 1400 });
    expect(floorRoom({ ...x, openRiskUsd: 450 }).reasons.join()).toMatch(/daily-loss limit: the worst case leaves \$200 above the floor, the buffer is \$250 \(1%\)/);
    expect(floorRoom({ ...x, worstUsd: 1200 }).reasons.join()).toMatch(/max drawdown: .* \$375 \(1.5%\)/);
  });
  test("a position or resting entry without a stop refuses new risk", () => {
    expect(floorRoom({ ...x, openRiskUsd: Infinity }).reasons[0]).toMatch(/open position has no stop/);
    expect(floorRoom({ ...x, pendingRiskUsd: Infinity }).reasons[0]).toMatch(/resting entry has no stop/);
  });
});

test("an agent ladder's size is the kernel's", () => {
  const a: RiskAccount = { equity: 25_000, balance: 25_000, startingBalance: 25_000, dayStartBalance: 25_000, openRiskUsd: 0, pendingRiskUsd: 0, positions: [], working: [] };
  const x = { symbol: "BTC", side: "long" as const, range_low: 84_000, range_high: 85_000, orders: 3, total_risk_usd: 100, risk_pct: null, stop: 83_000, targets: [90_000], leverage: 5, dry_run: true, reason: "t" };
  const { plan } = planLadder(x, a, { mid: 86_000, szDecimals: 5, firmMaxLeverage: 5 }, RISK_DEFAULTS);
  const k = sizeRungs({ prices: plan!.rungs.map((r) => r.px), stop: plan!.stop, budgetUsd: 100, szDecimals: 5 });
  expect([plan!.qtyPerRung, plan!.qty]).toEqual([k.each, k.qty]);
});
