import { describe, expect, test } from "bun:test";
import { appendSetups, type SetupEntry } from "../src/desk/setups.ts";
import { openRiskUsd } from "../src/engine/room.ts";
import type { AccountSnapshot } from "../src/engine/types.ts";
import { dayAtStops, protectMoves, type Held } from "../src/guard/protect.ts";
import { guardConfig, guardMemo, guardTick, type GuardState } from "../src/guard/propr-guard.ts";
import type { LivePosition } from "../src/journal/propr-sync.ts";
import { MemoryKv } from "../src/journal/store.ts";
import type { Bar } from "../src/types.ts";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const H = 3_600_000;
const cfg = guardConfig({}).protect!;
const pos = (o: Partial<LivePosition> = {}): LivePosition => ({ key: "w", coin: "ETH", side: "long", qty: 1, entry: 3_000, mark: 3_100, stop: 2_960, target: null, opened: new Date(NOW - 60 * H).toISOString(), ...o });
const held = (p: LivePosition, o: Partial<Held> = {}): Held => ({ pos: p, stop: p.stop!, risk0: 40, tf: "4h", bars: [], ...o });
/** 4h bars whose last swing low (or high) after the entry is at `px`. */
const bars = (px: number, side: "long" | "short"): Bar[] =>
  Array.from({ length: 14 }, (_, i) => {
    const d = Math.abs(i - 9) * 4 + 2;
    const c = side === "long" ? px + d + 4 : px - d - 4;
    const [l, h] = side === "long" ? [px + (i === 9 ? 0 : d), px + d + 8] : [px - d - 8, px - (i === 9 ? 0 : d)];
    return { t: NOW - (14 - i) * 4 * H, o: c, h, l, c, v: 1 };
  });

describe("the sum and the moves", () => {
  test("the day's loss plus what each trade gives back to its stop; open profit counts, as in the day stop", () => {
    const day = { dayStart: 10_000, equity: 10_050, limitUsd: 150 };
    expect(dayAtStops(day, [held(pos()), held(pos({ key: "l", mark: 2_990, stop: 2_920 }))], cfg)).toEqual({ lossUsd: 160, lineUsd: 150, overUsd: 10 });
    expect(dayAtStops(day, [held(pos())], cfg).overUsd).toBe(0);
    expect(dayAtStops(day, [held(pos())], { ...cfg, at: 50 }).overUsd).toBe(15);
  });

  test("the smallest move that is enough, long and short alike", () => {
    // Swing 3,050 sits past the entry: the entry is the smaller move.
    const long = held(pos(), { bars: bars(3_050, "long") });
    expect(protectMoves(30, [long], cfg).moves[0]).toMatchObject({ stop: 3_000, basis: "entry", frees: 40 });
    const further = protectMoves(60, [long], cfg);
    expect(further.moves[0]!.basis).toBe("last 4h swing");
    expect(further.moves[0]!.stop).toBeGreaterThan(3_040);
    const s = pos({ side: "short", mark: 2_900, stop: 3_040 });
    const short = held(s, { bars: bars(2_950, "short") });
    expect(protectMoves(30, [short], cfg).moves[0]).toMatchObject({ stop: 3_000, basis: "entry", frees: 40 });
    const sf = protectMoves(60, [short], cfg);
    expect(sf.moves[0]!.basis).toBe("last 4h swing");
    expect(sf.moves[0]!.stop).toBeLessThan(2_960);
  });

  test("never looser, never on top of the price, only trades far enough in profit", () => {
    expect(protectMoves(50, [held(pos({ stop: 3_020 }))], cfg)).toEqual({ moves: [], leftUsd: 50 }); // the entry would loosen it
    expect(protectMoves(50, [held(pos({ mark: 3_030 }))], cfg).moves).toEqual([]); // 0.75R in profit
    expect(protectMoves(50, [held(pos({ mark: 3_050 }), { risk0: 40 })], { ...cfg, gapR: 1.5 }).moves).toEqual([]); // entry is 1.25R from price
    expect(protectMoves(50, [held(pos({ mark: 2_990 }))], cfg).moves).toEqual([]);
  });

  test("furthest in profit first, and no trade is touched once the day fits", () => {
    const a = held(pos({ key: "a" })), b = held(pos({ key: "b", mark: 3_200 }));
    expect(protectMoves(30, [a, b], cfg).moves.map((m) => m.pos.key)).toEqual(["b"]);
    const both = protectMoves(100, [a, b], cfg);
    expect([both.moves.map((m) => m.pos.key), both.leftUsd]).toEqual([["b", "a"], 20]);
  });
});

test("a stop already in profit is not open risk from the entry; the profit it can give back is", () => {
  const a = (side: "long" | "short", entry: number, stop: number, mark: number) => ({ positions: [{ coin: "BTC", side, qty: 1, entry, stop, mark }] }) as unknown as AccountSnapshot;
  expect(openRiskUsd(a("long", 100, 120, 121))).toBe(1);
  expect(openRiskUsd(a("short", 100, 80, 79))).toBe(1);
  expect(openRiskUsd(a("long", 100, 90, 95))).toBe(10);
});

// A 10K down $100 today: an ETH winner with its first stop, and a BTC trade at its entry.
const venue = (calls: string[]) => ({
  activeAttempts: async () => [{ accountId: "a1", status: "active", initialBalance: 10_000, challenge: { name: "Classic" } }],
  account: async () => ({ balance: 9_850, totalUnrealizedPnl: 50 }),
  dailyMetrics: async () => ({ date: "2026-12-30", startingBalance: "10000", startingIsolatedPositionMargin: "0" }),
  positions: async () => [
    { positionId: "w", base: "ETH", positionSide: "long", quantity: "0.5", entryPrice: "3000", markPrice: "3100", createdAt: new Date(NOW - 60 * H).toISOString() },
    { positionId: "l", base: "BTC", positionSide: "long", quantity: "0.01", entryPrice: "90000", markPrice: "90000", createdAt: new Date(NOW - 50 * H).toISOString() },
  ],
  orders: async () => [
    { orderId: "s1", base: "ETH", positionSide: "long", positionId: "w", type: "stop_market", triggerPrice: "2960", quantity: "0.5", reduceOnly: true, status: "open" },
    { orderId: "s2", base: "BTC", positionSide: "long", positionId: "l", type: "stop_market", triggerPrice: "88000", quantity: "0.01", reduceOnly: true, status: "open" },
  ],
  trades: async () => [],
  cancelOrder: async (_a: string, id: string) => (calls.push(`cancel ${id}`), true),
  createOrders: async (_a: string, b: { orders: Array<Record<string, unknown>> }) => (calls.push(`${b.orders[0]!.type} ${b.orders[0]!.base} ${b.orders[0]!.triggerPrice}`), b.orders.map((x) => ({ ...x, orderId: "n1", status: "open" }))),
});

describe("in the guard", () => {
  const run = async (env: Record<string, string>, tf: "1h" | "1d" | null = "1d") => {
    const kv = new MemoryKv(), calls: string[] = [], read: string[] = [], memo = guardMemo();
    if (tf) await appendSetups(kv, [{ id: "x", at: new Date(NOW - 61 * H).toISOString(), accountId: "propr-a1", status: "ready", coin: "ETH", side: "long", timeframe: tf } as unknown as SetupEntry]);
    const candles = async (coin: string, t: string) => (read.push(`${coin} ${t}`), [] as Bar[]);
    const tick = (now = NOW) => guardTick({ kv, client: venue(calls) as never, cfg: guardConfig(env), now, memo, candles: candles as never });
    await tick();
    await tick(NOW + 60_000);
    return { calls, read, state: memo.state as GuardState };
  };

  test("dry: recorded once, nothing sent, on the trade's own chart", async () => {
    const r = await run({});
    expect(r.calls).toEqual([]);
    expect(r.read).toEqual(["ETH 1d"]);
    expect(r.state.events).toHaveLength(1);
    expect(r.state.events[0]).toMatchObject({ kind: "tighten", mode: "dry", target: "ETH long", result: "would act (dry)" });
    expect(r.state.events[0]!.reason).toContain("2960 → 3000 (entry)");
  });

  test("a trade with no setup on record uses the default chart", async () => {
    expect((await run({ PROPR_GUARD_PROTECT_TF: "1h" }, null)).read).toEqual(["ETH 1h"]);
  });

  test("live: the new stop goes out before the old one is cancelled, with no review for the agent", async () => {
    const r = await run({ PROPR_GUARD: "live" });
    expect(r.calls.slice(0, 2)).toEqual(["stop_market ETH 3000", "cancel s1"]);
    expect(r.state.reviews).toEqual({});
  });

  test("off: nothing", async () => {
    expect((await run({ PROPR_GUARD_PROTECT: "off" })).state.events).toEqual([]);
  });
});
