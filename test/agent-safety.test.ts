// Execution safety on the agent path (REST and MCP): the cases an audit found failing open. Propr and Hyperliquid are
// faked; the fake keeps the orders it is sent, so a second call sees what the first one placed.
import { describe, expect, test } from "bun:test";
import { KeyStore, readAudit } from "../src/core/auth.ts";
import type { EditFn } from "../src/core/editor.ts";
import { parseDryRun, InputError } from "../src/core/risk.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";

const NOW = Date.UTC(2026, 10, 18, 10, 0);
const ACCOUNT = "urn:prp-account:T";
const LIVE_ENV = { PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true", PROPR_ACCOUNT_ID: ACCOUNT };
const COINS: Record<string, number> = { BTC: 90_000, ETH: 3_000, SOL: 200, HYPE: 40, DOGE: 0.2 };
const SZ: Record<string, number> = { BTC: 5, ETH: 4, SOL: 2, HYPE: 2, DOGE: 0 };

type Sent = { url: string; method: string; body: unknown };
type Row = Record<string, unknown>;
type VenueOpts = { positions?: Row[]; orders?: Row[]; account?: Row; attempts?: Row[]; failCancel?: (orderId: string) => boolean; clock?: () => number };

/** Hyperliquid and Propr, faked and stateful: posted orders rest as open and come back on the next read. */
function fakeVenue(opts: VenueOpts = {}) {
  const sent: Sent[] = [];
  const orders: Row[] = [...(opts.orders ?? [])];
  const positions: Row[] = [...(opts.positions ?? [])];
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
    if (path.endsWith("/trades")) return page([]);
    if (path.endsWith("/orders") && method === "GET") return page(orders);
    if (path.endsWith("/orders") && method === "POST") {
      const b = body as { orderGroupId?: string; orders: Row[] };
      const made = b.orders.map((o) => ({ ...o, orderId: `urn:prp-order:${++seq}`, orderGroupId: b.orderGroupId, status: "open", createdAt: new Date(opts.clock?.() ?? NOW).toISOString() }));
      orders.unshift(...made);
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

async function setup(env: Record<string, string | undefined> = {}, net = fakeVenue(), kv: MemoryKv = new MemoryKv(), now: () => number = () => NOW) {
  const ks = new KeyStore(kv);
  const tradeKey = (await ks.create("trader", ["trade:read", "trade:execute"])).key;
  const journalKey = (await ks.create("claude", ["journal:read", "journal:write"])).key;
  const app = createApp({ env: { JOURNAL_PASSWORD: "pw", ...env }, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), agent: { editor: stubEditor, fetch: net.f, now } });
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
    ["ladder", "/api/v1/propr/ladder", btcLadder()],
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
      toolCall(1, "propr_place_ladder", { ...btcLadder(), dry_run: "True" }),
      toolCall(2, "propr_cancel", { symbol: "BTC", dry_run: 1 }),
      toolCall(3, "propr_close", { symbol: "ETH", dry_run: "yes" }),
      toolCall(4, "propr_place_ladder", { ...btcLadder(), dry_run: null }),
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

