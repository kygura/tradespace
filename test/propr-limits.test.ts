import { describe, expect, test } from "bun:test";
import { firmDayStart } from "../src/exec/day-start.ts";
import { floorUsdOf, highWaterOf, limitsOf } from "../src/exec/propr-limits.ts";
import { guardConfig, judge } from "../src/guard/propr-guard.ts";
import { readProprSnapshot } from "../src/engine/readers/propr.ts";
import { profileOf } from "../src/engine/readers/profile.ts";
import { drawdownFloor, dailyFloor } from "../src/engine/room.ts";
import { evaluate } from "../src/engine/engine.ts";
import type { Intent } from "../src/engine/types.ts";
import { discoverPropr } from "../src/desk/propr-accounts.ts";
import { ProprClient } from "../src/exec/propr.ts";
import { LIMITS_DEFAULT } from "../src/journal/limits.ts";
import { MemoryKv } from "../src/journal/store.ts";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const two = (over: Record<string, unknown> = {}) => ({ accountId: "a1", status: "active", initialBalance: "10000", challenge: { name: "Classic 2-Step" }, ...over });

describe("limits of a Propr account", () => {
  test("the 2-Step by name: 5% a day, 8% trailing, when the answer has no figures", () => {
    for (const name of ["Classic 2-Step", "classic_2_step", "classic-2step", "Two Step"]) expect(limitsOf({ challenge: { name } }, "classic")).toMatchObject({ dailyPct: 5, ddPct: 8, trailing: true });
    for (const name of ["Explorer 1-Step Pro 10K", "1-Step Max", "12 steps"]) expect(limitsOf({ challenge: { name } }, null).trailing).toBe(false);
  });
  test("1-Step plans keep their published figures; the strictest when nothing is said", () => {
    expect(limitsOf({ challenge: { name: "Pro" } }, "pro")).toMatchObject({ dailyPct: 3, ddPct: 5, trailing: false });
    expect(limitsOf({}, null)).toMatchObject({ dailyPct: 3, ddPct: 3, trailing: false });
  });
  test("the phase the account is in decides; with the phase unclear, the strictest of them", () => {
    const phases = [{ phaseId: "p1", drawdownType: "static", maxDrawdownPercent: "5", maxDailyLossPercent: "3" }, { phaseId: "p2", drawdownType: "trailing", maxDrawdownPercent: "8", maxDailyLossPercent: "5" }];
    expect(limitsOf(two({ currentPhaseId: "p2", challenge: { phases } }), null)).toMatchObject({ dailyPct: 5, ddPct: 8, trailing: true });
    expect(limitsOf(two({ challenge: { phases } }), null)).toMatchObject({ dailyPct: 3, ddPct: 5, trailing: true });
  });
  test("the floor follows the high and stops at the start; a payout that lowers the high lowers the floor", () => {
    const l = { ddPct: 8, trailing: true };
    expect([10_000, 10_500, 12_000].map((h) => floorUsdOf(l, 10_000, h))).toEqual([9_200, 9_700, 10_000]);
    expect(floorUsdOf({ ddPct: 6, trailing: false }, 10_000, 12_000)).toBe(9_400);
    expect(highWaterOf({ highWaterMark: "10500" }, 10_200, 10_000)).toEqual({ high: 10_500, known: true });
    expect(highWaterOf({ highWaterMark: "10000" }, 10_300, 10_000).high).toBe(10_300);
    expect(highWaterOf({}, 9_800, 10_000)).toEqual({ high: 10_000, known: false });
  });
});

test("the day start is Propr's own figure for today, isolated margin included; another day's or none is not used", async () => {
  const c = (m: Record<string, unknown>) => ({ dailyMetrics: async () => m });
  expect(await firmDayStart(c({ date: "2026-12-24", startingBalance: "9000", startingIsolatedPositionMargin: "1200" }), "a1", NOW)).toBe(10_200);
  expect(await firmDayStart(c({ date: "2026-12-23", startingBalance: "9000" }), "a1", NOW)).toBe(null);
  expect(await firmDayStart({ dailyMetrics: async () => Promise.reject(new Error("404")) }, "a1", NOW)).toBe(null);
  expect(await firmDayStart({}, "a1", NOW)).toBe(null);
});

/** A 2-Step 10K that reached 10,500 and is back at `equity`, as Propr answers it. */
function proprApi(equity: number) {
  const f = (async (input: RequestInfo | URL) => {
    const p = decodeURIComponent(new URL(String(input)).pathname);
    const body = p.endsWith("/challenge-attempts") ? { data: [two()] }
      : p.endsWith("/daily-metrics") ? { date: "2026-12-24", startingBalance: "10300", startingIsolatedPositionMargin: "0" }
      : p.endsWith("/accounts/a1") ? { balance: String(equity), marginBalance: String(equity), totalUnrealizedPnl: "0", highWaterMark: "10500" }
      : p.includes("leverage-limits") ? { defaultMax: 5 } : { data: [] };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return new ProprClient("pk_test_abcdefghijklmnop", undefined, f);
}

test("an entry on a 2-Step account is sized against its real floors, and refused at the floor", async () => {
  const read = async (equity: number) => {
    const client = proprApi(equity);
    const a = (await discoverPropr(client, { env: {}, now: NOW })).accounts[0]!;
    const s = await readProprSnapshot(a, { client, kv: new MemoryKv(), now: NOW } as unknown as Parameters<typeof readProprSnapshot>[1]);
    return { s, p: profileOf(a, { tradingEnabled: true, killed: false }) };
  };
  const { s, p } = await read(10_200);
  expect(s.dayStartBalance).toBe(10_300);
  expect(drawdownFloor(s, p).usd).toBe(9_700);
  expect(dailyFloor(s, p).usd).toBeCloseTo(9_785, 6);
  const intent = { coin: "BTC", side: "long", entry: 100_000, stop: 97_000, targets: [], exit: "owner", reason: "t", timeframe: "1d", market: { mid: 100_300, atr1h: 500, atrTf: 2500 } } as unknown as Intent;
  const yes = evaluate(intent, s, p, NOW);
  expect(yes.accepted).toBe(true);
  if (yes.accepted) expect(yes.riskUsd).toBeGreaterThan(0);
  const low = await read(9_710);
  expect(low.s.equity - drawdownFloor(low.s, low.p).usd).toBeCloseTo(10, 6);
  expect(evaluate(intent, low.s, low.p, NOW).accepted).toBe(false);
});

test("the guard measures a 2-Step account's room from its trailing floor", () => {
  const at = Date.parse("2026-12-24T11:50:00Z");
  const v = { accountId: "a1", start: 10_000, floorPct: 8, floorUsd: 9_700, dailyPct: 5, balance: 9_900, equity: 9_900, dayStart: 9_900, weekStart: 9_900, entryOrders: [], losses: [], positions: [{ key: "p1", coin: "BTC", side: "long" as const, qty: 0.1, entry: 50_000, mark: 50_000, stop: 49_700, target: null, opened: new Date(at).toISOString() }] };
  const r = judge(v, { seen: {}, entries: { day: "", keys: [] }, probation: null, belowHalf: false }, LIMITS_DEFAULT, guardConfig({}), NOW);
  expect(r.actions.map((x) => x.reason).join()).toContain("cap $25"); // (9,900 - 9,700) / 8
});
