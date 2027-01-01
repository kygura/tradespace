// Orders that outlive what they were for: a position closed over resting rungs, a stop moved over a rung's own stop, a
// limit past its plan's expiry, a decision taken on an old account read. No network.
import { coverOf } from "../src/exec/match.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal } from "../src/journal/store.ts";
import { KeyStore } from "../src/core/auth.ts";
import { makeUpkeep } from "../src/server/upkeep.ts";
import type { History } from "../src/history/turso.ts";
import { describe, expect, test } from "bun:test";
import { runIntent } from "../src/engine/run.ts";
import { askWithdraw, expireNow, RESTING_KEY, sweepExpired, UNSURE_WATCH_MS, WITHDRAW_KEY, type RestingEntry } from "../src/engine/expiry.ts";
import { STALE_MAX_MS, tooStale } from "../src/engine/fresh.ts";
import { setMode } from "../src/engine/modes.ts";
import { A, acct, BTC, LIVE, NOW, PA, setup } from "../src/engine/venue.fixture.ts";
import { ProprClient, ProprError } from "../src/exec/propr.ts";
import { guardConfig, guardTick, stopsOf, tightenTo } from "../src/guard/propr-guard.ts";
import { toLivePositions } from "../src/journal/propr-sync.ts";
import { LoginLimit } from "../src/journal/login-limit.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { nextRun, parseTimes } from "../src/schedule.ts";
import { LOCK_STALE_MS } from "../src/scan-job.ts";
import { cronJob, loopAlerts } from "../src/server/main.ts";
import { slotLoop, staleLine, Supervisor, type LoopCtx, type SlotMark } from "../src/server/supervisor.ts";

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
  test("TRADING_ENABLED off sends nothing, says so once and keeps the record; a dry account's entry is still withdrawn", async () => {
    const s = await sent();
    expect((await s.sweep(NOW + 6 * H, {})).join()).toContain("TRADING_ENABLED");
    expect(await s.sweep(NOW + 6 * H, {})).toEqual([]);
    expect(s.v.cancels).toEqual([]);
    expect(await s.kept()).toHaveLength(1);
    await setMode(s.kv, NOW, A, "dry");
    expect((await s.sweep(NOW + 6 * H)).join()).toContain("expired unfilled");
    expect(s.open()).toBe(0);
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

describe("an account put in dry mode", () => {
  const pass = (s: Awaited<ReturnType<typeof setup>>, env: Record<string, string> = LIVE) => sweepExpired({ kv: s.kv, env, client: s.v.port as unknown as ProprClient, now: NOW + 1, accounts: [acct(A, PA)] });
  const asked = async (s: Awaited<ReturnType<typeof setup>>) => (await s.kv.getVersioned(WITHDRAW_KEY)).value;
  const placed = async () => {
    const s = await setup();
    await runIntent(BTC(), s.deps); // no expiry, so nothing else would withdraw it
    s.v.seed(PA, "SOL", 100, 95, 1); // not this system's
    await setMode(s.kv, NOW, A, "dry");
    await askWithdraw(s.kv, A, NOW);
    return s;
  };
  test("the entries this system left resting are withdrawn with their brackets, the owner's stay", async () => {
    const s = await placed();
    expect((await pass(s)).join()).toContain("withdrawn");
    expect(s.v.orders.get(PA)!.filter((x) => x.status === "open").map((x) => x.base)).toEqual(["SOL", "SOL"]);
    expect(await asked(s)).toEqual({});
  });
  test("with trading off it waits; switched back on first, the entries stay", async () => {
    const s = await placed();
    expect((await pass(s, {})).join()).toContain("TRADING_ENABLED");
    expect(await pass(s, {})).toEqual([]);
    await setMode(s.kv, NOW, A, "auto");
    expect(await pass(s)).toEqual([]);
    expect([s.v.cancels, await asked(s)]).toEqual([[], {}]);
  });
  test("a failed cancel is tried again", async () => {
    const s = await placed();
    const cancel = s.v.port.cancelOrder;
    s.v.port.cancelOrder = async () => { throw new Error("503"); };
    expect((await pass(s)).join()).toContain("not withdrawn yet");
    s.v.port.cancelOrder = cancel;
    expect((await pass(s)).join()).toContain("withdrawn");
  });
});

describe("a send with no clear answer", () => {
  /** The send errors; `late` puts its orders on the account when called. */
  const lost = async (error: Error = new Error("timeout"), o: Row = {}) => {
    const s = await setup();
    const create = s.v.port.createOrders;
    let late = async () => {};
    s.v.port.createOrders = (async (id: string, body: never) => {
      late = async () => void (await create(id, body));
      throw error;
    }) as never;
    const [r] = await runIntent(BTC(o as never), s.deps);
    const sweep = (now: number) => sweepExpired({ kv: s.kv, env: LIVE, client: s.v.port as unknown as ProprClient, now });
    const kept = async () => ((await s.kv.getVersioned(RESTING_KEY)).value ?? []) as RestingEntry[];
    return { ...s, r: r!.result!, late: () => late(), sweep, kept };
  };
  test("is not reported as unsent, and is withdrawn when it shows up", async () => {
    for (const o of [{}, { restUntil: NOW + 5 * H }]) {
      const s = await lost(undefined, o);
      expect([s.r.status, s.r.unsure]).toEqual(["failed", true]);
      expect(s.r.reasons.join()).toContain("not confirmed");
      expect(await s.sweep(NOW + 1)).toEqual([]);
      await s.late();
      expect((await s.sweep(NOW + 2)).join()).toContain("withdrawn");
      expect(s.v.orders.get(PA)!.filter((x) => x.status === "open")).toEqual([]);
      expect(await s.kept()).toEqual([]);
    }
  });
  test("one that filled keeps its stop and the owner is told", async () => {
    const s = await lost();
    await s.late();
    for (const e of s.v.entries(PA)) e.status = "filled";
    expect((await s.sweep(NOW + 1)).join()).toContain("FILLED");
    expect(s.v.cancels).toEqual([]);
    expect(JSON.stringify(await s.kv.getVersioned("signals:queue"))).toContain("engine_unsure_filled");
  });
  test("is forgotten once its watch is over; a refusal is a plain refusal", async () => {
    const s = await lost();
    expect((await s.sweep(Date.now() + UNSURE_WATCH_MS + H)).join()).toContain("nothing of it is at Propr");
    expect(await s.kept()).toEqual([]);
    const no = await lost(new ProprError(422, 1, "bad order"));
    expect([no.r.status, no.r.unsure, await no.kept()]).toEqual(["failed", undefined, []]);
  });
});

describe("a loop the owner should hear of", () => {
  const wait = async (f: () => boolean) => { for (let i = 0; i < 400 && !f(); i++) await Bun.sleep(5); expect(f()).toBe(true); };
  const o = { backoffMinMs: 1, backoffMaxMs: 2, beatMs: 5, watchEveryMs: 5, log: () => {} };
  test("is told once while it fails, and once when it works again; an alert that did not go is sent again", async () => {
    const got: Array<[string, boolean]> = [];
    let bad = true, refuse = true;
    const sup = new Supervisor([{ name: "x", staleMs: 10_000, run: async (c) => { for (;;) { bad ? c.fail(new Error("down")) : c.ok(); if (!(await c.sleep(2))) return; } } }], { ...o, onAlert: (a) => { if (refuse) { refuse = false; throw new Error("no"); } got.push([a.text, a.down]); } });
    sup.start();
    await wait(() => got.length === 1);
    await Bun.sleep(40);
    expect(got).toHaveLength(1);
    expect(got[0]![0]).toContain("down");
    bad = false;
    await wait(() => got.length === 2);
    expect(got[1]![1]).toBe(false);
    await sup.stop();
  });
  test("one that crashes at every start, and one that hangs", async () => {
    const got: string[] = [];
    const sup = new Supervisor([{ name: "crash", staleMs: 10_000, run: async () => { throw new Error("no config"); } }, { name: "hung", staleMs: 20, run: (c) => new Promise((r) => c.signal.addEventListener("abort", () => r())) }], { ...o, onAlert: (a) => void got.push(a.text) });
    sup.start();
    await wait(() => got.length === 2);
    expect(got.join()).toContain("crashed");
    expect(got.join()).toContain("has not answered");
    await sup.stop();
  });
  test("goes on the queue; the routine is woken directly when the watch is the one down or the queue fails", async () => {
    const kv = new MemoryKv();
    const posts: string[] = [];
    const f = (async (_u: string, i: RequestInit) => (posts.push(String(i.body)), new Response("{}"))) as unknown as typeof fetch;
    const send = loopAlerts({ kv, env: { CLAUDE_ROUTINE_TOKEN: "t" }, watchHere: true, fetch: f });
    await send({ loop: "scan", down: true, text: "scan down", at: NOW });
    expect([posts.length, JSON.stringify(await kv.getVersioned("signals:queue")).includes("scan down")]).toEqual([0, true]);
    await send({ loop: "watch", down: true, text: "watch down", at: NOW });
    expect(posts).toHaveLength(1);
    kv.getVersioned = async () => { throw new Error("store down"); };
    await send({ loop: "scan", down: true, text: "scan down", at: NOW });
    expect(posts).toHaveLength(2);
    await expect(loopAlerts({ kv, env: {}, watchHere: true })({ loop: "scan", down: true, text: "x", at: NOW })).rejects.toThrow("queue not written");
  });
});

describe("a loop stuck in standby", () => {
  test("is told once after two lease lengths, and once when it gets the lease; /healthz stays ok", async () => {
    const kv = new MemoryKv();
    const held = (until: number) => ({ owner: "other", host: "old-box", since: 0, until });
    await kv.setIfVersion("server:lease:scan", 0, held(Date.now() + 60_000));
    const got: Array<[string, boolean]> = [];
    const t0 = Date.now();
    let first = 0;
    const sup = new Supervisor([{ name: "scan", staleMs: 10_000, run: async (c) => { while (await c.sleep(5)); } }], { kv, leaseTtlMs: 60, standbyRetryMs: 10, beatMs: 5, watchEveryMs: 5, log: () => {}, onAlert: (a) => { first ||= Date.now(); got.push([a.text, a.down]); } });
    const until = async (f: () => boolean) => { for (let i = 0; i < 400 && !f(); i++) await Bun.sleep(5); };
    sup.start();
    await until(() => got.length > 0);
    await Bun.sleep(60);
    expect(got).toHaveLength(1);
    expect(got[0]![0]).toContain("in standby");
    expect(got[0]![0]).toContain("held by old-box");
    expect(first - t0).toBeGreaterThan(120);
    expect(sup.health().ok).toBe(true);
    await kv.setIfVersion("server:lease:scan", 1, held(0));
    await until(() => got.length > 1);
    expect(got[1]).toEqual(["The server's scan loop works again", false]);
    await sup.stop();
  });
});

describe("a scan lock left by a run that died", () => {
  const answers = (...list: Array<[number, Record<string, unknown>]>) => {
    let n = 0;
    return { call: async () => { const [status, body] = list[n++]!; return Response.json(body, { status }); }, calls: () => n };
  };
  const since = new Date(Date.now() - 60_000).toISOString();
  const ctx = (slept: number[], go = true) => ({ log() {}, sleep: async (ms: number) => (slept.push(ms), go) });
  test("is waited out, then the scan runs", async () => {
    const a = answers([409, { startedAt: since }], [200, { ideas: 2 }]);
    const slept: number[] = [];
    expect(await cronJob(a.call, "/api/cron/scan", ctx(slept))).toBe("done, 2 idea(s)");
    expect(slept).toHaveLength(1);
    expect(Math.abs(slept[0]! - (LOCK_STALE_MS - 60_000))).toBeLessThan(5_000);
  });
  test("still held by the same run: a failure; taken by another: that run does the work; stopped: no second call", async () => {
    await expect(cronJob(answers([409, { startedAt: since }], [409, { startedAt: since }]).call, "/api/cron/scan", ctx([]))).rejects.toThrow("still held");
    expect(await cronJob(answers([409, { startedAt: since }], [409, { startedAt: "2026-12-16T09:05:00.000Z" }]).call, "/api/cron/scan", ctx([]))).toContain("busy since 2026-12-16T09:05");
    const a = answers([409, { startedAt: since }], [200, {}]);
    await expect(cronJob(a.call, "/api/cron/scan", ctx([], false))).rejects.toThrow("stopped");
    expect(a.calls()).toBe(1);
  });
});

describe("a scheduled job that fails", () => {
  const D = Date.UTC(2026, 11, 16), nine = D + 9 * H + 5 * 60_000, RETRY = 10 * 60_000;
  /** The 09:05 slot is due and was missed; `stopAt`: the sleep in which the server stops. */
  const run = async (o: { fails: number; retryMs?: number; stopAt: number; times?: string }) => {
    let now = nine + 60_000, sleeps = 0, runs = 0, told = 0;
    let m: SlotMark | null = { slot: D + H };
    const ac = new AbortController();
    const at: number[] = [];
    const ctx = { signal: ac.signal, beat() {}, ok() {}, fail: () => void told++, log() {}, sleep: async (ms: number) => (++sleeps === o.stopAt ? (ac.abort(), false) : ((now += ms), true)) } as unknown as LoopCtx;
    await slotLoop({ times: parseTimes(o.times ?? "01:05,09:05"), nextRun, now: () => now, retryMs: o.retryMs, job: async () => { at.push(now); if (runs++ < o.fails) throw new Error("down"); return "done"; }, store: { get: async () => m, set: async (x) => void (m = x) } })(ctx);
    return { at, told, m };
  };
  test("is run once more after the wait, and the failure is still reported", async () => {
    expect(await run({ fails: 9, retryMs: RETRY, stopAt: 2 })).toEqual({ at: [nine + 60_000, nine + 60_000 + RETRY], told: 2, m: { slot: nine } });
  });
  test("without retryMs, or with the next slot sooner, it is not", async () => {
    expect((await run({ fails: 9, stopAt: 1 })).at).toHaveLength(1);
    expect((await run({ fails: 9, retryMs: RETRY, stopAt: 1, times: "09:05,09:10" })).at).toHaveLength(1);
  });
  test("a stop during the wait leaves the slot open for the next start", async () => {
    expect((await run({ fails: 9, retryMs: RETRY, stopAt: 1 })).m).toEqual({ slot: nine, tries: 1 });
  });
});

describe("a scheduled slot across a restart", () => {
  const D = Date.UTC(2026, 11, 16);
  const run = async (now: number, mark: SlotMark | null) => {
    let m = mark, runs = 0;
    const ac = new AbortController();
    const ctx = { signal: ac.signal, beat() {}, ok() {}, fail() {}, log() {}, sleep: async () => (ac.abort(), false) } as unknown as LoopCtx;
    await slotLoop({ times: parseTimes("01:05,09:05"), nextRun, now: () => now, job: async () => (runs++, "done"), store: { get: async () => m, set: async (x) => void (m = x) } })(ctx);
    return { runs, m };
  };
  const nine = D + 9 * H + 5 * 60_000, one = D + H + 5 * 60_000;
  test("a missed one is run once, a done one is not, and a first start has missed nothing", async () => {
    expect(await run(nine + H, { slot: one })).toEqual({ runs: 1, m: { slot: nine } });
    expect(await run(nine + H, { slot: nine })).toEqual({ runs: 0, m: { slot: nine } });
    expect(await run(nine + H, null)).toEqual({ runs: 0, m: { slot: nine } });
    expect((await run(D, { slot: nine - 3 * 24 * H })).runs).toBe(1); // yesterday's last
  });
  test("one a restart cut off is run again, but not for ever", async () => {
    expect((await run(nine + H, { slot: nine, tries: 1 })).runs).toBe(1);
    expect((await run(nine + H, { slot: nine, tries: 2 })).runs).toBe(0);
  });
});

describe("lists longer than the pages read", () => {
  /** An API that filters by status and pages; rows newest first unless told otherwise. */
  const api = (all: Row[]) => new ProprClient("k", undefined, (async (u: string) => {
    const q = new URL(u).searchParams;
    const rows = all.filter((r) => !q.get("status") || r.status === q.get("status"));
    return Response.json({ data: rows.slice(Number(q.get("offset")), Number(q.get("offset")) + Number(q.get("limit"))), total: rows.length });
  }) as unknown as typeof fetch);
  const old = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ orderId: `o${i}`, status: "filled", createdAt: new Date(NOW - i * 1000).toISOString() }));
  const stop = { orderId: "STOP", status: "open", type: "stop_market", createdAt: new Date(NOW - 90 * 24 * H).toISOString() };
  test("an old order still working is always there, once", async () => {
    const got = await api([...old(1500), stop]).orders("A");
    expect(got.filter((o) => o.orderId === "STOP")).toHaveLength(1);
    expect(got).toHaveLength(1001);
  });
  test("a list that cannot be read whole is an error, not a short answer", async () => {
    await expect(api([...old(1500), stop].reverse()).orders("A")).rejects.toThrow("oldest first");
    await expect(api(old(1500).map((o) => ({ ...o, status: "open" }))).orders("A")).rejects.toThrow("could not be read whole");
    await expect(api(old(1500).map((o) => ({ ...o, status: "open", positionId: o.orderId }))).positions("A")).rejects.toThrow("could not be read whole");
  });
});

describe("what a stop covers", () => {
  const pos = [{ positionId: "P", base: "ETH", positionSide: "long", quantity: "2", entryPrice: "3000", status: "open" }];
  const rung = (id: string, status: string, filled: number): Row[] => [
    { orderId: `${id}e`, type: "limit", side: "buy", base: "ETH", positionSide: "long", quantity: "2", cumulativeQuantity: String(filled), reduceOnly: false, status, orderGroupId: id },
    { orderId: `${id}s`, type: "stop_market", side: "sell", base: "ETH", positionSide: "long", quantity: "2", triggerPrice: "2900", reduceOnly: true, status: "open", orderGroupId: id },
  ];
  const read = (orders: Row[]) => toLivePositions(pos, orders)[0]!.stop;
  test("a rung still resting covers only what it has filled", () => {
    expect(read(rung("a", "filled", 2))).toBe(2900);
    expect(read(rung("a", "open", 0))).toBeNull();
    expect(read(rung("a", "partially_filled", 1))).toBeNull();
    expect(read(rung("a", "partially_filled", 2))).toBe(2900);
    expect([coverOf({ quantity: "0" }, []), coverOf({ quantity: "1", closePosition: true }, [])]).toEqual([Infinity, Infinity]);
  });
});

describe("an entry at the moment it is sent", () => {
  test("one whose lock was lost is not sent", async () => {
    const s = await setup();
    const renew = s.kv.renewIf.bind(s.kv);
    s.kv.renewIf = async () => false;
    const orders = s.v.port.orders;
    s.v.port.orders = async (id: string) => (await Bun.sleep(40), orders(id));
    const [r] = await runIntent(BTC(), { ...s.deps, entryLock: { renewEveryMs: 5 } });
    expect([s.v.calls.length, r!.result!.status === "placed"]).toEqual([0, false]);
    expect(r!.result!.reasons.join()).toContain("lock was lost");
    s.kv.renewIf = renew;
  });
  test("one that waited is judged on a new price, and is not sent without one", async () => {
    const real = Date.now;
    try {
      for (const [mid, sent] of [[100_200, 1], [90_000, 0], [null, 0]] as const) {
        let skew = 0, asked = 0;
        Date.now = () => real() + skew;
        const s = await setup();
        const nx = s.kv.setNx.bind(s.kv);
        s.kv.setNx = async (...a: Parameters<typeof nx>) => ((skew = 30_000), nx(...a));
        await runIntent(BTC(), { ...s.deps, mid: async () => (asked++, mid) });
        expect([asked > 0, s.v.calls.length]).toEqual([true, sent]);
      }
    } finally {
      Date.now = real;
    }
  });
  test("an account the desk-wide checks could not see is named", async () => {
    const s = await setup({ accounts: [[A, PA], ["other", "urn:other"]], down: ["urn:other"] });
    const r = await runIntent(BTC({ accounts: [A] }), s.deps);
    expect(r[0]!.result!.status).toBe("placed");
    expect(r[0]!.result!.reasons.join()).toContain("not checked against (unreadable): other");
  });
});

describe("signing in", () => {
  test("a browser that signed in before is not kept out by other callers' wrong passwords", async () => {
    const app = createApp({ env: { APP_PASSWORD: "right" }, journal: new Journal(new MemoryKv()), deskAccounts: () => ({ accounts: [], error: null }) });
    const login = (password: string, cookie = "", ip = "1.1.1.1") => app(new Request("https://x.example/api/login", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip, cookie }, body: JSON.stringify({ password }) }));
    const ok = await login("right");
    const device = ok.headers.getSetCookie().find((c) => c.startsWith("desk_device="))!.split(";")[0]!;
    expect(ok.headers.getSetCookie()).toHaveLength(2);
    // The device cookie alone opens nothing.
    expect(((await (await app(new Request("https://x.example/api/session", { headers: { cookie: device } }))).json()) as Row).authed).toBe(false);
    const l = new LoginLimit(() => NOW);
    const from = (ip: string) => new Request("https://x.example", { headers: { "x-forwarded-for": ip } });
    for (let i = 0; i < 200; i++) l.check(from(`3.3.3.${i}`), () => false);
    expect([l.blocked(from("4.4.4.4")), l.blocked(from("4.4.4.4"), "dev")]).toEqual([true, false]);
    for (let i = 0; i < 10; i++) l.check(from("4.4.4.4"), () => false, "dev");
    expect(l.blocked(from("5.5.5.5"), "dev")).toBe(true);
    const forged = `desk_device=${device.split("=")[1]!.split(".")[0]}.x`;
    await Promise.all(Array.from({ length: 10 }, () => login("wrong", forged)));
    expect([(await login("right", forged)).status, (await login("right", device)).status]).toEqual([429, 204]);
  });
});

describe("agent keys", () => {
  test("keys made while another is revoked all stand, and the revoke does", async () => {
    const kv = new MemoryKv();
    const store = new KeyStore(kv);
    const first = await store.create("one", ["journal:read"]);
    const get = kv.get.bind(kv);
    kv.get = async (k: string) => { const v = await get(k); await Bun.sleep(5); return v; };
    await Promise.all([store.create("two", ["journal:read"]), store.revoke(first.record.id), store.create("three", ["journal:read"])]);
    const all = await store.all();
    expect(all.map((k) => k.name).sort()).toEqual(["one", "three", "two"]);
    expect(all.find((k) => k.name === "one")!.revoked_at).not.toBeNull();
  });
});

describe("the off-server backup", () => {
  const D = 24 * H;
  test("one that is late is told once a week, one not set up once a month, and a good one says nothing", async () => {
    for (const [on, want] of [[true, 2], [false, 1]] as const) {
      const told: string[] = [];
      let now = NOW;
      const hist = { on, stats: { requests: 0, rows: 0, failures: 0 }, daily: async () => false, maybePrune: async () => {}, docs: async () => {}, run: async () => [] } as unknown as History;
      const up = makeUpkeep({ kv: new MemoryKv(), hist, log: () => {}, now: () => now, tell: async (t) => void told.push(t) });
      for (let h = 0; h < 10 * 24; h += 6) { await up(); now += 6 * H; }
      expect(told).toHaveLength(want);
      expect(told[0]).toContain("off-server backup");
    }
    const told: string[] = [];
    let now = NOW;
    const hist = { on: true, stats: { requests: 0, rows: 0, failures: 0 }, daily: async (_k: string, _n: number, fn: () => Promise<void>) => (await fn(), true), maybePrune: async () => {}, docs: async () => {} } as unknown as History;
    const up = makeUpkeep({ kv: new MemoryKv(), hist, log: () => {}, now: () => now, tell: async (t) => void told.push(t) });
    for (let d = 0; d < 5; d++) { await up(); now += D; }
    expect(told).toEqual([]);
  });
});
