// Orders and positions from the desk's own screen (src/orders/screen.ts). Propr and Hyperliquid are faked: what matters is
// what reaches the venue, and before the owner's Approve press that is nothing, whatever the account's mode.
import { orderBody, startAlgo } from "../web/src/lib/send.ts";
import { BLANK, bodyOf } from "../web/src/lib/ticket.ts";
import { describe, expect, test } from "bun:test";
import { readAudit } from "../src/core/auth.ts";
import { slipOf } from "../src/engine/approve.ts";
import { proprDeskId } from "../src/engine/modes.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";

const ACCOUNT = "urn:prp-account:T";
const DESK = proprDeskId(ACCOUNT);
const PX: Record<string, number> = { BTC: 90_000, ETH: 3_000 };
type Row = Record<string, any>;
const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });

const ETH = { positionId: "P1", base: "ETH", positionSide: "long", quantity: "1", entryPrice: "3000", markPrice: "3000", status: "open" };
const STOP = { orderId: "S1", type: "stop_market", side: "sell", reduceOnly: true, status: "open", base: "ETH", positionSide: "long", triggerPrice: "2950", quantity: "1" };
const REST = [
  { orderId: "E1", type: "limit", side: "buy", reduceOnly: false, status: "open", base: "BTC", positionSide: "long", price: "84000", quantity: "0.01", orderGroupId: "G1" },
  { orderId: "ES1", type: "stop_market", side: "sell", reduceOnly: true, status: "open", base: "BTC", positionSide: "long", triggerPrice: "83000", quantity: "0.01", orderGroupId: "G1" },
];

function venue(o: { positions?: Row[]; orders?: Row[]; depth?: number } = {}) {
  const orders = (o.orders ?? []).map((x) => ({ ...x }));
  const positions = (o.positions ?? []).map((x) => ({ ...x }));
  const writes: Array<{ path: string; body: Row }> = [];
  let seq = 0;
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Row) : {};
    if (url.host.includes("hyperliquid")) {
      if (body.type === "candleSnapshot") {
        const px = PX[body.req.coin] ?? 1;
        const t0 = Date.now() - 60 * 3_600_000;
        return json(Array.from({ length: 60 }, (_, i) => ({ t: t0 + i * 3_600_000, o: `${px}`, h: `${px * 1.001}`, l: `${px * 0.999}`, c: `${px}`, v: "1" })));
      }
      if (body.type === "allMids") return json(Object.fromEntries(Object.entries(PX).map(([k, v]) => [k, `${v}`])));
      if (body.type === "l2Book") return json({ levels: [-1, 1].map((s) => [1, 2, 3].map((i) => ({ px: `${PX[body.coin]! * (1 + s * i * 0.0005)}`, sz: `${o.depth ?? 100}`, n: 1 }))) });
      return json([{ universe: Object.keys(PX).map((name) => ({ name, maxLeverage: 40, szDecimals: name === "BTC" ? 5 : 4 })) }, Object.values(PX).map((p) => ({ markPx: `${p}`, oraclePx: `${p}`, midPx: `${p}`, funding: "0", openInterest: "1", dayNtlVlm: "1", prevDayPx: `${p}` }))]);
    }
    const path = decodeURIComponent(url.pathname).replace(/^\/v1/, "");
    if (method !== "GET") writes.push({ path, body });
    const page = (rows: Row[]) => json({ data: rows.slice(Number(url.searchParams.get("offset") ?? 0)), total: rows.length });
    if (path === "/leverage-limits/effective") return json({ defaultMax: 5, overrides: {} });
    if (path.startsWith("/health")) return json({ status: "OK", core: "OK" });
    if (path === "/challenge-attempts") return page([{ accountId: ACCOUNT, status: "active", initialBalance: 25_000 }]);
    if (/^\/accounts\/[^/]+$/.test(path)) return json({ balance: "25000", marginBalance: "25000", totalUnrealizedPnl: "0" });
    if (path.endsWith("/positions")) return page(positions);
    if (path.endsWith("/trades")) return page([]);
    if (path.endsWith("/orders") && method === "GET") return page(orders);
    if (path.endsWith("/orders")) {
      const made = (body.orders as Row[]).map((x) => ({ ...x, orderId: `N${++seq}`, orderGroupId: body.orderGroupId, status: x.closePosition ? "filled" : "open", createdAt: new Date().toISOString() }));
      if (made.some((x) => (x as Row).closePosition)) positions.length = 0;
      orders.unshift(...(made as never[]));
      return json({ data: made }, 201);
    }
    const c = /\/orders\/([^/]+)\/cancel$/.exec(path);
    if (c) {
      const x = orders.find((y) => y.orderId === c[1]);
      if (x) x.status = "cancelled";
      return json({}, 201);
    }
    if (path.includes("/margin-config/")) return json({ configId: "c", leverage: "1", marginMode: "cross" });
    return json({ message: `unexpected ${method} ${path}` }, 404);
  }) as typeof fetch;
  return { f, writes, positions, orders };
}

async function desk(mode: "dry" | "approve" | "auto", net = venue({ positions: [ETH], orders: [STOP, ...REST] }), algos = false) {
  const kv = new MemoryKv();
  await kv.set("desk:modes", { v: 1, modes: mode === "dry" ? {} : { [DESK]: mode }, migrated: true });
  if (algos) await kv.set("algo:beat", Date.now());
  const app = createApp({ env: { APP_PASSWORD: "pw", PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true" }, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), agent: { editor: null, fetch: net.f } });
  const origin = "https://desk.example";
  const raw = (path: string, init: RequestInit = {}) => app(new Request(origin + path, { ...init, headers: { host: "desk.example", origin, "content-type": "application/json", ...(init.headers as Record<string, string>) } }));
  const login = await raw("/api/login", { method: "POST", body: JSON.stringify({ password: "pw" }) });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
  const call = async (path: string, body?: unknown) => {
    const r = await raw(path, { method: body === undefined ? "GET" : "POST", headers: { cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: (await r.json()) as Row };
  };
  const proposals = async () => (await call("/api/propr/proposals")).body.items as Row[];
  return { kv, net, raw, call, proposals, cookie };
}

let n = 0;
const id = () => `r${++n}`;
const LIMIT = { account: DESK, coin: "BTC", side: "long", type: "limit", price: 89_000, stop: 87_000, targets: [{ price: 95_000, share: 100 }], risk_usd: 60, leverage: 3 };
/** Every route that asks for something, with a body that passes on its own. */
const ASKS: Array<[string, string, Row]> = [
  ["a limit entry", "/api/orders", { ...LIMIT, coin: "BTC" }],
  ["a ladder", "/api/orders", { ...LIMIT, type: "ladder", rungs: [{ price: 89_000, weight: 1 }, { price: 88_500, weight: 2 }] }],
  ["a market entry", "/api/orders", { ...LIMIT, type: "market", max_slippage_pct: 0.2, price: undefined }],
  ["a cancel", "/api/orders/E1/cancel", { account: DESK }],
  ["a close", "/api/positions/P1/close", { account: DESK, share: 100 }],
  ["a tighter stop", "/api/positions/P1/exits", { account: DESK, stop: 2_970 }],
  ["a target", "/api/positions/P1/exits", { account: DESK, take_profit: 3_200 }],
];
const net = (what: string) => venue(/entry|ladder/.test(what) ? {} : { positions: [ETH], orders: [STOP, ...REST] });

describe("no press sends an order", () => {
  for (const [what, path, body] of ASKS) {
    test(`${what}: a test account only writes it down`, async () => {
      const d = await desk("dry", net(what));
      const r = await d.call(path, { ...body, request_id: id() });
      expect([r.status, ["dry_run", "recorded"].includes(r.body.status)]).toEqual([200, true]);
      expect(await d.proposals()).toHaveLength(0);
      expect(d.net.writes).toEqual([]);
      const row = (await readAudit(d.kv))[0] as Row;
      expect([row.via, row.key_name, row.ok]).toEqual(["web", "You", true]);
    });
    test(`${what}: an account on auto makes one proposal, and a repeat answers the same`, async () => {
      const d = await desk("auto", net(what));
      const request_id = id();
      const r = await d.call(path, { ...body, request_id });
      expect([r.status, r.body.status]).toEqual([202, "proposed"]);
      const again = await d.call(path, { ...body, request_id });
      expect(again.body).toEqual({ ...r.body, repeated: true });
      expect((await d.proposals()).map((p) => p.status)).toEqual(["pending"]);
      expect(d.net.writes).toEqual([]);
    });
    test(`${what}: an account that asks first proposes it, or keeps it where the agents' check refuses one`, async () => {
      const d = await desk("approve", net(what));
      const r = await d.call(path, { ...body, request_id: id() });
      const kept = path.includes("/positions/");
      expect([r.status, r.body.status]).toEqual(kept ? [200, "recorded"] : [202, "proposed"]);
      expect(await d.proposals()).toHaveLength(kept ? 0 : 1);
      expect(d.net.writes).toEqual([]);
    });
  }
  test("a look first does nothing and leaves no line", async () => {
    const d = await desk("auto");
    const r = await d.call("/api/positions/P1/close?preview=1", { account: DESK, share: 100 });
    // Bought and sold at 3,000: only the fees are lost.
    expect(r.body).toMatchObject({ status: "preview", size: 1, fee: 2.7, result: -5.4, stays_open: 0, stop: 2_950 });
    expect(await d.proposals()).toHaveLength(0);
    expect(await readAudit(d.kv)).toHaveLength(0);
    expect(d.net.writes).toEqual([]);
  });
});

describe("who may ask", () => {
  const paths = [...ASKS.map(([, p]) => p), "/api/orders/running/al_1/pause", "/api/positions/P1/trail"];
  test("no session: 401; another site: 403; no request_id: 400", async () => {
    const d = await desk("auto");
    for (const p of paths) {
      const send = (headers: Record<string, string>) => d.raw(p, { method: "POST", body: "{}", headers }).then((r) => r.status);
      expect([p, await send({}), await send({ cookie: d.cookie, origin: "https://elsewhere.example" }), await send({ cookie: d.cookie })]).toEqual([p, 401, 403, 400]);
    }
    for (const p of ["/api/orders/types", "/api/orders/running"]) expect((await d.raw(p)).status).toBe(401);
    expect(d.net.writes).toEqual([]);
  });
});

describe("what is refused", () => {
  test("a stop can't be moved away, on any account", async () => {
    for (const mode of ["dry", "approve", "auto"] as const) {
      const d = await desk(mode);
      const r = await d.call("/api/positions/P1/exits", { account: DESK, stop: 2_900, request_id: id() });
      expect([r.status, r.body.error]).toEqual([409, "A stop only gets tighter: it is at 2950 now."]);
      expect(await d.proposals()).toHaveLength(0);
    }
  });
  test("a position's only stop can't be cancelled", async () => {
    const d = await desk("auto");
    expect((await d.call("/api/orders/S1/cancel", { account: DESK, request_id: id() })).status).toBe(409);
    expect(await d.proposals()).toHaveLength(0);
  });
  test("uneven targets, a part left to hand, and a market order without a most", async () => {
    const d = await desk("auto", venue());
    const ask = (x: Row) => d.call("/api/orders", { ...LIMIT, ...x, request_id: id() }).then((r) => r.status);
    expect(await ask({ targets: [{ price: 95_000, share: 70 }, { price: 97_000, share: 30 }] })).toBe(409);
    expect(await ask({ rest_by_hand: true })).toBe(409);
    expect(await ask({ type: "market", price: undefined })).toBe(400);
  });
  test("half a ladder: one order, one price, or fewer than it says, on any account and as a look first", async () => {
    const [a, b] = [{ price: 89_000, weight: 1 }, { price: 88_500, weight: 1 }];
    for (const mode of ["dry", "approve", "auto"] as const) {
      const d = await desk(mode, venue());
      for (const path of ["/api/orders", "/api/orders?preview=1"])
        for (const x of [{ rungs: [a] }, { rungs: [] }, {}, { rungs: [a, a] }, { rungs: [a, b], orders: 3 }]) {
          const r = await d.call(path, { ...LIMIT, type: "ladder", ...x, request_id: id() });
          expect([r.status, String(r.body.error)]).toEqual([400, expect.stringContaining("Nothing was sent.")]);
        }
      expect((await d.call("/api/orders", { ...LIMIT, type: "ladder", rungs: [a, b], orders: 2, request_id: id() })).status).toBe(mode === "dry" ? 200 : 202);
      expect(await d.proposals()).toHaveLength(mode === "dry" ? 0 : 1);
      expect(d.net.writes).toEqual([]);
    }
  });
  test("a position or order that is gone", async () => {
    const d = await desk("auto");
    expect((await d.call("/api/positions/P9/close", { account: DESK, request_id: id() })).status).toBe(404);
    expect((await d.call("/api/orders/E9/cancel", { account: DESK, request_id: id() })).status).toBe(404);
  });
});

describe("post-only", () => {
  const LADDER = { ...LIMIT, type: "ladder", rungs: [{ price: 89_000, weight: 1 }, { price: 88_500, weight: 2 }] };
  test("is listed for a limit and a ladder, and refused for the rest", async () => {
    const d = await desk("approve", venue(), true);
    expect(((await d.call("/api/orders/types")).body.types as Row[]).filter((t) => t.post_only).map((t) => t.id)).toEqual(["limit", "ladder"]);
    for (const x of [{ type: "market", price: undefined, max_slippage_pct: 0.2 }, { type: "twap", price: undefined, minutes: 60 }, { post_only: "maybe" }])
      expect((await d.call("/api/orders", { ...LIMIT, post_only: true, ...x, request_id: id() })).status).toBe(400);
    expect(await d.proposals()).toHaveLength(0);
  });
  for (const [what, body] of [["a limit", LIMIT], ["a ladder", LADDER]] as const)
    test(`${what} waits for the owner and then goes out as GTX`, async () => {
      const d = await desk("approve", venue());
      const r = await d.call("/api/orders", { ...body, post_only: true, request_id: id() });
      expect([r.status, r.body.status]).toEqual([202, "proposed"]);
      expect(d.net.writes).toEqual([]);
      const [p] = await d.proposals();
      expect(p!.intent.postOnly).toBe(true);
      expect((await d.call(`/api/propr/proposals/${p!.id}/approve`, {})).body.proposal.status).toBe("placed");
      const sent = d.net.writes.filter((w) => w.path.endsWith("/orders")).flatMap((w) => w.body.orders as Row[]);
      expect(sent.map((o) => `${o.type} ${o.timeInForce}`)).toEqual(Array(body === LIMIT ? 1 : 2).fill(["limit GTX", "stop_market GTC", "take_profit_market GTC"]).flat());
    });
  test("past the price it is refused, where a plain limit passes", async () => {
    const d = await desk("approve", venue());
    const at = { ...LIMIT, price: 90_010 };
    const r = await d.call("/api/orders", { ...at, post_only: true, request_id: id() });
    expect(JSON.stringify(r.body)).toContain("post_only_rests");
    expect(await d.proposals()).toHaveLength(0);
    expect((await d.call("/api/orders", { ...at, request_id: id() })).status).toBe(202);
  });
  test("the same trade without it is another order to approve", async () => {
    const d = await desk("approve", venue());
    await d.call("/api/orders", { ...LIMIT, request_id: id() });
    await d.call("/api/orders", { ...LIMIT, post_only: true, request_id: id() });
    expect((await d.proposals()).map((p) => [p.status, p.intent.postOnly === true])).toEqual([["pending", true], ["superseded", false]]);
  });
});

describe("the ones the server works over time", () => {
  test("off: listed as not switched on, and refused", async () => {
    const d = await desk("auto", venue());
    const types = (await d.call("/api/orders/types")).body.types as Row[];
    expect(types.filter((t) => t.available).map((t) => t.id)).toEqual(["limit", "ladder", "market"]);
    expect(types.find((t) => t.id === "twap")!.why).toBe("Not switched on yet");
    expect((await d.call("/api/orders", { ...LIMIT, type: "twap", price: undefined, minutes: 60, request_id: id() })).status).toBe(409);
  });
  test("on: one proposal for the whole of it", async () => {
    const d = await desk("auto", venue(), true);
    const r = await d.call("/api/orders", { ...LIMIT, type: "twap", price: undefined, minutes: 60, request_id: id() });
    expect([r.status, r.body.status]).toEqual([202, "proposed"]);
    expect((await d.call("/api/orders/running")).body.algos).toEqual([]);
    expect(d.net.writes).toEqual([]);
  });
  for (const type of ["limit", "ladder", "market", "stop", "twap", "vwap", "pov", "chase", "iceberg", "swarm"])
    test(`the page's own ${type} is one the server takes`, async () => {
      const d = await desk("approve", venue(), true);
      const rungs = type === "ladder" ? [{ price: "89000", size: "0.01" }, { price: "88500", size: "0.02" }] : [{ price: type === "stop" ? "91000" : "89000", size: "0.03" }];
      const f = { ...BLANK, ladder: rungs, stop: "87000", targets: [{ price: "105000", share: "100" }], algo: startAlgo(type) };
      const r = await d.call("/api/orders", { ...orderBody(f, bodyOf(f, "propr", "BTC"), { type, account: DESK, riskUsd: 60, leverage: 1.4 }), request_id: id() });
      // The stub has no week of volume, which is asked for once the order itself was read.
      if (type === "vwap") expect(r.body.error).toContain("half-hour volume");
      else expect([r.status, r.body.status]).toEqual([202, "proposed"]);
      expect(d.net.writes).toEqual([]);
    });
  test("part of a position waits for the loop on auto, and is written down on a test account", async () => {
    const d = await desk("auto");
    expect((await d.call("/api/positions/P1/close", { account: DESK, share: 50, request_id: id() })).status).toBe(409);
    expect((await d.call("/api/positions/P1/close?preview=1", { account: DESK, share: 50 })).body).toMatchObject({ size: 0.5, stays_open: 0.5, blocked: expect.stringContaining("not switched on yet") });
    expect((await (await desk("dry")).call("/api/positions/P1/close", { account: DESK, share: 50, request_id: id() })).body.status).toBe("recorded");
  });
});

describe("a trailing stop on a position", () => {
  const path = "/api/positions/P1/trail";
  test("the server's loop off: it says so on every account, shows what it would be, and starts nothing", async () => {
    for (const mode of ["dry", "approve", "auto"] as const) {
      const d = await desk(mode);
      expect(((await d.call("/api/orders/types")).body.types as Row[]).find((t) => t.id === "trail")).toMatchObject({ available: false, why: "Not switched on yet" });
      expect((await d.call(`${path}?preview=1`, { account: DESK, percent: 2 })).body).toMatchObject({ price: 3_000, stop: 2_950, trail: { price: 2_940 }, blocked: expect.stringContaining("can't be used yet") });
      const r = await d.call(path, { account: DESK, percent: 2, request_id: id() });
      expect([r.status, String(r.body.error)]).toEqual([409, expect.stringContaining("can't be used yet")]);
      expect(await d.proposals()).toHaveLength(0);
      expect(d.net.writes).toEqual([]);
    }
  });
  test("one distance, within the price", async () => {
    const d = await desk("auto", undefined, true);
    const ask = (x: Row) => d.call(path, { account: DESK, ...x, request_id: id() }).then((r) => r.status);
    expect([await ask({}), await ask({ percent: 2, usd: 50 }), await ask({ percent: 100 }), await ask({ usd: 3_000 }), await ask({ percent: -1 })]).toEqual([400, 400, 400, 400, 400]);
    expect(await d.proposals()).toHaveLength(0);
  });
  test("on: written down on a test account and on one that asks first, one proposal on auto", async () => {
    for (const mode of ["dry", "approve", "auto"] as const) {
      const d = await desk(mode, undefined, true);
      const r = await d.call(path, { account: DESK, usd: 60, request_id: id() });
      expect(r.body.status).toBe(mode === "auto" ? "proposed" : "recorded");
      expect((await d.call("/api/orders/running")).body.algos).toEqual([]);
      expect(d.net.writes).toEqual([]);
    }
  });
  test("Approve starts it, a second one is refused, and one approved with the loop gone does nothing", async () => {
    const d = await desk("auto", undefined, true);
    const approve = async () => (await d.call(`/api/propr/proposals/${(await d.proposals())[0]!.id}/approve`, {})).body.proposal as Row;
    await d.call(path, { account: DESK, percent: 2, request_id: id() });
    await d.kv.set("algo:beat", 1);
    expect((await approve()).status).toBe("refused");
    await d.kv.set("algo:beat", Date.now());
    await d.call(path, { account: DESK, percent: 2, request_id: id() });
    expect((await approve()).status).toBe("placed");
    expect((await d.call("/api/orders/running")).body.algos).toMatchObject([{ symbol: "ETH", reduce_only: true, triggers_at: 2_940, words: "market, 2% behind the best price since it was set" }]);
    expect((await d.call(path, { account: DESK, percent: 3, request_id: id() })).status).toBe(409);
    // It waits on the server: the exchange heard nothing, and the stop there stays.
    expect(d.net.writes).toEqual([]);
  });
});

describe("the Approve press", () => {
  const press = async (d: Awaited<ReturnType<typeof desk>>, path: string, body: Row) => {
    const r = await d.call(path, { ...body, request_id: id() });
    expect(r.body.status).toBe("proposed");
    return (await d.call(`/api/propr/proposals/${(await d.proposals())[0]!.id}/approve`, {})).body.proposal as Row;
  };
  test("a close goes out reduce-only, a cancel takes the one order off", async () => {
    const d = await desk("auto");
    expect((await press(d, "/api/positions/P1/close", { account: DESK })).status).toBe("placed");
    expect(d.net.writes.find((w) => w.path.endsWith("/orders"))!.body.orders).toMatchObject([{ type: "market", side: "sell", reduceOnly: true, quantity: "1" }]);
    const c = await desk("approve");
    expect((await press(c, "/api/orders/E1/cancel", { account: DESK })).status).toBe("placed");
    expect(c.net.orders.find((o) => o.orderId === "E1")!.status).toBe("cancelled");
  });
  test("a stop: the new one goes in before the old one comes off", async () => {
    const d = await desk("auto");
    expect((await press(d, "/api/positions/P1/exits", { account: DESK, stop: 2_970 })).status).toBe("placed");
    expect(d.net.writes.map((w) => (w.path.endsWith("/orders") ? w.body.orders[0].triggerPrice : w.path.split("/").at(-2)))).toEqual(["2970", "S1"]);
  });
  test("an account put back to test meanwhile, or a position that is gone, sends nothing", async () => {
    const d = await desk("auto");
    await d.call("/api/positions/P1/close", { account: DESK, request_id: id() });
    await d.kv.set("desk:modes", { v: 1, modes: {}, migrated: true });
    const [p] = await d.proposals();
    expect((await d.call(`/api/propr/proposals/${p!.id}/approve`, {})).body.proposal.status).toBe("refused");
    const g = await desk("auto");
    await g.call("/api/positions/P1/close", { account: DESK, request_id: id() });
    g.net.positions[0]!.positionId = "P2";
    expect((await g.call(`/api/propr/proposals/${(await g.proposals())[0]!.id}/approve`, {})).body.proposal.status).toBe("refused");
    expect([...d.net.writes, ...g.net.writes]).toEqual([]);
  });
  test("a market order that would slip more than its most stays pending", async () => {
    const d = await desk("auto", venue({ depth: 0.0001 }));
    const p = await press(d, "/api/orders", { ...LIMIT, type: "market", price: undefined, max_slippage_pct: 0.1 });
    expect(p.status).toBe("pending");
    expect(d.net.writes).toEqual([]);
  });
  test("slippage is counted from the best price", () => {
    const book = { bids: [{ px: 99, sz: 1 }], asks: [{ px: 100, sz: 1 }, { px: 102, sz: 1 }] };
    expect(slipOf(book, "long", 2)).toBeCloseTo(1);
    expect(slipOf(book, "short", 1)).toBe(0);
    expect(slipOf(book, "long", 3)).toBeNull();
  });
});
