// Trading on a Hyperliquid account (src/hyperliquid): the floor, the stops Hyperliquid does not place by itself, and the whole
// path through the agent API, against a fake Hyperliquid (test/hyperliquid.fixture.ts). Keys are made up per run.
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { KeyStore } from "../src/core/auth.ts";
import { ProprClient, type ProprOrderRequest } from "../src/exec/propr.ts";
import { HlApi } from "../src/hyperliquid/api.ts";
import { changeFloor, floorView, observe, readFloor } from "../src/hyperliquid/floor.ts";
import { hlPrice, hlSize, hyperliquidVenue } from "../src/hyperliquid/venue.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { HL_ACCOUNT, HL_ID, OWNER, fakeHl } from "./hyperliquid.fixture.ts";

const T0 = Date.UTC(2026, 10, 18, 10, 0);
const newKey = () => randomBytes(32).toString("hex");

describe("the floor", () => {
  const setup = (o: { cash?: number; mode?: string } = {}) => {
    const x = fakeHl({ now: T0, ...o });
    const kv = new MemoryKv();
    const api = new HlApi(newKey(), {}, x.f, 0);
    const look = async (fresh = false) => {
      x.st.now += 11_000;
      return (await observe(kv, HL_ID, api, OWNER, x.st.now, fresh)).floor;
    };
    const lose = (share: number) => {
      const usd = x.value() * share;
      x.st.now += 1_000;
      x.st.cash -= usd;
      x.st.fills.push({ coin: "BTC", px: "1", sz: "1", side: "A", time: x.st.now, closedPnl: String(-usd), fee: "0", oid: 1, tid: x.st.now, startPosition: "1" });
    };
    return { ...x, kv, look, lose };
  };

  test("10% down locks it, it stays locked when the value comes back, and only a reset opens it", async () => {
    const x = setup();
    await x.look();
    x.lose(0.099);
    expect((await x.look()).lockedAt).toBeNull();
    x.lose(0.002);
    expect((await x.look()).lockedAt).not.toBeNull();
    x.lose(-0.5);
    expect((await x.look()).lockedAt).not.toBeNull();
    // Another percentage is not a reset.
    expect((await changeFloor(x.kv, HL_ID, { pct: 40 }, T0))!.lockedAt).not.toBeNull();
    expect(await changeFloor(x.kv, HL_ID, { reset: true }, T0)).toMatchObject({ lockedAt: null, index: 1, pct: 40 });
  });
  test("open losses count", async () => {
    const x = setup();
    await x.look();
    x.st.pos.BTC = { szi: 0.1, entry: 90_000 };
    x.st.mids.BTC = 79_900;
    x.st.now += 3 * 60_000;
    expect((await x.look()).lockedAt).not.toBeNull();
  });
  for (const mode of ["disabled", "unifiedAccount"])
    test(`${mode}: a withdrawal is no loss, a deposit hides none`, async () => {
      const out = setup({ mode });
      await out.look();
      out.lose(0.05);
      out.pay(-9_000);
      const f = await out.look();
      expect(f.lockedAt).toBeNull();
      expect(f.index).toBeCloseTo(0.95, 6);
      // 500 left: the floor follows it down.
      expect(floorView(HL_ID, f)).toMatchObject({ equity: 500, change_pct: -5, floor_usd: 473.68 });

      const put = setup({ mode });
      await put.look();
      put.lose(0.09);
      put.pay(1_000_000);
      expect((await put.look()).index).toBeCloseTo(0.91, 6);
      put.lose(0.02);
      expect((await put.look()).lockedAt).not.toBeNull();
    });
  test("a loss after a deposit in the same stretch counts on the whole", async () => {
    const x = setup({ cash: 1_000 });
    await x.look();
    x.pay(9_000);
    x.lose(0.05);
    expect((await x.look()).index).toBeCloseTo(0.95, 6);
  });
  test("all of it out and back in keeps the loss", async () => {
    const x = setup();
    await x.look();
    x.lose(0.08);
    x.pay(-x.value());
    expect((await x.look()).index).toBeCloseTo(0.92, 6);
    x.pay(5_000);
    expect((await x.look()).index).toBeCloseTo(0.92, 6);
  });
  test("money that moved before the records show it: entries wait, then it counts as a move", async () => {
    const x = setup();
    await x.look();
    x.pay(-5_000, false);
    expect(await x.look()).toMatchObject({ index: 1, equity: 10_000 });
    expect(await x.look(true).catch((e: Error) => e.message)).toContain("try again");
    x.st.now += 3 * 60_000;
    expect(await x.look()).toMatchObject({ index: 1, equity: 5_000, lockedAt: null });
  });
  test("another account mode starts from its own figure; portfolio margin is not taken", async () => {
    const x = setup();
    await x.look();
    x.st.mode = "unifiedAccount";
    x.st.cash = 3_000;
    expect(await x.look()).toMatchObject({ index: 1, equity: 3_000, mode: "unified" });
    x.st.mode = "portfolioMargin";
    expect(await x.look().catch((e: Error) => e.message)).toContain("not supported");
  });
});

test("prices and sizes as Hyperliquid takes them", () => {
  expect([hlPrice(90_123.456, 5), hlPrice(123_456, 5), hlPrice(1.234567, 1), hlPrice(0.00012345678, 0), hlPrice(3_000.5, 4)]).toEqual(["90123", "123456", "1.2346", "0.000123", "3000.5"]);
  expect([hlSize(0.123459, 5), hlSize(0.3, 1), hlSize(10, 0)]).toEqual(["0.12345", "0.3", "10"]);
});

let n = 0;
const order = (o: Partial<ProprOrderRequest>): ProprOrderRequest => ({ accountId: HL_ACCOUNT, intentId: `i${++n}`, exchange: "hyperliquid", type: "limit", side: "buy", positionSide: "long", productType: "perp", timeInForce: "GTC", asset: "BTC", base: "BTC", quote: "USDC", quantity: "0.01", reduceOnly: false, closePosition: false, ...o });
const exit = (o: Partial<ProprOrderRequest>) => order({ side: "sell", reduceOnly: true, ...o });
const bracket = (entry: Partial<ProprOrderRequest>) => ({ orderGroupId: `g${++n}`, orders: [order(entry), exit({ type: "stop_market", triggerPrice: "88000" }), exit({ type: "take_profit_market", triggerPrice: "93000", quantity: "0.005" }), exit({ type: "take_profit_market", triggerPrice: "95000", quantity: "0.005" })] });

function venue(env: Record<string, string> = { TRADING_ENABLED: "true" }) {
  const x = fakeHl({ now: T0 });
  const kv = new MemoryKv();
  const v = hyperliquidVenue({ key: newKey(), env, kv, fetch: x.f, propr: false, now: () => x.st.now, cacheMs: 0 });
  const client = new ProprClient("none", undefined, v.fetch);
  const trigs = () => x.open().filter((o) => o.trig).map((o) => `${o.trig!.tpsl} ${o.trig!.px} ${o.sz}`).sort();
  const rows = async () => (await client.orders(HL_ACCOUNT)).map((r) => ({ id: r.orderId, type: r.type, status: r.status, qty: r.quantity, filled: r.cumulativeQuantity }));
  const fails = (p: Promise<unknown>) => p.then(() => "sent", (e: Error) => e.message);
  return { ...x, kv, v, client, trigs, rows, fails };
}

describe("orders and their stops", () => {
  test("a resting entry takes its stop along; when it fills, the stop is there and the targets follow", async () => {
    const x = venue();
    const sent = await x.client.createOrders(HL_ACCOUNT, bracket({ price: "89500" }));
    expect(sent.map((r) => r.status)).toEqual(["open", "untriggered", "untriggered", "untriggered"]);
    expect(x.st.actions.at(-1)).toMatchObject({ grouping: "normalTpsl", orders: [{ r: false }, { r: true, t: { trigger: { tpsl: "sl" } } }] });
    x.move(89_400);
    expect(x.trigs()).toEqual(["sl 88000 0.01"]);
    await x.v.tend();
    expect(x.trigs()).toEqual(["sl 88000 0.01", "tp 93000 0.005", "tp 95000 0.005"]);
    const r = await x.rows();
    // The ids the caller was given still name the same orders.
    expect(r.map((o) => o.id).sort()).toEqual(sent.map((o) => o.orderId).sort() as never);
    expect(r.find((o) => o.type === "limit")).toMatchObject({ status: "filled", filled: "0.01" });
    // The first target fills: the stop stays for the rest.
    x.move(93_100);
    await x.v.tend();
    expect(x.trigs()).toEqual(["sl 88000 0.01", "tp 95000 0.005"]);
    x.move(87_900);
    expect(x.st.pos.BTC).toBeUndefined();
    expect((await x.rows()).filter((o) => o.status === "open")).toEqual([]);
  });
  test("a part fill gets a stop of its own, bigger as it fills, until the entry's own is placed", async () => {
    const x = venue();
    await x.client.createOrders(HL_ACCOUNT, bracket({ price: "89500" }));
    x.part(0.004);
    // Nothing covers it yet, and nothing says it does.
    expect((await x.rows()).some((o) => o.type === "stop_market")).toBe(false);
    await x.v.tend();
    expect(x.trigs()).toEqual(["sl 88000 0.004"]);
    expect((await x.rows()).find((o) => o.type === "stop_market")).toBeDefined();
    x.part(0.003);
    await x.v.tend();
    expect(x.trigs()).toEqual(["sl 88000 0.007"]);
    x.part(0.003);
    await x.v.tend();
    expect(x.trigs()).toEqual(["sl 88000 0.01", "tp 93000 0.005", "tp 95000 0.005"]);
  });
  test("a part-filled entry that is cancelled keeps a stop and targets for what filled", async () => {
    const x = venue();
    const [entry] = await x.client.createOrders(HL_ACCOUNT, bracket({ price: "89500" }));
    x.part(0.004);
    expect(await x.client.cancelOrder(HL_ACCOUNT, String(entry!.orderId))).toBe(true);
    expect(x.trigs()).toEqual(["sl 88000 0.004", "tp 93000 0.002", "tp 95000 0.002"]);
    expect(await x.client.cancelOrder(HL_ACCOUNT, String(entry!.orderId))).toBe(false);
  });
  test("cancelled unfilled: nothing is left", async () => {
    const x = venue();
    const [entry] = await x.client.createOrders(HL_ACCOUNT, bracket({ price: "89500" }));
    await x.client.cancelOrder(HL_ACCOUNT, String(entry!.orderId));
    expect(x.st.orders.every((o) => o.status !== "open")).toBe(true);
    expect((await x.rows()).every((o) => o.status === "cancelled")).toBe(true);
  });
  test("a market entry has its stop, for what filled, before the answer goes back", async () => {
    const x = venue();
    x.st.depth = 0.6;
    const sent = await x.client.createOrders(HL_ACCOUNT, bracket({ type: "market", timeInForce: "IOC" }));
    expect(sent.map((r) => r.status)).toEqual(["filled", "open", "open", "open"]);
    expect(sent[0]!.cumulativeQuantity).toBe("0.006");
    expect(x.trigs()).toEqual(["sl 88000 0.006", "tp 93000 0.003", "tp 95000 0.003"]);
  });
  test("its stop refused: the answer says so, so the caller undoes the entry", async () => {
    const x = venue();
    x.st.refuse = (o) => (o.trig ? "Invalid TP/SL price." : null);
    const sent = await x.client.createOrders(HL_ACCOUNT, bracket({ type: "market", timeInForce: "IOC" }));
    expect(sent.slice(0, 2).map((r) => r.status)).toEqual(["filled", "rejected"]);
    expect((await x.v.tend()).lines.join()).toContain("NO STOP on 0.01");
  });
  test("an answer lost on the way back: the order is found by its id, and the same request is not sent twice", async () => {
    const x = venue();
    const req = bracket({ price: "89500" });
    x.st.lose = 1;
    expect(await x.fails(x.client.createOrders(HL_ACCOUNT, req))).toContain("503");
    expect((await x.rows()).find((o) => o.type === "limit")).toMatchObject({ status: "open" });
    await x.client.createOrders(HL_ACCOUNT, req);
    expect(x.st.actions.filter((a) => a.type === "order")).toHaveLength(1);
  });
  test("one position per coin: an entry the other way is refused, held or resting", async () => {
    const x = venue();
    const short = bracket({ price: "91000", side: "sell", positionSide: "short" });
    for (const [i, o] of short.orders.entries()) if (i) Object.assign(o, { side: "buy", positionSide: "short", triggerPrice: i === 1 ? "92000" : "85000" });
    await x.client.createOrders(HL_ACCOUNT, bracket({ price: "89500" }));
    expect(await x.fails(x.client.createOrders(HL_ACCOUNT, short))).toContain("rests on BTC");
    x.move(89_400);
    expect(await x.fails(x.client.createOrders(HL_ACCOUNT, short))).toContain("one position per coin");
  });
  test("refused: no stop, a side that does not fit, an exit with nothing open", async () => {
    const x = venue();
    expect(await x.fails(x.client.createOrders(HL_ACCOUNT, { orders: [order({ price: "89500" })] }))).toContain("needs its stop");
    expect(await x.fails(x.client.createOrders(HL_ACCOUNT, bracket({ price: "89500", side: "sell" })))).toContain("does not open a long");
    expect(await x.fails(x.client.createOrders(HL_ACCOUNT, { orders: [exit({ type: "market" })] }))).toContain("needs an open position");
    expect(x.st.actions).toEqual([]);
  });
  test("under the floor nothing opens, and closing works", async () => {
    const x = venue();
    await x.client.createOrders(HL_ACCOUNT, bracket({ type: "market", timeInForce: "IOC" }));
    await x.client.activeAttempts();
    x.st.now += 3 * 60_000;
    x.st.mids.BTC = 88_500;
    x.st.funding.push({ time: x.st.now - 1_000, delta: { usdc: "-1100" } });
    x.st.cash -= 1_100;
    expect(await x.fails(x.client.createOrders(HL_ACCOUNT, bracket({ price: "88400" })))).toContain("nothing new opens there until the owner resets");
    expect((await x.client.activeAttempts())[0]).toMatchObject({ accountId: HL_ACCOUNT, maxDrawdownPercent: 10, blocked: expect.stringContaining("Closing still works") });
    await x.client.createOrders(HL_ACCOUNT, { orders: [exit({ type: "market", timeInForce: "IOC", closePosition: true })] });
    expect(x.st.pos.BTC).toBeUndefined();
  });
  test("TRADING_ENABLED off: reads work, nothing is sent", async () => {
    const x = venue({});
    expect(await x.fails(x.client.createOrders(HL_ACCOUNT, bracket({ price: "89500" })))).toContain("TRADING_ENABLED");
    expect(await x.client.positions(HL_ACCOUNT)).toEqual([]);
    await x.v.tend();
    expect(x.st.actions).toEqual([]);
  });
  test("orders placed by hand are listed, and never touched", async () => {
    const x = venue();
    x.st.pos.ETH = { szi: 1, entry: 3_000 };
    x.st.orders.push({ oid: 7, cloid: null, coin: "ETH", side: "A", px: 2_700, sz: 1, orig: 1, tif: "Gtc", r: true, trig: { px: 2_900, tpsl: "sl" }, status: "open", at: T0, end: T0 });
    await x.v.tend();
    expect(await x.rows()).toEqual([{ id: "7", type: "stop_market", status: "open", qty: "1", filled: "0" }]);
    expect(await x.client.positions(HL_ACCOUNT)).toMatchObject([{ base: "ETH", positionSide: "long", quantity: "1" }]);
    expect(x.st.actions).toEqual([]);
  });
});

const basic = `Basic ${Buffer.from("desk:pw").toString("base64")}`;
async function desk(mode: string | null, o: { propr?: "up" | "down"; env?: Record<string, string> } = {}) {
  const key = newKey();
  const x = fakeHl({
    now: Date.now(),
    propr: (path) => {
      if (o.propr !== "up") return null;
      const page = (data: unknown[]) => Response.json({ data, total: data.length });
      if (path === "/challenge-attempts") return page([{ accountId: "urn:prp-account:AAAA1111", status: "active", initialBalance: 25000, challengeName: "Classic" }]);
      return /accounts\/[^/]+$/.test(path) ? Response.json({ balance: "25000", marginBalance: "25000", totalUnrealizedPnl: "0" }) : page([]);
    },
  });
  const kv = new MemoryKv();
  if (mode) await kv.set("desk:modes", { v: 1, modes: { [HL_ID]: mode }, migrated: true });
  const env = { APP_PASSWORD: "pw", HYPERLIQUID_AGENT_KEY: key, TRADING_ENABLED: "true", ...(o.propr ? { PROPR_API_KEY: "pk_live_test" } : {}), ...o.env };
  const made = await new KeyStore(kv).create("trader", ["trade:read", "trade:execute"], HL_ID);
  const app = createApp({ env, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), agent: { editor: null, fetch: x.f, now: () => x.st.now } });
  const call = async (method: string, path: string, body?: unknown, auth = `Bearer ${made.key}`) => {
    const r = await app(new Request(`https://desk.example${path}`, { method, headers: { authorization: auth, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
    const text = await r.text();
    expect(text).not.toContain(key);
    return { status: r.status, body: JSON.parse(text) as Record<string, any> };
  };
  return { ...x, kv, call, key };
}
const LADDER = { symbol: "BTC", side: "long", range_low: 88_000, range_high: 89_000, orders: 2, risk_pct: 0.3, stop: 86_500, targets: [95_000], leverage: 2, reason: "test", dry_run: false };
const orders = (x: { st: { actions: any[] } }) => x.st.actions.filter((a) => a.type === "order");

describe("through the agent API", () => {
  test("auto: a ladder goes through the engine, each rung with its stop, leverage set first", async () => {
    const x = await desk("auto");
    const r = await x.call("POST", "/api/v1/propr/ladder", LADDER);
    expect([r.status, r.body.status, r.body.reasons]).toEqual([200, "placed", expect.any(Array)]);
    expect(x.st.actions[0]).toMatchObject({ type: "updateLeverage", isCross: true });
    expect(orders(x)).toHaveLength(2);
    for (const a of orders(x)) expect(a).toMatchObject({ grouping: "normalTpsl", orders: [{ r: false }, { r: true }] });
    // The key never left; only its address and signatures did.
    expect(x.st.seen.join()).not.toContain(x.key);
    // The same trade again is not sent twice.
    expect((await x.call("POST", "/api/v1/propr/ladder", LADDER)).body.status).toBe("refused");
    expect(orders(x)).toHaveLength(2);
  });
  test("a market order fills with its stop and target, is read back, and closes", async () => {
    const x = await desk("auto");
    const r = await x.call("POST", "/api/v1/propr/order", { symbol: "BTC", side: "long", type: "market", risk_pct: 0.3, stop: 88_000, targets: [96_000], leverage: 2, reason: "test", dry_run: false });
    expect(r.body).toMatchObject({ status: "placed" });
    const pos = await x.call("GET", "/api/v1/propr/positions");
    expect(pos.body.positions).toMatchObject([{ symbol: "BTC", side: "long", stop: 88_000, targets: [{ trigger: 96_000 }] }]);
    expect((await x.call("GET", "/api/v1/propr/account")).body).toMatchObject({ max_drawdown: { limit_pct: 10 }, unprotected: [] });
    const c = await x.call("POST", "/api/v1/propr/close", { symbol: "BTC", dry_run: false });
    expect(c.body.status).toBe("closed");
    expect(x.st.pos).toEqual({});
    expect(x.open()).toEqual([]);
  });
  test("a stop Hyperliquid refuses: the entry is closed again", async () => {
    const x = await desk("auto");
    x.st.refuse = (o) => (o.trig ? "Invalid TP/SL price." : null);
    const r = await x.call("POST", "/api/v1/propr/order", { symbol: "BTC", side: "long", type: "market", risk_pct: 0.3, stop: 88_000, targets: [96_000], leverage: 2, reason: "test", dry_run: false });
    expect(r.body.status).toBe("failed");
    expect(x.st.fills).toHaveLength(2);
    expect(x.st.pos).toEqual({});
  });
  test("no stored mode is dry, approve asks, TRADING_ENABLED off sends nothing", async () => {
    for (const [mode, env] of [[null, {}], ["dry", {}], ["approve", {}], ["auto", { TRADING_ENABLED: "false" }], ["auto", { PROPR_KILL: "true" }]] as const) {
      const x = await desk(mode, { env });
      const r = await x.call("POST", "/api/v1/propr/ladder", LADDER);
      expect([mode, r.body.status]).toEqual([mode, mode === "approve" ? "proposed" : expect.stringMatching(/dry_run|refused/)]);
      expect(x.st.actions).toEqual([]);
    }
  });
  test("the floor reaches the engine: nothing opens, a close goes out, and an agent key cannot reset it", async () => {
    const x = await desk("auto");
    await x.call("POST", "/api/v1/propr/order", { symbol: "BTC", side: "long", type: "market", risk_pct: 0.3, stop: 88_000, targets: [96_000], leverage: 2, reason: "test", dry_run: false });
    const f = (await readFloor(x.kv, HL_ID))!;
    await x.kv.setIfVersion(`hl:floor:${HL_ID}`, await x.kv.version(`hl:floor:${HL_ID}`), { ...f, index: 0.89, lockedAt: new Date(x.st.now).toISOString() });
    x.st.actions.length = 0;
    const r = await x.call("POST", "/api/v1/propr/ladder", { ...LADDER, symbol: "ETH", range_low: 2_900, range_high: 2_950, stop: 2_850, targets: [3_200] });
    expect(r.body.status).toBe("refused");
    expect(JSON.stringify(r.body)).toContain("until the owner resets the floor");
    expect(x.st.actions).toEqual([]);
    expect((await x.call("POST", "/api/exchange-keys/hyperliquid/floor", { reset: true })).status).toBe(401);
    expect((await readFloor(x.kv, HL_ID))!.lockedAt).not.toBeNull();
    expect((await x.call("POST", "/api/v1/propr/close", { symbol: "BTC", dry_run: false })).body.status).toBe("closed");
  });
  test("beside Propr: both are listed, a tied key stays on its own, and paper never sees it", async () => {
    const x = await desk("auto", { propr: "up" });
    const all = await x.call("GET", "/api/public/accounts", undefined, basic);
    expect(all.body.accounts).toBeDefined();
    expect((await x.call("GET", "/api/v1/propr/positions?account=propr-aaaa1111")).status).toBe(403);
    expect((await x.call("GET", "/api/v1/propr/account")).body).toMatchObject({ desk_account: HL_ID });
    await x.call("POST", "/api/v1/propr/order", { ...LADDER, type: "limit", price: 89_000, range_low: undefined, range_high: undefined, accounts: ["paper"] });
    expect(orders(x)).toEqual([]);
  });
  test("Propr down: a Hyperliquid position can still be closed", async () => {
    const x = await desk("auto", { propr: "down" });
    x.st.pos.BTC = { szi: 0.01, entry: 90_000 };
    const r = await x.call("POST", "/api/v1/propr/close", { symbol: "BTC", dry_run: false });
    expect([r.status, r.body.status]).toEqual([200, "closed"]);
  });
  test("Hyperliquid down: Propr's account is unaffected", async () => {
    const x = await desk("auto", { propr: "up" });
    const { proprReader, discoverPropr } = await import("../src/desk/propr-accounts.ts");
    const env = { PROPR_API_KEY: "pk_live_test", HYPERLIQUID_AGENT_KEY: x.key };
    const list = async () => (await discoverPropr(proprReader(env, x.f, x.kv)!, { env, now: x.st.now, kv: x.kv })).accounts.map((a) => a.id);
    expect(await list()).toEqual(["propr-aaaa1111", HL_ID]);
    x.st.down = true;
    await new Promise((r) => setTimeout(r, 1_600));
    // Known once, it stays listed on its last figures, so a blip does not drop it from the desk.
    expect(await list()).toEqual(["propr-aaaa1111", HL_ID]);
  });
});
