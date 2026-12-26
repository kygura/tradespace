import { expect, test } from "bun:test";
import { cleanLadder, planMath, stopValid, targetBlocks } from "../src/journal/plan-math.ts";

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

test("several targets: each makes its share, for both sides, and one for all of it is what it always was", () => {
  const l = { side: "long" as const, ladder: [{ price: 100, size: 4 }], stop: 95, target: 110 };
  const all = planMath(l, { account: 1000 })!;
  expect(planMath({ ...l, targets: [{ price: 110, share: 100 }] }, { account: 1000 })).toEqual(all);
  const two = planMath({ ...l, targets: [{ price: 110, share: 50 }, { price: 120, share: 25 }] }, { account: 1000 })!;
  expect(two.gainUsd).toBeCloseTo(4 * (0.5 * 10 + 0.25 * 20));
  expect(two.rrFull).toBeCloseTo(two.gainUsd! / two.lossUsd!);
  const short = planMath({ side: "short", ladder: [{ price: 100, size: 4 }], stop: 105, target: 90, targets: [{ price: 90, share: 50 }, { price: 80, share: 50 }] }, { account: 1000 })!;
  expect(short.gainUsd).toBeCloseTo(60);
  expect(short.rrFull).toBeCloseTo(3);
});

test("what is wrong with the targets, in words", () => {
  const at = (...x: [number, number][]) => x.map(([price, share]) => ({ price, share }));
  const L = [{ price: 100, size: 1 }];
  expect(targetBlocks("long", L, [], false)).toEqual([]);
  expect(targetBlocks("long", L, at([110, 50], [120, 50]), false)).toEqual([]);
  expect(targetBlocks("long", L, at([110, 50]), false)[0]).toContain("50%");
  expect(targetBlocks("long", L, at([110, 50]), true)).toEqual([]);
  expect(targetBlocks("long", L, at([110, 80], [120, 50]), true)[0]).toContain("130%");
  expect(targetBlocks("long", L, at([99, 100]), false)[0]).toContain("wrong side");
  expect(targetBlocks("short", L, at([101, 100]), false)[0]).toContain("wrong side");
  expect(targetBlocks("long", L, at([1, 20], [2, 20], [3, 20], [4, 20], [5, 20]), false)[0]).toContain("5 targets");
});
