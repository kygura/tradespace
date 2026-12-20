// The sizing kernel (src/orders/sizing.ts) that the agent's ladders and the scan executor both size through.
import { describe, expect, test } from "bun:test";
import { floorRoom, sizeRungs } from "../src/orders/sizing.ts";
import { givenRungs, parseLadderInput, planLadder, RISK_DEFAULTS, type RiskAccount } from "../src/core/risk.ts";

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

describe("weighted rungs", () => {
  test("each rung gets its share; a full fill still loses the budget", () => {
    const s = sizeRungs({ prices: [100, 98], stop: 95, budgetUsd: 130, szDecimals: 2, weights: [1, 3] });
    // 1·5 + 3·3 = 14 per unit of weight: 130 / 14 = 9.2857
    expect(s.qtys).toEqual([9.28, 27.85]);
    expect([s.each, s.qty]).toEqual([9.28, 37.13]);
    expect(s.riskUsd).toBeCloseTo(9.28 * 5 + 27.85 * 3, 6);
    expect(s.riskUsd).toBeLessThanOrEqual(130);
  });
  test("no weights is the equal split, as before", () => {
    const a = sizeRungs({ prices: [100, 99, 98], stop: 95, budgetUsd: 120, szDecimals: 2 });
    const b = sizeRungs({ prices: [100, 99, 98], stop: 95, budgetUsd: 120, szDecimals: 2, weights: [1, 1, 1] });
    expect(b).toEqual(a);
    expect(a.qtys).toEqual([10, 10, 10]);
  });
});

describe("explicit rungs on the ladder path", () => {
  test("parseLadderInput takes rungs and derives the range; bad rungs are input errors", () => {
    const base = { symbol: "BTC", side: "long", total_risk_usd: 100, stop: 83_000, targets: [90_000], reason: "t" };
    const x = parseLadderInput({ ...base, rungs: [{ price: 85_000, weight: 1 }, { price: 84_000, weight: 2 }] });
    expect([x.range_low, x.range_high, x.orders, x.rungs]).toEqual([84_000, 85_000, 2, [{ price: 85_000, weight: 1 }, { price: 84_000, weight: 2 }]]);
    expect(() => parseLadderInput({ ...base, rungs: [] })).toThrow(/rungs/);
    expect(() => parseLadderInput({ ...base, rungs: [{ price: 85_000, weight: 0 }] })).toThrow(/rungs/);
    expect(parseLadderInput({ ...base, range_low: 84_000, range_high: 85_000 }).rungs).toBeUndefined();
  });
  test("rungs that round to one tick merge and add their shares", () => {
    expect(givenRungs([{ price: 84_000.4, weight: 1 }, { price: 85_000, weight: 1 }, { price: 84_000.1, weight: 2 }], 5)).toEqual({ prices: [85_000, 84_000], weights: [1, 3] });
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
