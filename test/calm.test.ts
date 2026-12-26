// Calm desk (docs/calm-desk-spec.md): plan checks, plan endpoints, the trades form's enforcement and the cooldown.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createApp, type AppDeps } from "../src/journal/app.ts";
import { Journal, MemoryKv, normalize } from "../src/journal/store.ts";
import { computeRows, type Row, type Trade } from "../src/journal/engine.ts";
import { LIMITS_DEFAULT, cleanLimits, rulesText } from "../src/journal/limits.ts";
import { COOLDOWN_KEY, applyStops, cooldownView, emptyCooldown, nextReset, recordStopOuts } from "../src/journal/cooldown.ts";
import { limitPrice } from "../src/journal/plan.ts";

/** No network: the desk's account list is not what these tests read. */
const noAccounts = () => ({ accounts: [], error: null });

const NOW = Date.UTC(2026, 10, 16, 12, 0);
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

const regime = async (_env: Record<string, string | undefined>, now: number) => ({ at: now, m: null, error: "offline in tests" });
const make = (kv = new MemoryKv(), extra: Partial<AppDeps> = {}) => {
  const journal = new Journal(kv);
  return { kv, journal, app: createApp({ env: {}, journal, deskAccounts: noAccounts, readRegimeFn: regime, waitMs: 2000, ...extra }) };
};
const req = (path: string, method = "GET", body?: unknown) => new Request("https://j.example" + path, { method, body: body === undefined ? undefined : JSON.stringify(body) });

/** A clean ETH long on Propr ($10K): 1 ETH at 1850, stop 1810 = $40 = 0.4%, target 1940 (R:R 2.25). */
const PLAN = { account: "propr", pair: "ETH", side: "long", ladder: [{ price: 1850, size: 1 }], stop: 1810, target: 1940 };

function trade(over: Partial<Trade>): Trade {
  return {
    id: Math.random().toString(36).slice(2, 10),
    account: "propr",
    pair: "ETH",
    side: "long",
    order: null,
    entry: 1850,
    stop: 1810,
    target: 1940,
    risk_pct: 0.5,
    leverage: null,
    status: "open",
    exit: null,
    result_pct: null,
    opened: iso(NOW - 2 * HOUR),
    closed: null,
    source: "manual",
    propr_key: null,
    line: "",
    note: "",
    gate: null,
    ...over,
  };
}

const check = async (app: (r: Request) => Promise<Response>, body: unknown) => (await (await app(req("/api/plans/check", "POST", body))).json()).checks;

beforeEach(() => setSystemTime(new Date(NOW)));
afterEach(() => setSystemTime());

describe("limits", () => {
  test("planRiskPct and coinCooldownHours: defaults, ranges, and a sentence each", () => {
    expect(LIMITS_DEFAULT.planRiskPct).toBe(1);
    expect(LIMITS_DEFAULT.coinCooldownHours).toBe(4);
    expect(cleanLimits({ planRiskPct: 5, coinCooldownHours: 2.6 })).toMatchObject({ planRiskPct: 2, coinCooldownHours: 3 });
    expect(cleanLimits({ planRiskPct: 0.01, coinCooldownHours: 99 })).toMatchObject({ planRiskPct: 0.1, coinCooldownHours: 48 });
    const r = rulesText(LIMITS_DEFAULT).join(" ");
    expect(r).toContain("at most 1% of the account");
    expect(r).toContain("locks that coin for 4 hours");
  });
  test("old journals get an empty plan list", () => {
    expect(normalize({ trades: [] } as never).plans).toEqual([]);
  });
});

describe("plan check", () => {
  test("a clean plan passes, with its maths, and nothing is saved", async () => {
    const { app, journal } = make();
    const c = await check(app, PLAN);
    expect(c.blocks).toEqual([]);
    expect(c.ok).toBe(true);
    expect(c.math).toMatchObject({ avgEntry: 1850, lossUsd: 40, lossPct: 0.4, rrFull: 2.25 });
    expect(c.gate.per.propr.go).toBe(true);
    expect((await journal.read()).plans).toEqual([]);
  });
  test("no stop, or a stop on the wrong side, blocks first (said once)", async () => {
    const { app } = make();
    const none = await check(app, { ...PLAN, stop: null });
    expect(none.blocks[0]).toBe("No stop. Write one before this can be placed.");
    expect(none.blocks.filter((b: string) => b.includes("stop") && b.includes("No stop")).length).toBe(1);
    expect(none.ok).toBe(false);
    const wrong = await check(app, { ...PLAN, stop: 1900 });
    expect(wrong.blocks[0]).toContain("wrong side");
    expect(wrong.blocks.filter((b: string) => b.includes("wrong side")).length).toBe(1);
  });
  test("risk over planRiskPct blocks, ahead of the gate's own reasons", async () => {
    const { app } = make();
    const c = await check(app, { ...PLAN, ladder: [{ price: 1850, size: 2 }, { price: 1840, size: 1 }] }); // $80 + $30 = 1.1%
    expect(c.blocks[0]).toBe("Risk 1.1% is over your 1% per-trade cap.");
    expect(c.blocks.join(" ")).toContain("over your 0.75% cap for ETH"); // the gate's
  });
  test("the day's possible loss past the own day stop blocks, said once", async () => {
    const { app, journal } = make();
    await journal.update((d) => void d.trades.push(trade({ pair: "BTC", status: "closed", result_pct: -1.2, closed: iso(NOW - 3 * HOUR), opened: iso(NOW - 4 * HOUR) })));
    const c = await check(app, { ...PLAN, ladder: [{ price: 1850, size: 1.25 }] }); // $50 = 0.5% against 0.3% left
    expect(c.blocks.filter((b: string) => b === "Its stop would take your day past −1.5%.").length).toBe(1);
  });
  test("the day's possible loss past the firm's daily limit blocks", async () => {
    const { app } = make();
    await app(req("/api/accounts/propr", "PUT", { daily_pct: 0.5 }));
    const c = await check(app, { ...PLAN, ladder: [{ price: 1850, size: 1.5 }] }); // $60 against $50
    expect(c.blocks).toContain("Its stop would break Propr's daily loss limit ($50 left).");
    expect(c.ok).toBe(false);
  });
  test("a coin cooldown blocks with the time left; other coins are fine", async () => {
    const { app, journal } = make();
    await journal.update((d) => void d.trades.push(trade({ status: "closed", exit: 1810, result_pct: -0.4, closed: iso(NOW - 2 * HOUR) })));
    const c = await check(app, PLAN);
    expect(c.blocks).toContain("ETH is cooling down after a stop-out: 2 h left.");
    const btc = await check(app, { ...PLAN, pair: "BTC", ladder: [{ price: 90_000, size: 0.02 }], stop: 89_000, target: 93_000 });
    expect(btc.blocks.join(" ")).not.toContain("cooling down after a stop-out");
  });
  test("the gate's own reasons follow the calm ones", async () => {
    const { app } = make();
    const c = await check(app, { ...PLAN, target: 1870 });
    expect(c.blocks[0]).toContain("R:R is");
  });
});

describe("plan endpoints", () => {
  test("a plan not asked to be placed is saved as a draft", async () => {
    const { app, journal } = make();
    const r = await (await app(req("/api/plans", "POST", { ...PLAN, note: "pullback to the 4h level" }))).json();
    expect(r.saved).toBe("draft");
    expect(r.plan).toMatchObject({ status: "draft", trade_id: null, note: "pullback to the 4h level", pair: "ETH", account: "propr" });
    expect(r.plan.checks.ok).toBe(true);
    expect(r.state.plans).toHaveLength(1);
    expect((await journal.read()).trades).toEqual([]);
  });
  test("placed: a planned trade with the average entry, the loss as risk, the ladder and the plan id", async () => {
    const { app, journal } = make();
    const ladder = [{ price: 1850, size: 0.5 }, { price: 1830, size: 0.5 }];
    const r = await (await app(req("/api/plans", "POST", { ...PLAN, ladder, place: true }))).json();
    expect(r.saved).toBe("placed");
    const d = await journal.read();
    const t = d.trades[0]!;
    expect(t).toMatchObject({ status: "planned", entry: 1840, risk_pct: 0.3, ladder, plan_id: r.plan.id, stop: 1810, target: 1940 });
    expect(r.plan.trade_id).toBe(t.id);
    expect(d.plans[0]!.status).toBe("placed");
  });
  test("several targets: checked by their shares, kept on the plan and on its trade", async () => {
    const { app, journal } = make();
    const targets = [{ price: 1960, share: 40 }, { price: 1940, share: 60 }];
    const short = await check(app, { ...PLAN, targets: [{ price: 1940, share: 60 }] });
    expect(short.ok).toBe(false);
    expect(short.blocks.join(" ")).toContain("60% of the position");
    expect((await check(app, { ...PLAN, targets: [{ price: 1940, share: 80 }], restByHand: true })).blocks).toEqual([]);
    expect((await check(app, { ...PLAN, targets: [{ price: 1700, share: 100 }] })).blocks.join(" ")).toContain("wrong side");
    const r = await (await app(req("/api/plans", "POST", { ...PLAN, targets, place: true }))).json();
    expect(r.saved).toBe("placed");
    expect(r.plan).toMatchObject({ target: 1940, targets: [{ price: 1940, share: 60 }, { price: 1960, share: 40 }], restByHand: false });
    expect((await journal.read()).trades[0]).toMatchObject({ target: 1940, targets: [{ price: 1940, share: 60 }, { price: 1960, share: 40 }] });
  });
  test("a plan with one target is saved as it was before", async () => {
    const { app } = make();
    const r = await (await app(req("/api/plans", "POST", PLAN))).json();
    expect(r.plan.targets).toBeUndefined();
    expect(r.plan.target).toBe(1940);
  });
  test("filled: true logs it open", async () => {
    const { app, journal } = make();
    await app(req("/api/plans", "POST", { ...PLAN, place: true, filled: true }));
    expect((await journal.read()).trades[0]!.status).toBe("open");
  });
  test("asked to place but failing: saved as refused, no trade", async () => {
    const { app, journal } = make();
    const r = await (await app(req("/api/plans", "POST", { ...PLAN, stop: null, place: true }))).json();
    expect(r.saved).toBe("refused");
    expect(r.plan.checks.blocks[0]).toContain("No stop");
    const d = await journal.read();
    expect(d.trades).toEqual([]);
    expect(d.plans).toHaveLength(1);
  });
  test("two quick taps can't both pass", async () => {
    const { app, journal } = make();
    const body = { ...PLAN, ladder: [{ price: 1850, size: 1.5 }], place: true, filled: true }; // 0.6% each, open risk cap 1%
    const rs = await Promise.all([app(req("/api/plans", "POST", body)), app(req("/api/plans", "POST", body))]);
    const saved = (await Promise.all(rs.map((r) => r.json()))).map((x) => x.saved).sort();
    expect(saved).toEqual(["placed", "refused"]);
    expect((await journal.read()).trades).toHaveLength(1);
  });
  test("a draft is placed later if it passes then; placed once only; drafts delete, placed plans stay", async () => {
    const { app, journal } = make();
    const draft = (await (await app(req("/api/plans", "POST", PLAN))).json()).plan;
    const placed = await (await app(req(`/api/plans/${draft.id}/place`, "POST", { filled: true }))).json();
    expect(placed.saved).toBe("placed");
    expect((await journal.read()).trades[0]).toMatchObject({ status: "open", plan_id: draft.id });
    expect((await app(req(`/api/plans/${draft.id}/place`, "POST", {}))).status).toBe(400);
    expect((await app(req(`/api/plans/${draft.id}`, "DELETE"))).status).toBe(400);
    const other = (await (await app(req("/api/plans", "POST", { ...PLAN, pair: "SOL", ladder: [{ price: 150, size: 5 }], stop: 145, target: 165 }))).json()).plan;
    const del = await app(req(`/api/plans/${other.id}`, "DELETE"));
    expect(del.status).toBe(200);
    expect((await del.json()).state.plans.map((p: { id: string }) => p.id)).toEqual([draft.id]);
    expect((await app(req("/api/plans/nope", "DELETE"))).status).toBe(404);
  });
  test("placing a draft that fails now marks it refused and logs nothing", async () => {
    const { app, journal } = make();
    const draft = (await (await app(req("/api/plans", "POST", PLAN))).json()).plan;
    await journal.update((d) => void d.trades.push(trade({ status: "closed", exit: 1810, result_pct: -0.4, closed: iso(NOW - HOUR) })));
    const r = await (await app(req(`/api/plans/${draft.id}/place`, "POST", {}))).json();
    expect(r.saved).toBe("refused");
    expect(r.plan.checks.blocks.join(" ")).toContain("cooling down");
    expect((await journal.read()).trades.filter((t) => t.plan_id)).toEqual([]);
  });
  test("state lists plans newest first", async () => {
    const { app } = make();
    await app(req("/api/plans", "POST", PLAN));
    setSystemTime(new Date(NOW + 60_000));
    await app(req("/api/plans", "POST", { ...PLAN, note: "second" }));
    const st = await (await app(req("/api/state"))).json();
    expect(st.plans.map((p: { note: string }) => p.note)).toEqual(["second", ""]);
    expect(st.cooldown).toEqual({ coins: [], day: null });
  });
});

describe("the trades form", () => {
  test("open and planned go through the cooldown; a blocked one is saved as an attempt", async () => {
    const { app, journal } = make();
    await journal.update((d) => void d.trades.push(trade({ status: "closed", exit: 1810, result_pct: -0.4, closed: iso(NOW - 2 * HOUR) })));
    for (const kind of ["open", "planned"]) {
      const r = await (await app(req("/api/trades", "POST", { line: "propr eth long 1850 sl 1810 tp 1940", kind }))).json();
      expect(r.saved).toBe("blocked");
    }
    const last = (await journal.read()).trades.at(-1)!;
    expect(last.gate?.verdict).toBe("block");
    expect(last.gate?.reasons.join(" ")).toContain("cooling down");
  });
  test("risk over planRiskPct is caught even if the gate's cap were higher", async () => {
    const { app } = make();
    await app(req("/api/limits", "PUT", { ...LIMITS_DEFAULT, planRiskPct: 0.5 }));
    const r = await (await app(req("/api/trades", "POST", { line: "propr eth long 1850 sl 1810 tp 1940", risk_pct: 0.6, kind: "open" }))).json();
    expect(r.saved).toBe("blocked");
    const ok = await (await app(req("/api/trades", "POST", { line: "propr eth long 1850 sl 1810 tp 1940", risk_pct: 0.4, kind: "open" }))).json();
    expect(ok.saved).toBe("open");
  });
  test("an override without a valid stop is a 400; with one it's logged", async () => {
    const { app } = make();
    expect((await app(req("/api/trades", "POST", { line: "propr eth long 1850 tp 1940", kind: "override" }))).status).toBe(400);
    expect((await app(req("/api/trades", "POST", { line: "propr eth long 1850 sl 1900 tp 1940", side: "long", kind: "override" }))).status).toBe(400);
    const r = await app(req("/api/trades", "POST", { line: "propr eth long 1850 sl 1810 tp 1940", kind: "override" }));
    expect(r.status).toBe(200);
    expect((await r.json()).saved).toBe("open");
  });
});

describe("cooldown", () => {
  test("a losing close sets the coin lock, stored in KV, and it survives a new app on the same store", async () => {
    const { app, journal, kv } = make();
    await journal.update((d) => void d.trades.push(trade({ id: "t1" })));
    const r = await (await app(req("/api/trades/t1/close", "POST", { exit: 1810 }))).json();
    expect(r.state.cooldown.coins).toEqual([{ pair: "ETH", until: iso(NOW + 4 * HOUR), tradeId: "t1" }]);
    expect(r.state.cooldown.day).toBeNull();
    expect(await kv.get(COOLDOWN_KEY)).not.toBeNull();
    // A reload: a fresh instance reading the same store.
    const again = make(kv);
    const st = await (await again.app(req("/api/state"))).json();
    expect(st.cooldown.coins[0].pair).toBe("ETH");
    expect((await check(again.app, PLAN)).blocks).toContain("ETH is cooling down after a stop-out: 4 h left.");
  });
  test("a winning close sets nothing", async () => {
    const { app, journal } = make();
    await journal.update((d) => void d.trades.push(trade({ id: "w1" })));
    const r = await (await app(req("/api/trades/w1/close", "POST", { exit: 1940 }))).json();
    expect(r.state.cooldown).toEqual({ coins: [], day: null });
  });
  test("a second stop-out in the day locks everything until the next 00:30 UTC", async () => {
    const { app, journal } = make();
    await journal.update((d) => void d.trades.push(trade({ id: "a1" }), trade({ id: "a2", pair: "BTC", entry: 90_000, stop: 89_000, target: 93_000, risk_pct: 0.3 })));
    await app(req("/api/trades/a1/close", "POST", { exit: 1810 }));
    const r = await (await app(req("/api/trades/a2/close", "POST", { exit: 89_000 }))).json();
    expect(r.state.cooldown.day).toEqual({ until: "2026-11-17T00:30:00.000Z", tradeIds: ["a1", "a2"] });
    const sol = await check(app, { ...PLAN, pair: "SOL", ladder: [{ price: 150, size: 5 }], stop: 145, target: 165 });
    expect(sol.blocks).toContain("Two stop-outs today. No new entries until 00:30 UTC (12 h 30 min left).");
    setSystemTime(new Date(Date.UTC(2026, 10, 17, 0, 31)));
    expect((await (await app(req("/api/state"))).json()).cooldown).toEqual({ coins: [], day: null });
  });
  test("the day lock runs to the later firm reset", () => {
    expect(iso(nextReset(Date.UTC(2026, 10, 16, 12)))).toBe("2026-11-17T00:30:00.000Z");
    // Between Propr's 00:00 and Breakout's 00:30 reset, Propr's next one is the later.
    expect(iso(nextReset(Date.UTC(2026, 10, 16, 0, 10)))).toBe("2026-11-17T00:00:00.000Z");
  });
  test("a coin lock ends after coinCooldownHours", async () => {
    const { app, journal } = make();
    await journal.update((d) => void d.trades.push(trade({ id: "c1" })));
    await app(req("/api/trades/c1/close", "POST", { exit: 1810 }));
    setSystemTime(new Date(NOW + 4 * HOUR - 60_000));
    expect((await check(app, PLAN)).blocks).toContain("ETH is cooling down after a stop-out: 1 min left.");
    setSystemTime(new Date(NOW + 4 * HOUR + 1));
    const st = await (await app(req("/api/state"))).json();
    expect(st.cooldown.coins).toEqual([]);
    expect((await check(app, PLAN)).blocks.join(" ")).not.toContain("cooling down after a stop-out");
  });
  test("recording the same stop-out twice counts it once", async () => {
    const kv = new MemoryKv();
    const d = normalize({ trades: [trade({ id: "r1", status: "closed", exit: 1810, result_pct: -0.4, closed: iso(NOW - HOUR) })] } as never);
    const rows: Row[] = computeRows(d, LIMITS_DEFAULT);
    await recordStopOuts(kv, rows, LIMITS_DEFAULT, NOW);
    const doc = await recordStopOuts(kv, rows, LIMITS_DEFAULT, NOW + 1000);
    expect(doc.stops).toHaveLength(1);
    expect(doc.day).toBeNull();
    // Pure form: nothing new, nothing changed.
    expect(applyStops(doc, rows, LIMITS_DEFAULT, NOW).changed).toBe(false);
    expect(cooldownView(emptyCooldown(), NOW)).toEqual({ coins: [], day: null });
  });
  test("a loss closed by a Propr sync starts the cooldown, once, however often it syncs", async () => {
    const live = { readAt: iso(NOW), accountId: "a", startingBalance: 10_000, balance: 9_950, equity: 9_950, dayStartBalance: 10_000, openRiskUsd: 0, unprotected: [], firmLeverage: null };
    const fills = [{ base: "ETH", price: "1810", quantity: "1", realizedPnl: "-40", fee: "1", executedAt: iso(NOW - 60_000) }];
    const readProprFn = (async () => ({ accounts: [{ live, positions: [], fills }], errors: [], gone: [] })) as unknown as AppDeps["readProprFn"];
    const kv = new MemoryKv();
    const journal = new Journal(kv);
    const app = createApp({ env: { PROPR_API_KEY: "k" }, journal, deskAccounts: noAccounts, readRegimeFn: regime, readProprFn, waitMs: 2000 });
    await journal.update((d) => void d.trades.push(trade({ id: "p1", propr_key: "pos1", source: "propr" })));
    const st = await (await app(req("/api/propr/sync", "POST"))).json();
    expect(st.state.cooldown.coins).toEqual([{ pair: "ETH", until: iso(NOW - 60_000 + 4 * HOUR), tradeId: "p1" }]);
    await app(req("/api/propr/sync", "POST"));
    await app(req("/api/state"));
    const doc = (await kv.get(COOLDOWN_KEY)) as { stops: unknown[]; day: unknown };
    expect(doc.stops).toHaveLength(1);
    expect(doc.day).toBeNull();
  });
});

describe("limit price and fees", () => {
  const m = { avgEntry: 100, totalSize: 10 };
  test("the first limit reached is named, for both sides", () => {
    expect(limitPrice({ side: "long", stop: 95 }, m, { today: 80, floor: 300 }, null)).toEqual({ price: 92, by: "today", beyond: false });
    expect(limitPrice({ side: "short", stop: 105 }, m, { today: 300, floor: 80 }, null)).toEqual({ price: 108, by: "floor", beyond: false });
    // Half the margin's distance at 10x is 5%.
    expect(limitPrice({ side: "long", stop: 94 }, m, { today: 80, floor: 300 }, 10)).toEqual({ price: 95, by: "liquidation", beyond: true });
    expect(limitPrice({ side: "short", stop: 104 }, m, { today: 80, floor: 300 }, 10)).toEqual({ price: 105, by: "liquidation", beyond: false });
  });
  test("a stop past it is beyond, one on it is not, and a price under zero is none", () => {
    expect(limitPrice({ side: "long", stop: 91 }, m, { today: 80, floor: 300 }, null)!.beyond).toBe(true);
    expect(limitPrice({ side: "long", stop: 92 }, m, { today: 80, floor: 300 }, null)!.beyond).toBe(false);
    expect(limitPrice({ side: "long", stop: 91 }, m, { today: 5000, floor: 5000 }, null)).toBeNull();
  });
  test("the check answers both, at the account's own rate, and refuses a stop past the liquidation", async () => {
    const { app } = make();
    const ok = await check(app, PLAN);
    expect(ok.limit.beyond).toBe(false);
    expect(ok.fees.pct).toBe(0.09);
    expect(ok.fees.entryUsd).toBeCloseTo(ok.math.notional * 0.0009);
    const b = await check(app, { ...PLAN, account: "breakout", pair: "BTC", ladder: [{ price: 100, size: 1 }], stop: 94, target: 130 });
    expect(b.limit).toMatchObject({ by: "liquidation", beyond: true });
    expect(b.blocks.join(" ")).toContain("estimated liquidation");
  });
  test("plans written together carry the same group onto their trades", async () => {
    const { app, journal } = make();
    await app(req("/api/plans", "POST", { ...PLAN, place: true, group: "demo-group-1" }));
    await app(req("/api/plans", "POST", { ...PLAN, group: "<script>" }));
    const d = await journal.read();
    expect(d.trades[0]!.plan_group).toBe("demo-group-1");
    expect(d.plans[1]!.group).toBeUndefined();
  });
});
