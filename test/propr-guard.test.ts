import { describe, expect, test } from "bun:test";
import { ProprError } from "../src/exec/propr.ts";
import { keptDayStart } from "../src/exec/day-start.ts";
import { LIMITS_DEFAULT } from "../src/journal/limits.ts";
import { Journal, MemoryKv, type Kv } from "../src/journal/store.ts";
import type { LivePosition } from "../src/journal/propr-sync.ts";
import { closeRequest, emptyGuard, guardConfig, guardMemo, guardOn, guardTick, judge, lossesFrom, remember, weekStartMs, type AcctState, type AcctView, GUARD_KEY } from "../src/guard/propr-guard.ts";

const NOW = Date.parse("2026-12-30T12:00:00Z"); // a Wednesday
const L = { ...LIMITS_DEFAULT };
const cfg = guardConfig({});
const acct = (): AcctState => ({ seen: {}, entries: { day: "", keys: [] }, probation: null, belowHalf: false });
const pos = (o: Partial<LivePosition> = {}): LivePosition => ({ key: "p1", coin: "BTC", side: "long", qty: 0.1, entry: 50_000, mark: 50_000, stop: 49_700, target: 52_000, opened: new Date(NOW - 10 * 60_000).toISOString(), ...o });
const view = (o: Partial<AcctView> = {}): AcctView => ({ accountId: "a1", start: 5_000, floorPct: 6, balance: 5_000, equity: 5_000, dayStart: 5_000, weekStart: 5_000, positions: [], entryOrders: [], losses: [], ...o });
const run = (v: AcctView, s = acct(), now = NOW, c = cfg) => {
  remember(v, s, c, now);
  return judge(v, s, L, c, now);
};
const reasons = (r: ReturnType<typeof run>) => r.actions.map((a) => a.reason);

describe("config", () => {
  test("dry by default, timeframes, off switches", () => {
    expect(cfg).toEqual({ mode: "dry", everyMin: 1, graceMin: 2, maxEntries: 3, roomLosses: 8, probationMin: 2880, upkeep: false, protect: { at: 100, minR: 1, gapR: 0.25, tf: "4h" }, mapMaxAgeMin: 120 });
    expect(guardConfig({ PROPR_GUARD_UPKEEP: "on" }).upkeep).toBe(true);
    expect(guardConfig({ PROPR_GUARD: "live", PROPR_GUARD_EVERY: "5m", PROPR_GUARD_ROOM: "off", PROPR_GUARD_PROBATION: "off" })).toMatchObject({ mode: "live", everyMin: 5, roomLosses: null, probationMin: null });
    expect(guardConfig({ PROPR_GUARD_PROTECT: "off" }).protect).toBeNull();
    expect(guardConfig({ PROPR_GUARD_PROTECT_AT: "80", PROPR_GUARD_PROTECT_R: "2", PROPR_GUARD_PROTECT_GAP: "x", PROPR_GUARD_PROTECT_TF: "1d" }).protect).toEqual({ at: 80, minR: 2, gapR: 0.25, tf: "1d" });
    expect(guardOn({ PROPR_API_KEY: "k" }, new Set(["desk"]))).toBe(true);
    expect(guardOn({ PROPR_API_KEY: "k", PROPR_GUARD: "off" }, new Set(["desk"]))).toBe(false);
    expect(guardOn({}, new Set(["desk"]))).toBe(false);
    expect(guardOn({ PROPR_API_KEY: "k" }, new Set(["watch"]))).toBe(false);
  });
});

describe("judge", () => {
  test("a clean trade inside every limit is left alone", () => {
    // $30 at risk: under 0.75% of 5K ($37.5) and under room/8 ($37.5).
    expect(run(view({ positions: [pos()] })).actions).toEqual([]);
  });

  test("no stop: grace first, then closed", () => {
    const s = acct();
    const fresh = pos({ stop: null, opened: new Date(NOW).toISOString() });
    expect(run(view({ positions: [fresh] }), s).actions).toEqual([]);
    expect(reasons(run(view({ positions: [fresh] }), s, NOW + 3 * 60_000))).toEqual(["no stop after 2m"]);
  });

  test("a stop moved further away is a break; a tighter one ratchets", () => {
    const s = acct();
    run(view({ positions: [pos({ stop: 49_700 })] }), s);
    expect(run(view({ positions: [pos({ stop: 49_800 })] }), s).actions).toEqual([]);
    expect(reasons(run(view({ positions: [pos({ stop: 49_750 })] }), s))[0]).toContain("stop moved further away");
  });

  test("risk over the cap, and the cap shrinks with room to the floor", () => {
    expect(reasons(run(view({ positions: [pos({ qty: 0.3 })] })))[0]).toContain("cap $38");
    // 5K Classic down to 4,800: room $100, /8 = $12.5, so a $30 trade is too big.
    expect(reasons(run(view({ balance: 4_800, equity: 4_800, dayStart: 4_800, weekStart: 4_800, positions: [pos()] })))[0]).toContain("cap $13");
  });

  test("day stop flattens and cancels resting entries", () => {
    const r = run(view({ equity: 4_920, positions: [pos()], entryOrders: [{ orderId: "o1", coin: "ETH" }] }));
    expect(r.locks[0]!.reason).toContain("day stop");
    expect(r.actions.map((a) => a.kind).sort()).toEqual(["cancel", "close"]);
  });

  test("cooldown: a trade opened after a loss is closed, one opened before stays", () => {
    const loss = { coin: "ETH", at: NOW - 20 * 60_000, pnl: -30 };
    const before = pos({ key: "old", opened: new Date(NOW - 60 * 60_000).toISOString() });
    const after = pos({ key: "new", coin: "SOL", opened: new Date(NOW - 5 * 60_000).toISOString(), qty: 1, entry: 100, stop: 97 });
    const r = run(view({ positions: [before, after], losses: [loss] }));
    expect(r.actions.map((a) => (a.kind === "close" ? a.pos.key : ""))).toEqual(["new"]);
    expect(reasons(r)[0]).toContain("cooldown");
  });

  test("two losses today lock new entries until the reset", () => {
    const losses = [{ coin: "BTC", at: NOW - 5 * 3_600_000, pnl: -30 }, { coin: "ETH", at: NOW - 3 * 3_600_000, pnl: -30 }];
    const r = run(view({ positions: [pos({ coin: "SOL", qty: 1, entry: 100, stop: 97 })], losses }));
    expect(r.locks.some((l) => l.reason.startsWith("2 losing trades"))).toBe(true);
    expect(reasons(r)[0]).toContain("opened during a lock");
  });

  test("the fourth entry of the day is closed", () => {
    const s = acct();
    const ps = [1, 2, 3, 4].map((i) => pos({ key: `k${i}`, coin: "BTC", qty: 0.02, opened: new Date(NOW - (10 - i) * 60_000).toISOString() }));
    const r = run(view({ positions: ps }), s);
    expect(r.actions.map((a) => (a.kind === "close" ? a.pos.key : ""))).toEqual(["k4"]);
  });

  test("probation halfway to the floor, re-armed only after climbing back", () => {
    const s = acct();
    run(view({ balance: 4_840, equity: 4_840, dayStart: 4_840, weekStart: 4_900 }), s);
    expect(s.probation?.until).toBe(new Date(NOW + 2 * 86_400_000).toISOString());
    const r = run(view({ balance: 4_840, equity: 4_840, dayStart: 4_840, weekStart: 4_900, positions: [pos({ qty: 0.001, opened: new Date(NOW + 60_000).toISOString() })] }), s, NOW + 2 * 60_000);
    expect(reasons(r)[0]).toContain("probation");
  });

  test("open risk over the account cap closes the newest", () => {
    const L2 = { ...L, openRisk: 0.5 };
    const s = acct();
    const v = view({ positions: [pos({ key: "a", qty: 0.06 }), pos({ key: "b", coin: "ETH", qty: 0.06, opened: new Date(NOW - 60_000).toISOString() })] });
    remember(v, s, cfg, NOW);
    const r = judge(v, s, L2, cfg, NOW);
    expect(r.actions.map((a) => (a.kind === "close" ? a.pos.key : ""))).toEqual(["b"]);
  });
});

describe("a stop past the entry", () => {
  test("locks profit in: no risk is counted, for a long or a short", () => {
    const long = pos({ qty: 1, mark: 53_000, stop: 52_000, target: null });
    const short = pos({ key: "p2", coin: "ETH", side: "short", qty: 10, entry: 3_000, mark: 2_700, stop: 2_800, target: null });
    expect(run(view({ positions: [long, short] })).actions).toEqual([]);
  });
});

describe("helpers", () => {
  test("losses from fills: per position, net of fees, losers only", () => {
    const fills = [
      { positionId: "x", base: "BTC", realizedPnl: "-20", fee: "1", executedAt: new Date(NOW - 3_600_000).toISOString() },
      { positionId: "x", base: "BTC", realizedPnl: "-5", fee: "1", executedAt: new Date(NOW - 3_500_000).toISOString() },
      { positionId: "y", base: "ETH", realizedPnl: "40", fee: "1", executedAt: new Date(NOW - 3_000_000).toISOString() },
    ];
    expect(lossesFrom(fills, NOW)).toEqual([{ coin: "BTC", at: NOW - 3_500_000, pnl: -27, key: "x" }]);
  });
  test("week starts Monday 00:00 UTC", () => {
    expect(new Date(weekStartMs(NOW)).toISOString()).toBe("2026-12-28T00:00:00.000Z");
  });
  test("close request is reduce-only market on the opposite side", () => {
    expect(closeRequest("a1", pos(), NOW)).toMatchObject({ type: "market", side: "sell", positionSide: "long", reduceOnly: true, closePosition: true, quantity: "0.1" });
  });
});

describe("guardTick", () => {
  const client = (calls: string[]) => ({
    activeAttempts: async () => [{ accountId: "a1", status: "active", initialBalance: 5000, challenge: { name: "Classic 1-Step" } }],
    account: async () => ({ balance: 5000, marginBalance: 4990 }),
    positions: async () => [{ positionId: "p1", base: "BTC", positionSide: "long", quantity: "0.3", entryPrice: "50000", markPrice: "49900", createdAt: new Date(NOW - 600_000).toISOString() }],
    orders: async () => [{ orderId: "s1", base: "BTC", positionSide: "long", positionId: "p1", type: "stop_market", triggerPrice: "49700", quantity: "0.3", reduceOnly: true, status: "open" }],
    trades: async () => [],
    cancelOrder: async (_a: string, id: string) => (calls.push(`cancel ${id}`), true),
    createOrders: async (_a: string, b: { orders: Array<{ side: string }> }) => (calls.push(`close ${b.orders[0]!.side}`), []),
  });

  test("dry records once and sends nothing", async () => {
    const kv = new MemoryKv();
    const calls: string[] = [];
    const c = client(calls) as never;
    expect(await guardTick({ kv, client: c, cfg, now: NOW })).toBe("dry: 1 account(s), 1 action(s)");
    expect(await guardTick({ kv, client: c, cfg, now: NOW + 60_000 })).toBe("dry: 1 account(s), 0 action(s)");
    expect(calls).toEqual([]);
    const st = (await kv.get(GUARD_KEY)) as ReturnType<typeof emptyGuard>;
    expect(st.events.map((e) => [e.kind, e.result])).toEqual([["close", "would act (dry)"]]);
  });

  test("profit banked and given back is no loss on the day; the start is kept for the day and for the other readers", async () => {
    const kv = new MemoryKv();
    const acct = { balance: 5000, marginBalance: 5000 };
    let trades: Array<Record<string, string>> = [];
    const c = { ...client([]), positions: async () => [], orders: async () => [], account: async () => acct, trades: async () => trades } as never;
    const won = { positionId: "w", base: "ETH", realizedPnl: "150", fee: "0", executedAt: new Date(NOW + 60_000).toISOString() };
    const memo = guardMemo();
    const locked = async (now: number, m = memo) => (await guardTick({ kv, client: c, cfg, now, memo: m }), ((await kv.get(GUARD_KEY)) as ReturnType<typeof emptyGuard>).events.some((e) => e.reason.startsWith("day stop")));
    await locked(NOW);
    expect(await keptDayStart(kv, "a1", NOW)).toBe(5000);
    // 5,150 after the win, equity back at 5,000: level on the day (75 is his day stop here).
    Object.assign(acct, { balance: 5150, marginBalance: 5000 });
    trades = [won];
    expect(await locked(NOW + 120_000)).toBe(false);
    // A real loss from the start still stops the day, for a guard that starts fresh too.
    Object.assign(acct, { marginBalance: 4900 });
    expect(await locked(NOW + 180_000, guardMemo())).toBe(true);
    expect(await keptDayStart(kv, "a1", NOW + 12 * 3_600_000)).toBeNull();
  });

  test("an account Propr refuses to open is said once and does not fail the loop; with a trade last seen open it fails for a day", async () => {
    const no = async () => { throw new ProprError(403, 10010, "403 10010 forbidden"); };
    const shut = { ...client([]), account: no, positions: no, orders: no, trades: no } as never;
    const logs: string[] = [];
    const log = (m: string) => void logs.push(m);
    const ended = new MemoryKv();
    for (const t of [0, 60_000]) expect(await guardTick({ kv: ended, client: shut, cfg, now: NOW + t, log })).toContain("refused by Propr");
    expect(logs.length).toBe(1);

    const kv = new MemoryKv();
    await guardTick({ kv, client: client([]) as never, cfg, now: NOW });
    await expect(guardTick({ kv, client: shut, cfg, now: NOW + 60_000, log })).rejects.toThrow("no account could be read");
    expect(logs[1]).toContain("1 trade(s) open when last read");
    expect(await guardTick({ kv, client: shut, cfg, now: NOW + 60_000 + 24 * 3_600_000 })).toContain("refused by Propr");
    await guardTick({ kv, client: client([]) as never, cfg, now: NOW + 25 * 3_600_000 });
    expect(((await kv.get(GUARD_KEY)) as ReturnType<typeof emptyGuard>).accounts.a1!.shut).toBeUndefined();
    // Any other refusal still fails.
    const other = async () => { throw new ProprError(401, null, "401"); };
    await expect(guardTick({ kv: new MemoryKv(), client: { ...client([]), account: other } as never, cfg, now: NOW })).rejects.toThrow("no account could be read");
  });
  test("live closes the oversized trade", async () => {
    const kv = new MemoryKv();
    const calls: string[] = [];
    await guardTick({ kv, client: client(calls) as never, cfg: { ...cfg, mode: "live" }, now: NOW });
    expect(calls).toEqual(["close sell"]);
  });
  test("a close first withdraws what rests on its coin and side, keeps every stop until it has filled, and closes what is held by then", async () => {
    const row = (o: Record<string, unknown>) => ({ base: "BTC", positionSide: "long", type: "limit", reduceOnly: false, status: "open", quantity: "0.1", ...o });
    const rig = (o: { stuck?: boolean } = {}) => {
      const calls: string[] = [];
      let qty = "0.3";
      const orders = [
        { orderId: "s1", base: "BTC", positionSide: "long", positionId: "p1", type: "stop_market", triggerPrice: "49700", quantity: "0.3", reduceOnly: true, status: "open" },
        row({ orderId: "e2", orderGroupId: "g2", price: "49800" }), row({ orderId: "s2", orderGroupId: "g2", type: "stop_market", triggerPrice: "49700", reduceOnly: true }),
        row({ orderId: "e3", orderGroupId: "g3", price: "49850" }), row({ orderId: "s3", orderGroupId: "g3", type: "stop_market", triggerPrice: "49700", reduceOnly: true }),
        row({ orderId: "eth", base: "ETH", orderGroupId: "g4" }),
      ] as Array<Record<string, unknown>>;
      const c = {
        ...client(calls),
        positions: async () => [{ positionId: "p1", base: "BTC", positionSide: "long", quantity: qty, entryPrice: "50000", markPrice: "49900", createdAt: new Date(NOW - 600_000).toISOString() }],
        orders: async () => orders.map((x) => ({ ...x })),
        cancelOrder: async (_a: string, id: string) => {
          calls.push(`cancel ${id}`);
          if (o.stuck && id.startsWith("e")) throw new Error("Propr is down");
          const r = orders.find((x) => x.orderId === id)!;
          r.status = "cancelled";
          // e3 filled in part before its cancel landed.
          if (id === "e3") (r.cumulativeQuantity = "0.05"), (qty = "0.35");
          return true;
        },
        createOrders: async (_a: string, b: { orders: Array<Record<string, unknown>> }) => (calls.push(`close ${b.orders[0]!.quantity}`), b.orders.map((x) => ({ ...x, orderId: "c1", status: "filled" }))),
      };
      return { calls, c: c as never };
    };
    const a = rig();
    await guardTick({ kv: new MemoryKv(), client: a.c, cfg: { ...cfg, mode: "live" }, now: NOW });
    expect(a.calls).toEqual(["cancel e2", "cancel e3", "close 0.35", "cancel s2"]);
    // An entry that can't be withdrawn does not hold up the close, and is named.
    const b = rig({ stuck: true }), kv = new MemoryKv();
    await guardTick({ kv, client: b.c, cfg: { ...cfg, mode: "live" }, now: NOW });
    expect(b.calls).toEqual(["cancel e2", "cancel e3", "close 0.3"]);
    expect(((await kv.get(GUARD_KEY)) as ReturnType<typeof emptyGuard>).events.find((e) => e.kind === "close")!.result).toContain("entry e2 could NOT be withdrawn");
    const dry = rig();
    await guardTick({ kv: new MemoryKv(), client: dry.c, cfg, now: NOW });
    expect(dry.calls).toEqual([]);
  });
});

describe("guardTick with a memo (the store spared)", () => {
  const client = (calls: string[]) => ({
    activeAttempts: async () => [{ accountId: "a1", status: "active", initialBalance: 5000, challenge: { name: "Classic 1-Step" } }],
    account: async () => ({ balance: 5000, marginBalance: 4990 }),
    positions: async () => [{ positionId: "p1", base: "BTC", positionSide: "long", quantity: "0.3", entryPrice: "50000", markPrice: "49900", createdAt: new Date(NOW - 600_000).toISOString() }],
    orders: async () => [{ orderId: "s1", base: "BTC", positionSide: "long", positionId: "p1", type: "stop_market", triggerPrice: "49700", quantity: "0.3", reduceOnly: true, status: "open" }],
    trades: async () => [],
    cancelOrder: async (_a: string, id: string) => (calls.push(`cancel ${id}`), true),
    createOrders: async (_a: string, b: { orders: Array<{ side: string }> }) => (calls.push(`close ${b.orders[0]!.side}`), b.orders.map((o) => ({ ...o, orderId: "c1", status: "filled" }))),
  });
  /** Every store command the guard sends, as "get key" / "set key". */
  const counted = (kv: MemoryKv, log: string[]) =>
    new Proxy(kv, { get: (t, p, r) => (p === "get" || p === "set" ? (k: string, v?: unknown) => (log.push(`${String(p)} ${k}`), p === "get" ? t.get(k) : t.set(k, v)) : typeof (t as never)[p] === "function" ? ((t as never)[p] as Function).bind(t) : Reflect.get(t, p, r)) }) as Kv;
  // The $90 risk on BTC fits a 2% cap ($100) and breaks a 1% one ($50). No room rule, so only the gate decides.
  const loose = { ...cfg, roomLosses: null };
  const setRisk = (kv: MemoryKv, riskPropr: number) => new Journal(kv).update((d) => void (d.gate.limits = { ...d.gate.limits, riskPropr }));

  test("a tick with nothing new reads two small keys and writes nothing", async () => {
    const kv = new MemoryKv();
    await setRisk(kv, 2);
    const log: string[] = [];
    const memo = guardMemo();
    const c = client([]) as never;
    expect(await guardTick({ kv: counted(kv, log), client: c, cfg: loose, now: NOW, memo })).toBe("dry: 1 account(s), 0 action(s)");
    // First tick: loads its state and the journal, and saves (a new position was seen).
    expect(log).toEqual(["get guard:propr", "get journal:ver", "get journal", "get propr:day-start:a1", "set propr:day-start:a1", "set guard:propr"]);
    log.length = 0;
    for (let i = 1; i <= 5; i++) await guardTick({ kv: counted(kv, log), client: c, cfg: loose, now: NOW + i * 60_000, memo });
    expect(log).toEqual(Array(5).fill("get journal:ver"));
  });

  test("a tightened limit reaches the guard on the next tick after journal:ver moves", async () => {
    const kv = new MemoryKv();
    await setRisk(kv, 2);
    const log: string[] = [];
    const memo = guardMemo();
    const calls: string[] = [];
    const c = client(calls) as never;
    const live = { ...loose, mode: "live" as const };
    expect(await guardTick({ kv: counted(kv, log), client: c, cfg: live, now: NOW, memo })).toBe("live: 1 account(s), 0 action(s)");
    await setRisk(kv, 1);
    log.length = 0;
    expect(await guardTick({ kv: counted(kv, log), client: c, cfg: live, now: NOW + 60_000, memo })).toBe("live: 1 account(s), 1 action(s)");
    expect(calls).toEqual(["close sell"]);
    // The journal fetched again, the maps for the record of the close, and the new event written at once.
    expect(log.filter((x) => !x.includes("lock"))).toEqual(["get journal:ver", "get journal", "get watch:forced", "get stops:latest", "set guard:propr"]);
    const st = (await kv.get(GUARD_KEY)) as ReturnType<typeof emptyGuard>;
    expect(st.events.map((e) => [e.kind, e.result])).toEqual([["close", "closed"]]);
  });

  test("a new event or lock is written on the tick it happens; lastRun alone waits for the hourly save", async () => {
    const kv = new MemoryKv();
    await setRisk(kv, 2);
    const log: string[] = [];
    const memo = guardMemo();
    const c = client([]) as never;
    await guardTick({ kv: counted(kv, log), client: c, cfg: loose, now: NOW, memo });
    log.length = 0;
    // A loss five minutes ago: the cooldown lock is new, so it goes out on this tick.
    const lost = { ...client([]), trades: async () => [{ positionId: "old", base: "ETH", realizedPnl: "-30", fee: "1", executedAt: new Date(NOW + 55_000).toISOString() }] } as never;
    await guardTick({ kv: counted(kv, log), client: lost, cfg: { ...loose, mode: "dry" }, now: NOW + 60_000, memo });
    expect(log).toContain("set guard:propr");
    const st = (await kv.get(GUARD_KEY)) as ReturnType<typeof emptyGuard>;
    expect(st.events.some((e) => e.kind === "lock")).toBe(true);
    log.length = 0;
    await guardTick({ kv: counted(kv, log), client: lost, cfg: { ...loose, mode: "dry" }, now: NOW + 120_000, memo });
    expect(log).not.toContain("set guard:propr");
    await guardTick({ kv: counted(kv, log), client: lost, cfg: { ...loose, mode: "dry" }, now: NOW + 60_000 + 3_600_000, memo });
    expect(log).toContain("set guard:propr");
  });

  test("a failed save is tried again on the next tick", async () => {
    const kv = new MemoryKv();
    await setRisk(kv, 2);
    const memo = guardMemo();
    const c = client([]) as never;
    const set = kv.set.bind(kv);
    let down = true;
    kv.set = async (k, v) => (down && k === GUARD_KEY ? Promise.reject(new Error("Storage error: 503")) : set(k, v));
    await expect(guardTick({ kv, client: c, cfg: loose, now: NOW, memo })).rejects.toThrow("503");
    expect(await kv.get(GUARD_KEY)).toBeNull();
    down = false;
    await guardTick({ kv, client: c, cfg: loose, now: NOW + 60_000, memo });
    expect(((await kv.get(GUARD_KEY)) as ReturnType<typeof emptyGuard>).accounts.a1).toBeDefined();
  });
});
