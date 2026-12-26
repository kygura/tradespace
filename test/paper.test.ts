// The paper account: the book's fill rules, and the whole path through the agent API (engine, gateway, checks) on it.
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/journal/app.ts";
import { KeyStore } from "../src/core/auth.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { MODES_KEY } from "../src/engine/modes.ts";
import { ProprClient, type ProprOrderRequest } from "../src/exec/propr.ts";
import { barFor, PAPER_ACCOUNT, paperVenue } from "../src/paper/venue.ts";
import { paperKv } from "../src/paper/kv.ts";
import { PAPER_ID } from "../src/paper/index.ts";
import { walk } from "../src/paper/book.ts";

const T0 = Date.UTC(2026, 10, 18, 10, 0);
const MIN = 60_000;
type B = { t: number; o: number; h: number; l: number; c: number };

/** Hyperliquid with a book around `mid` and the 1m bars given; every other call is recorded. */
function market(mid = 90_000) {
  const st = { now: T0, mid, bars: [] as B[], down: false, sent: [] as string[], limits: 0 };
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const ok = (x: unknown) => new Response(JSON.stringify(x), { headers: { "content-type": "application/json" } });
    if (url.endsWith("/leverage-limits/effective")) {
      st.limits++;
      expect(JSON.stringify(init?.headers ?? {})).not.toMatch(/api-key/i);
      return ok({ defaultMax: 2, overrides: { BTC: 5 } });
    }
    if (!url.includes("hyperliquid")) {
      st.sent.push(url);
      return new Response("{}", { status: 500 });
    }
    if (st.down) return new Response("{}", { status: 400 });
    const b = JSON.parse(String(init?.body)) as { type: string; req?: { interval: string; startTime: number } };
    if (b.type === "l2Book") return ok({ levels: [[{ px: String(st.mid - 5), sz: "50" }], [{ px: String(st.mid + 5), sz: "50" }]] });
    if (b.type === "allMids") return ok({ BTC: String(st.mid) });
    if (b.type === "candleSnapshot") {
      if (b.req!.interval !== "1m") return ok(Array.from({ length: 60 }, (_, i) => ({ t: st.now - (60 - i) * 3_600_000, o: "90000", h: "90090", l: "89910", c: "90000", v: "1" })));
      const rows = [...st.bars, { t: Math.floor(st.now / MIN) * MIN, o: st.mid, h: st.mid, l: st.mid, c: st.mid }].filter((x) => x.t >= b.req!.startTime - MIN && x.t <= st.now);
      return ok(rows.map((x) => ({ t: x.t, o: String(x.o), h: String(x.h), l: String(x.l), c: String(x.c), v: "1" })));
    }
    return ok([{ universe: [{ name: "BTC", maxLeverage: 40, szDecimals: 5 }] }, [{ markPx: String(st.mid), oraclePx: String(st.mid), funding: "0", openInterest: "1", dayNtlVlm: "1", prevDayPx: String(st.mid) }]]);
  }) as typeof fetch;
  /** One bar `minutes` after the last one (or the start), then the clock moves past it and the price stays at its close. */
  const bar = (h: number, l: number, o = st.mid, c = st.mid) => {
    const t = Math.floor(st.now / MIN) * MIN + MIN;
    st.bars.push({ t, o, h, l, c });
    st.mid = c;
    st.now = t + MIN + 10_000;
  };
  return { st, f, bar };
}

let n = 0;
const order = (o: Partial<ProprOrderRequest>): ProprOrderRequest => ({ accountId: PAPER_ACCOUNT, intentId: `i${++n}`, exchange: "hyperliquid", type: "limit", side: "buy", positionSide: "long", productType: "perp", timeInForce: "GTC", asset: "BTC", base: "BTC", quote: "USDC", quantity: "0.01", reduceOnly: false, closePosition: false, ...o });
const exit = (o: Partial<ProprOrderRequest>) => order({ side: "sell", reduceOnly: true, ...o });
const bracket = (entry: Partial<ProprOrderRequest>, stop = 88_000, target = 95_000) => ({ orderGroupId: `g${++n}`, orders: [order(entry), exit({ type: "stop_market", triggerPrice: String(stop) }), exit({ type: "take_profit_market", triggerPrice: String(target) })] });

async function venue(mid?: number) {
  const m = market(mid);
  const kv = paperKv(new MemoryKv(), PAPER_ID);
  const v = paperVenue({ kv, fetch: m.f, now: () => m.st.now });
  const client = new ProprClient("paper", undefined, v.fetch);
  await client.setLeverage(PAPER_ACCOUNT, "x", "BTC", 5);
  const read = async () => {
    const [positions, orders, trades, acct] = [await client.positions(PAPER_ACCOUNT), await client.orders(PAPER_ACCOUNT), await client.trades(PAPER_ACCOUNT), await client.account(PAPER_ACCOUNT)];
    return { positions, orders, trades, acct, open: orders.filter((o) => o.status === "open") };
  };
  return { ...m, kv, v, client, read };
}

describe("paper book: how bars fill orders", () => {
  test("a limit fills when price trades through it, not on a touch; its exits wait for it", async () => {
    const x = await venue();
    await x.client.createOrders(PAPER_ACCOUNT, bracket({ price: "89500" }));
    x.bar(90_050, 89_500);
    expect((await x.read()).positions).toHaveLength(0);
    x.bar(90_050, 89_499);
    const r = await x.read();
    expect(r.positions[0]).toMatchObject({ quantity: "0.01", entryPrice: "89500", positionSide: "long" });
    expect(r.open.map((o) => o.type).sort()).toEqual(["stop_market", "take_profit_market"]);
  });
  test("the bar an entry fills in counts its stop, not its target", async () => {
    const a = await venue();
    await a.client.createOrders(PAPER_ACCOUNT, bracket({ price: "89500" }));
    a.bar(96_000, 89_000);
    expect((await a.read()).positions).toHaveLength(1);
    const b = await venue();
    await b.client.createOrders(PAPER_ACCOUNT, bracket({ price: "89500" }));
    b.bar(90_000, 87_000);
    const r = await b.read();
    expect(r.positions).toHaveLength(0);
    expect(r.trades).toHaveLength(2);
    expect(r.open).toHaveLength(0);
  });
  test("a stop and a target in one bar: the stop; opened beyond it: the open, with slippage", async () => {
    const x = await venue();
    await x.client.createOrders(PAPER_ACCOUNT, bracket({ type: "market", timeInForce: "IOC" }));
    x.bar(96_000, 87_000, 87_500);
    const r = await x.read();
    expect(r.positions).toHaveLength(0);
    expect(Number(r.trades[0]!.price)).toBeCloseTo(87_500 * (1 - 0.0002), 4);
    expect(r.trades[0]!.type).toBe("stop_market");
    // Cash moved by the loss and both fees, exactly.
    const net = r.trades.reduce((t, y) => t + Number(y.realizedPnl) - Number(y.fee), 0);
    expect(Number(r.acct.balance)).toBeCloseTo(10_000 + net, 6);
  });
  test("what the rest of the order's own minute did is not used, and reading twice changes nothing", async () => {
    const x = await venue();
    x.st.bars.push({ t: T0, o: 90_000, h: 90_000, l: 80_000, c: 90_000 });
    x.st.now = T0 + 20_000;
    await x.client.createOrders(PAPER_ACCOUNT, bracket({ price: "89500" }));
    x.st.now += 5_000;
    expect((await x.read()).positions).toHaveLength(0);
    x.bar(90_000, 89_000);
    const one = await x.read();
    x.st.now += 10_000;
    expect(await x.read()).toEqual(one);
  });
  test("another process on the same store reads the same account, and settles what happened while nothing ran", async () => {
    const x = await venue();
    await x.client.createOrders(PAPER_ACCOUNT, bracket({ type: "market", timeInForce: "IOC" }));
    x.bar(90_000, 87_000);
    const again = new ProprClient("paper", undefined, paperVenue({ kv: x.kv, fetch: x.f, now: () => x.st.now }).fetch);
    expect(await again.positions(PAPER_ACCOUNT)).toHaveLength(0);
  });
  test("prices that cannot be read are an error, never a stale or flat account", async () => {
    const x = await venue();
    await x.client.createOrders(PAPER_ACCOUNT, bracket({ type: "market", timeInForce: "IOC" }));
    x.st.now += 10_000;
    x.st.down = true;
    await expect(x.client.positions(PAPER_ACCOUNT)).rejects.toThrow(/503/);
  });
  test("bars: 1m for three days, then what Hyperliquid still keeps", () => {
    expect([1, 71, 100, 24 * 50].map((h) => barFor(h * 3_600_000).interval)).toEqual(["1m", "1m", "15m", "1h"]);
  });
  test("a taker pays through the levels, and never past its limit", () => {
    const asks = [{ px: 100, sz: 1 }, { px: 102, sz: 1 }];
    expect(walk(asks, 2)).toBe(101);
    expect(walk(asks, 2, { px: 101, buy: true })).toBe(100.5);
    expect(walk(asks, 1, { px: 99, buy: true })).toBeNull();
  });
});

describe("paper venue: Propr's own refusals", () => {
  test("the same intentIds again return the first orders, and nothing is added", async () => {
    const x = await venue();
    const b = bracket({ type: "market", timeInForce: "IOC" });
    const one = await x.client.createOrders(PAPER_ACCOUNT, b);
    const two = await x.client.createOrders(PAPER_ACCOUNT, b);
    expect(two.map((o) => o.orderId)).toEqual(one.map((o) => o.orderId));
    expect((await x.read()).positions[0]!.quantity).toBe("0.01");
  });
  test("two entries (13066), several without a group (13059), an exit with nothing to exit (13056), a dead cancel", async () => {
    const x = await venue();
    const send = (b: { orderGroupId?: string; orders: ProprOrderRequest[] }) => x.client.createOrders(PAPER_ACCOUNT, b);
    await expect(send({ orderGroupId: "g", orders: [order({ price: "1" }), order({ price: "2" })] })).rejects.toThrow(/13066/);
    await expect(send({ orders: bracket({ price: "89000" }).orders })).rejects.toThrow(/13059/);
    await expect(send({ orders: [exit({ type: "stop_market", triggerPrice: "88000" })] })).rejects.toThrow(/13056/);
    const [o] = await send({ orders: [order({ price: "89000" })] });
    expect(await x.client.cancelOrder(PAPER_ACCOUNT, String(o!.orderId))).toBe(true);
    expect(await x.client.cancelOrder(PAPER_ACCOUNT, String(o!.orderId))).toBe(false);
  });
  test("a post-only order that would cross is rejected; more than the margin holds is refused", async () => {
    const x = await venue();
    const [o] = await x.client.createOrders(PAPER_ACCOUNT, { orders: [order({ price: "90100", timeInForce: "GTX" })] });
    expect(o!.status).toBe("rejected");
    await expect(x.client.createOrders(PAPER_ACCOUNT, { orders: [order({ price: "89000", quantity: "1" })] })).rejects.toThrow(/insufficient margin/);
  });
  test("an unknown Propr path is answered here, never sent on", async () => {
    const x = await venue();
    const r = await x.v.fetch("https://api.propr.xyz/v1/accounts/urn%3Aprp-account%3Areal/orders", { method: "POST", body: "{}" });
    expect(r.status).toBe(404);
    expect(x.st.sent).toEqual([]);
  });
});

describe("paper store", () => {
  test("writes sit under paper:, the desk's settings are read and never written, its mode is its own", async () => {
    const real = new MemoryKv();
    await real.set("desk:settings", { settings: {} });
    const kv = paperKv(real, PAPER_ID);
    await kv.set("engine:log", [1]);
    expect(await real.get("engine:log")).toBeNull();
    expect(await real.get("paper:engine:log")).toEqual([1]);
    expect(await kv.get("desk:settings")).toEqual({ settings: {} });
    await expect(kv.set("desk:settings", {})).rejects.toThrow(/does not write/);
    await expect(kv.setIfVersion(MODES_KEY, 1, {})).rejects.toThrow(/does not write/);
    expect(await real.get(MODES_KEY)).toBeNull();
  });
});

async function api(env: Record<string, string | undefined> = {}) {
  const m = market();
  const kv = new MemoryKv();
  const key = (await new KeyStore(kv).create("trader", ["trade:read", "trade:execute"])).key;
  const app = createApp({ env: { APP_PASSWORD: "pw", ...env }, journal: new Journal(kv), readRegimeFn: async (_e, now) => ({ at: now, m: null, error: null }), agent: { editor: null, fetch: m.f, now: () => m.st.now } });
  const call = async (method: string, path: string, json?: unknown) => {
    const [p, q] = path.split("?");
    const r = await app(new Request(`https://desk.example/api/server?__path=/api/v1/propr/${p}${q ? `&${q}` : ""}`, { method, headers: { authorization: `Bearer ${key}`, ...(json ? { "content-type": "application/json" } : {}) }, body: json ? JSON.stringify(json) : undefined }));
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  return { ...m, kv, call };
}
const BUY = { symbol: "BTC", side: "long", risk_pct: 0.4, stop: 88_000, targets: [96_000], leverage: 3, reason: "test", accounts: ["paper"] };

describe("propr_place_order, on the paper account through the whole path", () => {
  test("TRADING_ENABLED off and no Propr key: paper still trades, nothing reaches Propr, the desk's store is untouched", async () => {
    const x = await api({ TRADING_ENABLED: "false" });
    const pre = await x.call("POST", "order", { ...BUY, type: "market" });
    expect(pre.body).toMatchObject({ status: "dry_run", paper: true });
    expect(pre.body.accounts.map((a: { accountId: string }) => a.accountId)).toEqual([PAPER_ID]);
    const r = await x.call("POST", "order", { ...BUY, type: "market", dry_run: false });
    expect(r.body).toMatchObject({ status: "placed", paper: true });
    expect(r.body.result.map((o: { role: string; status: string }) => `${o.role} ${o.status}`)).toEqual(["entry filled", "stop open", "target 1 open"]);
    expect(x.st.sent).toEqual([]);
    expect(await x.kv.get("engine:log")).toBeNull();
    expect(await x.kv.get("signals:queue")).toBeNull();
    expect(await x.kv.get(MODES_KEY)).toBeNull();
    const a = await x.call("GET", "account?account=paper");
    expect(a.body).toMatchObject({ paper: true, desk_account: PAPER_ID, open_positions: 1, unprotected: [] });
    // The engine's own checks hold on paper: no second entry on the coin.
    expect((await x.call("POST", "order", { ...BUY, type: "market", dry_run: false })).body.reasons.join()).toMatch(/same_coin/);
  });
  test("a limit rests, is cancelled with its bracket; a position closes; a reset keeps the run", async () => {
    const x = await api();
    expect((await x.call("POST", "order", { ...BUY, type: "limit", price: 89_500, dry_run: false })).body.status).toBe("placed");
    expect((await x.call("GET", "orders?account=paper")).body.orders).toHaveLength(3);
    expect((await x.call("POST", "cancel", { account: "paper", symbol: "BTC", dry_run: false })).body.status).toBe("cancelled");
    expect((await x.call("GET", "orders?account=paper")).body.orders).toHaveLength(0);
    x.st.now += 20 * MIN;
    expect((await x.call("POST", "order", { ...BUY, type: "market", dry_run: false })).body.status).toBe("placed");
    x.st.now += 10_000;
    expect((await x.call("POST", "close", { account: "paper", symbol: "BTC", dry_run: false })).body).toMatchObject({ status: "closed", paper: true });
    const reset = await x.call("POST", "paper/reset", { balance: 25_000 });
    expect(reset.body).toMatchObject({ balance: 25_000, ended: { fills: 2, open_positions: 0 } });
    expect((await x.call("GET", "account?account=paper")).body).toMatchObject({ equity: 25_000, starting_balance: 25_000 });
    expect(((await x.kv.list("paper:runs", 5)) as Array<{ trades: unknown[] }>)[0]!.trades).toHaveLength(2);
  });
  test("a post-only limit rests; past the price it never goes out", async () => {
    const x = await api();
    const po = { ...BUY, type: "limit", post_only: true, dry_run: false };
    expect((await x.call("POST", "order", { ...po, price: 90_020 })).body.reasons.join()).toMatch(/post_only_rests/);
    expect((await x.call("POST", "order", { ...po, type: "market", price: undefined })).status).toBe(400);
    expect((await x.call("POST", "order", { ...po, price: 89_500 })).body.status).toBe("placed");
    expect((await x.call("GET", "orders?account=paper")).body.orders).toHaveLength(3);
  });
  test("the kill switch stops paper entries too; paper and real accounts do not share a call", async () => {
    const x = await api({ PROPR_KILL: "true" });
    expect((await x.call("POST", "order", { ...BUY, type: "market", dry_run: false })).body.status).toBe("refused");
    const y = await api();
    expect((await y.call("POST", "order", { ...BUY, type: "market", accounts: ["paper", "propr-conc0001"] })).status).toBe(400);
  });
  test("a call that does not name paper never includes it", async () => {
    const x = await api();
    const { accounts: _a, ...rest } = BUY;
    const r = await x.call("POST", "order", { ...rest, type: "market", dry_run: false });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).not.toContain(PAPER_ID);
    expect(await x.kv.getVersioned("paper:book")).toMatchObject({ version: 0 });
  });
  test("the order's own inputs", async () => {
    const x = await api();
    for (const bad of [{ type: "market", price: 90_000 }, { type: "limit" }, { type: "stop" }, { type: "limit", price: 89_000, orders: 3 }, { type: "market", stop: undefined }]) expect((await x.call("POST", "order", { ...BUY, ...bad })).status).toBe(400);
    // Judged by the engine: a limit through the price, a stop on the wrong side.
    expect((await x.call("POST", "order", { ...BUY, type: "limit", price: 90_500 })).body.reasons.join()).toMatch(/entry_distance/);
    expect((await x.call("POST", "order", { ...BUY, type: "market", stop: 91_000 })).status).toBe(422);
  });
});
