// The agent's Propr reads and its cancel, close and session sweep take an explicit account (a desk id such as
// propr-aaaa1111, or the full Propr id), and never fall back to PROPR_ACCOUNT_ID. Propr is faked, per account.
import { describe, expect, test } from "bun:test";
import { AgentJournal } from "../src/core/journal.ts";
import { KeyStore } from "../src/core/auth.ts";
import type { EditFn } from "../src/core/editor.ts";
import { proprAccount, proprCancel, proprClose, proprOrders, proprPositions, sessionEndSweep, type TradeCtx } from "../src/core/propr.ts";
import type { AccountsRead } from "../src/desk/accounts.ts";
import { proprBroker } from "../src/desk/broker-propr.ts";
import { createApp } from "../src/journal/app.ts";
import { readPropr } from "../src/journal/propr-sync.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";

const NOW = Date.UTC(2026, 10, 18, 10, 0);
const A = "urn:prp-account:AAAA1111";
const B = "urn:prp-account:BBBB2222";
const DA = "propr-aaaa1111";
const DB = "propr-bbbb2222";
type Row = Record<string, unknown>;

const entry = (id: string, base: string) => ({ orderId: id, type: "limit", intentId: "0123456789AGT0000000000000", reduceOnly: false, status: "open", base, positionSide: "long", price: "1", quantity: "1", orderGroupId: `G-${id}`, createdAt: "2026-11-18T08:00:00Z" });
const stop = (id: string, base: string) => ({ orderId: id, type: "stop_market", reduceOnly: true, status: "open", base, positionSide: "long", triggerPrice: "2950", quantity: "1" });
const position = (base: string) => ({ positionId: `P-${base}`, base, positionSide: "long", quantity: "1", entryPrice: "3000", markPrice: "3000", status: "open" });

type Sent = { url: string; method: string; body: any };
/** Two active Propr accounts, each with its own orders and positions. `down` makes an account's order and position reads fail. */
function twoAccounts(o: { attempts?: string[]; down?: Set<string>; orders?: Record<string, Row[]>; positions?: Record<string, Row[]>; onCancel?: (id: string) => Response | null; closeStatus?: string } = {}) {
  const sent: Sent[] = [];
  const ids = o.attempts ?? [A, B];
  const orders: Record<string, Row[]> = o.orders ?? { [A]: [entry("EA", "BTC"), stop("SA", "ETH")], [B]: [entry("EB", "BTC"), stop("SB", "ETH")] };
  const positions: Record<string, Row[]> = o.positions ?? { [A]: [position("ETH")], [B]: [position("ETH")] };
  const down = o.down ?? new Set<string>();
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ url, method, body });
    const ok = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
    if (url.includes("hyperliquid")) return ok([{ universe: [{ name: "BTC", maxLeverage: 40, szDecimals: 5 }] }, [{ markPx: "90000", oraclePx: "90000", funding: "0", openInterest: "1", dayNtlVlm: "1", prevDayPx: "90000" }]]);
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname).replace(/^\/v1/, "");
    const page = (rows: Row[]) => ok({ data: rows, total: rows.length });
    if (path === "/leverage-limits/effective") return ok({ defaultMax: 5, overrides: {} });
    if (path === "/health") return ok({ status: "OK" });
    if (path === "/health/services") return ok({ core: "OK" });
    if (path === "/challenge-attempts") return page(ids.map((accountId) => ({ accountId, status: "active", initialBalance: 25000 })));
    if (/^\/accounts\/[^/]+$/.test(path)) return ok({ balance: "25000", marginBalance: "25000", totalUnrealizedPnl: "0" });
    const m = /^\/accounts\/([^/]+)\/(positions|orders|trades)$/.exec(path);
    if (m && method === "GET") {
      if (down.has(m[1]!) && m[2] !== "trades") return ok({ message: "upstream down" }, 503);
      return page(m[2] === "positions" ? (positions[m[1]!] ?? []) : m[2] === "orders" ? (orders[m[1]!] ?? []) : []);
    }
    // A filled market close empties the position, as at Propr.
    if (m && m[2] === "orders" && method === "POST") for (const r of body.orders as Row[]) if (r.closePosition && r.type === "market" && !o.closeStatus) positions[m[1]!] = (positions[m[1]!] ?? []).filter((p) => p.base !== r.base);
    if (m && m[2] === "orders" && method === "POST") return ok({ data: (body.orders as Row[]).map((r, i) => ({ ...r, orderId: `urn:prp-order:N${i}`, status: o.closeStatus ?? "filled" })) }, 201);
    const c = /^\/accounts\/([^/]+)\/orders\/([^/]+)\/cancel$/.exec(path);
    if (c) {
      if (down.has(c[1]!)) return ok({ message: "upstream down" }, 503);
      const special = o.onCancel?.(c[2]!);
      if (special) return special;
      const row = (orders[c[1]!] ?? []).find((x) => x.orderId === c[2]);
      if (row) row.status = "cancelled";
      return ok({}, 201);
    }
    return ok({ message: `unexpected ${method} ${path}` }, 404);
  }) as typeof fetch;
  const cancels = () => sent.filter((s) => s.method === "POST" && /\/cancel$/.test(s.url));
  const orderPosts = () => sent.filter((s) => s.method === "POST" && /\/orders$/.test(s.url));
  return { f, sent, orders, down, cancels, orderPosts };
}

const LIVE = { PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true" };
/** A store with these accounts' modes set (both on auto unless a test says otherwise). */
function kvWith(modes: Record<string, string> = { [DA]: "auto", [DB]: "auto" }): MemoryKv {
  const kv = new MemoryKv();
  void kv.set("desk:modes", { v: 1, modes, migrated: true });
  return kv;
}
function ctxOf(net: ReturnType<typeof twoAccounts>, env: Record<string, string | undefined> = {}, extra: Partial<TradeCtx> = {}, kv = kvWith()): TradeCtx {
  return { env: { ...LIVE, ...env }, kv, journal: new AgentJournal(kv), fetch: net.f, now: () => NOW, caller: { keyId: "k", name: "t" }, ...extra };
}
const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected a refusal");
};

describe("the stop of a held short whose positionSide does not say short", () => {
  const short = { ...position("ETH"), positionSide: "short" };
  for (const [how, link] of [["position id", { positionId: "P-ETH" }], ["direction", { side: "buy" }]] as const) {
    const net = () => twoAccounts({ attempts: [A], orders: { [A]: [entry("EA", "ETH"), { ...stop("SA", "ETH"), ...link }] }, positions: { [A]: [short] } });
    test(`cancelling the coin keeps it, matched by ${how}`, async () => {
      const n = net();
      const r = (await proprCancel(ctxOf(n), { symbol: "ETH", dry_run: false })) as Record<string, any>;
      expect(r.cancelled).toEqual(["EA"]);
      expect(r.kept.map((o: Row) => o.order_id)).toEqual(["SA"]);
    });
    test(`cancelling it by id is refused, matched by ${how}`, async () => {
      const n = net();
      expect(await refusal(proprCancel(ctxOf(n), { symbol: "ETH", order_id: "SA", dry_run: false }))).toMatch(/only stop/);
      expect(n.cancels()).toHaveLength(0);
    });
  }
});

describe("cancel and close with two active Propr accounts", () => {
  test("no account is refused, dry or live, naming both; nothing is sent", async () => {
    const net = twoAccounts();
    for (const dry_run of [true, false]) {
      for (const [fn, b] of [[proprCancel, { symbol: "BTC" }], [proprClose, { symbol: "ETH" }]] as const) {
        const msg = await refusal(fn(ctxOf(net), { ...b, dry_run }));
        for (const id of [DA, DB, A, B]) expect(msg).toContain(id);
      }
    }
    expect(net.cancels()).toHaveLength(0);
    expect(net.orderPosts()).toHaveLength(0);
  });

  test("PROPR_ACCOUNT_ID does not pick one for them", async () => {
    const net = twoAccounts();
    const msg = await refusal(proprCancel(ctxOf(net, { PROPR_ACCOUNT_ID: A }), { symbol: "BTC", dry_run: false }));
    expect(msg).toContain(DB);
    expect(net.cancels()).toHaveLength(0);
  });

  test("the named account's own id reaches the client: its orders, its lock, nothing of the other's", async () => {
    const net = twoAccounts();
    const r = (await proprCancel(ctxOf(net), { symbol: "BTC", account: DB, dry_run: false })) as Record<string, any>;
    expect([r.status, r.cancelled, r.desk_account]).toEqual(["cancelled", ["EB"], DB]);
    expect(net.cancels().map((s) => decodeURIComponent(s.url))).toEqual([expect.stringContaining(`/accounts/${B}/orders/EB/cancel`)]);
    expect(net.orders[A]!.find((o) => o.orderId === "EA")!.status).toBe("open");
    // The full Propr id works too, and a close goes to that account alone.
    const c = (await proprClose(ctxOf(net), { symbol: "ETH", account: A, dry_run: false })) as Record<string, any>;
    expect([c.status, c.desk_account]).toEqual(["closed", DA]);
    expect(net.orderPosts().map((s) => s.body.orders[0].accountId)).toEqual([A]);
  });

  test("a close pulls the rungs still resting first, then everything left on the coin", async () => {
    const rung = (id: string, g: string) => ({ ...entry(id, "ETH"), price: "2980", orderGroupId: g });
    const net = twoAccounts({ attempts: [A], orders: { [A]: [stop("S1", "ETH"), rung("E2", "G2"), { ...stop("S2", "ETH"), orderGroupId: "G2" }, entry("EB", "BTC")] }, positions: { [A]: [position("ETH")] } });
    const r = (await proprClose(ctxOf(net), { symbol: "ETH", account: DA, dry_run: false })) as Record<string, any>;
    expect([r.status, r.entries_cancelled, r.leftover_orders_cancelled]).toEqual(["closed", ["E2"], ["S1", "S2"]]);
    const order = net.sent.filter((s) => s.method === "POST").map((s) => decodeURIComponent(s.url).split("/").slice(-2).join("/"));
    expect(order[0]).toBe("E2/cancel");
    expect(net.orders[A]!.filter((o) => o.status === "open").map((o) => o.orderId)).toEqual(["EB"]);
  });

  const grouped = () => [{ ...entry("E1", "BTC"), orderGroupId: "G1" }, { ...stop("S1", "BTC"), orderGroupId: "G1" }];
  test("cancel by coin: an entry that was already filled is reported, and its stop stays", async () => {
    for (const visible of [true, false]) {
      const orders: Record<string, Row[]> = { [A]: grouped() }, positions: Record<string, Row[]> = { [A]: [] };
      const net = twoAccounts({ attempts: [A], orders, positions, onCancel: (id) => {
        if (id !== "E1") return null;
        orders[A]![0]!.status = "filled";
        if (visible) positions[A] = [position("BTC")];
        return new Response(JSON.stringify({ message: "order already filled" }), { status: 400 });
      } });
      const r = (await proprCancel(ctxOf(net), { symbol: "BTC", account: DA, dry_run: false })) as Record<string, any>;
      expect([r.status, r.cancelled, r.kept.map((o: Row) => o.order_id)]).toEqual(["partial", [], ["S1"]]);
      expect(r.failed[0].order_id).toBe("E1");
      expect(orders[A]![1]!.status).toBe("open");
    }
  });

  test("cancel by coin: a plain withdrawal takes the entry, then its bracket", async () => {
    const net = twoAccounts({ attempts: [A], orders: { [A]: grouped() }, positions: { [A]: [] } });
    const r = (await proprCancel(ctxOf(net), { symbol: "BTC", account: DA, dry_run: false })) as Record<string, any>;
    expect([r.status, r.cancelled]).toEqual(["cancelled", ["E1", "S1"]]);
  });

  test("a second close in the same minute is a new order, and the stop stays while the position is held", async () => {
    const orders: Record<string, Row[]> = { [A]: [stop("SA", "ETH")] }, positions: Record<string, Row[]> = { [A]: [position("ETH")] };
    const net = twoAccounts({ attempts: [A], orders, positions });
    await proprClose(ctxOf(net), { symbol: "ETH", account: DA, dry_run: false });
    const first = net.orderPosts()[0]!.body.orders[0];
    // Held again, with a new stop, and the first close in the account's history.
    orders[A] = [{ ...first, orderId: "C1", status: "filled" }, stop("SB", "ETH")];
    positions[A] = [position("ETH")];
    const again = twoAccounts({ attempts: [A], orders, positions, closeStatus: "partially_filled" });
    const r = (await proprClose(ctxOf(again), { symbol: "ETH", account: DA, dry_run: false })) as Record<string, any>;
    expect(again.orderPosts()[0]!.body.orders[0].intentId).not.toBe(first.intentId);
    expect([r.status, r.still_open, r.leftover_orders_cancelled]).toEqual(["partially_filled", 1, []]);
    expect(again.cancels()).toHaveLength(0);
  });

  test("an unknown, inactive or breached account is refused with the reason and the choices", async () => {
    const net = twoAccounts();
    const unknown = await refusal(proprCancel(ctxOf(net), { symbol: "BTC", account: "propr-zzzz9999", dry_run: false }));
    expect(unknown).toMatch(/propr-zzzz9999.*not an active Propr account/);
    expect(unknown).toContain(DA);
    const read: AccountsRead = { accounts: [], manual: [{ id: "propr-old", label: "old", platform: "propr", size: 10_000, status: "breached" }], notes: [], error: null, at: "" };
    const breached = await refusal(proprClose(ctxOf(net, {}, { accounts: async () => read }), { symbol: "ETH", account: "propr-old", dry_run: false }));
    expect(breached).toContain("is breached");
    // Propr lists only the first account now: the second is inactive.
    const one = twoAccounts({ attempts: [A] });
    expect(await refusal(proprClose(ctxOf(one), { symbol: "ETH", account: DB, dry_run: false }))).toContain("not an active Propr account");
    expect(one.orderPosts()).toHaveLength(0);
    expect(net.cancels()).toHaveLength(0);
  });

  test("every gate still holds with an account named: TRADING_ENABLED, dry run by default, a missing key, a bad account value", async () => {
    const net = twoAccounts();
    expect(await refusal(proprCancel(ctxOf(net, { TRADING_ENABLED: undefined }), { symbol: "BTC", account: DA, dry_run: false }))).toMatch(/TRADING_ENABLED/);
    expect(await refusal(proprClose(ctxOf(net, { TRADING_ENABLED: "false" }), { symbol: "ETH", account: DA, dry_run: false }))).toMatch(/TRADING_ENABLED/);
    expect(await refusal(proprCancel(ctxOf(net, { PROPR_API_KEY: undefined }), { symbol: "BTC", account: DA }))).toMatch(/PROPR_API_KEY/);
    expect(await refusal(proprCancel(ctxOf(net), { symbol: "BTC", account: 5 }))).toMatch(/account:/);
    const d = (await proprCancel(ctxOf(net), { symbol: "BTC", account: DA })) as Record<string, any>;
    expect([d.status, d.would_cancel.map((o: Row) => o.order_id)]).toEqual(["dry_run", ["EA"]]);
    // The kill switch pulls entries, not exits: a cancel and a close still run.
    const k = (await proprCancel(ctxOf(net, { PROPR_KILL: "true" }), { symbol: "BTC", account: DA, dry_run: false })) as Record<string, any>;
    expect(k.status).toBe("cancelled");
    expect(net.orderPosts()).toHaveLength(0);
  });

  test("the reduce-state rules stay: the only stop on an open position is not cancelled", async () => {
    const net = twoAccounts();
    const msg = await refusal(proprCancel(ctxOf(net), { symbol: "ETH", account: DA, order_id: "SA", dry_run: false }));
    expect(msg).toMatch(/only stop/);
    expect(net.cancels()).toHaveLength(0);
  });

  test("a stop goes only when the others cover the whole position, and a resting entry keeps its own", async () => {
    const net = twoAccounts();
    const sa = net.orders[A]!.find((o) => o.orderId === "SA")!;
    const off = (id: string) => proprCancel(ctxOf(net), { symbol: "ETH", account: DA, order_id: id, dry_run: false });
    const group = "g-rung";
    net.orders[A]!.push({ ...sa, orderId: "RS", orderGroupId: group }, { ...net.orders[A]!.find((o) => o.orderId === "EA")!, orderId: "RE", base: "ETH", asset: "ETH", orderGroupId: group });
    expect(await refusal(off("SA"))).toMatch(/only stop/); // the rung's stop is not cover for what is held
    expect(await refusal(off("RS"))).toMatch(/still resting/);
    net.orders[A]!.push({ ...sa, orderId: "HALF", quantity: String(Number(sa.quantity) / 2) });
    expect(await refusal(off("SA"))).toMatch(/other stops cover/);
    expect(net.cancels()).toHaveLength(0);
    net.orders[A]!.push({ ...sa, orderId: "FULL" });
    expect(((await off("SA")) as Row).status).toBe("cancelled");
  });
});

describe("a cancel, a close and the sweep respect the account's mode", () => {
  const cancelA = (c: TradeCtx) => proprCancel(c, { symbol: "BTC", account: DA, dry_run: false });
  const closeA = (c: TradeCtx) => proprClose(c, { symbol: "ETH", account: DA, dry_run: false });

  test("dry, or no mode stored: a close is refused, and a cancel takes only this system's entries; dry runs still answer", async () => {
    for (const kv of [new MemoryKv(), kvWith({}), kvWith({ [DB]: "auto" })]) {
      const net = twoAccounts();
      expect(await refusal(closeA(ctxOf(net, {}, {}, kv)))).toMatch(new RegExp(`${DA} is in dry mode`));
      expect(((await proprCancel(ctxOf(net, {}, {}, kv), { symbol: "BTC", account: DA })) as Row).status).toBe("dry_run");
      expect(((await proprClose(ctxOf(net, {}, {}, kv), { symbol: "ETH", account: DA })) as Row).status).toBe("dry_run");
      expect([net.cancels().length, net.orderPosts().length]).toEqual([0, 0]);
      const byHand = { ...net.orders[A]!.find((o) => o.orderId === "EA")!, orderId: "HAND", intentId: "by-hand" };
      net.orders[A]!.push(byHand);
      for (const id of ["HAND", "SA"]) expect(await refusal(proprCancel(ctxOf(net, {}, {}, kv), { symbol: id === "SA" ? "ETH" : "BTC", account: DA, order_id: id, dry_run: false }))).toMatch(/dry mode|only stop/);
      expect(((await cancelA(ctxOf(net, {}, {}, kv))) as Row).cancelled).toEqual(["EA"]);
      expect(net.orders[A]!.find((o) => o.orderId === "HAND")!.status).toBe("open");
    }
  });

  test("approve: orders can be withdrawn, a close is refused", async () => {
    const net = twoAccounts();
    const kv = kvWith({ [DA]: "approve" });
    expect(((await cancelA(ctxOf(net, {}, {}, kv))) as Row).status).toBe("cancelled");
    expect(await refusal(closeA(ctxOf(net, {}, {}, kv)))).toMatch(/approve mode/);
    expect(net.orderPosts()).toHaveLength(0);
  });

  test("auto on one account opens nothing on the other", async () => {
    const net = twoAccounts();
    const kv = kvWith({ [DA]: "auto" });
    expect(((await closeA(ctxOf(net, {}, {}, kv))) as Row).status).toBe("closed");
    expect(await refusal(proprClose(ctxOf(net, {}, {}, kv), { symbol: "ETH", account: DB, dry_run: false }))).toMatch(new RegExp(`${DB} is in dry mode`));
    expect(net.orders[B]!.find((o) => o.orderId === "EB")!.status).toBe("open");
  });

  test("a mode store that cannot be read is dry", async () => {
    const net = twoAccounts();
    const kv = kvWith();
    const read = kv.getVersioned.bind(kv);
    kv.getVersioned = (async (k: string) => {
      if (k === "desk:modes") throw new Error("store down");
      return read(k);
    }) as typeof kv.getVersioned;
    expect(await refusal(closeA(ctxOf(net, {}, {}, kv)))).toMatch(/could not be read/);
    expect([net.cancels().length, net.orderPosts().length]).toEqual([0, 0]);
  });

  test("the session-end sweep withdraws this system's entries on a dry account too", async () => {
    const net = twoAccounts();
    const r = (await sessionEndSweep(ctxOf(net, { SESSION_END: "09:00" }, {}, kvWith({ [DA]: "auto" })))) as Record<string, any>;
    expect(r.accounts.map((a: Row) => [a.desk_account, a.status, a.cancelled])).toEqual([[DA, "swept", ["EA"]], [DB, "swept", ["EB"]]]);
  });
});

describe("reads", () => {
  test("two active accounts: both are returned, each with its own data; the account names one", async () => {
    const net = twoAccounts({ positions: { [A]: [position("ETH")], [B]: [] } });
    const all = (await proprAccount(ctxOf(net))) as Record<string, any>;
    expect(all.accounts.map((a: Row) => a.desk_account)).toEqual([DA, DB]);
    expect(all.accounts.map((a: Row) => a.account_id)).toEqual([A, B]);
    expect(all.accounts.map((a: Row) => a.open_positions)).toEqual([1, 0]);
    expect(all.balance).toBeUndefined();
    const pos = (await proprPositions(ctxOf(net))) as Record<string, any>;
    expect(pos.accounts.map((a: Row) => [a.desk_account, (a.positions as Row[]).length])).toEqual([[DA, 1], [DB, 0]]);
    const one = (await proprOrders(ctxOf(net), "BTC", DB)) as Record<string, any>;
    expect([one.desk_account, one.orders.map((o: Row) => o.order_id), one.accounts]).toEqual([DB, ["EB"], undefined]);
    expect(((await proprAccount(ctxOf(net), B)) as Record<string, any>).account_id).toBe(B);
  });

  test("one account failing does not hide the other's read", async () => {
    const net = twoAccounts({ down: new Set([B]) });
    for (const r of [(await proprAccount(ctxOf(net))) as Record<string, any>, (await proprPositions(ctxOf(net))) as Record<string, any>, (await proprOrders(ctxOf(net))) as Record<string, any>]) {
      const [a, b] = r.accounts as Row[];
      expect([a!.desk_account, a!.error]).toEqual([DA, undefined]);
      expect([b!.desk_account, b!.account_id]).toEqual([DB, B]);
      expect(String(b!.error)).toMatch(/not readable|503|down/);
    }
  });

  test("exactly one active account keeps today's top-level shape and adds the array", async () => {
    const net = twoAccounts({ attempts: [A] });
    const r = (await proprAccount(ctxOf(net))) as Record<string, any>;
    expect([r.source, r.account_id, r.balance, r.desk_account]).toEqual(["propr", A, 25000, DA]);
    expect(r.accounts).toHaveLength(1);
    expect(r.accounts[0]).toMatchObject({ desk_account: DA, account_id: A, balance: 25000 });
    // Plan not named: the view shows the strictest floor, as the engine sizes it.
    expect(r.max_drawdown).toMatchObject({ limit_pct: 3, floor: 24_250 });
    const p = (await proprPositions(ctxOf(net))) as Record<string, any>;
    expect([p.source, p.positions.length, p.accounts[0].desk_account]).toEqual(["propr", 1, DA]);
  });

  test("a named account that is not active is refused; with no key the answer is simulated as before", async () => {
    const net = twoAccounts();
    expect(await refusal(proprOrders(ctxOf(net), null, "nope"))).toMatch(/not an active Propr account/);
    const sim = (await proprPositions(ctxOf(net, { PROPR_API_KEY: undefined }))) as Record<string, any>;
    expect(sim).toEqual({ source: "simulated", positions: [] });
    expect(await refusal(proprPositions(ctxOf(net, { PROPR_API_KEY: undefined }), DA))).toMatch(/PROPR_API_KEY/);
  });

  test("Propr unreachable is an error, not an empty account list", async () => {
    const dead = (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch;
    const kv = new MemoryKv();
    await expect(proprPositions({ env: LIVE, kv, journal: new AgentJournal(kv), fetch: dead, now: () => NOW, caller: { keyId: "k", name: "t" } })).rejects.toThrow(/not readable/);
  });
});

describe("the stop of an entry that filled in part, before the position is listed", () => {
  const rig = (o: { filled?: string; fillsOnCancel?: string; more?: Row[]; held?: boolean } = {}) => {
    const rows: Row[] = [{ ...entry("EA", "BTC"), side: "buy", cumulativeQuantity: o.filled ?? "0" }, { ...stop("SA", "BTC"), side: "sell", orderGroupId: "G-EA" }, ...(o.more ?? [])];
    const net = twoAccounts({ attempts: [A], orders: { [A]: rows }, positions: { [A]: o.held ? [{ ...position("BTC"), quantity: "0.4" }] : [] }, onCancel: (id) => (id === "EA" && o.fillsOnCancel && (rows[0]!.cumulativeQuantity = o.fillsOnCancel), null) });
    const kv = kvWith();
    const c = ctxOf(net, {}, {}, kv);
    const broker = proprBroker({ env: { ...LIVE }, kv, dry: () => false, propr: { proprCancel: (_c: TradeCtx, b: Record<string, unknown>) => proprCancel(c, b), proprClose, proprAccount } } as never);
    const status = (id: string) => rows.find((x) => x.orderId === id)!.status;
    return { c, status, withdraw: () => broker.cancelOrders!({ id: DA, proprAccountId: A } as never, "BTC", ["EA", "SA"]) };
  };
  test("withdrawing the order by id pulls the entry, keeps its stop and says it is not withdrawn", async () => {
    for (const o of [{ filled: "0.4" }, { fillsOnCancel: "0.4" }, { filled: "0.4", held: true }]) {
      const r = rig(o);
      const out = await r.withdraw();
      expect(out.ok).toBe(false);
      expect(out.note).toContain("EA: cancelled after filling 0.4");
      expect([r.status("EA"), r.status("SA")]).toEqual(["cancelled", "open"]);
    }
  });
  test("an entry that filled nothing is withdrawn with its stop", async () => {
    const r = rig();
    expect((await r.withdraw()).ok).toBe(true);
    expect([r.status("EA"), r.status("SA")]).toEqual(["cancelled", "cancelled"]);
  });
  test("cancelling the whole coin after the entry is gone keeps the stop too", async () => {
    const r = rig({ filled: "0.4" });
    await proprCancel(r.c, { symbol: "BTC", order_id: "EA", dry_run: false });
    const out = (await proprCancel(r.c, { symbol: "BTC", dry_run: false })) as Record<string, any>;
    expect([out.cancelled, out.kept.map((o: Row) => o.order_id)]).toEqual([[], ["SA"]]);
  });
  test("once an exit for the filled part shows, the stop is a leftover: it goes, and the entry still does not count as unfilled", async () => {
    const r = rig({ filled: "0.4", more: [{ orderId: "X", type: "market", reduceOnly: true, side: "sell", positionSide: "long", base: "BTC", status: "filled", quantity: "0.4", cumulativeQuantity: "0.4" }] });
    expect((await r.withdraw()).ok).toBe(false);
    expect([r.status("EA"), r.status("SA")]).toEqual(["cancelled", "cancelled"]);
  });
});

test("a trade list that can't be read does not stop a cancel or a close", async () => {
  const net = twoAccounts({ attempts: [A] });
  const f = (async (u: RequestInfo | URL, i?: RequestInit) => (/\/trades/.test(String(u)) ? new Response("{}", { status: 503 }) : net.f(u, i))) as typeof fetch;
  const c = { ...ctxOf(net), fetch: f };
  expect(((await proprCancel(c, { symbol: "BTC", dry_run: false })) as Row).cancelled).toEqual(["EA"]);
  expect(((await proprClose(c, { symbol: "ETH", dry_run: false })) as Row).status).toBe("closed");
});

describe("session-end sweep over several accounts", () => {
  const env = { SESSION_END: "09:00" };
  test("an entry Propr would not cancel is not counted as cancelled, and the next run looks again", async () => {
    const net = twoAccounts({ attempts: [A], onCancel: (id) => (id === "EA" ? new Response(JSON.stringify({ message: "already filled" }), { status: 400 }) : null) });
    const kv = kvWith();
    const r = (await sessionEndSweep(ctxOf(net, env, {}, kv))) as Record<string, any>;
    expect([r.status, r.cancelled, r.failed]).toEqual(["partial", [], ["EA"]]);
    net.orders[A]!.find((o) => o.orderId === "EA")!.status = "filled";
    expect(((await sessionEndSweep(ctxOf(net, env, {}, kv))) as Row).status).toBe("swept");
  });
  test("each active account is swept on its own: its entries cancelled, its stops kept, its own day record", async () => {
    const net = twoAccounts();
    const kv = kvWith();
    const r = (await sessionEndSweep(ctxOf(net, env, {}, kv))) as Record<string, any>;
    expect(r.status).toBe("swept");
    expect(r.accounts.map((a: Row) => [a.desk_account, a.status, a.cancelled])).toEqual([[DA, "swept", ["EA"]], [DB, "swept", ["EB"]]]);
    expect(net.orders[A]!.find((o) => o.orderId === "SA")!.status).toBe("open");
    expect(((await kv.get(`agent:session-sweep:${A}`)) as { complete: boolean }).complete).toBe(true);
    const again = (await sessionEndSweep(ctxOf(net, env, {}, kv))) as Record<string, any>;
    expect(again.status).toBe("skipped");
  });

  test("one account failing does not stop the others; only the failed one is retried", async () => {
    const net = twoAccounts({ down: new Set([A]) });
    const kv = kvWith();
    const first = (await sessionEndSweep(ctxOf(net, env, {}, kv))) as Record<string, any>;
    expect(first.status).toBe("partial");
    const [a, b] = first.accounts as Row[];
    expect([a!.desk_account, a!.status]).toEqual([DA, "failed"]);
    expect([b!.desk_account, b!.status, b!.cancelled]).toEqual([DB, "swept", ["EB"]]);
    net.down.clear();
    const second = (await sessionEndSweep(ctxOf(net, env, {}, kv))) as Record<string, any>;
    expect(second.accounts.map((x: Row) => [x.desk_account, x.status, x.cancelled])).toEqual([[DA, "swept", ["EA"]], [DB, "skipped", undefined]]);
  });

  test("TRADING_ENABLED off: report only on every account, nothing cancelled", async () => {
    const net = twoAccounts();
    const r = (await sessionEndSweep(ctxOf(net, { ...env, TRADING_ENABLED: undefined }))) as Record<string, any>;
    expect([r.status, r.accounts.map((a: Row) => a.status)]).toEqual(["report_only", ["report_only", "report_only"]]);
    expect(net.cancels()).toHaveLength(0);
  });

  test("one active account keeps the single-account answer", async () => {
    const net = twoAccounts({ attempts: [B] });
    const r = (await sessionEndSweep(ctxOf(net, env))) as Record<string, any>;
    expect([r.status, r.cancelled, r.desk_account, r.accounts]).toEqual(["swept", ["EB"], DB, undefined]);
  });
});

describe("the REST routes pass `account` through", () => {
  test("GET orders?account= and POST cancel with account in the body", async () => {
    const net = twoAccounts();
    const kv = kvWith();
    const tradeKey = (await new KeyStore(kv).create("trader", ["trade:read", "trade:execute"])).key;
    const stub: EditFn = async (r) => ({ title: "x", body: r.raw, model: "stub", warnings: [] });
    const app = createApp({ env: { APP_PASSWORD: "pw", ...LIVE }, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), agent: { editor: stub, fetch: net.f, now: () => NOW } });
    const call = (path: string, init: RequestInit & { json?: unknown } = {}) => app(new Request(`https://desk.example/api/server?__path=${path}`, { ...init, headers: { authorization: `Bearer ${tradeKey}`, ...(init.json ? { "content-type": "application/json" } : {}) }, body: init.json ? JSON.stringify(init.json) : undefined }));
    const o = (await (await call(`/api/v1/propr/orders&account=${DB}`)).json()) as Record<string, any>;
    expect([o.desk_account, o.orders.map((x: Row) => x.order_id)]).toEqual([DB, ["EB", "SB"]]);
    const refused = await call("/api/v1/propr/cancel", { method: "POST", json: { symbol: "BTC", dry_run: false } });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toContain(DB);
    const done = await call("/api/v1/propr/cancel", { method: "POST", json: { symbol: "BTC", dry_run: false, account: DA } });
    expect([done.status, ((await done.json()) as Record<string, any>).cancelled]).toEqual([200, ["EA"]]);
  });
});

describe("the journal's live sync", () => {
  test("every active account is read, whatever PROPR_ACCOUNT_ID says; the one it already stood on stays first", async () => {
    const net = twoAccounts();
    const env = { PROPR_API_KEY: "pk_live_test", PROPR_ACCOUNT_ID: B };
    const ids = async (prefer?: string) => (await readPropr(env, NOW, undefined, net.f, prefer)).accounts.map((a) => a.live.accountId);
    expect(await ids()).toEqual([A, B]);
    expect(await ids(B)).toEqual([B, A]);
    expect(await ids("urn:prp-account:NOPE")).toEqual([A, B]);
  });
});
