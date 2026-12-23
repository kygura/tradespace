// Orders that outlive what they were for: a position closed over resting rungs, a stop moved over a rung's own stop, a
// limit past its plan's expiry, a decision taken on an old account read. No network.
import { describe, expect, test } from "bun:test";
import { runIntent } from "../src/engine/run.ts";
import { expireNow, RESTING_KEY, sweepExpired, type RestingEntry } from "../src/engine/expiry.ts";
import { STALE_MAX_MS, tooStale } from "../src/engine/fresh.ts";
import { setMode } from "../src/engine/modes.ts";
import { A, BTC, LIVE, NOW, PA, setup } from "../src/engine/venue.fixture.ts";
import type { ProprClient } from "../src/exec/propr.ts";
import { guardConfig, guardTick, stopsOf, tightenTo } from "../src/guard/propr-guard.ts";
import { toLivePositions } from "../src/journal/propr-sync.ts";
import { LoginLimit } from "../src/journal/login-limit.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { staleLine, Supervisor } from "../src/server/supervisor.ts";

const H = 3_600_000;
type Row = Record<string, unknown>;
const position = { positionId: "p1", base: "ETH", positionSide: "long", quantity: "1", entryPrice: "3000", markPrice: "3000", status: "open" };
const stop = (id: string, px: string, o: Row = {}): Row => ({ orderId: id, type: "stop_market", reduceOnly: true, status: "open", base: "ETH", positionSide: "long", triggerPrice: px, quantity: "1", ...o });
const rung = (id: string, g: string): Row => ({ orderId: id, type: "limit", reduceOnly: false, status: "open", base: "ETH", positionSide: "long", price: "2980", quantity: "1", orderGroupId: g });

describe("a stop moved while a rung still rests", () => {
  test("the rung is withdrawn before its stop is, and never left working without one", async () => {
    const orders = [stop("S1", "2950"), rung("E2", "g2"), stop("S2", "2940", { orderGroupId: "g2" })];
    const calls: string[] = [];
    const client = {
      cancelOrder: async (_a: string, id: string) => (calls.push(`cancel ${id}`), true),
      createOrders: async (_a: string, b: { orders: Row[] }) => (calls.push(`stop for ${b.orders[0]!.quantity}`), b.orders.map((x) => ({ ...x, orderId: "n", status: "open" }))),
      orders: async () => orders,
      // The rung filled a half before its cancel landed.
      positions: async () => [{ ...position, quantity: "1.5" }],
    };
    const [pos] = toLivePositions([position], orders);
    const note = await tightenTo({ kv: new MemoryKv(), client: client as never, now: NOW }, "a1", pos!, stopsOf([pos!], [position], orders)[pos!.key]!, 2_970);
    expect(calls).toEqual(["cancel E2", "stop for 1.5", "cancel S1", "cancel S2"]);
    expect(note).toContain("1 resting entry withdrawn");
  });
});

describe("the guard", () => {
  const client = (calls: string[], link: Row, o: { bad?: string[]; close?: string } = {}) => ({
    activeAttempts: async () => [...(o.bad ?? []), "a1"].map((accountId) => ({ accountId, status: "active", initialBalance: 5000, challenge: { name: "Classic 1-Step" } })),
    account: async (id: string) => {
      if (o.bad?.includes(id)) throw new Error("503");
      return { balance: 5000, marginBalance: 5000 };
    },
    positions: async () => [{ positionId: "p1", base: "BTC", positionSide: "short", quantity: "0.01", entryPrice: "50000", markPrice: "50000", createdAt: new Date(NOW - 600_000).toISOString() }],
    orders: async () => (link.none ? [] : [{ orderId: "s1", base: "BTC", side: "buy", type: "stop_market", triggerPrice: "50300", quantity: "0.01", reduceOnly: true, status: "open", ...link }]),
    trades: async () => [],
    cancelOrder: async () => true,
    createOrders: async (_a: string, b: { orders: Row[] }) => (calls.push(`${b.orders[0]!.type} ${b.orders[0]!.side}`), b.orders.map((x) => ({ ...x, orderId: "c", status: o.close ?? "filled" }))),
  });
  const run = async (c: unknown, kv = new MemoryKv()) => {
    let note = "";
    for (const t of [0, 3]) note = await guardTick({ kv, client: c as never, cfg: guardConfig({ PROPR_GUARD: "live" }), now: NOW + t * 60_000 });
    return { note, kv };
  };
  test("sees the stop of a short opened by hand, however Propr labels it, and leaves it open", async () => {
    for (const link of [{}, { positionSide: "long" }, { positionId: "p1" }, { positionSide: "short" }]) {
      const calls: string[] = [];
      await run(client(calls, link));
      expect([link, calls]).toEqual([link, []]);
    }
  });
  test("an account that cannot be read does not leave the next one unguarded", async () => {
    const calls: string[] = [];
    const { note } = await run(client(calls, { none: true }, { bad: ["bad"] }));
    expect(calls.length).toBeGreaterThan(0);
    expect(note).toContain("bad");
  });
  test("when none can be read the pass fails", async () => {
    const c = client([], {}, { bad: ["a1"] });
    expect(run(c)).rejects.toThrow("no account could be read");
  });
  test("a close Propr rejects is not recorded as closed", async () => {
    const { kv } = await run(client([], { none: true }, { close: "rejected" }));
    const text = JSON.stringify(await kv.get("guard:propr"));
    expect(text).toContain("still open");
    expect(text).not.toContain('"result":"closed"');
  });
});

describe("a limit entry past its expiry", () => {
  const sent = async (o: Row = { restUntil: NOW + 5 * H }) => {
    const s = await setup();
    const [r] = await runIntent(BTC(o as never), s.deps);
    const sweep = (now: number, env: Record<string, string> = LIVE) => sweepExpired({ kv: s.kv, env, client: s.v.port as unknown as ProprClient, now });
    const kept = async () => ((await s.kv.getVersioned(RESTING_KEY)).value ?? []) as RestingEntry[];
    const open = () => s.v.orders.get(PA)!.filter((x) => x.status === "open").length;
    return { ...s, r: r!, sweep, kept, open };
  };
  test("is recorded with its time, left alone before it, then cancelled with its bracket", async () => {
    const s = await sent();
    expect(s.r.result!.status).toBe("placed");
    expect((await s.kept()).map((x) => [x.accountId, x.until])).toEqual([[A, NOW + 5 * H]]);
    expect(await s.sweep(NOW + 4 * H)).toEqual([]);
    expect(s.open()).toBeGreaterThan(0);
    expect((await s.sweep(NOW + 5 * H)).join()).toContain("expired unfilled");
    expect(s.open()).toBe(0);
    expect(await s.kept()).toEqual([]);
  });
  test("expiryMin counts from the send; an intent already past its time is refused", async () => {
    expect((await (await sent({ expiryMin: 60 })).kept())[0]!.until).toBe(NOW + H);
    const late = await sent({ restUntil: NOW - 1 });
    expect(late.r.result!.status).toBe("refused");
    expect(late.v.calls).toHaveLength(0);
  });
  test("one that filled keeps its stop and targets", async () => {
    const s = await sent();
    for (const e of s.v.entries(PA)) e.status = "filled";
    await s.sweep(NOW + 6 * H);
    expect(s.v.cancels).toEqual([]);
    expect(await s.kept()).toEqual([]);
  });
  test("one that part-filled loses the rest of the entry and keeps its stop", async () => {
    const s = await sent();
    const e = s.v.entries(PA)[0]!;
    e.cumulativeQuantity = "0.001";
    await s.sweep(NOW + 6 * H);
    expect(s.v.cancels).toContain(String(e.orderId));
    expect(s.v.orders.get(PA)!.filter((x) => x.orderGroupId === e.orderGroupId && x.type === "stop_market").map((x) => x.status)).toEqual(["open"]);
  });
  test("a dry account or TRADING_ENABLED off sends nothing, says so once and keeps the record", async () => {
    const s = await sent();
    expect((await s.sweep(NOW + 6 * H, {})).join()).toContain("TRADING_ENABLED");
    expect(await s.sweep(NOW + 6 * H, {})).toEqual([]);
    await setMode(s.kv, NOW, A, "dry");
    expect((await s.sweep(NOW + 6 * H)).join()).toContain("dry mode");
    expect(s.v.cancels).toEqual([]);
    expect(await s.kept()).toHaveLength(1);
  });
  test("an order nobody recorded is never touched, and an interrupted send can be expired at once", async () => {
    const s = await sent();
    s.v.seed(PA, "SOL", 100, 95, 1);
    await expireNow(s.kv, { coin: "BTC", side: "long", since: NOW }, NOW + 1);
    await s.sweep(NOW + 1);
    expect(s.v.orders.get(PA)!.filter((x) => x.status === "open").map((x) => x.base)).toEqual(["SOL", "SOL"]);
  });
});

describe("the last good snapshot", () => {
  const at = Date.UTC(2026, 11, 16, 12, 0);
  const last = (platform: string, t: number) => ({ at: t, account: { platform } as never });
  test("stands for 30 minutes inside one trading day", () => {
    expect(tooStale(last("propr", at), at + STALE_MAX_MS)).toBeNull();
    expect(tooStale(last("propr", at), at + STALE_MAX_MS + 1)).toContain("over the 30m limit");
    const midnight = Date.UTC(2026, 11, 17);
    expect(tooStale(last("propr", midnight - 60_000), midnight + 60_000)).toContain("daily reset");
    // Breakout's day turns at 00:30 UTC.
    expect(tooStale(last("breakout", midnight - 60_000), midnight + 60_000)).toBeNull();
    expect(tooStale(last("breakout", midnight + 29 * 60_000), midnight + 31 * 60_000)).toContain("daily reset");
  });
  test("an older one sends nothing", async () => {
    const s = await setup();
    await runIntent(BTC(), s.deps);
    s.v.down.add(PA);
    const n = s.v.calls.length;
    const [r] = await runIntent(BTC(), { ...s.deps, now: () => NOW + 5 * 24 * H });
    expect(r!.unreadable).toContain("nothing sent");
    expect(s.v.calls).toHaveLength(n);
  });
});

describe("a server that is up and getting nothing done", () => {
  test("a loop whose every tick fails is named, without asking the host for a restart; one good tick clears it", async () => {
    let bad = true;
    const sup = new Supervisor([{ name: "guard", staleMs: 5_000, run: async (ctx) => { do bad ? ctx.fail(new Error("401")) : ctx.ok(); while (await ctx.sleep(2)); } }], { beatMs: 2, log: () => {} });
    sup.start();
    await Bun.sleep(40);
    const h = sup.health();
    expect([h.ok, h.failing]).toEqual([true, ["guard"]]);
    expect(staleLine(h.loops)).toMatch(/^guard failing \(\d+ in a row\)$/);
    bad = false;
    await Bun.sleep(20);
    expect(sup.health().failing).toEqual([]);
    expect(staleLine(sup.health().loops)).toBeNull();
    await sup.stop();
  });
});

describe("wrong passwords", () => {
  const from = (ip: string) => new Request("https://x.example", { headers: { "x-forwarded-for": `9.9.9.9, ${ip}` } });
  test("ten from one caller stop the comparison for 15 minutes, for that caller only", () => {
    let now = NOW, compared = 0;
    const l = new LoginLimit(() => now);
    const wrong = () => (compared++, false);
    for (let i = 0; i < 15; i++) l.check(from("1.1.1.1"), wrong);
    expect(compared).toBe(10);
    expect(l.check(from("1.1.1.1"), () => true)).toBe(false);
    expect(l.check(from("2.2.2.2"), () => true)).toBe(true);
    now += 16 * 60_000;
    expect(l.check(from("1.1.1.1"), () => true)).toBe(true);
  });
  test("changing the address does not get past the total", () => {
    const l = new LoginLimit(() => NOW);
    for (let i = 0; i < 200; i++) l.check(from(`3.3.3.${i}`), () => false);
    expect(l.blocked(from("4.4.4.4"))).toBe(true);
  });
});
