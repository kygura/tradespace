// Execution safety on the agent path (REST and MCP): the cases an audit found failing open. Propr and Hyperliquid are
// faked; the fake keeps the orders it is sent, so a second call sees what the first one placed.
import { describe, expect, test } from "bun:test";
import { KeyStore, audit, readAudit } from "../src/core/auth.ts";
import type { EditFn } from "../src/core/editor.ts";
import { InputError, parseDryRun } from "../src/core/risk.ts";
import { ENGINE_ID_BUCKET_MS, isEngineId } from "../src/engine/orders.ts";
import type { Features, Idea, Report } from "../src/types.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { proprDeskId, setMode } from "../src/engine/modes.ts";

const NOW = Date.UTC(2026, 10, 18, 10, 0);
const ACCOUNT = "urn:prp-account:T";
const LIVE_ENV = { PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true" };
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
      // The hourly bars the engine's stop-distance check reads (an ATR of about 0.2% of the price).
      if ((body as { type?: string } | undefined)?.type === "candleSnapshot") {
        const px = COINS[(body as { req: { coin: string } }).req.coin] ?? 1;
        const t0 = (opts.clock?.() ?? NOW) - 60 * 3_600_000;
        return ok(Array.from({ length: 60 }, (_, i) => ({ t: t0 + i * 3_600_000, o: String(px), h: String(px * 1.001), l: String(px * 0.999), c: String(px), v: "1" })));
      }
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

/** The account's "auto" in the mode store (src/engine/modes.ts): these suites test what a sent ladder, cancel or close does
 * (approval mode only proposes: test/agent-approvals.test.ts; dry sends nothing: test/propr-accounts.test.ts). Written as
 * a store that has been set before, so a desk settings row that cannot be read does not decide it. */
async function autoMode(kv: MemoryKv) {
  await kv.set("desk:modes", { v: 1, modes: { [proprDeskId(ACCOUNT)]: "auto" }, migrated: true });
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
  { orderId: "E1", type: "limit", intentId: "0123456789AGT0000000000000", reduceOnly: false, status: "open", base: "BTC", positionSide: "long", price: "84000", quantity: "0.01", orderGroupId: "G1" },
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

describe("agent ladders under the executor's account guards", () => {
  const reasons = (b: Record<string, any>) => (b.reasons as string[]).join("; ");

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
    expect(reasons((await post("/api/v1/propr/ladder", btcLadder({ range_low: 88_950, range_high: 89_000, stop: 88_900 }))).body)).toMatch(/stop_distance_min_pct/);
    expect(reasons((await post("/api/v1/propr/ladder", btcLadder({ stop: 80_000 }))).body)).toMatch(/stop_distance_max_pct/);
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
    expect(acct.guards).toMatchObject({ trading_enabled: true, kill_switch: true, live_orders_allowed: false });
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
    ["unreadable desk settings", {}, async () => new NoSettingsKv(), 422],
  ];
  for (const [name, extra, store, ladderStatus] of cases) {
    test(`${name}: ladders are refused, dry runs too; cancel, close and the account read still work`, async () => {
      const net = venue();
      const { post, call, tradeKey } = await setup({ ...LIVE_ENV, ...extra }, net, await store());
      for (const dry_run of [true, false]) {
        const lad = await post("/api/v1/propr/ladder", solLadder({ dry_run }));
        expect([dry_run, lad.status]).toEqual([dry_run, ladderStatus]);
        expect(JSON.stringify(lad.body)).toMatch(name === "unreadable desk settings" ? /Storage error/ : /kill switch/);
      }
      // The engine reads the account before it refuses; it writes nothing.
      expect(net.sent.filter((s) => s.url.includes("propr.xyz") && s.method !== "GET")).toHaveLength(0);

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
      expect([JSON.stringify(doc), lad.status]).toEqual([JSON.stringify(doc), 422]);
      expect(JSON.stringify(lad.body)).toMatch(/profile_ready|settings/);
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

describe("no account id is named by the server: every active account is read from Propr's challenge attempts", () => {
  test("a live ladder needs no PROPR_ACCOUNT_ID; with no active account it is refused and nothing is sent; cancel and close act on the one active account", async () => {
    const net = fakeVenue({ orders: [...restingBtc, ethStop], positions: ethPosition });
    const { post } = await setup({ PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true" }, net);
    expect((await post("/api/v1/propr/ladder", solLadder())).body.status).toBe("dry_run");
    const live = await post("/api/v1/propr/ladder", solLadder({ dry_run: false }));
    expect([live.status, live.body.status]).toEqual([200, "placed"]);
    // Exactly one active account: a cancel or close needs no name.
    for (const [path, body] of [["/api/v1/propr/cancel", { symbol: "BTC" }], ["/api/v1/propr/close", { symbol: "ETH" }]] as const) {
      const d = await post(path, body);
      expect([d.body.status, d.body.desk_account]).toEqual(["dry_run", "propr-t"]);
    }
    expect((await post("/api/v1/propr/cancel", { symbol: "BTC", dry_run: false })).body.status).toBe("cancelled");
    expect((await post("/api/v1/propr/close", { symbol: "ETH", dry_run: false })).status).toBe(200);
    const none = fakeVenue({ attempts: [] });
    const bare = await setup({ PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true" }, none);
    const refused = await bare.post("/api/v1/propr/ladder", solLadder({ dry_run: false }));
    expect(refused.status).toBe(422);
    expect(none.posts()).toHaveLength(0);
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

  // The engine shrinks a ladder to the room that is left instead of refusing it (a shortfall below the minimum order is
  // the refusal), so five ladders in a row are all placed, each smaller than the one before once the room runs short.
  const risks = (rows: Array<Record<string, any>>) => rows.map((b) => b.plan?.riskUsd as number);

  test("five REST calls at once: the account is read, checked and traded one call at a time, so each sees the last one's risk", async () => {
    const net = fakeVenue();
    const { post } = await setup(ENV, net, await loose());
    const out = await Promise.all(five().map((b) => post("/api/v1/propr/ladder", b)));
    expect(out.filter((r) => r.body.status === "placed")).toHaveLength(5);
    const r = risks(out.map((o) => o.body)).sort((a, b) => b - a);
    // Side by side every one of them would have seen an empty account and been sized at about $114.
    expect(r[0]!).toBeLessThanOrEqual(125);
    expect(r[4]!).toBeLessThan(r[0]! - 10);
    expect(net.posts().filter((p) => p.url.endsWith("/orders"))).toHaveLength(15);
  });
  test("one MCP batch of five: run in order, each later one is cut to the room the earlier ones left", async () => {
    const net = fakeVenue();
    const { mcp } = await setup(ENV, net, await loose());
    const out = (await mcp(five().map((b, i) => toolCall(i + 1, "propr_place_ladder", b)))) as Array<{ id: number; result: { content: Array<{ text: string }> } }>;
    const bodies = [1, 2, 3, 4, 5].map((id) => JSON.parse(out.find((o) => o.id === id)!.result.content[0]!.text) as Record<string, any>);
    expect(bodies.map((b) => b.status)).toEqual(["placed", "placed", "placed", "placed", "placed"]);
    const r = risks(bodies);
    expect(r[2]!).toBeLessThan(r[1]!);
    expect(r[3]!).toBeLessThan(r[2]!);
    expect(r[4]!).toBeLessThan(r[3]!);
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

  test("the same ladder inside the engine's id window (15 minutes) carries the same ids, whoever sends it and whatever the reason says", async () => {
    const first = ids(await at(NOW, btcLadder()));
    expect(first).toHaveLength(12);
    expect(first.every((id) => isEngineId(id))).toBe(true);
    expect(new Set(first).size).toBe(12);
    expect(ids(await at(NOW + 1, btcLadder()))).toEqual(first);
    expect(ids(await at(NOW + ENGINE_ID_BUCKET_MS - 1, btcLadder({ reason: "sent again", dry_run: true })))).toEqual(first);
    // Another trade, or the next window, is another set of ids.
    expect(ids(await at(NOW + 1, btcLadder({ stop: 86_800 })))).not.toEqual(first);
    expect(ids(await at(NOW + ENGINE_ID_BUCKET_MS, btcLadder()))).not.toEqual(first);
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
  const entry = (id: string, base: string) => ({ orderId: id, type: "limit", intentId: "0123456789AGT0000000000000", reduceOnly: false, status: "open", base, positionSide: "long", price: "1", quantity: "1", orderGroupId: `G-${id}` });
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
  test("risk per trade: the request is a cap, sized under the tightest limit (a 1% request is placed at the 0.5% the desk and executor allow, never over)", async () => {
    const net = fakeVenue();
    const { post } = await setup(LIVE_ENV, net);
    const r = await post("/api/v1/propr/ladder", live({ risk_pct: 1 }));
    expect(r.body.status).toBe("placed");
    expect(r.body.plan.riskUsd).toBeLessThanOrEqual(125);
    expect(r.body.plan.riskUsd).toBeGreaterThan(100);
  });
  test("open risk: the ladders together stay under his 1% of the account; the third is cut to what is left", async () => {
    const net = fakeVenue();
    const { post, kv } = await setup(LIVE_ENV, net);
    await kv.set("journal", { gate: { limits: { sameSideRisk: 1 }, pending: null, updatedAt: null } });
    const a = await post("/api/v1/propr/ladder", btcLadder({ dry_run: false }));
    const b = await post("/api/v1/propr/ladder", ethLadder({ dry_run: false }));
    const c = await post("/api/v1/propr/ladder", solLadder({ dry_run: false }));
    expect([a.body.status, b.body.status, c.body.status]).toEqual(["placed", "placed", "placed"]);
    const total = [a, b, c].reduce((t, x) => t + (x.body.plan.riskUsd as number), 0);
    expect(total).toBeLessThanOrEqual(250.01);
    expect(c.body.plan.riskUsd).toBeLessThan(b.body.plan.riskUsd);
  });
  test("one direction: three longs stop at 0.75% together, so the third has no room left", async () => {
    const { post } = await setup(LIVE_ENV, fakeVenue());
    const out = [];
    for (const l of [btcLadder, ethLadder, solLadder]) out.push((await post("/api/v1/propr/ladder", l({ dry_run: false }))).body);
    const sent = out.filter((b) => b.status === "placed");
    expect(sent.length).toBe(2);
    expect(sent.reduce((t, b) => t + (b.plan.riskUsd as number), 0)).toBeLessThanOrEqual(187.51);
    expect(JSON.stringify(out[2])).toContain("same-direction cap");
  });
  test("day stop: down 1.5% of the day-start balance, every entry refused", async () => {
    const net = fakeVenue({ account: { balance: "25000", marginBalance: "25000", totalUnrealizedPnl: "0", startOfDayBalance: "25500" } });
    const { post } = await setup(LIVE_ENV, net);
    const r = await post("/api/v1/propr/ladder", live());
    expect(r.body.status).toBe("refused");
    expect((r.body.reasons as string[]).join()).toMatch(/journal_day_stop/);
  });
  test("no target: refused (no R:R without one)", async () => {
    const net = fakeVenue();
    const { post } = await setup(LIVE_ENV, net);
    const r = await post("/api/v1/propr/ladder", live({ targets: [] }));
    expect(r.body.status).toBe("refused");
    expect((r.body.reasons as string[]).join()).toMatch(/targets_present/);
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
    expect((r.body.reasons as string[]).join()).toMatch(/journal limits not readable|profile_ready/);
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

describe("one agent call reaches every active account, each sized to its own balance", () => {
  const SMALL = "urn:prp-account:SMALL0001";
  const BIG = "urn:prp-account:BIG000002";
  const attempts = [
    { accountId: SMALL, status: "active", initialBalance: 25000 },
    { accountId: BIG, status: "active", initialBalance: 100000 },
  ];
  /** Each account's own balance: the venue answers `/accounts/<id>` by id. */
  function sized(net: ReturnType<typeof fakeVenue>) {
    const inner = net.f;
    net.f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = decodeURIComponent(new URL(String(input instanceof Request ? input.url : input)).pathname);
      if (/\/accounts\/[^/]+$/.test(path) && String(input).includes("propr")) {
        const b = path.includes("BIG") ? "100000" : "25000";
        return new Response(JSON.stringify({ balance: b, marginBalance: b, totalUnrealizedPnl: "0" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      // The venue's order list is one for all accounts; each account reads back only its own.
      const res = await inner(input, init);
      if (/\/accounts\/[^/]+\/orders$/.test(path) && (init?.method ?? "GET") === "GET") {
        const id = decodeURIComponent(path.split("/accounts/")[1]!.split("/")[0]!);
        const body = (await res.clone().json()) as { data?: Array<{ accountId?: string }> };
        if (Array.isArray(body.data)) return new Response(JSON.stringify({ ...body, data: body.data.filter((o) => !o.accountId || o.accountId === id) }), { status: res.status, headers: { "content-type": "application/json" } });
      }
      return res;
    }) as typeof fetch;
  }

  test("a live call without `accounts` places on both, with a different quantity on the larger account", async () => {
    const net = fakeVenue({ attempts });
    sized(net);
    const kv = new MemoryKv();
    const { post } = await setup(LIVE_ENV, net, kv);
    for (const id of [SMALL, BIG]) await setMode(kv, NOW, proprDeskId(id), "auto");
    const r = await post("/api/v1/propr/ladder", btcLadder({ dry_run: false }));
    expect(r.status).toBe(200);
    const accts = r.body.accounts as Array<Record<string, any>>;
    expect(accts.map((a) => a.accountId).sort()).toEqual([proprDeskId(BIG), proprDeskId(SMALL)].sort());
    const qty = (id: string) => accts.find((a) => a.accountId === proprDeskId(id))!.plan.qty as number;
    expect(qty(BIG)).toBeGreaterThan(qty(SMALL) * 3);
    // The venue got one entry batch per account, in the account's own path.
    const paths = net.posts().map((p) => decodeURIComponent(new URL(p.url).pathname));
    expect(paths.some((p) => p.includes(SMALL))).toBe(true);
    expect(paths.some((p) => p.includes(BIG))).toBe(true);
  });

  test("naming one account reaches only that one: nothing is sent on the other", async () => {
    const net = fakeVenue({ attempts });
    sized(net);
    const kv = new MemoryKv();
    const { post } = await setup(LIVE_ENV, net, kv);
    for (const id of [SMALL, BIG]) await setMode(kv, NOW, proprDeskId(id), "auto");
    const r = await post("/api/v1/propr/ladder", btcLadder({ dry_run: false, accounts: [proprDeskId(SMALL)] }));
    expect(r.status).toBe(200);
    expect((r.body.accounts as Array<Record<string, any>>).map((a) => a.accountId)).toEqual([proprDeskId(SMALL)]);
    const paths = net.posts().map((p) => decodeURIComponent(new URL(p.url).pathname));
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every((p) => p.includes(SMALL))).toBe(true);
    // A name that is no active account is refused in the answer, nothing placed on either.
    const before = net.posts().length;
    const bad = await post("/api/v1/propr/ladder", btcLadder({ dry_run: false, accounts: ["propr-nosuch00"] }));
    expect(bad.status).toBe(422);
    expect(net.posts().length).toBe(before);
  });

  test("a risk request is a cap per account: the same $ amount is asked of each, the smaller account is not pushed past it", async () => {
    const net = fakeVenue({ attempts });
    sized(net);
    const kv = new MemoryKv();
    const { post } = await setup(LIVE_ENV, net, kv);
    for (const id of [SMALL, BIG]) await setMode(kv, NOW, proprDeskId(id), "auto");
    const r = await post("/api/v1/propr/ladder", btcLadder({ dry_run: true, risk_pct: undefined, total_risk_usd: 100 }));
    for (const a of r.body.accounts as Array<Record<string, any>>) expect(a.plan.riskUsd).toBeLessThanOrEqual(100.01);
  });
});

describe("an account Propr gives no starting balance for is exit-only", () => {
  const bare = [{ accountId: ACCOUNT, status: "active" }];
  test("a ladder is refused with the reason and nothing is sent; cancel, close and the account view still work", async () => {
    const net = fakeVenue({ attempts: bare, orders: [...restingBtc, ethStop], positions: ethPosition });
    const { post, call, tradeKey } = await setup(LIVE_ENV, net);
    // Unnamed, it is no account an entry can run on; named, it is refused with the reason.
    const none = await post("/api/v1/propr/ladder", btcLadder({ dry_run: false }));
    expect([none.status, none.body.status]).toEqual([422, "refused"]);
    const lad = await post("/api/v1/propr/ladder", btcLadder({ dry_run: false, accounts: [proprDeskId(ACCOUNT)] }));
    expect(lad.status).toBe(422);
    expect(JSON.stringify(lad.body)).toMatch(/starting balance/i);
    expect(net.posts()).toHaveLength(0);
    // Exits need no starting balance.
    expect((await post("/api/v1/propr/cancel", { symbol: "BTC", dry_run: false })).body.status).toBe("cancelled");
    expect((await post("/api/v1/propr/close", { symbol: "ETH", dry_run: false })).status).toBe(200);
    const view = await call("/api/v1/propr/account", tradeKey);
    expect(view.status).toBe(200);
  });
});
