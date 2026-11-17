import { expect, test } from "bun:test";
import { cleanLadder, planMath, stopValid } from "../src/journal/plan-math.ts";

const long = { side: "long" as const, ladder: [{ price: 100, size: 1 }, { price: 98, size: 1 }], stop: 95, target: 110 };

test("size, notional, average entry and loss at the stop for a two-rung long", () => {
  const m = planMath(long, { account: 10_000, dayRoomUsd: 300, ddRoomUsd: 600 })!;
  expect(m.totalSize).toBe(2);
  expect(m.notional).toBe(198);
  expect(m.avgEntry).toBe(99);
  expect(m.lossUsd).toBe(8);
  expect(m.lossPct).toBeCloseTo(0.08);
  expect(m.rrFull).toBeCloseTo(11 / 4);
  expect(m.top.price).toBe(100);
  expect(m.rrTop).toBeCloseTo(2);
  expect(m.dayUsedPct).toBeCloseTo((8 / 300) * 100);
  expect(m.ddUsedPct).toBeCloseTo((8 / 600) * 100);
});

test("short: the top rung is the lowest price", () => {
  const m = planMath({ side: "short", ladder: [{ price: 100, size: 1 }, { price: 104, size: 3 }], stop: 110, target: 80 }, { account: 1000 })!;
  expect(m.top.price).toBe(100);
  expect(m.avgEntry).toBe(103);
  expect(m.lossUsd).toBe(10 + 18);
  expect(m.rrTop).toBeCloseTo(2);
});

test("no stop, or a stop inside the ladder, gives no loss and no R:R", () => {
  expect(planMath({ ...long, stop: null }, { account: 1000 })!.lossUsd).toBeNull();
  expect(stopValid("long", long.ladder, 99)).toBe(false);
  expect(planMath({ ...long, stop: 99 }, { account: 1000 })!.rrFull).toBeNull();
});

test("bad rungs are dropped; an empty ladder has no maths", () => {
  expect(cleanLadder([{ price: 1, size: 0 }, { price: "2", size: "3" }, null])).toEqual([{ price: 2, size: 3 }]);
  expect(planMath({ ...long, ladder: [] }, { account: 1000 })).toBeNull();
});

test("no room left today means the plan would use all of it", () => {
  expect(planMath(long, { account: 10_000, dayRoomUsd: 0 })!.dayUsedPct).toBe(Infinity);
});
