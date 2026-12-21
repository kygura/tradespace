// Execution safety on the agent path (REST and MCP): the cases an audit found failing open. Propr and Hyperliquid are
// faked; the fake keeps the orders it is sent, so a second call sees what the first one placed.
import { describe, expect, test } from "bun:test";
import { KeyStore, audit, readAudit } from "../src/core/auth.ts";
import type { EditFn } from "../src/core/editor.ts";
import { RISK_DEFAULTS, InputError, parseDryRun, parseLadderInput, planLadder, type RiskAccount } from "../src/core/risk.ts";
import { DEFAULT_EXEC } from "../src/exec/config.ts";
import { runExecutor } from "../src/exec/execute.ts";
import { openRisk, planOrder } from "../src/exec/guards.ts";
import type { AccountSnapshot } from "../src/exec/types.ts";
import { isAgentId } from "../src/exec/ulid.ts";
import type { Features, Idea, Report } from "../src/types.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { proprDeskId, setMode } from "../src/engine/modes.ts";

const NOW = Date.UTC(2026, 10, 18, 10, 0);
const ACCOUNT = "urn:prp-account:T";
const LIVE_ENV = { PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true", PROPR_ACCOUNT_ID: ACCOUNT };
const COINS: Record<string, number> = { BTC: 90_000, ETH: 3_000, SOL: 200, HYPE: 40, DOGE: 0.2 };
const SZ: Record<string, number> = { BTC: 5, ETH: 4, SOL: 2, HYPE: 2, DOGE: 0 };

type Sent = { url: string; method: string; body: unknown };
type Row = Record<string, unknown>;
type VenueOpts = { positions?: Row[]; orders?: Row[]; account?: Row; attempts?: Row[]; failCancel?: (orderId: string) => boolean; clock?: () => number; trades?: Row[]; lostReply?: boolean };

/** Hyperliquid and Propr, faked and stateful: posted orders rest as open and come back on the next read. */
function fakeVenue(opts: VenueOpts = {}) {
  const sent: Sent[] = [];
  // Copies: a cancel in one test must not reach the rows another test starts from.
  const orders: Row[] = (opts.orders ?? []).map((o) => ({ ...o }));
  const positions: Row[] = (opts.positions ?? []).map((p) => ({ ...p }));
  let seq = 0;
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ url, method, body });
    const ok = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
    if (url.includes("hyperliquid")) {
      const names = Object.keys(COINS);
      return ok([{ universe: names.map((name) => ({ name, maxLeverage: 40, szDecimals: SZ[name] })) }, names.map((c) => ({ markPx: String(COINS[c]), oraclePx: String(COINS[c]), funding: "0", openInterest: "1", dayNtlVlm: "1", prevDayPx: String(COINS[c]) }))]);
    }
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname).replace(/^\/v1/, "");
    const page = (rows: Row[]) => {
      const limit = Number(u.searchParams.get("limit") ?? 20);
      const offset = Number(u.searchParams.get("offset") ?? 0);
      return ok({ data: rows.slice(offset, offset + limit), total: rows.length });
    };
    if (path === "/leverage-limits/effective") return ok({ defaultMax: 5, overrides: {} });
    if (path === "/health") return ok({ status: "OK" });
    if (path === "/health/services") return ok({ core: "OK" });
    if (path === "/challenge-attempts") return page(opts.attempts ?? [{ accountId: ACCOUNT, status: "active", initialBalance: 25000 }]);
    if (/^\/accounts\/[^/]+$/.test(path)) return ok(opts.account ?? { balance: "25000", marginBalance: "25000", totalUnrealizedPnl: "0" });
    if (path.endsWith("/positions")) return page(positions);
    if (path.endsWith("/trades")) return page(opts.trades ?? []);
    if (path.endsWith("/orders") && method === "GET") return page(orders);
    if (path.endsWith("/orders") && method === "POST") {
      const b = body as { orderGroupId?: string; orders: Row[] };
      const made = b.orders.map((o) => ({ ...o, orderId: `urn:prp-order:${++seq}`, orderGroupId: b.orderGroupId, status: "open", createdAt: new Date(opts.clock?.() ?? NOW).toISOString() }));
      orders.unshift(...made);
      // The venue took the orders but the answer was lost (a timeout, a 503 from a proxy in front).
      if (opts.lostReply) return ok({ message: "gateway timeout" }, 504);
      return ok({ data: made }, 201);
    }
    const c = /\/orders\/([^/]+)\/cancel$/.exec(path);
    if (c) {
      if (opts.failCancel?.(c[1]!)) return ok({ message: "upstream down" }, 503);
      const o = orders.find((x) => x.orderId === c[1]);
      if (o) o.status = "cancelled";
      return ok({}, 201);
    }
    if (path.includes("/margin-config/") && method === "GET") return ok({ configId: "cfg1", leverage: "1", marginMode: "cross" });
    if (path.includes("/margin-config/") && method === "PUT") return ok({});
    return ok({ message: `unexpected ${method} ${path}` }, 404);
  }) as typeof fetch;
  const posts = () => sent.filter((s) => s.method === "POST" && s.url.includes("propr.xyz"));
  return { f, sent, orders, positions, posts };
}

const stubEditor: EditFn = async (r) => ({ title: r.title ?? "Edited", body: r.raw, model: "stub", warnings: [] });

/** The account's "auto" in the mode store (src/engine/modes.ts) on top of whatever the kv holds: these suites test what a
 * sent ladder does (approval mode, the default, only proposes: test/agent-approvals.test.ts). A store whose desk
 * settings cannot be read is left as it is (the tests that refuse on it). */
async function autoMode(kv: MemoryKv) {
  const cur = (await kv.get("desk:settings").catch(() => undefined)) as { settings?: unknown } | null | undefined;
  // Unreadable or malformed (the tests that refuse on it): left alone.
  if (cur !== null && (!cur || !cur.settings || typeof cur.settings !== "object" || Array.isArray(cur.settings))) return;
  await setMode(kv, NOW, proprDeskId(ACCOUNT), "auto");
}

async function setup(env: Record<string, string | undefined> = {}, net = fakeVenue(), kv: MemoryKv = new MemoryKv(), now: () => number = () => NOW) {
  await autoMode(kv);
  const ks = new KeyStore(kv);
  const tradeKey = (await ks.create("trader", ["trade:read", "trade:execute"])).key;
  const journalKey = (await ks.create("claude", ["journal:read", "journal:write"])).key;
  const app = createApp({ env: { APP_PASSWORD: "pw", ...env }, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), agent: { editor: stubEditor, fetch: net.f, now } });
  const call = (path: string, key: string | null, init: RequestInit & { json?: unknown } = {}) =>
    app(new Request(`https://desk.example/api/server?__path=${path}`, { ...init, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(init.json ? { "content-type": "application/json" } : {}) }, body: init.json ? JSON.stringify(init.json) : init.body }));
  const post = async (path: string, json: unknown) => {
    const r = await call(path, tradeKey, { method: "POST", json });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const mcp = async (msgs: unknown) => {
    const r = await app(new Request("https://desk.example/api/mcp", { method: "POST", headers: { authorization: `Bearer ${tradeKey}`, "content-type": "application/json" }, body: JSON.stringify(msgs) }));
    return (await r.json()) as any;
  };
  return { kv, app, call, post, mcp, tradeKey, journalKey, net };
}

/** A BTC long ladder under the faked 90,000 mark: 0.5% risk, stop about 2.4% under the top rung. */
const btcLadder = (over: Record<string, unknown> = {}) => ({ symbol: "BTC", side: "long", range_low: 88_000, range_high: 89_000, orders: 3, risk_pct: 0.5, stop: 86_900, targets: [95_000], leverage: 3, reason: "shelf", ...over });
/** The same on other coins (marks 3,000, 200, 40 and 0.2), so several ladders can rest at once. */
const ethLadder = (over: Record<string, unknown> = {}) => btcLadder({ symbol: "ETH", range_low: 2_930, range_high: 2_960, stop: 2_890, targets: [3_200], ...over });
const solLadder = (over: Record<string, unknown> = {}) => btcLadder({ symbol: "SOL", range_low: 195, range_high: 197, stop: 192, targets: [215], ...over });
const hypeLadder = (over: Record<string, unknown> = {}) => btcLadder({ symbol: "HYPE", range_low: 39, range_high: 39.4, stop: 38.4, targets: [43], ...over });
const dogeLadder = (over: Record<string, unknown> = {}) => btcLadder({ symbol: "DOGE", range_low: 0.195, range_high: 0.197, stop: 0.192, targets: [0.215], ...over });
const toolCall = (id: number, name: string, args: Record<string, unknown>) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

const restingBtc = [
  { orderId: "E1", type: "limit", reduceOnly: false, status: "open", base: "BTC", positionSide: "long", price: "84000", quantity: "0.01", orderGroupId: "G1" },
  { orderId: "S1", type: "stop_market", reduceOnly: true, status: "open", base: "BTC", positionSide: "long", triggerPrice: "83000", quantity: "0.01", orderGroupId: "G1" },
];
const ethPosition = [{ positionId: "P1", base: "ETH", positionSide: "long", quantity: "1", entryPrice: "3000", markPrice: "3000", status: "open" }];
const ethStop = { orderId: "S2", type: "stop_market", reduceOnly: true, status: "open", base: "ETH", positionSide: "long", triggerPrice: "2950", quantity: "1" };

describe("dry_run fails closed", () => {
  // Every one of these used to be read as "not a dry run" and went live.
  const NOT_FALSE: unknown[] = ["True", "TRUE", 1, "yes", "False", "FALSE", 0, "no", "", "0", [], {}];

  test("parseDryRun: live only for false or \"false\"; absent or null is a dry run; the rest is an input error", () => {
    expect(parseDryRun(false)).toBe(false);
    expect(parseDryRun("false")).toBe(false);
    for (const v of [undefined, null, true, "true"]) expect(parseDryRun(v)).toBe(true);
    for (const v of NOT_FALSE) expect(() => parseDryRun(v)).toThrow(InputError);
  });

  for (const [what, path, body] of [
    ["ladder", "/api/v1/propr/ladder", solLadder()],
    ["cancel", "/api/v1/propr/cancel", { symbol: "BTC" }],
    ["close", "/api/v1/propr/close", { symbol: "ETH" }],
  ] as const) {
    test(`REST ${what}: nothing but false sends an order`, async () => {
      const net = fakeVenue({ orders: [...restingBtc, ethStop], positions: ethPosition });
      const { post } = await setup(LIVE_ENV, net);
      const nul = await post(path, { ...body, dry_run: null });
      expect([nul.status, nul.body.status]).toEqual([200, "dry_run"]);
      for (const v of NOT_FALSE) {
        const r = await post(path, { ...body, dry_run: v });
        expect([v, r.status]).toEqual([v, 400]);
        expect(r.body.error).toMatch(/dry_run/);
      }
      expect(net.posts()).toHaveLength(0);
      // And the one value that is live still is.
      const live = await post(path, { ...body, dry_run: false });
      expect(live.status).toBe(200);
      expect(net.posts().length).toBeGreaterThan(0);
    });
  }

  test("MCP: the same parsing, so \"True\" or 1 is an error and null is a dry run", async () => {
    const net = fakeVenue({ orders: [...restingBtc, ethStop], positions: ethPosition });
    const { mcp } = await setup(LIVE_ENV, net);
    const calls = [
      toolCall(1, "propr_place_ladder", { ...solLadder(), dry_run: "True" }),
      toolCall(2, "propr_cancel", { symbol: "BTC", dry_run: 1 }),
      toolCall(3, "propr_close", { symbol: "ETH", dry_run: "yes" }),
      toolCall(4, "propr_place_ladder", { ...solLadder(), dry_run: null }),
    ];
    const out = (await mcp(calls)) as Array<{ id: number; result: { isError: boolean; content: Array<{ text: string }> } }>;
    const byId = (id: number) => out.find((o) => o.id === id)!.result;
    for (const id of [1, 2, 3]) {
      expect(byId(id).isError).toBe(true);
      expect(byId(id).content[0]!.text).toMatch(/dry_run/);
    }
    expect(JSON.parse(byId(4).content[0]!.text).status).toBe("dry_run");
    expect(net.posts()).toHaveLength(0);
  });
});


// ---------- the executor's guards on the agent path ----------

const stopFor = (base: string, trigger: string, qty: string, id: string) => ({ orderId: id, type: "stop_market", reduceOnly: true, status: "open", base, positionSide: "long", triggerPrice: trigger, quantity: qty });
const position = (base: string, qty: string, px: string) => ({ positionId: `P-${base}`, base, positionSide: "long", quantity: qty, entryPrice: px, markPrice: px, status: "open" });

describe("parity: one trade through the agent's planLadder and the executor's planOrder", () => {
  const PX = 89_000;
  const snap = (over: Partial<AccountSnapshot> = {}): AccountSnapshot => ({ source: "propr", accountId: ACCOUNT, startingBalance: 25_000, balance: 25_000, equity: 25_000, dayStartBalance: 25_000, positions: [], entriesToday: 0, pendingRisk: 0, working: [], firmLeverage: { defaultMax: 5, overrides: {} }, ...over });
  const SINGLE = { ...DEFAULT_EXEC, ladder: { ...DEFAULT_EXEC.ladder, rungs: 1 } };
  /** The shared guards a set of reasons trips, whatever the wording around them. */
  const shared = (reasons: string[]) =>
    [
      ["same_coin", /position is already open/],
      ["working", /already resting/],
      ["stop_min", /% away, under/],
      ["stop_max", /% away, over/],
      ["daily", /daily-loss/],
    ]
      .filter(([, re]) => reasons.some((r) => (re as RegExp).test(r)))
      .map(([tag]) => tag as string);
  function both(stop: number, a: AccountSnapshot) {
    const target = 95_000;
    const idea: Idea = { coin: "BTC", side: "long", setup: "fade_extension", thesis: "", entry: PX, stop, target, rr: 3, invalidation: "", signals: [{ kind: "price_deviation", source: "price", z: -5, text: "" }], score: 6 };
    const exec = planOrder({ idea, features: { atr1h: 600 } as Features, livePx: PX, szDecimals: 5, account: a, cfg: SINGLE });
    const x = parseLadderInput({ symbol: "BTC", side: "long", range_low: PX, range_high: PX, orders: 1, risk_pct: 0.5, stop, targets: [target], leverage: 3, reason: "parity" });
    const ra: RiskAccount = { equity: a.equity, balance: a.balance, startingBalance: a.startingBalance, dayStartBalance: a.dayStartBalance, openRiskUsd: openRisk(a), pendingRiskUsd: a.pendingRisk, positions: a.positions, working: a.working };
    const agent = planLadder(x, ra, { mid: null, szDecimals: 5, firmMaxLeverage: 5 }, RISK_DEFAULTS);
    return { exec, agent, execTags: shared(exec.reasons), agentTags: shared(agent.reasons) };
  }
  const cases: Array<[string, number, Partial<AccountSnapshot>, string[]]> = [
    ["a clean trade is taken by both", 87_000, {}, []],
    ["a stop 0.22% away", 88_800, {}, ["stop_min"]],
    ["a stop 9% away", 81_000, {}, ["stop_max"]],
    ["a position already open on the coin", 87_000, { positions: [{ coin: "BTC", side: "long", qty: 0.001, entry: PX, mark: PX, stop: 88_000 }] }, ["same_coin"]],
    ["entry orders resting on the coin, whatever the case of its name", 87_000, { working: ["btc"] }, ["working"]],
    // Room to the daily floor is $430 and the buffer $250: the plain risk ($123 + fees) fits, 1.5x stop slip does not.
    ["a worst case that only fits without stop slip", 87_000, { equity: 24_680 }, ["daily"]],
  ];
  for (const [name, stop, over, want] of cases)
    test(name, () => {
      const r = both(stop, snap(over));
      expect(r.agentTags).toEqual(want);
      expect(r.execTags).toEqual(want);
      if (!want.length) expect([r.agent.reasons, r.exec.reasons]).toEqual([[], []]);
    });
  test("both size a risk % on the lower of balance and equity, and assume the same worst case", () => {
    const r = both(87_000, snap({ balance: 20_000, equity: 25_000 }));
    expect(r.agent.plan!.riskUsd).toBe(r.exec.plan!.riskUsd);
    expect(r.agent.plan!.riskUsd).toBeLessThanOrEqual(100);
    expect(r.agent.plan!.riskUsd).toBeGreaterThan(99);
    expect(r.agent.plan!.worstLossUsd).toBe(r.exec.plan!.worstLossUsd);
  });
});

describe("agent ladders under the executor's account guards", () => {
  const reasons = (b: Record<string, any>) => (b.reasons as string[]).join("; ");

  test("entries a day: a whole agent ladder counts once, and the third entry of the day is refused", async () => {
    const net = fakeVenue();
    const { post } = await setup(LIVE_ENV, net);
    expect((await post("/api/v1/propr/ladder", btcLadder({ dry_run: false }))).body.status).toBe("placed");
    // Three rungs resting, one entry: the second ladder still goes.
    expect((await post("/api/v1/propr/ladder", ethLadder({ dry_run: false }))).body.status).toBe("placed");
    const third = await post("/api/v1/propr/ladder", solLadder({ dry_run: false }));
    expect(third.status).toBe(422);
    expect(reasons(third.body)).toMatch(/2 entries today, cap 2/);
    expect(net.posts().filter((p) => p.url.endsWith("/orders"))).toHaveLength(6);
  });
  test("open-position cap", async () => {
    const net = fakeVenue({ positions: [position("ETH", "1", "3000"), position("SOL", "10", "200")], orders: [stopFor("ETH", "2950", "1", "S-E"), stopFor("SOL", "195", "10", "S-S")] });
    const { post } = await setup(LIVE_ENV, net);
    const r = await post("/api/v1/propr/ladder", dogeLadder({ dry_run: false }));
    expect(r.status).toBe(422);
    expect(reasons(r.body)).toMatch(/2 positions open, cap 2/);
    expect(net.posts()).toHaveLength(0);
  });
  test("daily halt once half the daily limit is used", async () => {
    const net = fakeVenue({ account: { balance: "25000", marginBalance: "24600", totalUnrealizedPnl: "-400" } });
    const { post } = await setup(LIVE_ENV, net);
    const r = await post("/api/v1/propr/ladder", btcLadder({ dry_run: false }));
    expect(reasons(r.body)).toMatch(/halted for the day/);
    expect(net.posts()).toHaveLength(0);
  });
  test("no second ladder on a coin with entries resting or a position open", async () => {
    const net = fakeVenue();
    const { post } = await setup(LIVE_ENV, net);
    expect((await post("/api/v1/propr/ladder", btcLadder({ dry_run: false }))).body.status).toBe("placed");
    const again = await post("/api/v1/propr/ladder", btcLadder({ range_low: 87_500, range_high: 87_900, dry_run: false }));
    expect(again.status).toBe(422);
    expect(reasons(again.body)).toMatch(/entry orders on BTC are already resting/);
    const open = fakeVenue({ positions: [position("ETH", "1", "3000")], orders: [stopFor("ETH", "2950", "1", "S-E")] });
    const held = await (await setup(LIVE_ENV, open)).post("/api/v1/propr/ladder", ethLadder({ dry_run: false }));
    expect(reasons(held.body)).toMatch(/a ETH position is already open/);
    expect(open.posts()).toHaveLength(0);
  });
  test("stop distance: under 0.3% or over 8% of price is refused", async () => {
    const { post } = await setup(LIVE_ENV);
    expect(reasons((await post("/api/v1/propr/ladder", btcLadder({ range_low: 88_950, range_high: 89_000, stop: 88_900 }))).body)).toMatch(/% away, under 0.3%/);
    expect(reasons((await post("/api/v1/propr/ladder", btcLadder({ stop: 80_000 }))).body)).toMatch(/% away, over 8%/);
  });
  test("the desk's pause is the same kill switch", async () => {
    const kv = new MemoryKv();
    await kv.set("desk:settings", { settings: { paused: true }, updatedAt: new Date(NOW).toISOString() });
    const net = fakeVenue();
    const { post, call, tradeKey } = await setup(LIVE_ENV, net, kv);
    const lad = await post("/api/v1/propr/ladder", solLadder({ dry_run: false }));
    expect(lad.status).toBe(422);
    expect(reasons(lad.body)).toMatch(/kill switch/);
    expect(net.posts()).toHaveLength(0);
    const acct = (await (await call("/api/v1/propr/account", tradeKey)).json()) as { guards: Record<string, unknown> };
    expect(acct.guards).toMatchObject({ trading_enabled: true, kill_switch: true, live_orders_allowed: false, max_entries_per_day: 2, max_open_positions: 2 });
  });
});

describe("the kill switch, the desk's pause and an unreadable settings store stop entries, never the way out", () => {
  class NoSettingsKv extends MemoryKv {
    override async get(key: string) {
      if (key === "desk:settings") throw new Error("Storage error: 503");
      return super.get(key);
    }
  }
  const paused = async () => {
    const kv = new MemoryKv();
    await kv.set("desk:settings", { settings: { paused: true }, updatedAt: new Date(NOW).toISOString() });
    return kv;
  };
  const venue = () => fakeVenue({ orders: [...restingBtc, ethStop], positions: ethPosition });
  const cases: Array<[string, Record<string, string>, () => Promise<MemoryKv>, number]> = [
    ["PROPR_KILL=true", { PROPR_KILL: "true" }, async () => new MemoryKv(), 422],
    ["the desk's pause", {}, paused, 422],
    ["unreadable desk settings", {}, async () => new NoSettingsKv(), 502],
  ];
  for (const [name, extra, store, ladderStatus] of cases) {
    test(`${name}: ladders are refused, dry runs too; cancel, close and the account read still work`, async () => {
      const net = venue();
      const { post, call, tradeKey } = await setup({ ...LIVE_ENV, ...extra }, net, await store());
      for (const dry_run of [true, false]) {
        const lad = await post("/api/v1/propr/ladder", solLadder({ dry_run }));
        expect([dry_run, lad.status]).toEqual([dry_run, ladderStatus]);
        expect(JSON.stringify(lad.body)).toMatch(ladderStatus === 502 ? /Storage error/ : /kill switch/);
      }
      expect(net.sent.filter((s) => s.url.includes("propr.xyz"))).toHaveLength(0);

      const acct = await call("/api/v1/propr/account", tradeKey);
      expect(acct.status).toBe(200);
      expect(((await acct.json()) as { guards: Record<string, unknown> }).guards.live_orders_allowed).toBe(false);

      const dryCancel = await post("/api/v1/propr/cancel", { symbol: "BTC" });
      expect([dryCancel.status, dryCancel.body.status, dryCancel.body.would_cancel.map((o: Row) => o.order_id)]).toEqual([200, "dry_run", ["E1", "S1"]]);
      const dryClose = await post("/api/v1/propr/close", { symbol: "ETH" });
      expect([dryClose.status, dryClose.body.status, dryClose.body.request.reduceOnly]).toEqual([200, "dry_run", true]);
      expect(net.posts()).toHaveLength(0);

      // The one cancel that adds risk stays refused: a position's last stop.
      const lastStop = await post("/api/v1/propr/cancel", { symbol: "ETH", order_id: "S2", dry_run: false });
      expect(lastStop.status).toBe(409);
      expect(lastStop.body.error).toMatch(/only stop/);

      const cancel = await post("/api/v1/propr/cancel", { symbol: "BTC", dry_run: false });
      expect([cancel.status, cancel.body.status, cancel.body.cancelled]).toEqual([200, "cancelled", ["E1", "S1"]]);
      const close = await post("/api/v1/propr/close", { symbol: "ETH", dry_run: false });
      expect(close.status).toBe(200);
      const sentClose = net.posts().find((p) => p.url.endsWith("/orders"))!.body as { orders: Row[] };
      expect(sentClose.orders).toHaveLength(1);
      expect(sentClose.orders[0]).toMatchObject({ type: "market", side: "sell", base: "ETH", reduceOnly: true, closePosition: true });
      expect(net.orders.filter((o) => o.status === "open" && o.reduceOnly !== true)).toHaveLength(0);
    });
    test(`${name}: the session-end sweep still cancels unfilled entries`, async () => {
      const net = venue();
      const { app } = await setup({ ...LIVE_ENV, ...extra, SESSION_END: "09:00", CRON_SECRET: "cs" }, net, await store());
      const r = await app(new Request("https://desk.example/api/server?__path=/api/cron/session-end", { headers: { authorization: "Bearer cs" } }));
      const body = (await r.json()) as Record<string, any>;
      expect([r.status, body.status, body.cancelled]).toEqual([200, "swept", ["E1"]]);
      expect(net.orders.find((o) => o.orderId === "E1")!.status).toBe("cancelled");
      // Stops are not entries: the sweep leaves them.
      expect(net.orders.find((o) => o.orderId === "S2")!.status).toBe("open");
    });
  }
  test("saved desk settings that are not the desk's object refuse ladders: malformed is not \"not paused\"", async () => {
    for (const doc of ["paused", [], { settings: "paused" }]) {
      const kv = new MemoryKv();
      await kv.set("desk:settings", doc);
      const net = venue();
      const { post } = await setup(LIVE_ENV, net, kv);
      const lad = await post("/api/v1/propr/ladder", solLadder({ dry_run: false }));
      expect([JSON.stringify(doc), lad.status]).toEqual([JSON.stringify(doc), 502]);
      expect(lad.body.error).toMatch(/settings unreadable/);
      expect(net.posts()).toHaveLength(0);
      expect((await post("/api/v1/propr/cancel", { symbol: "BTC", dry_run: false })).body.status).toBe("cancelled");
    }
  });
  test("TRADING_ENABLED unset keeps cancel and close dry: live is refused, dry runs work", async () => {
    const unset = await setup({ ...LIVE_ENV, TRADING_ENABLED: undefined }, venue());
    expect((await unset.post("/api/v1/propr/cancel", { symbol: "BTC", dry_run: false })).status).toBe(409);
    expect((await unset.post("/api/v1/propr/close", { symbol: "ETH", dry_run: false })).status).toBe(409);
    expect((await unset.post("/api/v1/propr/cancel", { symbol: "BTC" })).body.status).toBe("dry_run");
    expect(unset.net.posts()).toHaveLength(0);
    // Halted on top of unset is still unarmed: no live close.
    const halted = await setup({ ...LIVE_ENV, TRADING_ENABLED: undefined, PROPR_KILL: "true" }, venue());
    expect((await halted.post("/api/v1/propr/close", { symbol: "ETH", dry_run: false })).status).toBe(409);
  });
  test("TRADING_ENABLED=false sends nothing: no live cancel or close, and the session-end sweep only reports", async () => {
    const net = venue();
    const off = await setup({ ...LIVE_ENV, TRADING_ENABLED: "false", SESSION_END: "09:00", CRON_SECRET: "cs" }, net);
    expect((await off.post("/api/v1/propr/cancel", { symbol: "BTC", dry_run: false })).status).toBe(409);
    expect((await off.post("/api/v1/propr/close", { symbol: "ETH", dry_run: false })).status).toBe(409);
    expect((await off.post("/api/v1/propr/cancel", { symbol: "BTC" })).body.status).toBe("dry_run");
    const r = await off.app(new Request("https://desk.example/api/server?__path=/api/cron/session-end", { headers: { authorization: "Bearer cs" } }));
    const body = (await r.json()) as Record<string, any>;
    expect([r.status, body.status, body.cancelled]).toEqual([200, "report_only", []]);
    expect(net.orders.find((o) => o.orderId === "E1")!.status).toBe("open");
    expect(net.posts()).toHaveLength(0);
  });
});

describe("a live entry needs PROPR_ACCOUNT_ID; a cancel or close names its account (or the only active one is used)", () => {
  test("without it a live ladder is refused and nothing is sent; dry runs work; cancel and close act on the one active account", async () => {
    const net = fakeVenue({ orders: [...restingBtc, ethStop], positions: ethPosition });
    const { post } = await setup({ PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true" }, net);
    const lad = await post("/api/v1/propr/ladder", solLadder({ dry_run: false }));
    expect(lad.status).toBe(422);
    expect((lad.body.reasons as string[]).join()).toMatch(/PROPR_ACCOUNT_ID/);
    expect((await post("/api/v1/propr/ladder", solLadder())).body.status).toBe("dry_run");
    expect(net.posts()).toHaveLength(0);
    // Exactly one active account: a cancel or close needs no name and no PROPR_ACCOUNT_ID.
    for (const [path, body] of [["/api/v1/propr/cancel", { symbol: "BTC" }], ["/api/v1/propr/close", { symbol: "ETH" }]] as const) {
      const d = await post(path, body);
      expect([d.body.status, d.body.desk_account]).toEqual(["dry_run", "propr-t"]);
    }
    expect((await post("/api/v1/propr/cancel", { symbol: "BTC", dry_run: false })).body.status).toBe("cancelled");
    expect((await post("/api/v1/propr/close", { symbol: "ETH", dry_run: false })).status).toBe(200);
  });
});

describe("concurrent ladders cannot each pass an aggregate guard", () => {
  // Five 0.5% ladders on five coins. Room to the daily floor is $750 and the buffer $250, so the fourth and fifth do
  // not fit; read side by side, every one of them saw an empty account and all five were placed.
  const five = () => [btcLadder, ethLadder, solLadder, hypeLadder, dogeLadder].map((l) => l({ dry_run: false }));
  const ENV = { ...LIVE_ENV, PROPR_MAX_ENTRIES_PER_DAY: "3" };
  // This suite is about the firm's daily-loss room under concurrency, so his open-risk cap (1% by default, which would
  // stop the third ladder first) is raised to its 3% ceiling here. The cap itself is tested in test/gateway.test.ts.
  const loose = async () => {
    const kv = new MemoryKv();
    await kv.set("journal", { gate: { limits: { openRisk: 3 }, pending: null, updatedAt: null } });
    return kv;
  };

  test("five REST calls at once: the account is read, checked and traded one call at a time", async () => {
    const net = fakeVenue();
    const { post } = await setup(ENV, net, await loose());
    const out = await Promise.all(five().map((b) => post("/api/v1/propr/ladder", b)));
    const refused = out.filter((r) => r.body.status === "refused");
    expect(out.filter((r) => r.body.status === "placed")).toHaveLength(3);
    expect(refused).toHaveLength(2);
    for (const r of refused) expect((r.body.reasons as string[]).join()).toMatch(/daily-loss limit/);
    expect(net.posts().filter((p) => p.url.endsWith("/orders"))).toHaveLength(9);
  });
  test("one MCP batch of five: run in order, the fourth and fifth are refused", async () => {
    const net = fakeVenue();
    const { mcp } = await setup(ENV, net, await loose());
    const out = (await mcp(five().map((b, i) => toolCall(i + 1, "propr_place_ladder", b)))) as Array<{ id: number; result: { content: Array<{ text: string }> } }>;
    const status = [1, 2, 3, 4, 5].map((id) => JSON.parse(out.find((o) => o.id === id)!.result.content[0]!.text).status);
    expect(status).toEqual(["placed", "placed", "placed", "refused", "refused"]);
  });
  test("one MCP batch runs in the order sent: a read after a ladder sees the ladder's orders", async () => {
    // Not a second ladder: those would queue on the account's lock anyway. A read takes no lock, so only the batch's
    // own order makes it wait.
    const net = fakeVenue();
    const { mcp } = await setup(LIVE_ENV, net);
    const out = (await mcp([toolCall(1, "propr_place_ladder", btcLadder({ dry_run: false })), toolCall(2, "propr_orders", { symbol: "BTC" }), toolCall(3, "propr_cancel", { symbol: "BTC" })])) as Array<{ id: number; result: { content: Array<{ text: string }> } }>;
    const body = (id: number) => JSON.parse(out.find((o) => o.id === id)!.result.content[0]!.text);
    expect(out.map((o) => o.id)).toEqual([1, 2, 3]);
    expect(body(1).status).toBe("placed");
    expect(body(2).orders).toHaveLength(9);
    expect(body(3).would_cancel).toHaveLength(9);
  });
  test("an agent ladder and the scan's executor take turns on the account: one entries-a-day slot, one of them placed", async () => {
    const net = fakeVenue();
    // The executor asks Hyperliquid for mids, the agent for contexts.
    const f = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("hyperliquid") && String(init?.body ?? "").includes("allMids") ? new Response(JSON.stringify({ BTC: "68930" })) : net.f(input, init)) as typeof fetch;
    // The executor's automatic mode for this account (approval would only propose): set in setup()'s store below.
    const env = { ...LIVE_ENV, TRADING_ENABLED: "true", PROPR_MAX_ENTRIES_PER_DAY: "1" };
    const { post, kv } = await setup(env, { ...net, f });
    const feats = { mark: 68918, ret4hPct: -0.9, ret24hPct: -4.1, ret4hZ: -1.7, ret24hZ: -3.0, rangeZ: -5.0, range72h: { lo: 66000, hi: 76000, mid: 73500 }, hi24h: 72000, lo24h: 67500, atr1h: 600, fundingApr: 11, fundingZ: 0, fundingSpreadApr: null, oiChg4h: 0.006, oiChg24h: -0.055, oiChg4hZ: null, oiSource: "okx", regime: "long_liquidation", dayVolumeUsd: 3e9, oiUsd: 2e9 } as Features;
    const idea: Idea = { coin: "BTC", side: "long", setup: "fade_extension", thesis: "", entry: 68918, stop: 67116, target: 73500, rr: 2.54, invalidation: "", signals: [{ kind: "price_deviation", source: "price", z: -5.0, text: "" }], score: 6.34 };
    const report: Report = { generatedAt: new Date(NOW).toISOString(), venues: {}, universe: ["BTC"], sizeDecimals: { BTC: 5 }, ideas: [idea], watch: [], signals: {}, features: { BTC: feats } };
    // Alone, each of them is placed.
    const alone = fakeVenue();
    const aloneF = (async (input: RequestInfo | URL, init?: RequestInit) => (String(init?.body ?? "").includes("allMids") ? new Response(JSON.stringify({ BTC: "68930" })) : alone.f(input, init))) as typeof fetch;
    const aloneKv = new MemoryKv();
    await setMode(aloneKv, NOW, proprDeskId(ACCOUNT), "auto");
    expect((await runExecutor({ report, env, fetch: aloneF, now: NOW, kv: aloneKv })).decisions[0]!.status).toBe("placed");

    const [agent, exec] = await Promise.all([post("/api/v1/propr/ladder", ethLadder({ dry_run: false })), runExecutor({ report, env, fetch: f, now: NOW, kv })]);
    const placed = [agent.body.status === "placed", exec.decisions[0]!.status === "placed"];
    expect(placed.filter(Boolean)).toHaveLength(1);
    expect([agent.body.reasons, exec.decisions[0]!.reasons].flat().join()).toMatch(/1 entries today, cap 1/);
    expect(new Set(net.orders.filter((o) => o.reduceOnly === false).map((o) => o.base)).size).toBe(1);
  });
  test("with the default caps only two of the five are placed", async () => {
    const net = fakeVenue();
    const { post } = await setup(LIVE_ENV, net);
    const out = await Promise.all(five().map((b) => post("/api/v1/propr/ladder", b)));
    expect(out.filter((r) => r.body.status === "placed")).toHaveLength(2);
  });
});

describe("a journal failure after live orders does not hide the placement", () => {
  class NoJournalKv extends MemoryKv {
    override async set(key: string, value: unknown) {
      if (key === "agent:journal") throw new Error("Storage error: 503");
      return super.set(key, value);
    }
  }
  test("the answer is the placed ladder with its order ids and journal_error; the audit row carries the ids; a retry is refused", async () => {
    const net = fakeVenue();
    const { post, kv } = await setup(LIVE_ENV, net, new NoJournalKv());
    const r = await post("/api/v1/propr/ladder", btcLadder({ orders: 5, dry_run: false }));
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("placed");
    expect(r.body.journal_error).toMatch(/Storage error/);
    expect(r.body.journal_entry_id).toBeUndefined();
    const placed = net.orders.map((o) => o.orderId).sort();
    expect(placed).toHaveLength(15);
    expect([...r.body.order_ids].sort()).toEqual(placed);
    const row = ((await readAudit(kv, 5)) as Array<{ tool: string; ok: boolean; status: number; result: Record<string, any> }>)[0]!;
    expect([row.tool, row.ok, row.status]).toEqual(["propr_place_ladder", true, 200]);
    expect([...row.result.order_ids].sort()).toEqual(placed);
    expect(row.result.journal_error).toMatch(/Storage error/);
    // The caller sending it again does not double the position.
    const again = await post("/api/v1/propr/ladder", btcLadder({ orders: 5, dry_run: false }));
    expect(again.body.status).toBe("refused");
    expect(net.orders).toHaveLength(15);
  });
  test("an answer too long for the audit log is cut, its order ids are not", async () => {
    const kv = new MemoryKv();
    const ids = Array.from({ length: 120 }, (_, i) => `urn:prp-order:${i}`);
    await audit(kv, { at: "t", key_id: "k", key_name: "trader", via: "rest", tool: "propr_place_ladder", args: {}, ok: true, status: 200, result: { status: "placed", requests: Array.from({ length: 100 }, () => "x".repeat(500)), order_ids: ids, journal_error: "Storage error" }, ms: 1 });
    const row = ((await readAudit(kv, 1)) as Array<{ result: Record<string, any> }>)[0]!;
    expect(row.result).toMatchObject({ truncated: true, status: "placed", journal_error: "Storage error" });
    // 20 rungs of 6 orders is the most one ladder can place.
    expect(row.result.order_ids).toEqual(ids);
  });
});

describe("idempotent ids", () => {
  const ids = (b: Record<string, any>) => (b.requests as Array<{ orderGroupId: string; orders: Array<{ intentId: string }> }>).flatMap((r) => [r.orderGroupId, ...r.orders.map((o) => o.intentId)]);
  const at = async (now: number, body: Record<string, unknown>, path = "/api/v1/propr/ladder") => (await (await setup(LIVE_ENV, fakeVenue({ positions: ethPosition, orders: [ethStop] }), new MemoryKv(), () => now)).post(path, body)).body;

  test("the same ladder inside the clock minute carries the same ids, whoever sends it and whatever the reason says", async () => {
    const first = ids(await at(NOW, btcLadder()));
    expect(first).toHaveLength(12);
    expect(first.every((id) => isAgentId(id))).toBe(true);
    expect(new Set(first).size).toBe(12);
    expect(ids(await at(NOW + 1, btcLadder()))).toEqual(first);
    expect(ids(await at(NOW + 59_999, btcLadder({ reason: "sent again", dry_run: true })))).toEqual(first);
    // Another trade, or the next minute, is another set of ids.
    expect(ids(await at(NOW + 1, btcLadder({ stop: 86_800 })))).not.toEqual(first);
    expect(ids(await at(NOW + 60_000, btcLadder()))).not.toEqual(first);
  });
  test("a ladder whose ids the account already carries is refused, even when nothing of it is left resting", async () => {
    const net = fakeVenue();
    const { post } = await setup(LIVE_ENV, net);
    expect((await post("/api/v1/propr/ladder", btcLadder({ dry_run: false }))).body.status).toBe("placed");
    expect(net.orders).toHaveLength(9);
    // Pulled within the minute: no resting entry and no position, so the same-coin guard has nothing to see.
    for (const o of net.orders) o.status = "cancelled";
    const again = await post("/api/v1/propr/ladder", btcLadder({ reason: "once more", dry_run: false }));
    expect(again.status).toBe(422);
    expect((again.body.reasons as string[]).join()).toMatch(/already sent in this slot/);
    expect(net.orders).toHaveLength(9);
    // Another trade on the coin is not the same ladder.
    expect((await post("/api/v1/propr/ladder", btcLadder({ stop: 86_800, dry_run: false }))).body.status).toBe("placed");
  });
  test("a close sent twice in the minute is one intent", async () => {
    const a = await at(NOW, { symbol: "ETH" }, "/api/v1/propr/close");
    const b = await at(NOW + 30_000, { symbol: "ETH" }, "/api/v1/propr/close");
    expect(a.request.intentId).toBe(b.request.intentId);
    expect((await at(NOW + 60_000, { symbol: "ETH" }, "/api/v1/propr/close")).request.intentId).not.toBe(a.request.intentId);
  });
});

describe("session-end sweep", () => {
  const entry = (id: string, base: string) => ({ orderId: id, type: "limit", reduceOnly: false, status: "open", base, positionSide: "long", price: "1", quantity: "1", orderGroupId: `G-${id}` });
  test("a failed cancel leaves the day unswept: the next run tries again, and the note is written once", async () => {
    let down = true;
    const net = fakeVenue({ orders: [entry("E1", "BTC"), entry("E2", "SOL"), ethStop], positions: ethPosition, failCancel: (id) => down && id === "E2" });
    const { app, kv } = await setup({ ...LIVE_ENV, SESSION_END: "09:00", CRON_SECRET: "cs" }, net);
    const cron = async () => (await (await app(new Request("https://desk.example/api/server?__path=/api/cron/session-end", { headers: { authorization: "Bearer cs" } }))).json()) as Record<string, any>;
    const first = await cron();
    expect([first.status, first.cancelled, first.failed]).toEqual(["partial", ["E1"], ["E2"]]);
    down = false;
    const second = await cron();
    expect([second.status, second.cancelled, second.failed]).toEqual(["swept", ["E2"], []]);
    expect(second.journal_entry_id).toBe(first.journal_entry_id);
    expect(((await kv.get("agent:journal")) as unknown[]).length).toBe(1);
    expect((await cron()).status).toBe("skipped");
    expect(net.orders.filter((o) => o.status === "open").map((o) => o.orderId)).toEqual(["S2"]);
  });
  test("a report-only run that left entries resting does not close the day: a later run that can act still sweeps", async () => {
    const net = fakeVenue({ orders: [entry("E1", "BTC"), ethStop], positions: ethPosition });
    const kv = new MemoryKv();
    const cronOn = async (env: Record<string, string | undefined>) => {
      const { app } = await setup({ ...LIVE_ENV, SESSION_END: "09:00", CRON_SECRET: "cs", ...env }, net, kv);
      return (await (await app(new Request("https://desk.example/api/server?__path=/api/cron/session-end", { headers: { authorization: "Bearer cs" } }))).json()) as Record<string, any>;
    };
    const first = await cronOn({ TRADING_ENABLED: undefined });
    expect([first.status, first.unfilled_entries, first.cancelled]).toEqual(["report_only", 1, []]);
    expect(((await kv.get(`agent:session-sweep:${ACCOUNT}`)) as { complete: boolean }).complete).toBe(false);
    const second = await cronOn({});
    expect([second.status, second.cancelled]).toEqual(["swept", ["E1"]]);
    // The note about the open position is written once across both runs.
    expect(second.journal_entry_id).toBe(first.journal_entry_id);
    expect(((await kv.get("agent:journal")) as unknown[]).length).toBe(1);
    expect((await cronOn({})).status).toBe("skipped");
  });
  test("a report-only run with nothing to cancel closes the day", async () => {
    const net = fakeVenue({ orders: [ethStop], positions: ethPosition });
    const { app } = await setup({ ...LIVE_ENV, TRADING_ENABLED: undefined, SESSION_END: "09:00", CRON_SECRET: "cs" }, net);
    const cron = async () => (await (await app(new Request("https://desk.example/api/server?__path=/api/cron/session-end", { headers: { authorization: "Bearer cs" } }))).json()) as Record<string, any>;
    expect((await cron()).status).toBe("report_only");
    expect((await cron()).status).toBe("skipped");
  });
  test("a session end the hourly cron misses before midnight is swept by the first run after it, once", async () => {
    // 23:50 Atlantic/Canary in November is 23:50 UTC; the cron's runs land at 23:07 and 00:07.
    // E1 was placed yesterday afternoon; E2 four minutes after midnight, in today's session; E3 carries no time.
    const net = fakeVenue({ orders: [{ ...entry("E1", "BTC"), createdAt: "2026-11-20T15:00:00Z" }, { ...entry("E2", "SOL"), createdAt: "2026-11-21T00:04:00Z" }, entry("E3", "HYPE"), ethStop], positions: ethPosition });
    let now = Date.parse("2026-11-20T23:07:00Z");
    const { app } = await setup({ ...LIVE_ENV, SESSION_END: "23:50", CRON_SECRET: "cs" }, net, new MemoryKv(), () => now);
    const cron = async () => (await (await app(new Request("https://desk.example/api/server?__path=/api/cron/session-end", { headers: { authorization: "Bearer cs" } }))).json()) as Record<string, any>;
    expect((await cron()).status).toBe("skipped");
    now = Date.parse("2026-11-21T00:07:00Z");
    const late = await cron();
    expect([late.status, late.day, late.cancelled, late.left_for_today]).toEqual(["swept", "2026-11-20", ["E1"], 2]);
    expect(net.orders.filter((o) => o.status === "open").map((o) => o.orderId)).toEqual(["E2", "E3", "S2"]);
    now = Date.parse("2026-11-21T01:07:00Z");
    expect((await cron()).reason).toBe("already swept for 2026-11-20");
    now = Date.parse("2026-11-21T03:07:00Z");
    expect((await cron()).reason).toContain("before the session end");
    // Today's own sweep, after today's session end, takes what the catch-up left.
    now = Date.parse("2026-11-21T23:55:00Z");
    expect((await cron()).cancelled).toEqual(["E2", "E3"]);
  });
  test("a SESSION_END inside the catch-up hours has no catch-up: before it, today's session is open and nothing is swept", async () => {
    const net = fakeVenue({ orders: [{ ...entry("E1", "BTC"), createdAt: "2026-11-20T15:00:00Z" }], positions: [] });
    let now = Date.parse("2026-11-21T00:07:00Z");
    const { app } = await setup({ ...LIVE_ENV, SESSION_END: "01:30", CRON_SECRET: "cs" }, net, new MemoryKv(), () => now);
    const cron = async () => (await (await app(new Request("https://desk.example/api/server?__path=/api/cron/session-end", { headers: { authorization: "Bearer cs" } }))).json()) as Record<string, any>;
    const early = await cron();
    expect([early.status, early.reason]).toEqual(["skipped", expect.stringContaining("before the session end")]);
    expect(net.orders[0]!.status).toBe("open");
    now = Date.parse("2026-11-21T01:37:00Z");
    expect([(await cron()).cancelled, net.orders[0]!.status]).toEqual([["E1"], "cancelled"]);
  });
});

describe("the order gateway: his journal limits bind before a ladder is sent", () => {
  const live = (over: Record<string, unknown> = {}) => btcLadder({ dry_run: false, ...over });
  const lossAt = (ms: number, pnl = -150, coin = "BTC") => ({ tradeId: `T${ms}`, positionId: `P${ms}`, base: coin, realizedPnl: String(pnl), fee: "0", executedAt: new Date(ms).toISOString() });

  test("within the limits: placed as before", async () => {
    const net = fakeVenue();
    const { post } = await setup(LIVE_ENV, net);
    const r = await post("/api/v1/propr/ladder", live());
    expect(r.body.status).toBe("placed");
  });
  test("risk per trade over his cap (0.75% of $25K on BTC): refused, nothing sent", async () => {
    const net = fakeVenue();
    const { post } = await setup(LIVE_ENV, net);
    const r = await post("/api/v1/propr/ladder", live({ risk_pct: 1 }));
    expect(r.body.status).toBe("refused");
    expect((r.body.reasons as string[]).join()).toMatch(/journal limit: risks \$250 at its stop, over the 0.75% cap/);
    expect(net.posts().filter((p) => p.url.endsWith("/orders"))).toHaveLength(0);
  });
  test("open risk: a second 0.5% ladder fits under 1%, a third does not", async () => {
    const net = fakeVenue();
    const { post } = await setup(LIVE_ENV, net);
    expect((await post("/api/v1/propr/ladder", btcLadder({ dry_run: false }))).body.status).toBe("placed");
    expect((await post("/api/v1/propr/ladder", ethLadder({ dry_run: false }))).body.status).toBe("placed");
    const third = await post("/api/v1/propr/ladder", solLadder({ dry_run: false }));
    expect(third.body.status).toBe("refused");
    expect((third.body.reasons as string[]).join()).toMatch(/journal limit: open risk would be/);
  });
  test("cooldown after a loss: refused until it runs out", async () => {
    const net = fakeVenue({ trades: [lossAt(NOW - 10 * 60_000)] });
    const { post } = await setup(LIVE_ENV, net);
    const r = await post("/api/v1/propr/ladder", ethLadder({ dry_run: false }));
    expect(r.body.status).toBe("refused");
    expect((r.body.reasons as string[]).join()).toMatch(/journal limit: cooldown after a loss \(30m\)/);
  });
  test("a coin stopped out within 4h is locked; another coin is not (once the cooldown is over)", async () => {
    const net = fakeVenue({ trades: [lossAt(NOW - 2 * 3_600_000)] });
    const { post } = await setup(LIVE_ENV, net);
    const btc = await post("/api/v1/propr/ladder", live());
    expect(btc.body.status).toBe("refused");
    expect((btc.body.reasons as string[]).join()).toMatch(/BTC locked after a stop-out/);
    expect((await post("/api/v1/propr/ladder", ethLadder({ dry_run: false }))).body.status).toBe("placed");
  });
  test("day stop: down 1.5% of the day-start balance, every entry refused", async () => {
    const net = fakeVenue({ account: { balance: "25000", marginBalance: "25000", totalUnrealizedPnl: "0", startOfDayBalance: "25500" } });
    const { post } = await setup(LIVE_ENV, net);
    const r = await post("/api/v1/propr/ladder", live());
    expect(r.body.status).toBe("refused");
    expect((r.body.reasons as string[]).join()).toMatch(/journal limit: day stop/);
  });
  test("the dry run shows the same refusal", async () => {
    const net = fakeVenue({ trades: [lossAt(NOW - 10 * 60_000)] });
    const { post } = await setup(LIVE_ENV, net);
    const r = await post("/api/v1/propr/ladder", ethLadder());
    expect(r.body.status).toBe("refused");
    expect((r.body.reasons as string[]).join()).toMatch(/cooldown after a loss/);
  });
  test("no target: refused (no R:R without one)", async () => {
    const net = fakeVenue();
    const { post } = await setup(LIVE_ENV, net);
    const r = await post("/api/v1/propr/ladder", live({ targets: [] }));
    expect(r.body.status).toBe("refused");
    expect((r.body.reasons as string[]).join()).toMatch(/a target is required/);
  });
  test("journal store unreadable: refused, nothing sent", async () => {
    class Broken extends MemoryKv {
      override async get(key: string) {
        if (key === "journal") throw new Error("redis down");
        return super.get(key);
      }
    }
    const net = fakeVenue();
    const { post } = await setup(LIVE_ENV, net, new Broken());
    const r = await post("/api/v1/propr/ladder", live());
    expect(r.body.status).toBe("refused");
    expect((r.body.reasons as string[]).join()).toMatch(/journal limits not readable/);
    expect(net.posts().filter((p) => p.url.endsWith("/orders"))).toHaveLength(0);
  });
  test("a lost reply after Propr took the rungs: read back by intentId, reported placed, not unsent", async () => {
    const net = fakeVenue({ lostReply: true });
    const { post } = await setup(LIVE_ENV, net);
    const r = await post("/api/v1/propr/ladder", live());
    expect(r.body.status).toBe("placed");
    expect((r.body.reasons as string[]).join()).toMatch(/the send errored but Propr has its orders/);
    expect(r.body.order_ids).toHaveLength(9);
  });
});
