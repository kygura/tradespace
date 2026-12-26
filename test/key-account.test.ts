// One key, one account (src/agent/reach.ts): a tied key acts on its own account and nowhere else, whatever tool it calls.
// Propr is faked with two active accounts on auto, so a slip would show as an order or a cancel on the other one.
import { describe, expect, test } from "bun:test";
import { REACH, reach } from "../src/agent/reach.ts";
import { TOOLS, toolByName } from "../src/agent/tools.ts";
import { KeyStore, readAudit } from "../src/core/auth.ts";
import { readInbox } from "../src/desk/inbox.ts";
import { GUARD_KEY, emptyGuard } from "../src/guard/propr-guard.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { ACTIVE_KEY, BEAT_KEY } from "../src/algo/store.ts";

const NOW = Date.UTC(2026, 10, 18, 10, 0);
const A = "urn:prp-account:AAAA1111", B = "urn:prp-account:BBBB2222";
const DA = "propr-aaaa1111", DB = "propr-bbbb2222";
type Row = Record<string, any>;

function venue() {
  const sent: Array<{ account: string; what: "order" | "cancel"; body: any }> = [];
  const orders: Record<string, Row[]> = Object.fromEntries([A, B].map((a) => [a, [{ orderId: `E${a.slice(-8, -4)}`, type: "limit", intentId: "0123456789AGT0000000000000", reduceOnly: false, status: "open", base: "ETH", positionSide: "long", side: "buy", price: "2900", quantity: "0.1", orderGroupId: `g${a}` }, { orderId: `S${a.slice(-8, -4)}`, type: "stop_market", reduceOnly: true, status: "open", base: "ETH", positionSide: "long", triggerPrice: "2850", quantity: "0.1", orderGroupId: `g${a}` }, { orderId: `P${a.slice(-8, -4)}`, type: "stop_market", side: "sell", positionId: "P", reduceOnly: true, status: "open", base: "ETH", positionSide: "long", triggerPrice: "2950", quantity: "0.1" }]]));
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const b = init?.body ? JSON.parse(String(init.body)) : {};
    const ok = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
    if (url.includes("hyperliquid")) {
      if (b.type === "l2Book") return ok({ coin: "BTC", time: NOW, levels: [[{ px: "89995", sz: "50", n: 9 }], [{ px: "90005", sz: "50", n: 9 }]] });
      if (b.type === "allMids") return ok({ BTC: "90000", ETH: "3000" });
      if (b.type === "candleSnapshot") {
        const step = ({ "1m": 1, "15m": 15, "30m": 30, "1h": 60, "4h": 240, "1d": 1440 } as Record<string, number>)[b.req.interval]! * 60_000;
        return ok(Array.from({ length: 60 }, (_, i) => ({ t: Math.floor(NOW / step) * step - (59 - i) * step, o: "90000", h: "90090", l: "89910", c: "90000", v: "10" })));
      }
      const ctx = (px: string) => ({ markPx: px, oraclePx: px, funding: "0", openInterest: "1", dayNtlVlm: "1", prevDayPx: px });
      return ok([{ universe: [{ name: "BTC", maxLeverage: 40, szDecimals: 5 }, { name: "ETH", maxLeverage: 25, szDecimals: 4 }] }, [ctx("90000"), ctx("3000")]]);
    }
    const path = decodeURIComponent(new URL(url).pathname).replace(/^\/v1/, "");
    const page = (rows: Row[]) => ok({ data: rows, total: rows.length });
    if (path === "/leverage-limits/effective") return ok({ defaultMax: 5, overrides: {} });
    if (path === "/health") return ok({ status: "OK" });
    if (path === "/health/services") return ok({ core: "OK" });
    if (path === "/challenge-attempts") return page([A, B].map((accountId) => ({ accountId, status: "active", initialBalance: 25000 })));
    if (/^\/accounts\/[^/]+$/.test(path)) return ok({ balance: "25000", marginBalance: "25000", totalUnrealizedPnl: "0" });
    const c = /^\/accounts\/([^/]+)\/orders\/([^/]+)\/cancel$/.exec(path);
    if (c) {
      sent.push({ account: c[1]!, what: "cancel", body: c[2] });
      return ok({}, 201);
    }
    const m = /^\/accounts\/([^/]+)\/(positions|orders|trades)$/.exec(path);
    if (m && init?.method === "POST") {
      sent.push({ account: m[1]!, what: "order", body: b });
      return ok({ data: b.orders.map((r: Row, i: number) => ({ ...r, orderId: `N${sent.length}-${i}`, status: "open" })) }, 201);
    }
    if (m) return page(m[2] === "orders" ? orders[m[1]!]! : m[2] === "positions" ? [{ positionId: "P", base: "ETH", positionSide: "long", quantity: "0.1", entryPrice: "3000", markPrice: "3000", status: "open" }] : []);
    if (/margin-config/.test(path)) return ok({ configId: "c", leverage: "1", marginMode: "cross" });
    return ok({ message: `unexpected ${path}` }, 404);
  }) as typeof fetch;
  return { f, sent };
}

const basic = `Basic ${Buffer.from("desk:pw").toString("base64")}`;
async function desk(account: string | undefined = DA, scopes = ["trade:read", "trade:execute"]) {
  const kv = new MemoryKv();
  await kv.set("desk:modes", { v: 1, modes: { [DA]: "auto", [DB]: "auto" }, migrated: true });
  const v = venue();
  const keys = new KeyStore(kv);
  const made = await keys.create("trader", scopes, account);
  const deskAccounts = async () => ({ accounts: [{ id: DA }, { id: DB }] as never, error: null });
  const app = createApp({ env: { APP_PASSWORD: "pw", PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true" }, journal: new Journal(kv), deskAccounts, readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), agent: { editor: null, fetch: v.f, now: () => NOW } });
  const call = async (method: string, path: string, json?: unknown, auth = `Bearer ${made.key}`) => {
    const r = await app(new Request(`https://desk.example${path}`, { method, headers: { authorization: auth, "content-type": "application/json" }, ...(json ? { body: JSON.stringify(json) } : {}) }));
    return { status: r.status, body: (await r.json()) as Row };
  };
  return { kv, keys, made, call, ...v };
}
const LADDER = { symbol: "BTC", side: "long", range_low: 88_000, range_high: 89_000, orders: 2, risk_pct: 0.3, stop: 86_500, targets: [93_000], leverage: 2, reason: "test", dry_run: false };

describe("the map", () => {
  test("every tool that trades or writes says how it reaches an account", () => {
    const need = TOOLS.filter((t) => t.scope.startsWith("trade:") || !t.readOnly).map((t) => t.name).sort();
    expect(Object.keys(REACH).sort()).toEqual(need);
  });
  test("a tool that is not in it is refused to a tied key", async () => {
    const t = { ...toolByName("propr_close")!, name: "propr_new" };
    expect(await reach(new MemoryKv(), { account: DA }, t, {})).toMatchObject({ error: expect.stringContaining("not open") });
    expect(await reach(new MemoryKv(), {}, t, { x: 1 })).toEqual({ args: { x: 1 } });
  });
  test("no tool that takes an account lets another one through, in either field, by either id", async () => {
    const kv = new MemoryKv();
    for (const [name, how] of Object.entries(REACH)) {
      if (["none", "paper"].includes(how)) continue;
      const t = toolByName(name)!;
      for (const args of [{ account: DB }, { account: B }, { account: ` ${DB.toUpperCase()} ` }, { accounts: [DB] }, { accounts: [DA, DB] }, { accounts: DB }, { account: DA, accounts: [B] }]) {
        expect([name, args, await reach(kv, { account: DA }, t, { ...args, id: "x" })]).toEqual([name, args, { error: expect.stringContaining(DA) }]);
        expect([name, await reach(kv, { account: DA }, t, { ...args, id: "x", reduce_only: true })]).toEqual([name, { error: expect.any(String) }]);
      }
    }
  });
});

describe("a trading key tied to one account", () => {
  test("an entry that names no account goes to its own only, on auto, without asking", async () => {
    const x = await desk();
    const r = await x.call("POST", "/api/v1/propr/ladder", LADDER);
    expect([r.status, r.body.status]).toEqual([200, "placed"]);
    expect(x.sent.length).toBeGreaterThan(0);
    expect([...new Set(x.sent.map((s) => s.account))]).toEqual([A]);
  });
  test("the same entry on a key with no account still goes to both", async () => {
    const x = await desk("");
    await x.call("POST", "/api/v1/propr/ladder", LADDER);
    expect([...new Set(x.sent.map((s) => s.account))].sort()).toEqual([A, B]);
  });
  test("naming the other account is refused before anything runs, for every trade tool", async () => {
    const x = await desk();
    const calls: Array<[string, string, Row?]> = [
      ["POST", "/api/v1/propr/ladder", { ...LADDER, accounts: [DB] }],
      ["POST", "/api/v1/propr/ladder", { ...LADDER, accounts: [DA, DB] }],
      ["POST", "/api/v1/propr/order", { ...LADDER, type: "market", accounts: DB }],
      ["POST", "/api/v1/propr/algos", { ...LADDER, type: "twap", minutes: 10, accounts: [DB] }],
      ["POST", "/api/v1/propr/algos", { symbol: "ETH", type: "market", reduce_only: true, account: DB, dry_run: false }],
      ["POST", "/api/v1/propr/exits", { symbol: "ETH", stop: 2_900, account: B, dry_run: false }],
      ["POST", "/api/v1/propr/trailing-stop", { symbol: "ETH", trail_usd: 50, account: DB, dry_run: false }],
      ["POST", "/api/v1/propr/close", { symbol: "ETH", account: DB, dry_run: false }],
      ["POST", "/api/v1/propr/cancel", { symbol: "ETH", account: DB, dry_run: false }],
      ["PUT", "/api/v1/desk-modes", { account: DB, mode: "dry" }],
      ["GET", `/api/v1/propr/positions?account=${DB}`],
      ["GET", `/api/v1/propr/orders?account=${encodeURIComponent(B)}`],
    ];
    for (const [m, p, b] of calls) expect([p, (await x.call(m, p, b)).status]).toEqual([p, 403]);
    expect(x.sent).toEqual([]);
    expect(((await x.kv.get("desk:modes")) as Row).modes[DB]).toBe("auto");
    expect(((await readAudit(x.kv, 50)) as Row[]).filter((r) => r.status === 403)).toHaveLength(calls.length);
  });
  test("a cancel, a close and a read with no account named are its own, though two are active", async () => {
    const x = await desk();
    expect((await x.call("POST", "/api/v1/propr/cancel", { symbol: "ETH", dry_run: false })).body).toMatchObject({ desk_account: DA, cancelled: ["EAAAA"] });
    await x.call("POST", "/api/v1/propr/close", { symbol: "ETH", dry_run: false });
    expect(x.sent.some((s) => s.what === "order")).toBe(true);
    expect([...new Set(x.sent.map((s) => s.account))]).toEqual([A]);
    const r = await x.call("GET", "/api/v1/propr/positions");
    expect([r.body.desk_account, r.body.accounts]).toEqual([DA, undefined]);
    expect((await x.call("PUT", "/api/v1/desk-modes", { account: DA, mode: "approve" })).status).toBe(200);
  });
  test("an algo on another account cannot be steered; its own can", async () => {
    const x = await desk();
    await x.kv.set(BEAT_KEY, NOW);
    const algo = (id: string, accountId: string) => ({ id, accountId, coin: "BTC", side: "long", spec: { type: "twap" }, live: [], stops: [] });
    await x.kv.set(ACTIVE_KEY, { al_a: algo("al_a", DA), al_b: algo("al_b", DB) });
    for (const action of ["pause", "resume", "cancel"]) expect((await x.call("POST", `/api/v1/propr/algos/al_b/${action}`)).status).toBe(403);
    expect(((await x.kv.get(ACTIVE_KEY)) as Row).al_b.want).toBeUndefined();
    expect((await x.call("POST", "/api/v1/propr/algos/al_a/cancel")).status).toBe(200);
  });
  test("paper stays open to it, and a paper key reaches nothing else", async () => {
    const x = await desk();
    expect((await x.call("GET", "/api/v1/propr/account?account=paper")).body).toMatchObject({ paper: true });
    const p = await desk("paper");
    expect(p.made.record.account).toBe("propr-paper");
    expect((await p.call("POST", "/api/v1/propr/ladder", LADDER)).body).toMatchObject({ status: "placed", paper: true });
    expect((await p.call("POST", "/api/v1/propr/ladder", { ...LADDER, accounts: [DA] })).status).toBe(403);
    expect((await p.call("PUT", "/api/v1/desk-modes", { mode: "dry" })).status).toBe(403);
    expect(p.sent).toEqual([]);
  });
  test("over MCP it is the same gate, and the agent is told its account", async () => {
    const x = await desk();
    const rpc = async (method: string, params: Row) => (await x.call("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method, params })).body.result;
    expect((await rpc("initialize", {})).instructions).toContain(`tied to the account ${DA}`);
    const r = await rpc("tools/call", { name: "propr_close", arguments: { symbol: "ETH", account: DB, dry_run: false } });
    expect([r.isError, r.content[0].text]).toEqual([true, expect.stringContaining(`tied to ${DA}`)]);
    expect((await x.call("GET", "/api/v1")).body.key.account).toBe(DA);
  });
});

describe("a journal key tied to one account", () => {
  const PLAN = { coin: "btc", side: "long", entries: [89_000], stop: 88_000, targets: [93_000], rationale: "range low reclaim after the sweep" };
  test("its setups go to its account; others' setups and every-account ones are out of its hands", async () => {
    const x = await desk(DA, ["journal:read", "journal:write"]);
    const owner = await x.keys.create("claude", ["journal:read", "journal:write"]);
    const auth = `Bearer ${owner.key}`;
    const all = (await x.call("POST", "/api/v1/inbox", PLAN, auth)).body;
    const other = (await x.call("POST", "/api/v1/inbox", { ...PLAN, side: "short", entries: [91_000], stop: 92_000, targets: [87_000], accounts: [DB] }, auth)).body;

    const own = await x.call("POST", "/api/v1/inbox", { ...PLAN, replaces: [other.id] });
    expect([own.status, own.body.accounts]).toEqual([201, [DA]]);
    // Same coin and side, but the first one reaches other accounts too: it is not retired by this key.
    const items = (await readInbox(x.kv)).items;
    expect(items.filter((s) => [all.id, other.id].includes(s.id)).map((s) => s.state)).not.toContain("cancelled");

    expect((await x.call("POST", "/api/v1/inbox", { ...PLAN, accounts: [DB] })).status).toBe(403);
    for (const id of [all.id, other.id]) {
      for (const act of ["hold", "arm", "release", "cancel"]) expect((await x.call("POST", `/api/v1/inbox/${id}/${act}`, { reason: "x" })).status).toBe(403);
      expect((await x.call("PATCH", `/api/v1/inbox/${id}`, { accounts: [DA] })).status).toBe(403);
    }
    expect((await x.call("PATCH", `/api/v1/inbox/${own.body.id}`, { accounts: [DB] })).status).toBe(403);
    expect((await x.call("PATCH", `/api/v1/inbox/${own.body.id}`, { accounts: [] })).body.accounts).toEqual([DA]);
    expect((await x.call("POST", `/api/v1/inbox/${own.body.id}/hold`, { reason: "x" })).status).toBe(200);
    expect((await x.call("POST", "/api/v1/conjectures", { coin: "BTC" })).status).toBe(403);
    expect((await x.call("GET", "/api/v1/inbox")).status).toBe(200);
  });
  test("a guard review of another account is not its to answer", async () => {
    const review = (id: string, accountId: string) => ({ id, accountId, key: "k", coin: "BTC", side: "long", from: 1, to: 2, at: new Date(NOW).toISOString(), status: "open" });
    const x = await desk(DA, ["journal:read", "journal:write"]);
    await x.kv.set(GUARD_KEY, { ...emptyGuard(), reviews: { gu_a: review("gu_a", DA), gu_b: review("gu_b", DB) } });
    const say = (id: string) => x.call("POST", `/api/v1/guard/upkeep/${id}`, { verdict: "close", reason: "gone" });
    expect([(await say("gu_b")).status, (await say("gu_a")).status]).toEqual([403, 200]);
  });
});

describe("making and tying keys on the page", () => {
  const TRADE = { name: "bot", scopes: ["trade:read", "trade:execute"], confirm_execute: true };
  test("a trading key needs an account the desk lists; a journal key does not", async () => {
    const x = await desk();
    const make = (b: Row) => x.call("POST", "/api/agent-keys", b, basic);
    expect((await make(TRADE)).body.error).toContain("one account");
    expect((await make({ ...TRADE, account: "propr-nope" })).body.error).toContain("not one the desk lists");
    const r = await make({ ...TRADE, account: DB });
    expect([r.status, r.body.record.account]).toEqual([201, DB]);
    expect((await make({ name: "notes", scopes: ["journal:read"] })).status).toBe(201);
  });
  test("an old key works as before until it is tied, then only there, once and for good", async () => {
    const x = await desk("");
    const id = x.made.record.id;
    expect((await x.call("GET", "/api/v1/propr/positions")).body.accounts).toHaveLength(2);
    const tie = (account: string) => x.call("POST", `/api/agent-keys/${id}/account`, { account }, basic);
    expect((await tie("propr-nope")).status).toBe(400);
    expect((await tie(DB)).body.keys[0].account).toBe(DB);
    expect((await tie(DA)).status).toBe(400);
    expect((await x.call("GET", "/api/v1/propr/positions")).body.desk_account).toBe(DB);
    expect((await x.call("GET", `/api/v1/propr/positions?account=${DA}`)).status).toBe(403);
    expect(JSON.stringify(await readAudit(x.kv, 50))).toContain("key_account");
    // A key cannot tie itself.
    expect((await x.call("POST", `/api/agent-keys/${id}/account`, { account: DA })).status).toBe(401);
  });
});
