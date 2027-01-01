// Which key opened which trade (src/agent/trades.ts): tied only when the account's own fills say so, counted once, and
// shown as not attributed otherwise.
import { describe, expect, test } from "bun:test";
import { keyGate, narrow, withBudget } from "../src/agent/key-limits.ts";
import { LEDGER_KEY, isBehind, netOf, readLedger, recordSends, resultOf, settle, settleTrades, type Ledger } from "../src/agent/trades.ts";
import { toolByName } from "../src/agent/tools.ts";
import { KeyStore } from "../src/core/auth.ts";
import { MemoryKv } from "../src/journal/store.ts";

const NOW = Date.UTC(2026, 11, 26, 10), MIN = 60_000, DAY = 1440 * MIN;
const A = "aaaaaaaaaa", B = "bbbbbbbbbb", PID = "urn:prp-account:x";
type Row = Record<string, unknown>;
const order = (n: string, status = "filled", cum = "1") => ({ intentId: `i${n}`, orderId: `o${n}`, status, cumulativeQuantity: cum });
const fill = (orderId: string, pos: string, side: "buy" | "sell", qty: number, pnl = 0, fee = 1, at = NOW) => ({ orderId, positionId: pos, side, positionSide: "long", base: "BTC", quantity: String(qty), realizedPnl: String(pnl), fee: String(fee), executedAt: new Date(at).toISOString() });
const ledger = async (...sends: Array<[key: string, id: string, at?: number]>) => {
  const kv = new MemoryKv();
  for (const [key, id, at] of sends) await recordSends(kv, key, { pid: PID, coin: "BTC", at: at ?? NOW, ids: [id] });
  return { kv, d: await readLedger(kv) };
};
const see = (d: Ledger, x: { positions?: Row[]; orders?: Row[]; fills?: Row[] }, now = NOW) => settle(d, PID, { positions: [], orders: [], fills: [], ...x }, now);

describe("tying a trade to its key", () => {
  test("open, partly closed, closed: net after fees, counted once however often it is read", async () => {
    const { d } = await ledger([A, "i1"]);
    const held = see(d, { positions: [{ positionId: "p", quantity: "0.5" }], orders: [order("1")], fills: [fill("o1", "p", "buy", 1), fill("x", "p", "sell", 0.5, -10)] });
    expect([resultOf(held, A), resultOf(held, B)]).toEqual([{ closed: 0, net: -12, open: 1, untied: 0 }, null]);
    // The order has left the venue's list by now: its id was kept.
    const end = { fills: [fill("o1", "p", "buy", 1), fill("x", "p", "sell", 0.5, -10), fill("y", "p", "sell", 0.5, -20)] };
    const over = see(held, end, NOW + MIN);
    expect([resultOf(over, A), over.sends]).toEqual([{ closed: 1, net: -33, open: 0, untied: 0 }, []]);
    expect(resultOf(see(over, end, NOW + 2 * MIN), A)).toEqual(resultOf(over, A));
  });
  test("a part that still rests keeps its order and never counts the closed trade twice", async () => {
    const { d } = await ledger([A, "i1"]);
    const x = { orders: [order("1", "partially_filled", "0.4")], fills: [fill("o1", "p", "buy", 0.4), fill("s", "p", "sell", 0.4, 8)] };
    const twice = see(see(d, x), x, NOW + MIN);
    expect([twice.sends.length, resultOf(twice, A)]).toEqual([1, { closed: 1, net: 6, open: 0, untied: 0 }]);
  });
  test("two keys, the owner's own entry, or fills that don't add up: not attributed, and no money put down to it", async () => {
    const two = see((await ledger([A, "i1"], [B, "i2"])).d, { orders: [order("1"), order("2")], fills: [fill("o1", "p", "buy", 1), fill("o2", "p", "buy", 1), fill("s", "p", "sell", 2, -50)] });
    const hand = see((await ledger([A, "i1"])).d, { orders: [order("1")], fills: [fill("o1", "p", "buy", 1), fill("his", "p", "buy", 1), fill("s", "p", "sell", 2, -50)] });
    const before = see((await ledger([A, "i1"])).d, { orders: [order("1")], fills: [fill("o1", "p", "buy", 1), fill("s", "p", "sell", 3, -50)] }, NOW + 20 * MIN);
    const none = { closed: 0, net: 0, open: 0, untied: 1 };
    expect([resultOf(two, A), resultOf(two, B), resultOf(hand, A), resultOf(before, A)]).toEqual([none, none, none, none]);
  });
  test("a position gone before its last fill is listed waits for it", async () => {
    const { d } = await ledger([A, "i1"]);
    const early = see(d, { orders: [order("1")], fills: [fill("o1", "p", "buy", 1)] });
    expect([early.sends.length, early.keys]).toEqual([1, {}]);
    expect(resultOf(see(early, { orders: [order("1")], fills: [fill("o1", "p", "buy", 1), fill("s", "p", "sell", 1, 5)] }, NOW + MIN), A)).toMatchObject({ closed: 1, net: 3 });
  });
  test("never filled: forgotten. Filled with no fill ever listed: not attributed", async () => {
    const { d } = await ledger([A, "i1"]);
    expect(see(d, { orders: [order("1", "cancelled", "0")] })).toMatchObject({ sends: [], keys: {} });
    const late = see(d, { orders: [order("1")] }, NOW + DAY);
    expect([late.sends, late.keys[A]]).toEqual([[], { closed: 0, net: 0, untied: 1 }]);
  });
  test("a send with no clear answer that did arrive is found by its own id; Hyperliquid's by its client id", async () => {
    const { d } = await ledger([A, "i1"]);
    expect(see(d, {}).sends).toHaveLength(1);
    const hl = { ...fill("77", "p", "buy", 1), cloid: "o1" };
    expect(resultOf(see(d, { orders: [order("1")], positions: [{ positionId: "p", quantity: "1" }], fills: [hl] }), A)).toMatchObject({ open: 1 });
  });
  test("only a key's entries are kept", async () => {
    const kv = new MemoryKv();
    for (const k of [undefined, "owner", "screen", "plan", "env:THESIS_AGENT_KEY"]) await recordSends(kv, k, { pid: PID, coin: "BTC", at: NOW, ids: ["i"] });
    expect(await kv.get(LEDGER_KEY)).toBeNull();
  });
});

describe("the loss budget when its results are in doubt", () => {
  const desk = async () => {
    const kv = new MemoryKv(), keys = new KeyStore(kv);
    const { id } = (await keys.create("claude", ["trade:read", "trade:execute"], "propr-x")).record;
    await keys.setLimits(id, await withBudget(kv, id, { lossUsd: 50 }, NOW));
    const may = async (now: number, tool = "propr_place_order") => narrow(kv, (await keys.list())[0]!, toolByName(tool)!, { dry_run: false }, now);
    return { kv, keys, id, may };
  };
  test("an account that hasn't been read since its entry went out: no new entries, and a way out", async () => {
    const x = await desk();
    await recordSends(x.kv, x.id, { pid: PID, coin: "BTC", at: NOW, ids: ["i1"] });
    await expect(settleTrades(x.kv, { positions: async () => { throw new Error("down"); }, orders: async () => [], trades: async () => [] }, NOW + MIN)).rejects.toThrow("down");
    expect(await x.may(NOW + 5 * MIN)).toHaveProperty("args");
    expect(isBehind(await readLedger(x.kv), x.id, NOW + 11 * MIN)).toBe(true);
    expect(await x.may(NOW + 11 * MIN)).toEqual({ error: "This key's results can't be read now, so it can't open anything new. It can still close, cancel and read." });
    expect((await keyGate(x.kv, NOW + 11 * MIN))(x.id)).toMatchObject({ over: false });
    expect(await x.may(NOW + 11 * MIN, "propr_close")).toHaveProperty("args");
    await settleTrades(x.kv, { positions: async () => [], orders: async () => [order("1")], trades: async () => [fill("o1", "p", "buy", 1), fill("s", "p", "sell", 1, -48)] }, NOW + 12 * MIN);
    expect(netOf(await readLedger(x.kv), x.id)).toBe(-50);
    expect(await x.may(NOW + 12 * MIN)).toMatchObject({ error: expect.stringContaining("has lost the $50 it may lose") });
  });
  test("a record that can't be read: no new entries; a key without a budget never looks", async () => {
    const x = await desk();
    const get = x.kv.get.bind(x.kv);
    x.kv.get = (async (k: string) => { if (k === LEDGER_KEY) throw new Error("down"); return get(k); }) as typeof get;
    expect(await x.may(NOW)).toHaveProperty("error");
    expect(await x.may(NOW, "propr_close")).toHaveProperty("args");
    await x.keys.setLimits(x.id, undefined);
    expect(await x.may(NOW)).toHaveProperty("args");
    expect((await keyGate(x.kv, NOW))(x.id)).toBeNull();
  });
});
