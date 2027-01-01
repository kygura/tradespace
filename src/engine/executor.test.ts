// The executor (src/engine/executor.ts): one accepted decision per account, by the mode read at that moment. Stubs only:
// no network, no env, no disk.
import { BEAT_KEY, activeAlgos } from "../algo/store.ts";
import { describe, expect, test } from "bun:test";
import type { AccountsRead } from "../desk/accounts.ts";
import { PROPR_POLICY } from "../desk/propr-accounts.ts";
import { accountLock } from "../exec/lock.ts";
import { rulesFor } from "../desk/rules.ts";
import type { DeskAccount, Ticket } from "../desk/types.ts";
import { ProposalStore } from "../exec/approvals.ts";
import { MemoryKv } from "../journal/store.ts";
import { hydrate, readQueue } from "../watch/queue.ts";
import { approveEngineProposal } from "./approve.ts";
import { evaluate } from "./engine.ts";
import { ENGINE_LOG_KEY, executeDecision, readLog, type ExecCtx, type OrderPort } from "./executor.ts";
import { lastKey, loadLast, resolveAccounts } from "./fresh.ts";
import { setMode } from "./modes.ts";
import { engineRequests, slices } from "./orders.ts";
import type { ProprSource } from "./readers/index.ts";
import { runIntent } from "./run.ts";
import { defaultProfile, type AcceptedDecision, type AccountMode, type AccountSnapshot, type Intent } from "./index.ts";
import type { StateDeps } from "./readers/accounts.ts";

const NOW = Date.UTC(2026, 11, 16, 12, 0);
const PID = "urn:prp-account:exec0001";
const ID = "propr-exec0001";
const LIVE = { TRADING_ENABLED: "true" };

const proprAcct = (o: Partial<DeskAccount> = {}): DeskAccount => ({
  id: ID, label: "Propr 10K Classic (exec0001)", platform: "propr", broker: "propr", plan: "classic", size: 10_000, stage: "eval",
  rules: rulesFor("propr", "classic", "eval"), policy: PROPR_POLICY, status: "active", enabled: true, proprAccountId: PID, ...o,
});
const manualAcct = (): DeskAccount => ({
  id: "breakout-10k-pro", label: "Breakout 10K Pro", platform: "breakout", broker: "manual", plan: "pro", size: 10_000, stage: "eval",
  rules: rulesFor("breakout", "pro", "eval"), policy: PROPR_POLICY, status: "active", enabled: true,
});
const snap = (o: Partial<AccountSnapshot> = {}): AccountSnapshot => ({
  id: ID, source: "propr", firm: "propr", plan: "classic", active: true, mode: "auto",
  balance: 10_000, equity: 10_000, startBalance: 10_000, dayStartBalance: 10_000, weekStartBalance: 10_000,
  positions: [], working: [], pendingEntries: 0, pendingRiskUsd: 0, entriesToday: 0, realisedPnlToday: 0, losses: [], ...o,
});
const intent = (o: Partial<Intent> = {}): Intent => ({ coin: "BTC", side: "long", entry: 100_000, stop: 98_500, targets: [105_000], reason: "test", market: { mid: 100_200, atr1h: 600, szDecimals: 5 }, ...o });
const profile = () => ({ ...defaultProfile("propr", "classic", ID), switches: { tradingEnabled: true, killed: false } });
const decide = (i: Intent = intent(), s: AccountSnapshot = snap()): AcceptedDecision => {
  const d = evaluate(i, s, profile(), NOW);
  if (!d.accepted) throw new Error(`not accepted: ${d.reasons.join("; ")}`);
  return d;
};

type FakeOpts = {
  stop?: string;
  entry?: string;
  /** Refuse the stop only of this create call (1-based). */
  stopOnCall?: number;
  /** What the cancel answers: true (default), false (lost the race), or throws. */
  cancel?: "ok" | "lose" | "throw";
  /** The cumulative quantity Propr reports for the entry once the undo reads it back (default 0). */
  filled?: number | "all";
  /** The entry's status when read back after a lost cancel with a fill. */
  readStatus?: string;
  /** The read-back of the orders fails (every orders call after the first). */
  readFails?: boolean;
  /** The reduce-only close: Propr's answer status, or it throws. */
  close?: string | "throw";
  /** Rows already on the account that are not ours (an owner's orders). */
  owner?: Array<Record<string, unknown>>;
};

/** A Propr order port that records every call. Cancels and closes are recorded with what they name: the executor may
 * make them only for an order it has just placed, and a close only reduce-only. */
function fakeClient(o: FakeOpts = {}) {
  const calls = { create: [] as Array<{ accountId: string; body: { orderGroupId?: string; orders: Array<Record<string, any>> } }>, orders: 0, margin: 0, lev: [] as number[], cancelOrder: 0, cancelled: [] as string[], closes: [] as Array<Record<string, any>> };
  const carried: Array<Record<string, any>> = [...(o.owner ?? [])];
  const cancelled = new Set<string>();
  let seq = 0;
  const isEntryRow = (r: Record<string, any>) => (r.type === "limit" || r.type === "market") && r.reduceOnly !== true;
  const client = {
    createOrders: async (accountId: string, body: { orderGroupId?: string; orders: Array<Record<string, any>> }) => {
      calls.create.push({ accountId, body });
      if (body.orders.length === 1 && body.orders[0]!.reduceOnly === true && body.orders[0]!.type === "market") {
        calls.closes.push(body.orders[0]!);
        if (o.close === "throw") throw new Error("close refused by Propr");
        const row = { orderId: `c${++seq}`, intentId: body.orders[0]!.intentId, type: "market", reduceOnly: true, status: o.close ?? "filled" };
        carried.push(row);
        return [row];
      }
      const refuse = o.stopOnCall ? calls.create.length - calls.closes.length === o.stopOnCall : o.stop === "rejected";
      const rows = body.orders.map((x) => ({
        orderGroupId: body.orderGroupId, orderId: `o${++seq}`, intentId: x.intentId, type: x.type, reduceOnly: x.reduceOnly, base: x.base, quantity: x.quantity, status: x.type === "stop_market" ? (refuse ? "rejected" : (o.stop ?? "open")) : x.type === "limit" || x.type === "market" ? (o.entry ?? (x.type === "market" ? "filled" : "open")) : "open",
      }));
      carried.push(...rows);
      return rows;
    },
    orders: async () => {
      calls.orders++;
      if (o.readFails && calls.orders > 1) throw new Error("orders read failed");
      // What Propr reports once a cancel went out or a fill happened: only the entry rows change.
      return carried.map((r) => {
        if (!isEntryRow(r) || r.status === "rejected") return r;
        const filled = o.filled === "all" ? Number(r.quantity) : (o.filled ?? 0);
        if (cancelled.has(r.orderId) && !filled) return { ...r, status: "cancelled", cumulativeQuantity: "0" };
        if (filled) return { ...r, status: o.readStatus ?? (filled >= Number(r.quantity) ? "filled" : cancelled.has(r.orderId) ? "cancelled" : "partially_filled"), cumulativeQuantity: String(filled) };
        return r;
      });
    },
    marginConfig: async () => (calls.margin++, { configId: "cfg", leverage: "7", marginMode: "cross" }),
    setLeverage: async (_a: string, _c: string, _asset: string, lev: number) => (calls.lev.push(lev), {}),
    cancelOrder: async (_a: string, id: string) => {
      calls.cancelOrder++;
      calls.cancelled.push(id);
      if (o.cancel === "throw") throw new Error("cancel refused by Propr");
      if (o.cancel === "lose") return false;
      cancelled.add(id);
      return true;
    },
  };
  return { client: client as unknown as OrderPort, calls };
}

test("a trade whose exit is the owner's goes out as the entry and its stop, no take-profit", async () => {
  const own = intent({ targets: [], exit: "owner" });
  const { c, f } = await ctx("auto", { intent: own });
  const r = await executeDecision(decide(own), c);
  expect(r.status).toBe("placed");
  expect(f.calls.create[0]!.body.orders.map((o) => o.type)).toEqual(["limit", "stop_market"]);
});

async function ctx(mode: AccountMode | null, o: Partial<ExecCtx> = {}) {
  const kv = new MemoryKv();
  if (mode && mode !== "dry") await setMode(kv, NOW, ID, mode);
  const f = fakeClient();
  const c: ExecCtx = { env: LIVE, kv, now: () => NOW, intent: intent(), account: proprAcct(), client: f.client, ...o };
  return { c, kv, f };
}

describe("dry, and what turns everything into dry or a refusal", () => {
  test("no stored mode is dry: the result says what would be sent, the log keeps it, nothing leaves", async () => {
    const { c, kv, f } = await ctx(null);
    const r = await executeDecision(decide(), c);
    expect([r.status, r.mode]).toEqual(["dry_run", "dry"]);
    expect(r.reasons.join()).toContain("would send long BTC");
    expect(f.calls.create).toHaveLength(0);
    expect((await readLog(kv)).map((x) => x.status)).toEqual(["dry_run"]);
  });
  test("keyed off the mode read now, not the decision's own action", async () => {
    const { c, kv } = await ctx(null);
    const d = decide(intent(), snap({ mode: "auto" })); // action "send" at read time
    expect(d.action).toBe("send");
    expect((await executeDecision(d, c)).status).toBe("dry_run");
    await setMode(kv, NOW, ID, "approve");
    expect((await executeDecision(d, c)).status).toBe("proposed");
  });
  test("TRADING_ENABLED not true behaves as dry for auto and approve", async () => {
    for (const mode of ["auto", "approve"] as const) {
      const { c, kv, f } = await ctx(mode, { env: { TRADING_ENABLED: "false" } });
      const r = await executeDecision(decide(), c);
      expect([r.status, r.reasons[0]]).toEqual(["dry_run", expect.stringContaining("TRADING_ENABLED")]);
      expect(f.calls.create).toHaveLength(0);
      expect(await new ProposalStore(kv).list(NOW)).toHaveLength(0);
    }
  });
  test("the kill switch refuses in every mode", async () => {
    for (const mode of ["dry", "approve", "auto"] as const) {
      const { c, f } = await ctx(mode, { env: { ...LIVE, PROPR_KILL: "true" } });
      const r = await executeDecision(decide(), c);
      expect([r.status, r.reasons[0]]).toEqual(["refused", expect.stringContaining("kill switch")]);
      expect(f.calls.create).toHaveLength(0);
    }
  });
  test("the log is newest first and keeps about 200", async () => {
    const { c, kv } = await ctx(null);
    for (let i = 0; i < 205; i++) await executeDecision(decide(), { ...c, now: () => NOW + i });
    const log = await readLog(kv);
    expect(log).toHaveLength(200);
    expect(log[0]!.at > log[199]!.at).toBe(true);
    expect((await kv.getVersioned(ENGINE_LOG_KEY)).version).toBeGreaterThan(0);
  });
});

describe("approve", () => {
  test("queues an engine proposal with the intent and the sized numbers, and tells the owner; a repeat is the same proposal", async () => {
    const { c, kv, f } = await ctx("approve");
    const d = decide();
    const r = await executeDecision(d, c);
    expect(r.status).toBe("proposed");
    expect(f.calls.create).toHaveLength(0);
    const [p] = await new ProposalStore(kv).list(NOW);
    expect(p).toMatchObject({ id: r.proposalId, source: "engine", accountId: ID, coin: "BTC", side: "long", status: "pending", intent: { coin: "BTC", stop: 98_500 }, sized: { stop: 98_500, riskUsd: d.riskUsd } });
    const items = (await readQueue(kv)).queue.items;
    expect(items.map((x) => [x.kind, x.severity])).toEqual([["order_proposed", "high"]]);
    expect(items[0]!.text).toContain("Today page");
    const again = await executeDecision(d, c);
    expect([again.status, again.proposalId, again.reasons[0]]).toEqual(["proposed", r.proposalId, expect.stringContaining("already awaiting")]);
    expect(await new ProposalStore(kv).list(NOW)).toHaveLength(1);
  });
  test("a manual account is proposed the same way", async () => {
    const kv = new MemoryKv();
    await setMode(kv, NOW, "breakout-10k-pro", "approve");
    const s = snap({ id: "breakout-10k-pro", source: "manual", firm: "breakout", plan: "pro" });
    const d = evaluate(intent(), s, { ...defaultProfile("breakout", "pro", "breakout-10k-pro"), switches: { tradingEnabled: true, killed: false } }, NOW);
    expect(d.accepted).toBe(true);
    const r = await executeDecision(d as AcceptedDecision, { env: LIVE, kv, now: () => NOW, intent: intent(), account: manualAcct(), client: null });
    expect(r.status).toBe("proposed");
  });
});

describe("auto on a Propr account", () => {
  test("sends the decision's legs exactly: entry, reduce-only stop for the leg, take-profit slices, leverage set first", async () => {
    const { c, f } = await ctx("auto", { intent: intent({ ladder: [{ price: 100_000, weight: 1 }, { price: 99_500, weight: 1 }], entry: undefined, targets: [104_000, 106_000] }) });
    const d = decide(c.intent);
    expect(d.legs).toHaveLength(2);
    const r = await executeDecision(d, c);
    expect([r.status, r.stopRefused]).toEqual(["placed", undefined]);
    expect(f.calls.lev).toEqual([d.setLeverage]);
    expect(f.calls.create).toHaveLength(2);
    d.legs.forEach((leg, i) => {
      const { accountId, body } = f.calls.create[i]!;
      expect(accountId).toBe(PID);
      const [entry, stop, ...tps] = body.orders;
      expect(entry).toMatchObject({ type: "limit", side: "buy", price: String(leg.price), quantity: String(leg.qty), reduceOnly: false, timeInForce: "GTC" });
      expect(stop).toMatchObject({ type: "stop_market", side: "sell", triggerPrice: String(d.stop), quantity: String(leg.qty), reduceOnly: true });
      expect(tps.map((t) => [t.type, t.triggerPrice, t.reduceOnly])).toEqual([["take_profit_market", "104000", true], ["take_profit_market", "106000", true]]);
      expect(tps.reduce((s, t) => s + Number(t.quantity), 0)).toBeCloseTo(leg.qty, 5);
      expect(body.orders.every((o) => /^[0-9A-Z]{10}ENG/.test(o.intentId))).toBe(true);
    });
    expect(r.orderIds).toHaveLength(2 * 4);
    const items = (await readQueue(c.kv)).queue.items;
    expect(items.map((x) => x.kind)).toEqual(["order_placed"]);
  });
  test("a post-only entry goes out as GTX, its stop and target as before", async () => {
    const { c, f } = await ctx("auto", { intent: intent({ postOnly: true }) });
    expect((await executeDecision(decide(c.intent), c)).status).toBe("placed");
    expect(f.calls.create[0]!.body.orders.map((o) => [o.type, o.timeInForce])).toEqual([["limit", "GTX"], ["stop_market", "GTC"], ["take_profit_market", "GTC"]]);
    expect(f.calls.cancelled).toEqual([]);
  });
  test("a post-only entry the venue refuses, or drops at once, takes its stop and target with it", async () => {
    for (const entry of ["rejected", "cancelled"]) {
      const i = intent({ postOnly: true, entry: undefined, ladder: [{ price: 100_000, weight: 1 }, { price: 99_500, weight: 1 }] });
      const f = fakeClient({ entry });
      const { c } = await ctx("auto", { intent: i, client: f.client });
      const r = await executeDecision(decide(i), c);
      expect(r.status).toBe("failed");
      expect(r.reasons[0]).toBe("order 1 of 2 was refused: a post-only order may not fill right away, and the price was there");
      expect(f.calls.create).toHaveLength(1);
      expect(f.calls.closes).toEqual([]);
      expect(f.calls.cancelled).toEqual(["o1", "o2", "o3"]);
    }
  });
  test("a post-only entry that filled before it was dropped keeps its stop", async () => {
    const i = intent({ postOnly: true });
    const f = fakeClient({ entry: "cancelled", filled: 0.001 });
    const { c } = await ctx("auto", { intent: i, client: f.client });
    const r = await executeDecision(decide(i), c);
    expect([r.status, f.calls.cancelled, f.calls.closes]).toEqual(["placed", [], []]);
  });
  const market = () => intent({ orderType: "market", entry: undefined, market: { mid: 100_000, atr1h: 600, szDecimals: 5 } });
  test("a market entry reported cancelled after filling in part: its stop counts, and a refused one undoes exactly that part", async () => {
    const good = fakeClient({ entry: "cancelled", filled: 0.01, readStatus: "cancelled" });
    const a = await ctx("auto", { intent: market(), client: good.client });
    const ok = await executeDecision(decide(a.c.intent), a.c);
    expect([ok.status, good.calls.closes]).toEqual(["placed", []]);
    expect(ok.reasons.join()).toContain("ended cancelled after filling 0.01");
    const bad = fakeClient({ entry: "cancelled", stop: "rejected", filled: 0.01, readStatus: "cancelled" });
    const b = await ctx("auto", { intent: market(), client: bad.client });
    const r = await executeDecision(decide(b.c.intent), b.c);
    expect([r.status, r.stopRefused, r.undo?.ok, r.undo?.closedQty]).toEqual(["failed", true, true, 0.01]);
    expect(bad.calls.closes).toMatchObject([{ reduceOnly: true, quantity: "0.01" }]);
  });
  test("a cancelled entry whose fill can't be read is unsure, not failed", async () => {
    const f = fakeClient({ entry: "cancelled", readFails: true });
    const { c } = await ctx("auto", { intent: market(), client: f.client });
    const r = await executeDecision(decide(c.intent), c);
    expect(r.unsure).toBe(true);
    expect(r.reasons.join()).toContain("what it filled could not be read");
  });
  test("an answer without our orders is unsure, not failed", async () => {
    const f = fakeClient();
    (f.client as unknown as { createOrders: unknown }).createOrders = async () => [];
    const { c, kv } = await ctx("auto", { client: f.client });
    const r = await executeDecision(decide(), c);
    expect(r.unsure).toBe(true);
    expect((await readQueue(kv)).queue.items.some((x) => x.id.startsWith("engine-unsure-"))).toBe(true);
  });
  test("a ladder leg nobody can vouch for stops the ladder; so does a close that went ahead", async () => {
    const i = intent({ entry: undefined, ladder: [{ price: 100_000, weight: 1 }, { price: 99_800, weight: 1 }, { price: 99_600, weight: 1 }] });
    const f = fakeClient();
    const create = f.client.createOrders;
    let sends = 0;
    f.client.createOrders = async (...a) => {
      if (++sends === 2) throw new Error("timeout");
      return create(...a);
    };
    const { c } = await ctx("auto", { intent: i, client: f.client });
    const r = await executeDecision(decide(i), c);
    expect([sends, r.status, r.unsure]).toEqual([2, "placed", true]);
    expect(r.reasons.join()).toContain("no further leg was sent");

    const g = fakeClient();
    const send = g.client.createOrders;
    let closed = false;
    g.client.createOrders = async (...a) => {
      await accountLock(LIVE, async () => (closed = true), { accountId: PID, reduce: true, waitMs: 1 });
      return send(...a);
    };
    const x = await ctx("auto", { intent: i, client: g.client });
    const o = await executeDecision(decide(i), x.c);
    expect([closed, g.calls.create.length, o.status]).toEqual([true, 1, "placed"]);
    expect(o.reasons.join()).toContain("legs 2 and on not sent");
  });
  test("a market intent sends a market entry", async () => {
    const { c, f } = await ctx("auto", { intent: intent({ orderType: "market", entry: undefined, market: { mid: 100_000, atr1h: 600, szDecimals: 5 } }) });
    const r = await executeDecision(decide(c.intent), c);
    expect(r.status).toBe("placed");
    expect(f.calls.create[0]!.body.orders[0]).toMatchObject({ type: "market", timeInForce: "IOC", reduceOnly: false });
    expect(f.calls.create[0]!.body.orders[0]!.price).toBeUndefined();
  });
  test("the same trade sent again is not sent again (its order ids are already on the account)", async () => {
    const { c, f } = await ctx("auto");
    expect((await executeDecision(decide(), c)).status).toBe("placed");
    const again = await executeDecision(decide(), c);
    expect([again.status, again.reasons[0]]).toEqual(["refused", expect.stringContaining("already sent")]);
    expect(f.calls.create).toHaveLength(1);
  });
  test("no Propr key, no send", async () => {
    const { c } = await ctx("auto", { client: null });
    expect((await executeDecision(decide(), c)).status).toBe("refused");
  });
  test("a refused stop on the first leg: that one entry is cancelled by its own order id, the owner is alerted, and no later leg goes out", async () => {
    const f = fakeClient({ stop: "rejected" });
    const { c, kv } = await ctx("auto", { client: f.client, intent: intent({ ladder: [{ price: 100_000, weight: 1 }, { price: 99_500, weight: 1 }], entry: undefined }) });
    const r = await executeDecision(decide(c.intent), c);
    expect([r.status, r.stopRefused, r.undo?.ok]).toEqual(["failed", true, true]);
    expect(r.undo).toMatchObject({ cancelled: true, filledQty: 0, closedQty: 0 });
    expect(r.reasons.join()).toContain("the entry was undone");
    expect(f.calls.create).toHaveLength(1);
    // The entry order of leg 1 is the first row the fake handed out ("o1"): exactly that id, nothing else, and no close.
    expect(f.calls.cancelled).toEqual(["o1"]);
    expect(f.calls.closes).toEqual([]);
    const q = (await readQueue(kv)).queue;
    const item = (await hydrate(kv, q.items)).find((x) => x.kind === "order_failed")!;
    expect([item.severity, (item.payload as { detail: { kind: string } }).detail.kind]).toEqual(["high", "engine_stop_refused"]);
    expect(item.text).toContain("ENGINE STOP REFUSED");
    expect(item.text).toContain("the entry was undone");
    expect((await readLog(kv))[0]!.undo?.ok).toBe(true);
  });
  test("an entry that Propr refuses is a failure with nothing to protect: nothing is cancelled or closed", async () => {
    const f = fakeClient({ entry: "rejected" });
    const { c } = await ctx("auto", { client: f.client });
    const r = await executeDecision(decide(), c);
    expect([r.status, r.stopRefused]).toEqual(["failed", undefined]);
    expect([f.calls.cancelOrder, f.calls.closes.length]).toEqual([0, 0]);
  });
  test("the engine's cancel and close are confined to the executor, and name only what this call placed", async () => {
    const strip = (t: string) => t.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const f of ["orders.ts", "approve.ts", "run.ts", "fresh.ts", "outcome.ts"]) {
      const text = strip(await Bun.file(new URL(`./${f}`, import.meta.url)).text());
      expect(text).not.toMatch(/cancelOrder|closePosition: true|\.close\(|proprClose|proprCancel|submitReduce/);
    }
    const ex = strip(await Bun.file(new URL("./executor.ts", import.meta.url)).text());
    expect(ex).not.toMatch(/closePosition: true|\.close\(|proprClose|proprCancel|cancelAll/);
    // One cancel call in the whole file, on the order id the entry came back with; one close path, reduce-only.
    expect(ex.match(/cancelOrder\(/g)).toHaveLength(1);
    expect(ex).toContain("client.cancelOrder(pid, orderId)");
    expect(ex.match(/submitReduce\(/g)).toHaveLength(1);
    const orders = strip(await Bun.file(new URL("./orders.ts", import.meta.url)).text());
    expect(orders).toContain("reduceOnly: true, closePosition: false");
    // No sweep, no time-based cancel of engine orders (the owner's decision: unfilled entries are left resting).
    expect(ex).not.toMatch(/sweep|ttlHours|ageH/i);
  });
});

describe("a refused stop: undo exactly that entry", () => {
  const OWNER = [
    { orderId: "own1", intentId: "01OWNERORDER000000000000AA", type: "limit", reduceOnly: false, base: "BTC", positionSide: "long", status: "open", quantity: "0.5" },
    { orderId: "own2", intentId: "01OWNERSTOP0000000000000AA", type: "stop_market", reduceOnly: true, base: "BTC", positionSide: "long", status: "open", quantity: "0.5" },
  ];
  const run = async (o: FakeOpts, i: Partial<Intent> = {}) => {
    const f = fakeClient({ stop: "rejected", ...o });
    const { c, kv } = await ctx("auto", { client: f.client, intent: intent(i) });
    const r = await executeDecision(decide(c.intent), c);
    const alert = (await hydrate(kv, (await readQueue(kv)).queue.items)).find((x) => x.kind === "order_failed")!;
    return { f, r, alert, kv, d: decide(c.intent) };
  };

  test("a resting limit that nothing filled: cancelled, nothing closed", async () => {
    const { f, r } = await run({});
    expect(r.undo).toMatchObject({ ok: true, cancelled: true, filledQty: 0, closedQty: 0 });
    expect([f.calls.cancelled, f.calls.closes]).toEqual([["o1"], []]);
  });
  test("a cancel that loses the race to a fill: exactly the filled quantity is closed, reduce-only, on that account", async () => {
    const { f, r, d } = await run({ cancel: "lose", filled: "all" });
    const qty = d.legs[0]!.qty;
    expect(r.undo).toMatchObject({ ok: true, cancelled: false, filledQty: qty, closedQty: qty });
    expect(f.calls.closes).toHaveLength(1);
    expect(f.calls.closes[0]).toMatchObject({ accountId: PID, asset: "BTC", base: "BTC", positionSide: "long", side: "sell", type: "market", reduceOnly: true, closePosition: false, quantity: String(qty) });
    expect(f.calls.closes[0]!.intentId.slice(10, 13)).toBe("ENG");
    expect(f.calls.create[1]!.accountId).toBe(PID);
    expect(r.undo!.closeOrderId).toBe("c4");
  });
  test("a partial fill that the cancel caught: only the filled part is closed", async () => {
    const { f, r } = await run({ filled: 0.004, cancel: "ok" });
    expect(r.undo).toMatchObject({ ok: true, cancelled: true, filledQty: 0.004, closedQty: 0.004 });
    expect([f.calls.cancelled, f.calls.closes.map((x) => x.quantity)]).toEqual([["o1"], ["0.004"]]);
  });
  test("a short's close is a reduce-only buy", async () => {
    const { f } = await run({ cancel: "lose", filled: "all" }, { side: "short", entry: 100_000, stop: 101_500, targets: [95_000], market: { mid: 99_800, atr1h: 600, szDecimals: 5 } });
    expect(f.calls.closes[0]).toMatchObject({ side: "buy", positionSide: "short", reduceOnly: true });
  });
  test("a market entry (nothing to cancel): the filled quantity is closed", async () => {
    const { f, r, d } = await run({ filled: "all" }, { orderType: "market" });
    expect(f.calls.cancelled).toEqual([]);
    expect(r.undo).toMatchObject({ ok: true, filledQty: d.legs[0]!.qty, closedQty: d.legs[0]!.qty });
    expect(f.calls.closes.map((x) => [x.reduceOnly, x.quantity])).toEqual([[true, String(d.legs[0]!.qty)]]);
  });
  test("an owner's order and position on the same coin survive: only this entry's id is cancelled and only its fill is closed", async () => {
    const { f, r, d } = await run({ owner: OWNER, cancel: "lose", filled: "all" });
    expect(f.calls.cancelled).not.toContain("own1");
    expect(f.calls.cancelled).not.toContain("own2");
    expect(f.calls.closes).toHaveLength(1);
    expect(Number(f.calls.closes[0]!.quantity)).toBe(d.legs[0]!.qty);
    expect(Number(f.calls.closes[0]!.quantity)).toBeLessThan(0.5);
    expect(r.undo!.ok).toBe(true);
    // Every cancel names an order this call placed; every reduce-only order this call sent is the one close.
    expect(f.calls.create.flatMap((x) => x.body.orders).filter((x) => x.reduceOnly && x.type === "market")).toHaveLength(1);
  });
  test("a stop refused on a later leg undoes that leg only: the first leg's orders are left as they are", async () => {
    const f = fakeClient({ stopOnCall: 2, cancel: "lose", filled: "all" });
    const { c } = await ctx("auto", { client: f.client, intent: intent({ entry: undefined, stop: 97_500, ladder: [{ price: 100_000, weight: 1 }, { price: 99_500, weight: 1 }, { price: 99_000, weight: 1 }] }) });
    const d = decide(c.intent);
    const r = await executeDecision(d, c);
    expect(f.calls.create.filter((x) => !(x.body.orders[0]!.reduceOnly))).toHaveLength(2);
    // Leg 1's entry is o1..o3 (entry, stop, target); leg 2's entry is the next row.
    expect(f.calls.cancelled).toEqual(["o4"]);
    expect(f.calls.closes.map((x) => x.quantity)).toEqual([String(d.legs[1]!.qty)]);
    expect(r.reasons.join()).toContain("leg 2");
    expect(r.reasons.join()).toContain("no further leg was sent");
  });
  test("the undo fails: the result and the high alert say so, it is tried once, nothing else is touched", async () => {
    const { f, r, alert } = await run({ cancel: "lose", filled: "all", close: "throw" });
    expect([r.status, r.stopRefused, r.undo?.ok, r.undo?.closedQty]).toEqual(["failed", true, false, 0]);
    expect(f.calls.closes).toHaveLength(1);
    expect(f.calls.cancelled).toEqual(["o1"]);
    expect(r.reasons.join()).toContain("UNDO FAILED");
    expect(r.reasons.join()).toContain("BY HAND");
    expect([alert.severity, alert.text]).toEqual(["high", expect.stringContaining("THE UNDO FAILED")]);
  });
  test("a close Propr rejects is a failed undo, not a closed one", async () => {
    const { f, r } = await run({ cancel: "lose", filled: "all", close: "rejected" });
    expect([r.undo?.ok, r.undo?.closedQty]).toEqual([false, 0]);
    expect(f.calls.closes).toHaveLength(1);
  });
  test("the fill cannot be read: nothing is closed on a guess, and the alert says the fill is unknown", async () => {
    const { f, r, alert } = await run({ readFails: true });
    expect(r.undo).toMatchObject({ ok: false, filledQty: null, closedQty: 0, cancelled: true });
    expect(f.calls.closes).toEqual([]);
    expect(r.undo!.steps.join()).toContain("unknown");
    expect(alert.text).toContain("THE UNDO FAILED");
  });
  test("the cancel errors: the filled part is still closed, and the entry is reported as possibly still resting", async () => {
    const { f, r } = await run({ cancel: "throw", filled: 0.003, readStatus: "partially_filled" });
    expect(f.calls.cancelled).toEqual(["o1"]);
    expect(f.calls.closes.map((x) => x.quantity)).toEqual(["0.003"]);
    expect(r.undo).toMatchObject({ ok: false, cancelled: null, closedQty: 0.003 });
    expect(r.undo!.steps.join()).toContain("STILL WORKING");
  });
  test("a stop that is refused leaves nothing to undo when the entry is refused too: no cancel, no close", async () => {
    const { f } = await run({ entry: "rejected" });
    expect([f.calls.cancelled, f.calls.closes]).toEqual([[], []]);
  });
});

describe("auto on a hand-listed account", () => {
  const kvWith = async () => {
    const kv = new MemoryKv();
    await setMode(kv, NOW, "breakout-10k-pro", "auto");
    return kv;
  };
  const decision = () => {
    const s = snap({ id: "breakout-10k-pro", source: "manual", firm: "breakout", plan: "pro" });
    return evaluate(intent(), s, { ...defaultProfile("breakout", "pro", "breakout-10k-pro"), switches: { tradingEnabled: true, killed: false } }, NOW) as AcceptedDecision;
  };
  test("a ticket with the engine's own numbers goes to the manual broker; the same trade again is a duplicate", async () => {
    const kv = await kvWith();
    const sent: Ticket[] = [];
    const manual = async (t: Ticket) => (sent.some((x) => x.id === t.id) ? { status: "duplicate", detail: "dup" } : (sent.push(t), { status: "sent", detail: `${t.id}: sent` }));
    const d = decision();
    const c: ExecCtx = { env: LIVE, kv, now: () => NOW, intent: intent(), account: manualAcct(), client: null, manual };
    const r = await executeDecision(d, c);
    expect([r.status, r.ticketId]).toEqual(["ticketed", sent[0]!.id]);
    expect(sent[0]).toMatchObject({ accountId: "breakout-10k-pro", qty: d.qty, riskUsd: d.riskUsd, notionalUsd: d.notionalUsd, status: "sent", intent: { kind: "open", stop: d.stop, targets: d.targets, entry: d.avgEntry } });
    expect((await executeDecision(d, c)).status).toBe("refused");
    expect(sent).toHaveLength(1);
  });
  test("without a manual broker nothing is sent", async () => {
    const kv = await kvWith();
    const r = await executeDecision(decision(), { env: LIVE, kv, now: () => NOW, intent: intent(), account: manualAcct(), client: null });
    expect(r.status).toBe("refused");
  });
});

describe("orders", () => {
  test("take-profit slices split the leg and floor to the venue's decimals; the last takes the rest", () => {
    expect(slices(0.1, 3, 2)).toEqual([0.03, 0.03, 0.04]);
    expect(slices(0.12345, 1, 3)).toEqual([0.123]);
    expect(slices(1, 0, 3)).toEqual([]);
  });
  test("the same trade in one bucket has the same ids; the next bucket has new ones", () => {
    const d = decide();
    const a = engineRequests(d, intent(), PID, NOW);
    const b = engineRequests(d, intent(), PID, NOW + 60_000);
    const c = engineRequests(d, intent(), PID, NOW + 16 * 60_000);
    expect(b.map((r) => r.orders.map((o) => o.intentId))).toEqual(a.map((r) => r.orders.map((o) => o.intentId)));
    expect(c[0]!.orders[0]!.intentId).not.toBe(a[0]!.orders[0]!.intentId);
  });
});

// ---------- a state source for fresh, stale and approval runs ----------

type Row = Record<string, unknown>;
function propr(o: { balance?: number; positions?: Row[] } = {}) {
  const st = { down: false };
  const src: ProprSource = {
    activeAttempts: async () => {
      if (st.down) throw new Error("Propr is down");
      return [{ accountId: PID, status: "active", initialBalance: 10_000 }];
    },
    account: async () => {
      if (st.down) throw new Error("Propr is down");
      return { balance: o.balance ?? 10_000, totalUnrealizedPnl: 0 };
    },
    positions: async () => (o.positions ?? []) as never,
    orders: async () => [],
    trades: async () => [] as never,
  };
  return { src, st };
}
const listAccounts = (accounts: DeskAccount[]) => async (): Promise<AccountsRead> => ({ accounts, manual: [], notes: [], error: null, at: new Date(NOW).toISOString() });
const stateDeps = (kv: MemoryKv, src: ProprSource, accounts: DeskAccount[] = [proprAcct()]): StateDeps => ({ accounts: listAccounts(accounts), propr: src, kv, switches: { tradingEnabled: true, killed: false } });

describe("a fresh read, or the last good one", () => {
  test("a good read leaves its snapshot behind; when the next read fails, the send goes ahead on it with its age recorded", async () => {
    const kv = new MemoryKv();
    await setMode(kv, NOW, ID, "auto");
    const p = propr();
    const f = fakeClient();
    const deps = { state: stateDeps(kv, p.src), env: LIVE, kv, client: f.client };
    const fresh = await runIntent(intent(), { ...deps, now: () => NOW });
    expect(fresh[0]!.result).toMatchObject({ status: "placed", staleSnapshotAgeMs: null });
    expect((await loadLast(kv, ID))!.at).toBe(NOW);
    expect(await kv.get(lastKey(ID))).toMatchObject({ at: NOW, snapshot: { id: ID }, account: { proprAccountId: PID } });

    p.st.down = true;
    const later = NOW + 20 * 60_000; // a new id bucket
    // Another coin: the BTC order this process sent since that snapshot is counted on top of it (see the next test).
    const stale = await runIntent(intent({ coin: "ETH", entry: 3_000, stop: 2_900, targets: [3_300], market: { mid: 3_001, atr1h: 20, szDecimals: 4 } }), { ...deps, now: () => later });
    expect(stale[0]!.result).toMatchObject({ status: "placed", staleSnapshotAgeMs: 20 * 60_000 });
    expect(f.calls.create).toHaveLength(2);
    const log = await readLog(kv);
    expect([log[0]!.staleSnapshotAgeMs, log[1]!.staleSnapshotAgeMs]).toEqual([20 * 60_000, null]);
  });
  test("the stale snapshot takes today's mode, not the old one", async () => {
    const kv = new MemoryKv();
    await setMode(kv, NOW, ID, "auto");
    const p = propr();
    await resolveAccounts(stateDeps(kv, p.src), NOW);
    await setMode(kv, NOW, ID, "dry");
    p.st.down = true;
    const r = await resolveAccounts(stateDeps(kv, p.src), NOW + 1000);
    expect(r.resolved[0]).toMatchObject({ ok: true, staleSnapshotAgeMs: 1000, snapshot: { mode: "dry" } });
  });
  test("a failed read with no last good snapshot sends nothing and says why", async () => {
    const kv = new MemoryKv();
    await setMode(kv, NOW, ID, "auto");
    const p = propr();
    p.st.down = true;
    const f = fakeClient();
    const out = await runIntent(intent(), { state: stateDeps(kv, p.src), env: LIVE, kv, client: f.client, now: () => NOW });
    expect(out).toEqual([{ accountId: ID, unreadable: expect.stringContaining("no last good snapshot") }]);
    expect(f.calls.create).toHaveLength(0);
  });
  test("runIntent rejects with the failing checks and sends nothing for that account", async () => {
    const kv = new MemoryKv();
    await setMode(kv, NOW, ID, "auto");
    const f = fakeClient();
    const out = await runIntent(intent({ stop: 100_500 }), { state: stateDeps(kv, propr().src), env: LIVE, kv, client: f.client, now: () => NOW });
    expect(out[0]!.rejected?.join()).toContain("stop_geometry");
    expect(f.calls.create).toHaveLength(0);
  });
});

describe("approving an engine proposal", () => {
  const queued = async (p = propr()) => {
    const kv = new MemoryKv();
    await setMode(kv, NOW, ID, "approve");
    const f = fakeClient();
    const r = await executeDecision(decide(), { env: LIVE, kv, now: () => NOW, intent: intent(), account: proprAcct(), client: f.client });
    const [prop] = await new ProposalStore(kv).list(NOW);
    return { kv, f, prop: prop as Extract<typeof prop, { source: "engine" }>, p, r, deps: { state: stateDeps(kv, p.src), env: LIVE, kv, client: f.client, now: () => NOW, mid: async () => 100_200 } };
  };
  test("an algo is one proposal; approving it starts the algo, for an account in approve mode, and sends nothing itself", async () => {
    const kv = new MemoryKv();
    await setMode(kv, NOW, ID, "approve");
    await kv.set(BEAT_KEY, NOW);
    const f = fakeClient();
    const worked = { ...intent(), algo: { type: "iceberg" as const, clips: 10, limit: 100_000 } };
    const r = await executeDecision(decide(), { env: LIVE, kv, now: () => NOW, intent: worked, account: proprAcct(), client: f.client, origin: { agent: "bot", keyId: "k1" } });
    expect(r.status).toBe("proposed");
    expect(await activeAlgos(kv)).toEqual([]);
    const [prop] = await new ProposalStore(kv).list(NOW);
    const p = propr();
    const deps = { state: stateDeps(kv, p.src), env: LIVE, kv, client: f.client, now: () => NOW, mid: async () => 100_200 };
    const a = await approveEngineProposal(prop as never, deps);
    expect(a.status).toBe("placed");
    expect(f.calls.create).toHaveLength(0);
    const [algo] = await activeAlgos(kv);
    expect(algo).toMatchObject({ approved: true, coin: "BTC", spec: { type: "iceberg" }, by: { name: "bot", keyId: "k1" }, status: "running" });
    expect(algo!.qty).toBe(a.execution!.decision!.accepted ? a.execution!.decision!.qty : -1);
  });
  test("a clip is never proposed or previewed: outside auto it is refused", async () => {
    const kv = new MemoryKv();
    await setMode(kv, NOW, ID, "approve");
    const f = fakeClient();
    const clip = { ...intent(), clip: { algo: "al_1", n: 0, tif: "GTC" as const, price: 100_000, idAt: NOW } };
    const run = (x: object = {}) => executeDecision(decide(), { env: LIVE, kv, now: () => NOW, intent: clip, account: proprAcct(), client: f.client, ...x });
    expect((await run()).status).toBe("refused");
    expect((await run({ env: { ...LIVE, TRADING_ENABLED: "false" }, approved: true })).status).toBe("refused");
    expect(await new ProposalStore(kv).list(NOW)).toEqual([]);
    expect(f.calls.create).toHaveLength(0);
  });
  test("evaluates again on the fresh account and sends as auto, whatever the stored mode", async () => {
    const { prop, deps, f } = await queued();
    const a = await approveEngineProposal(prop, deps);
    expect([a.status, a.execution?.mode, a.execution?.approved]).toEqual(["placed", "auto", true]);
    expect(f.calls.create).toHaveLength(1);
  });
  test("refuses with the failing check names when a check now fails; nothing is sent", async () => {
    const { prop, deps, f } = await queued();
    // The market moved far from the entry (and past the stop) since the proposal.
    const a = await approveEngineProposal(prop, { ...deps, mid: async () => 98_000 });
    expect(a.status).toBe("refused");
    expect(a.reasons[0]).toMatch(/^checks now failing: .*entry_distance/);
    expect(f.calls.create).toHaveLength(0);
  });
  test("the switches still apply: kill refuses, TRADING_ENABLED false is not a send", async () => {
    const { prop, deps, f } = await queued();
    const killed = await approveEngineProposal(prop, { ...deps, env: { ...LIVE, PROPR_KILL: "true" }, state: { ...deps.state, switches: { tradingEnabled: true, killed: true } } });
    expect(killed.status).toBe("refused");
    const off = await approveEngineProposal(prop, { ...deps, env: { TRADING_ENABLED: "false" }, state: { ...deps.state, switches: { tradingEnabled: false, killed: false } } });
    expect(off.status).toBe("refused");
    expect(f.calls.create).toHaveLength(0);
  });
  describe("the other accounts are peers", () => {
    const PID2 = "urn:prp-account:exec0002";
    const ID2 = "propr-exec0002";
    /** Two Propr accounts; the second holds a stopped BTC short unless `flat`, and its reads fail when `down`. */
    const two = (o: { flat?: boolean; down?: boolean } = {}) => {
      const short = { positionId: "p2", base: "BTC", positionSide: "short", quantity: "0.01", entryPrice: "100000", markPrice: "100000", status: "open" };
      const stop = { orderId: "s2", base: "BTC", positionSide: "short", positionId: "p2", type: "stop_market", triggerPrice: "101000", quantity: "0.01", reduceOnly: true, status: "open" };
      const src: ProprSource = {
        activeAttempts: async () => [{ accountId: PID, status: "active", initialBalance: 10_000 }, { accountId: PID2, status: "active", initialBalance: 10_000 }],
        account: async (id) => {
          if (o.down && id === PID2) throw new Error("Propr is down");
          return { balance: 10_000, totalUnrealizedPnl: 0 };
        },
        positions: async (id) => ((id === PID2 && !o.flat ? [short] : []) as never),
        orders: async (id) => (id === PID2 && !o.flat ? [stop] : []),
        trades: async () => [] as never,
      };
      return src;
    };
    const queuedTwo = async (src: ProprSource) => {
      const kv = new MemoryKv();
      await setMode(kv, NOW, ID, "approve");
      const f = fakeClient();
      const accounts = [proprAcct(), proprAcct({ id: ID2, proprAccountId: PID2, label: "Propr 10K Classic (exec0002)" })];
      const deps = { state: stateDeps(kv, src, accounts), env: LIVE, kv, client: f.client, now: () => NOW, mid: async () => 100_200 };
      // Proposed while the other account was flat; approved later with its short open.
      await executeDecision(decide(), { env: LIVE, kv, now: () => NOW, intent: intent(), account: proprAcct(), client: f.client });
      const [prop] = await new ProposalStore(kv).list(NOW);
      return { prop: prop as Extract<typeof prop, { source: "engine" }>, deps, f };
    };
    test("a short open on another account bans the long: refused at approval, nothing sent", async () => {
      const { prop, deps, f } = await queuedTwo(two());
      const a = await approveEngineProposal(prop, deps);
      expect(a.status).toBe("refused");
      expect(a.reasons[0]).toContain("hedge_ban");
      expect(f.calls.create).toHaveLength(0);
    });
    test("with the other account flat the same approval sends", async () => {
      const { prop, deps, f } = await queuedTwo(two({ flat: true }));
      expect((await approveEngineProposal(prop, deps)).status).toBe("placed");
      expect(f.calls.create).toHaveLength(1);
    });
    test("an unreadable peer is named in the answer, never skipped quietly", async () => {
      const { prop, deps, f } = await queuedTwo(two({ down: true }));
      const a = await approveEngineProposal(prop, deps);
      expect(a.reasons.join()).toContain(`not checked against (unreadable): ${ID2}`);
      expect(a.status).toBe("placed");
      expect(f.calls.create).toHaveLength(1);
    });
  });
  test("a read that fails with no last good snapshot is refused, not sent", async () => {
    const { prop, deps, p, f } = await queued();
    p.st.down = true;
    const a = await approveEngineProposal(prop, deps);
    expect([a.status, a.reasons[0]]).toEqual(["refused", expect.stringContaining("no last good snapshot")]);
    expect(f.calls.create).toHaveLength(0);
  });
});
