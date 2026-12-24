import { describe, expect, test } from "bun:test";
import { LIMITS_DEFAULT } from "../src/journal/limits.ts";
import { MemoryKv } from "../src/journal/store.ts";
import type { LivePosition } from "../src/journal/propr-sync.ts";
import { GUARD_KEY, guardConfig, guardMemo, guardTick, judge, remember, type AcctState, type AcctView, type GuardState } from "../src/guard/propr-guard.ts";
import { MIN_KEEP, UpkeepRefused, recordVerdict, tightRound, tightenedStop, upkeepCall } from "../src/guard/upkeep.ts";
import { QUEUE_KEY } from "../src/watch/queue.ts";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const L = { ...LIMITS_DEFAULT };
const acct = (): AcctState => ({ seen: {}, entries: { day: "", keys: [] }, probation: null, belowHalf: false, guardClosed: {} });
const pos = (o: Partial<LivePosition> = {}): LivePosition => ({ key: "p1", coin: "BTC", side: "long", qty: 0.1, entry: 50_000, mark: 50_000, stop: 49_700, target: 51_200, opened: new Date(NOW - 10 * 60_000).toISOString(), ...o });
const view = (o: Partial<AcctView> = {}): AcctView => ({ accountId: "a1", start: 5_000, floorPct: 6, balance: 5_000, equity: 5_000, dayStart: 5_000, weekStart: 5_000, positions: [], entryOrders: [], losses: [], ...o });
const room = { floor: 300, day: 150 };

describe("the stop-tightening math", () => {
  test("rounding goes toward the entry, never looser", () => {
    expect(tightRound(49_662.13, "long")).toBe(49_663); // 5 significant figures, up for a long
    expect(tightRound(3_035.04, "short")).toBe(3_035); // down for a short
    expect(tightRound(1.234567, "long")).toBe(1.2346);
    expect(tightRound(123_456, "short")).toBe(123_450);
  });

  test("a long: the stop that brings the loss down to the cap", () => {
    // 0.1 BTC from 50,000, stop 49,700: $30 at risk. Cap $20: stop 49,800, two thirds of the distance kept.
    const t = tightenedStop(pos(), 20)!;
    expect(t.stop).toBe(49_800);
    expect(t.risk).toBeCloseTo(20, 6);
    expect(t.keep).toBeCloseTo(2 / 3, 6);
  });

  test("a short: the stop comes down toward the entry", () => {
    const t = tightenedStop(pos({ side: "short", coin: "ETH", qty: 1, entry: 3_000, mark: 3_010, stop: 3_043 }), 35)!;
    expect(t.stop).toBe(3_035);
    expect(t.risk).toBe(35);
    expect(t.keep).toBeCloseTo(35 / 43, 6);
  });

  test("no tighter stop when there is no room, or price is already past it", () => {
    expect(tightenedStop(pos(), 0)).toBeNull();
    expect(tightenedStop(pos({ stop: null }), 20)).toBeNull();
    expect(tightenedStop(pos({ mark: 49_790 }), 20)).toBeNull(); // the 49,800 stop would fill at once
    expect(tightenedStop(pos(), 40)).toBeNull(); // the cap is over the risk: nothing to tighten
  });

  test("tiers: beyond saving is cancelled, otherwise tightened", () => {
    expect(upkeepCall(pos({ qty: 1 }), 300, 30, room, "x").tier).toBe("cancel"); // alone through the floor
    expect(upkeepCall(pos({ qty: 0.6 }), 180, 30, room, "x")).toMatchObject({ tier: "cancel", reason: expect.stringContaining("daily limit") });
    // $30 at risk, cap $8: the stop that fits keeps 27% of the distance, under a third.
    expect(upkeepCall(pos(), 30, 8, room, "x")).toMatchObject({ tier: "cancel", reason: expect.stringContaining("keeps only") });
    expect(MIN_KEEP).toBeCloseTo(1 / 3);
    expect(upkeepCall(pos(), 30, 20, room, "x")).toMatchObject({ tier: "tighten", to: { stop: 49_800 } });
  });
});

describe("judge with upkeep on", () => {
  const up = { ...guardConfig({}), upkeep: true };
  const run = (v: AcctView, c = up, L2 = L) => {
    const s = acct();
    remember(v, s, c, NOW);
    return judge(v, s, L2, c, NOW);
  };

  test("an oversized trade is tightened, not closed; with upkeep off it is closed", () => {
    // 0.15 BTC, stop 300 away: $45 at risk, cap $37.5 (0.75% of 5K).
    const v = view({ positions: [pos({ qty: 0.15 })] });
    const on = run(v);
    expect(on.actions.map((a) => a.kind)).toEqual(["tighten"]);
    expect(on.actions[0]).toMatchObject({ kind: "tighten", to: { stop: 49_750 } });
    expect(run(v, guardConfig({})).actions.map((a) => a.kind)).toEqual(["close"]);
  });

  test("a trade beyond saving is still closed at once", () => {
    // 1 BTC, $300 at risk against $200 of room to the 6% floor on a 5K at 4,900: through the floor alone.
    const v = view({ balance: 4_900, equity: 4_900, dayStart: 4_900, weekStart: 4_900, positions: [pos({ qty: 1 })] });
    expect(run(v).actions.map((a) => a.kind)).toEqual(["close"]);
  });

  test("open risk over the account cap tightens the newest by the excess", () => {
    const L2 = { ...L, openRisk: 1 }; // $50 on a 5K
    const v = view({ positions: [pos({ key: "a", qty: 0.1 }), pos({ key: "b", coin: "ETH", qty: 1, entry: 3_000, mark: 3_000, stop: 2_970, opened: new Date(NOW - 60_000).toISOString() })] });
    const r = run(v, up, L2);
    // $30 + $30 = $60 over $50 × 1.1: b is tightened to $20 at risk (stop 2,980), a is left alone.
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0]).toMatchObject({ kind: "tighten", pos: { key: "b" }, to: { stop: 2_980 } });
  });
});

// The Dec 21 case on the Propr 10K Pro: an isolated ETH short whose margin Propr leaves out of `balance`.
const ATTEMPT = { accountId: "a1", status: "active", initialBalance: 10_000, challenge: { name: "Explorer 1-Step Pro" } };
type Call = string;
const venue = (calls: Call[], o: { stop?: number; positions?: boolean; trades?: Array<Record<string, unknown>>; answer?: (x: Record<string, unknown>) => Array<Record<string, unknown>> } = {}) => ({
  activeAttempts: async () => [ATTEMPT],
  account: async () => ({ balance: 9_400, isolatedPositionMargin: 380, totalUnrealizedPnl: -10 }),
  positions: async () => (o.positions === false ? [] : [{ positionId: "p1", base: "ETH", positionSide: "short", quantity: "1", entryPrice: "3000", markPrice: "3010", createdAt: new Date(NOW - 600_000).toISOString() }]),
  orders: async () => (o.positions === false ? [] : [{ orderId: "s1", base: "ETH", positionSide: "short", positionId: "p1", type: "stop_market", triggerPrice: String(o.stop ?? 3_043), quantity: "1", reduceOnly: true, status: "open" }]),
  trades: async () => o.trades ?? [],
  cancelOrder: async (_a: string, id: string) => (calls.push(`cancel ${id}`), true),
  createOrders: async (_a: string, b: { orders: Array<{ type: string; side: string; triggerPrice?: string }> }) => (calls.push(`${b.orders[0]!.type} ${b.orders[0]!.side}${b.orders[0]!.triggerPrice ? ` ${b.orders[0]!.triggerPrice}` : ""}`), o.answer ? o.answer(b.orders[0]!) : b.orders.map((x) => ({ ...x, orderId: "n1", status: x.type === "market" ? "filled" : "open" }))),
});

describe("guardTick: room, upkeep and the agent's verdict", () => {
  const live = { ...guardConfig({ PROPR_GUARD: "live" }) };

  test("room is read from the closed balance: locked margin is not money lost", async () => {
    // $30 at risk fits the room/8 cap of $35 ((9,400 + 380 − 9,500) / 8). Read from the bare 9,400 the cap was $0.
    const calls: Call[] = [];
    await guardTick({ kv: new MemoryKv(), client: venue(calls, { stop: 3_030 }) as never, cfg: live, now: NOW });
    expect(calls).toEqual([]);
  });

  test("live: the stop is tightened (new stop first, old one cancelled) and a review goes to the agent loop", async () => {
    const kv = new MemoryKv();
    const calls: Call[] = [];
    const memo = guardMemo();
    await guardTick({ kv, client: venue(calls) as never, cfg: { ...live, upkeep: true }, now: NOW, memo });
    expect(calls).toEqual(["stop_market buy 3035", "cancel s1"]);
    const st = memo.state as GuardState;
    const review = Object.values(st.reviews)[0]!;
    expect(review).toMatchObject({ coin: "ETH", side: "short", from: 3_043, to: 3_035, status: "open" });
    const q = (await kv.get(QUEUE_KEY)) as { items: Array<{ kind: string; severity: string; id: string }> };
    expect(q.items.map((x) => [x.kind, x.severity, x.id])).toEqual([["guard_upkeep", "high", review.id]]);
    expect(st.events.map((e) => e.kind)).toEqual(["tighten"]);
  });

  test("live: the old stop is cancelled only once the new one is confirmed working", async () => {
    for (const answer of [
      (x: Record<string, unknown>) => [{ ...x, orderId: "n1", status: "rejected" }],
      (x: Record<string, unknown>) => [{ ...x, orderId: "n1", status: "cancelled" }],
      () => [],
    ]) {
      const calls: Call[] = [];
      const memo = guardMemo();
      await guardTick({ kv: new MemoryKv(), client: venue(calls, { answer }) as never, cfg: { ...live, upkeep: true }, now: NOW, memo });
      expect(calls).toEqual(["stop_market buy 3035"]);
      expect((memo.state as GuardState).events.at(-1)!.result).toContain("failed");
    }
  });

  test("the agent's close: closed on the next tick, and the guard's close starts no cooldown", async () => {
    const kv = new MemoryKv();
    const calls: Call[] = [];
    const memo = guardMemo();
    const cfg = { ...live, upkeep: true };
    await guardTick({ kv, client: venue(calls) as never, cfg, now: NOW, memo });
    const id = Object.keys((memo.state as GuardState).reviews)[0]!;
    await expect(recordVerdict(kv, (memo.state as GuardState).reviews, { id: "gu_nope", verdict: "close", reason: "x" }, NOW)).rejects.toThrow(UpkeepRefused);
    await recordVerdict(kv, (memo.state as GuardState).reviews, { id, verdict: "close", reason: "the 3,035 stop sits inside the noise" }, NOW + 30_000);
    calls.length = 0;
    // The tightened stop rests at 3,035 now: the cap is met, only the verdict acts.
    await guardTick({ kv, client: venue(calls, { stop: 3_035 }) as never, cfg, now: NOW + 60_000, memo });
    expect(calls).toEqual(["market buy"]);
    expect((memo.state as GuardState).reviews[id]!.status).toBe("closed");
    // The close lost money: no cooldown, no ETH lock, not counted as his losing trade.
    const lost = [{ positionId: "p1", base: "ETH", realizedPnl: "-12", fee: "1", executedAt: new Date(NOW + 61_000).toISOString() }];
    await guardTick({ kv, client: venue(calls, { positions: false, trades: lost }) as never, cfg, now: NOW + 120_000, memo });
    expect((memo.state as GuardState).events.filter((e) => e.kind === "lock")).toEqual([]);
    const stored = (await kv.get(GUARD_KEY)) as GuardState;
    expect(stored.accounts.a1!.guardClosed?.p1).toBeDefined();
  });

  test("dry records the tightening once and sends nothing", async () => {
    const kv = new MemoryKv();
    const calls: Call[] = [];
    const memo = guardMemo();
    const cfg = { ...guardConfig({}), upkeep: true };
    await guardTick({ kv, client: venue(calls) as never, cfg, now: NOW, memo });
    await guardTick({ kv, client: venue(calls) as never, cfg, now: NOW + 60_000, memo });
    expect(calls).toEqual([]);
    expect((memo.state as GuardState).events.map((e) => [e.kind, e.result])).toEqual([["tighten", "would act (dry)"]]);
    expect(await kv.get(QUEUE_KEY)).toBeNull();
  });
});
