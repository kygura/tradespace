import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { KeyStore, checkScopes, readAudit, redact } from "../src/core/auth.ts";
import { lintStyle, type EditFn } from "../src/core/editor.ts";
import { AgentJournal, parseAddInput, similarity } from "../src/core/journal.ts";
import { agentId, isAgentId, ladderRequests, pendingEntryRisk } from "../src/core/propr.ts";
import {
  RISK_DEFAULTS,
  InputError,
  killSwitchReasons,
  localHHMM,
  orderTypeReasons,
  parseLadderInput,
  pastSessionEnd,
  planLadder,
  riskConfigFromEnv,
  ruleBufferReasons,
  rungPrices,
  sessionReasons,
  stopReasons,
  type RiskAccount,
  type RiskConfig,
} from "../src/core/risk.ts";
import { isLadderId } from "../src/exec/ulid.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { proprDeskId, setMode } from "../src/engine/modes.ts";
import { seedBodies } from "../src/agent/seed.ts";

// 18 Nov 2026, 10:00 UTC = 10:00 in the Canaries (WET, UTC+0 in winter).
const NOW = Date.UTC(2026, 10, 18, 10, 0);
const cfg = (over: Partial<RiskConfig> = {}): RiskConfig => ({ ...RISK_DEFAULTS, ...over });
const acct = (over: Partial<RiskAccount> = {}): RiskAccount => ({ equity: 25_000, balance: 25_000, startingBalance: 25_000, dayStartBalance: 25_000, openRiskUsd: 0, pendingRiskUsd: 0, positions: [], working: [], ...over });
const BTC = { mid: 85_500, szDecimals: 5, firmMaxLeverage: 5 };
const ladder = (over: Record<string, unknown> = {}) =>
  parseLadderInput({ symbol: "BTC", side: "short", range_low: 86_000, range_high: 87_000, orders: 5, risk_pct: 0.5, stop: 88_000, targets: [80_000], leverage: 3, reason: "86K supply shelf", ...over });
// A long under the market, for the cases that need one.
const longLadder = (over: Record<string, unknown> = {}) => ladder({ side: "long", range_low: 84_000, range_high: 85_000, stop: 83_000, targets: [92_000], ...over });

describe("risk: inputs", () => {
  test("a missing stop is refused before anything else", () => {
    expect(() => ladder({ stop: undefined })).toThrow(/stop loss is required/);
    expect(() => ladder({ stop: "" })).toThrow(InputError);
  });
  test("reason, risk and side are required; dry_run defaults to true", () => {
    expect(() => ladder({ reason: "" })).toThrow(/reason/);
    expect(() => ladder({ risk_pct: undefined })).toThrow(/total_risk_usd or risk_pct/);
    expect(() => ladder({ total_risk_usd: 100 })).toThrow(/not both/);
    expect(() => ladder({ side: "up" })).toThrow(/side/);
    expect(ladder().dry_run).toBe(true);
    expect(ladder({ dry_run: false }).dry_run).toBe(false);
    expect(ladder({ symbol: "btc-usdc" }).symbol).toBe("BTC");
  });
  test("stop on the wrong side of the range", () => {
    expect(stopReasons({ side: "long", range_low: 84_000, range_high: 85_000, stop: 84_500 })).toHaveLength(1);
    expect(stopReasons({ side: "long", range_low: 84_000, range_high: 85_000, stop: 83_000 })).toEqual([]);
    expect(stopReasons({ side: "short", range_low: 86_000, range_high: 87_000, stop: 86_500 })).toHaveLength(1);
    const { plan, reasons } = planLadder(ladder({ stop: 86_500 }), acct(), BTC, cfg());
    expect(plan).toBeNull();
    expect(reasons.join()).toMatch(/must be over range_high/);
  });
});

describe("risk: sizing", () => {
  test("size comes from the risk and the distance to the stop, equal per rung", () => {
    const { plan, reasons } = planLadder(ladder(), acct(), BTC, cfg());
    expect(reasons).toEqual([]);
    expect(plan!.rungs.map((r) => r.px)).toEqual([87_000, 86_750, 86_500, 86_250, 86_000]);
    // $125 over distances 1000+1250+1500+1750+2000 = 7500 → 0.01666 BTC each.
    expect(plan!.qtyPerRung).toBe(0.01666);
    expect(plan!.riskUsd).toBeLessThanOrEqual(125);
    expect(plan!.riskUsd).toBeGreaterThan(124.8);
    expect(plan!.rr[0]!.fromAvg).toBeCloseTo((86_500 - 80_000) / 1500, 2);
    expect(plan!.rr[0]!.fromWorst).toBeCloseTo((86_000 - 80_000) / 2000, 2);
  });
  test("oversize: risk over MAX_RISK_PCT of equity is refused", () => {
    expect(planLadder(ladder({ risk_pct: 1.5 }), acct(), BTC, cfg()).reasons.join()).toMatch(/over the per-trade cap of \$250/);
    expect(planLadder(ladder({ risk_pct: undefined, total_risk_usd: 300 }), acct(), BTC, cfg()).reasons.join()).toMatch(/per-trade cap/);
    expect(planLadder(ladder({ risk_pct: 1 }), acct(), BTC, cfg()).reasons).toEqual([]);
    // Under a 2% cap 1.5% passes the per-trade cap; with the stop slipping 1.5x it no longer fits the daily buffer.
    const big = planLadder(ladder({ risk_pct: 1.5 }), acct(), BTC, cfg({ maxRiskPct: 2 })).reasons.join();
    expect(big).not.toMatch(/per-trade cap/);
    expect(big).toMatch(/daily-loss limit/);
  });
  test("leverage: over MAX_LEVERAGE or the firm's cap is refused, and so is a size that needs more than asked", () => {
    expect(planLadder(ladder({ leverage: 6 }), acct(), { ...BTC, firmMaxLeverage: 10 }, cfg()).reasons.join()).toMatch(/over the cap of 5x/);
    expect(planLadder(ladder({ leverage: 4 }), acct(), { ...BTC, firmMaxLeverage: 2 }, cfg()).reasons.join()).toMatch(/cap of 2x/);
    // A 0.2% stop at 1% risk needs about 5x.
    const tight = planLadder(ladder({ range_low: 86_900, range_high: 87_000, stop: 87_100, orders: 2, risk_pct: 1, leverage: 2 }), acct(), BTC, cfg());
    expect(tight.reasons.join()).toMatch(/the size needs .*x, over the 2x asked for/);
  });
  test("prop-rule buffer: new risk is refused near the daily-loss or drawdown floor", () => {
    // Daily floor 24,250. Equity 24,400 leaves 150 before the trade; the buffer is 250.
    const near = planLadder(ladder(), acct({ equity: 24_400 }), BTC, cfg());
    expect(near.reasons.join()).toMatch(/daily-loss limit/);
    // Drawdown floor 23,500: 23,700 equity with a day start of 23,700 → daily fine, drawdown inside the buffer.
    const dd = planLadder(ladder({ risk_pct: 0.2 }), acct({ equity: 23_700, balance: 23_700, dayStartBalance: 23_700 }), BTC, cfg());
    expect(dd.reasons.join()).toMatch(/max drawdown/);
    expect(dd.reasons.join()).not.toMatch(/daily-loss/);
    expect(ruleBufferReasons(acct({ openRiskUsd: Infinity }), cfg(), 0).reasons.join()).toMatch(/no stop/);
    expect(ruleBufferReasons(acct({ openRiskUsd: 500 }), cfg(), 0).reasons).toEqual([]);
    expect(ruleBufferReasons(acct({ openRiskUsd: 600 }), cfg(), 0).reasons.join()).toMatch(/daily-loss/);
  });
  test("limit-only: rungs that would cross the current price are refused", () => {
    expect(planLadder(ladder(), acct(), { ...BTC, mid: 86_600 }, cfg()).reasons.join()).toMatch(/would cross the current price/);
    expect(planLadder(longLadder(), acct(), { ...BTC, mid: 84_500 }, cfg()).reasons.join()).toMatch(/would cross/);
    expect(planLadder(longLadder(), acct(), BTC, cfg()).reasons).toEqual([]);
  });
  test("rungs under the minimum order are refused", () => {
    expect(planLadder(ladder({ orders: 20, risk_pct: undefined, total_risk_usd: 2 }), acct(), BTC, cfg()).reasons.join()).toMatch(/under the \$11 minimum/);
  });
  test("R:R is reported, never used to refuse", () => {
    const { plan, reasons } = planLadder(ladder({ targets: [85_900] }), acct(), BTC, cfg());
    expect(plan!.rr[0]!.fromAvg).toBeLessThan(1);
    expect(reasons).toEqual([]);
  });
  test("rung prices cover the range, both ends, Hyperliquid rounding", () => {
    expect(rungPrices(100, 110, 3, 2)).toEqual([110, 105, 100]);
    expect(rungPrices(100, 110, 1, 2)).toEqual([105]);
    // A range narrower than five ticks collapses to the distinct prices.
    expect(rungPrices(1.2345, 1.2346, 5, 0)).toEqual([1.2346, 1.2345]);
  });
});

describe("risk: session end and kill switch", () => {
  test("session end in Atlantic/Canary local time", () => {
    const c = cfg({ sessionEnd: "22:00" });
    expect(localHHMM(NOW, "Atlantic/Canary")).toBe("10:00");
    expect(pastSessionEnd(NOW, c)).toBe(false);
    expect(sessionReasons(Date.UTC(2026, 10, 18, 22, 5), c).join()).toMatch(/past the session end/);
    // Summer: UTC+1, so 21:30 UTC is 22:30 local.
    expect(pastSessionEnd(Date.UTC(2026, 6, 1, 21, 30), c)).toBe(true);
    expect(pastSessionEnd(Date.UTC(2026, 6, 1, 20, 30), c)).toBe(false);
    expect(sessionReasons(Date.UTC(2026, 10, 18, 23, 59), cfg())).toEqual([]);
  });
  test("TRADING_ENABLED not true keeps entries dry; live needs an explicit true; the kill switch refuses even dry runs", () => {
    expect(killSwitchReasons(cfg({ tradingEnabled: false }), false)).toEqual([]);
    expect(killSwitchReasons(cfg({ tradingEnabled: false }), true).join()).toMatch(/TRADING_ENABLED=true/);
    expect(killSwitchReasons(cfg({ tradingEnabled: true }), true)).toEqual([]);
    expect(killSwitchReasons(cfg({ tradingEnabled: true, killed: true }), false).join()).toMatch(/kill switch/);
  });
  test("config from env is clamped", () => {
    const c = riskConfigFromEnv({ MAX_RISK_PCT: "9", MAX_LEVERAGE: "50", RULE_BUFFER_PCT: "-1", SESSION_END: "9:30", TRADING_ENABLED: "false" });
    expect(c).toMatchObject({ maxRiskPct: 2, maxLeverage: 10, ruleBufferPct: 0, sessionEnd: "09:30", tradingEnabled: false });
    expect(riskConfigFromEnv({ SESSION_END: "25:00" }).sessionEnd).toBeNull();
  });
  test("order types: entries are post-only limits, market only to close", () => {
    expect(orderTypeReasons([{ type: "limit", reduceOnly: false, timeInForce: "GTX" }, { type: "stop_market", reduceOnly: true }, { type: "market", reduceOnly: true }])).toEqual([]);
    expect(orderTypeReasons([{ type: "market", reduceOnly: false }]).join()).toMatch(/entries must be limit/);
    expect(orderTypeReasons([{ type: "limit", reduceOnly: false, timeInForce: "GTC" }]).join()).toMatch(/post-only/);
  });
});

describe("propr requests", () => {
  test("one request per rung: post-only entry, reduce-only stop and split targets in one group", () => {
    const { plan } = planLadder(ladder({ targets: [82_000, 80_000] }), acct(), BTC, cfg());
    const reqs = ladderRequests(plan!, "urn:prp-account:T", "seed", NOW, 5);
    expect(reqs).toHaveLength(5);
    const r = reqs[0]!;
    expect(r.orders.map((o) => o.type)).toEqual(["limit", "stop_market", "take_profit_market", "take_profit_market"]);
    expect(r.orders[0]).toMatchObject({ side: "sell", positionSide: "short", timeInForce: "GTX", reduceOnly: false, price: "87000" });
    expect(r.orders[1]).toMatchObject({ side: "buy", reduceOnly: true, triggerPrice: "88000" });
    expect(Number(r.orders[2]!.quantity) + Number(r.orders[3]!.quantity)).toBeCloseTo(plan!.qtyPerRung, 8);
    expect(orderTypeReasons(reqs.flatMap((x) => x.orders))).toEqual([]);
    expect(r.orders.every((o) => isAgentId(o.intentId) && !isLadderId(o.intentId))).toBe(true);
    expect(agentId(NOW, "s", 1, "entry")).toBe(agentId(NOW, "s", 1, "entry"));
  });
  test("pending entry risk: Infinity for a resting entry without a stop in its group", () => {
    const e = { type: "limit", reduceOnly: false, status: "open", price: "100", quantity: "2", orderGroupId: "G" };
    expect(pendingEntryRisk([e, { type: "stop_market", reduceOnly: true, status: "open", triggerPrice: "95", orderGroupId: "G" }])).toBe(10);
    expect(pendingEntryRisk([e])).toBe(Infinity);
  });
});

// ---------- journal ----------

const stubEditor: EditFn = async (r) => ({ title: r.existing ? `${r.existing.title} (merged)` : (r.title ?? "Edited"), body: r.existing ? `${r.existing.body}\n\n${r.raw} [merged]` : `${r.raw} [edited]`, model: "stub-model", warnings: [] });
const input = (over: Record<string, unknown> = {}) => parseAddInput({ kind: "lesson", raw: "Shorting the 86K supply range worked twice in 2026.", title: "Levels over stories", assets: ["btc"], tags: ["Levels"], period: "2026", ...over }, "agent:test");

describe("journal", () => {
  test("add runs the edit pass and keeps raw; tags and assets are normalized", async () => {
    const j = new AgentJournal(new MemoryKv(), stubEditor, () => NOW);
    const r = await j.add(input());
    expect(r.status).toBe("created");
    if (r.status !== "created") return;
    expect(r.entry).toMatchObject({ kind: "lesson", raw: "Shorting the 86K supply range worked twice in 2026.", body: "Shorting the 86K supply range worked twice in 2026. [edited]", assets: ["BTC"], tags: ["levels"], source: "agent:test", status: "draft", edited_by: "stub-model" });
  });
  test("edit false, or no API key, saves the raw text", async () => {
    const j = new AgentJournal(new MemoryKv(), null, () => NOW);
    const r = await j.add(input());
    expect(r.status === "created" && r.entry.body).toBe("Shorting the 86K supply range worked twice in 2026.");
    expect(r.status === "created" && r.edit_error).toMatch(/ANTHROPIC_API_KEY/);
    const r2 = await new AgentJournal(new MemoryKv(), stubEditor).add(input({ edit: false }));
    expect(r2.status === "created" && r2.edited).toBe(false);
  });
  test("an edit pass failure saves the raw text and says why", async () => {
    const j = new AgentJournal(new MemoryKv(), async () => {
      throw new Error("edit pass: rate limited");
    });
    const r = await j.add(input());
    expect(r.status === "created" && r.edit_error).toMatch(/rate limited/);
  });
  test("near-duplicates come back with append, merge or create; each works", async () => {
    const j = new AgentJournal(new MemoryKv(), stubEditor, () => NOW);
    const first = await j.add(input());
    const dupe = await j.add(input({ raw: "Shorting the 86K supply range worked in 2026, twice.", title: "86K shorts" }));
    expect(dupe.status).toBe("duplicate");
    if (dupe.status !== "duplicate" || first.status !== "created") return;
    expect(dupe.duplicate.id).toBe(first.entry.id);
    expect(dupe.options).toEqual(["append", "merge", "create"]);
    const app = await j.add(input({ raw: "Third time in November, not taken.", on_duplicate: "append", duplicate_of: first.entry.id, tags: ["stubbornness"] }));
    expect(app.status).toBe("appended");
    expect(app.status === "appended" && app.entry.body).toMatch(/\*\*Update 2026-11-18\.\*\* Third time in November, not taken\. \[edited\]/);
    expect(app.status === "appended" && app.entry.tags).toEqual(["levels", "stubbornness"]);
    expect(app.status === "appended" && app.entry.raw).toMatch(/Third time/);
    const merged = await j.add(input({ raw: "And the misses came from narratives.", on_duplicate: "merge", duplicate_of: first.entry.id }));
    expect(merged.status === "merged" && merged.entry.title).toBe("Levels over stories (merged)");
    const created = await j.add(input({ on_duplicate: "create" }));
    expect(created.status).toBe("created");
    expect((await j.all()).length).toBe(2);
  });
  test("unrelated entries are not duplicates", () => {
    expect(similarity({ title: "HYPE rotation", body: "Hyperliquid was the venue for oil perps" }, { title: "ZEC", body: "Privacy narrative ran despite the flaw" })).toBeLessThan(0.2);
  });
  test("search by words, tags, assets and kind; get; link; update", async () => {
    const j = new AgentJournal(new MemoryKv(), stubEditor, () => NOW);
    const a = await j.add(input());
    await j.add(parseAddInput({ kind: "market_note", raw: "HYPE is the only always-on venue for oil perps.", assets: ["HYPE"], tags: ["rotation"] }, "agent:test"));
    expect((await j.search({ q: "supply range" })).entries.map((e) => e.kind)).toEqual(["lesson"]);
    expect((await j.search({ assets: ["hype"] })).total).toBe(1);
    expect((await j.search({ tags: ["levels"], kind: "lesson" })).total).toBe(1);
    expect((await j.search({ tags: ["levels", "rotation"] })).total).toBe(0);
    if (a.status !== "created") return;
    expect((await j.get(a.entry.id))?.title).toBe("Levels over stories");
    expect((await j.linkTrades(a.entry.id, ["urn:prp-order:1", "urn:prp-order:1"])).linked_trades).toEqual(["urn:prp-order:1"]);
    const u = await j.update(a.entry.id, { status: "published", raw: "New notes." });
    expect(u.entry).toMatchObject({ status: "published", raw: "New notes.", body: "New notes. [edited]" });
    await expect(j.update("nope", {})).rejects.toThrow(/no entry/);
  });
  test("style lint catches the banned patterns", () => {
    expect(lintStyle("A level — then another")).toHaveLength(1);
    expect(lintStyle("This isn't a narrative, it's a level.").join()).toMatch(/isn't X/);
    expect(lintStyle("The structural edge")).toHaveLength(1);
    expect(lintStyle("What people miss is the flow")).toHaveLength(1);
    expect(lintStyle("Short the 86K supply range: trapped longs sat over it.")).toEqual([]);
  });
});

describe("auth", () => {
  test("trade:execute keys hold trade scopes only; unknown scopes are refused", () => {
    expect(() => checkScopes(["journal:write", "trade:execute"])).toThrow(/own key/);
    expect(() => checkScopes(["admin"])).toThrow(/unknown scope/);
    expect(checkScopes(["trade:read", "trade:execute"])).toEqual(["trade:read", "trade:execute"]);
  });
  test("keys are stored hashed and can be revoked", async () => {
    const kv = new MemoryKv();
    const ks = new KeyStore(kv);
    const { key, record } = await ks.create("Claude", ["journal:read"]);
    expect(record.name).toBe("claude");
    // The secret is everything after "tsk_<10 hex>_": base64url, so it can itself contain "_" (split("_") would cut it
    // to a fragment short enough, or empty, to appear in the stored JSON by chance).
    expect(JSON.stringify(await kv.get("agent:keys"))).not.toContain(key.slice("tsk_0123456789_".length));
    expect((await ks.verify(`Bearer ${key}`))?.id).toBe(record.id);
    expect(await ks.verify(`Bearer ${key}x`)).toBeNull();
    expect(await ks.verify(key)).toBeNull();
    await ks.revoke(record.id);
    expect(await ks.verify(`Bearer ${key}`)).toBeNull();
  });
  test("redact drops secrets from audit rows", () => {
    expect(redact({ api_key: "x", note: "pk_live_ABC and tsk_0123456789_abcdefghijklmnopqrstuvwxyz" })).toEqual({ api_key: "***", note: "pk_*** and tsk_***" });
  });
});

// ---------- the HTTP surface ----------

type Sent = { url: string; method: string; body: unknown };
/** Hyperliquid and Propr, faked. Orders are echoed back as open. */
function fakeNet(opts: { positions?: unknown[]; orders?: unknown[] } = {}) {
  const sent: Sent[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ url, method, body });
    const ok = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
    if (url.includes("hyperliquid")) return ok([{ universe: [{ name: "BTC", maxLeverage: 40, szDecimals: 5 }] }, [{ markPx: "90000", oraclePx: "90000", funding: "0", openInterest: "1", dayNtlVlm: "1", prevDayPx: "90000" }]]);
    const path = new URL(url).pathname.replace(/^\/v1/, "");
    if (path === "/leverage-limits/effective") return ok({ defaultMax: 2, overrides: { BTC: 5 } });
    if (path === "/health") return ok({ status: "OK" });
    if (path === "/health/services") return ok({ core: "OK" });
    if (path === "/challenge-attempts") return ok({ data: [{ accountId: "urn:prp-account:T", status: "active", initialBalance: 25000 }] });
    if (/^\/accounts\/[^/]+$/.test(path)) return ok({ balance: "25000", marginBalance: "25000", totalUnrealizedPnl: "0" });
    if (path.endsWith("/positions")) return ok({ data: opts.positions ?? [] });
    if (path.endsWith("/trades")) return ok({ data: [] });
    if (path.endsWith("/orders") && method === "GET") return ok({ data: opts.orders ?? [] });
    if (path.endsWith("/orders") && method === "POST") return ok({ data: (body as { orders: Array<Record<string, unknown>> }).orders.map((o, i) => ({ ...o, orderId: `urn:prp-order:${String(o.intentId).slice(-6)}${i}`, status: "open" })) }, 201);
    if (/\/orders\/[^/]+\/cancel$/.test(path)) return ok({}, 201);
    if (path.includes("/margin-config/") && method === "GET") return ok({ configId: "cfg1", leverage: "1", marginMode: "cross" });
    if (path.includes("/margin-config/") && method === "PUT") return ok({});
    return ok({ message: `unexpected ${method} ${path}` }, 404);
  }) as typeof fetch;
  return { f, sent };
}

async function setup(env: Record<string, string | undefined> = {}, net = fakeNet()) {
  const kv = new MemoryKv();
  // The desk's automatic mode for the account: these tests are about what a sent ladder does (approval mode, the
  // default, only proposes: test/agent-approvals.test.ts).
  await setMode(kv, 0, proprDeskId("urn:prp-account:T"), "auto");
  const ks = new KeyStore(kv);
  const journalKey = (await ks.create("claude", ["journal:read", "journal:write"])).key;
  const tradeKey = (await ks.create("trader", ["trade:read", "trade:execute"])).key;
  const readKey = (await ks.create("reader", ["journal:read"])).key;
  const app = createApp({ env: { APP_PASSWORD: "pw", PROPR_SIM_BALANCE: "25000", ...env }, journal: new Journal(kv), readRegimeFn: async (_e, now) => ({ at: now, m: null, error: null }), agent: { editor: stubEditor, fetch: net.f, now: () => NOW } });
  const call = (path: string, key: string | null, init: RequestInit & { json?: unknown } = {}) =>
    app(new Request(`https://desk.example/api/server?__path=${path.split("?")[0]}${path.includes("?") ? `&${path.split("?")[1]}` : ""}`, { ...init, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(init.json ? { "content-type": "application/json" } : {}) }, body: init.json ? JSON.stringify(init.json) : init.body }));
  return { kv, app, call, journalKey, tradeKey, readKey, net };
}

describe("REST /api/v1", () => {
  test("no key or a bad key is 401; a key without the scope is 403; every call is audited", async () => {
    const { call, readKey, kv } = await setup();
    expect((await call("/api/v1/journal", null)).status).toBe(401);
    expect((await call("/api/v1/journal", "tsk_0000000000_nottherightkeyatallxx")).status).toBe(401);
    const r = await call("/api/v1/journal", readKey, { method: "POST", json: { kind: "lesson", raw: "x" } });
    expect(r.status).toBe(403);
    expect((await call("/api/v1/journal?q=x", readKey)).status).toBe(200);
    const rows = (await readAudit(kv, 10)) as Array<{ tool: string; status: number; key_name: string; via: string }>;
    expect(rows.map((x) => [x.tool, x.status, x.key_name, x.via])).toEqual([
      ["journal_search", 200, "reader", "rest"],
      ["journal_add_entry", 403, "reader", "rest"],
    ]);
  });
  test("the desk's password session does not open the agent API, and agent keys don't open the desk", async () => {
    const { call, journalKey } = await setup();
    expect((await call("/api/state", journalKey)).status).toBe(401);
  });
  test("journal: add, get, search, patch, link", async () => {
    const { call, journalKey } = await setup();
    const add = await call("/api/v1/journal", journalKey, { method: "POST", json: { kind: "lesson", raw: "Shorting the 86K supply range worked.", tags: ["levels"], assets: ["BTC"] } });
    expect(add.status).toBe(200);
    const a = (await add.json()) as { status: string; entry: { id: string; source: string } };
    expect(a.status).toBe("created");
    expect(a.entry.source).toBe("agent:claude");
    expect(((await (await call(`/api/v1/journal/${a.entry.id}`, journalKey)).json()) as { raw: string }).raw).toMatch(/86K/);
    const s = (await (await call("/api/v1/journal?q=supply&tags=levels&assets=BTC", journalKey)).json()) as { total: number };
    expect(s.total).toBe(1);
    const p = await call(`/api/v1/journal/${a.entry.id}`, journalKey, { method: "PATCH", json: { status: "published" } });
    expect(((await p.json()) as { entry: { status: string } }).entry.status).toBe("published");
    const l = await call(`/api/v1/journal/${a.entry.id}/trades`, journalKey, { method: "POST", json: { trade_ids: ["urn:prp-order:9"] } });
    expect(((await l.json()) as { linked_trades: string[] }).linked_trades).toEqual(["urn:prp-order:9"]);
    expect((await call("/api/v1/journal/je_nope", journalKey)).status).toBe(404);
    expect((await call("/api/v1/journal", journalKey, { method: "POST", json: { kind: "rant", raw: "x" } })).status).toBe(400);
  });
  test("ladder dry run on a simulated account (no Propr key): exact orders, size, risk and R:R; nothing sent", async () => {
    const { call, tradeKey, net } = await setup();
    const r = await call("/api/v1/propr/ladder", tradeKey, { method: "POST", json: { symbol: "BTC", side: "long", range_low: 84000, range_high: 85000, orders: 4, risk_pct: 0.5, stop: 83000, targets: [92000], leverage: 3, reason: "test" } });
    expect(r.status).toBe(200);
    const b = (await r.json()) as { status: string; mode: string; plan: { riskUsd: number; rr: unknown[] }; requests: unknown[]; account: { source: string } };
    expect(b.status).toBe("dry_run");
    expect(b.account.source).toBe("simulated");
    expect(b.plan.riskUsd).toBeLessThanOrEqual(125);
    expect(b.requests).toHaveLength(4);
    expect(net.sent.some((s) => s.method === "POST" && s.url.includes("/orders"))).toBe(false);
  });
  test("ladder refusals come back as 422 with the reasons and the plan", async () => {
    const { call, tradeKey } = await setup();
    const r = await call("/api/v1/propr/ladder", tradeKey, { method: "POST", json: { symbol: "BTC", side: "long", range_low: 84000, range_high: 85000, orders: 4, risk_pct: 3, stop: 83000, leverage: 3, reason: "too big" } });
    expect(r.status).toBe(422);
    const b = (await r.json()) as { reasons: string[]; plan: unknown };
    expect(b.reasons.join()).toMatch(/per-trade cap/);
    expect(b.plan).not.toBeNull();
    expect((await call("/api/v1/propr/ladder", tradeKey, { method: "POST", json: { symbol: "BTC", side: "long", range_low: 1, range_high: 2, orders: 1, risk_pct: 0.5, leverage: 1, reason: "no stop" } })).status).toBe(400);
  });
  test("TRADING_ENABLED=false or unset: live ladders and live cancels are refused, nothing reaches the firm", async () => {
    const off = await setup({ TRADING_ENABLED: "false", PROPR_API_KEY: "pk_live_test" });
    const body = { symbol: "BTC", side: "long", range_low: 84000, range_high: 85000, orders: 2, risk_pct: 0.5, stop: 83000, leverage: 3, reason: "x" };
    const r = await off.call("/api/v1/propr/ladder", off.tradeKey, { method: "POST", json: { ...body, dry_run: false } });
    expect(r.status).toBe(422);
    expect(((await r.json()) as { reasons: string[] }).reasons.join()).toMatch(/TRADING_ENABLED=true/);
    expect((await off.call("/api/v1/propr/cancel", off.tradeKey, { method: "POST", json: { symbol: "BTC", dry_run: false } })).status).toBe(409);
    const unset = await setup({ PROPR_API_KEY: "pk_live_test" });
    const live = await unset.call("/api/v1/propr/ladder", unset.tradeKey, { method: "POST", json: { ...body, dry_run: false } });
    expect(((await live.json()) as { reasons: string[] }).reasons.join()).toMatch(/TRADING_ENABLED=true/);
  });
  test("session end refuses new entries", async () => {
    const { call, tradeKey } = await setup({ SESSION_END: "09:00" });
    const r = await call("/api/v1/propr/ladder", tradeKey, { method: "POST", json: { symbol: "BTC", side: "long", range_low: 84000, range_high: 85000, orders: 2, risk_pct: 0.5, stop: 83000, leverage: 3, reason: "x" } });
    expect(((await r.json()) as { reasons: string[] }).reasons.join()).toMatch(/past the session end/);
  });
  test("live ladder: post-only rungs with stops are sent, and a trade_review draft is written to the journal", async () => {
    const net = fakeNet();
    const { call, tradeKey, journalKey } = await setup({ PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true", PROPR_ACCOUNT_ID: "urn:prp-account:T" }, net);
    const r = await call("/api/v1/propr/ladder", tradeKey, { method: "POST", json: { symbol: "BTC", side: "long", range_low: 84000, range_high: 85000, orders: 3, risk_pct: 0.5, stop: 83000, targets: [92000], leverage: 3, dry_run: false, reason: "Stall zone under the 85K shelf." } });
    const b = (await r.json()) as { status: string; journal_entry_id: string; result: Array<{ role: string; status: string }> };
    expect(b.status).toBe("placed");
    const posts = net.sent.filter((s) => s.method === "POST" && s.url.endsWith("/orders"));
    expect(posts).toHaveLength(3);
    for (const p of posts) expect(orderTypeReasons((p.body as { orders: Array<{ type: string; reduceOnly: boolean; timeInForce: string }> }).orders)).toEqual([]);
    expect(net.sent.some((s) => s.method === "PUT" && s.url.includes("margin-config"))).toBe(true);
    const e = (await (await call(`/api/v1/journal/${b.journal_entry_id}`, journalKey)).json()) as { kind: string; status: string; raw: string; linked_trades: string[]; source: string };
    expect(e).toMatchObject({ kind: "trade_review", status: "draft", raw: "Stall zone under the 85K shelf.", source: "agent:trader" });
    expect(e.linked_trades).toHaveLength(3);
  });
  test("cancel keeps an open position's stop; close is reduce-only at market", async () => {
    const orders = [
      { orderId: "E1", type: "limit", reduceOnly: false, status: "open", base: "BTC", positionSide: "long", price: "84000", quantity: "0.01", orderGroupId: "G1" },
      { orderId: "S1", type: "stop_market", reduceOnly: true, status: "open", base: "BTC", positionSide: "long", triggerPrice: "83000", quantity: "0.02", orderGroupId: "G1" },
    ];
    const positions = [{ positionId: "P1", base: "BTC", positionSide: "long", quantity: "0.02", entryPrice: "85000", markPrice: "85500", status: "open" }];
    const net = fakeNet({ orders, positions });
    const { call, tradeKey } = await setup({ PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true", PROPR_ACCOUNT_ID: "urn:prp-account:T" }, net);
    const dry = (await (await call("/api/v1/propr/cancel", tradeKey, { method: "POST", json: { symbol: "BTC" } })).json()) as { status: string; would_cancel: Array<{ order_id: string }>; kept: Array<{ order_id: string }> };
    expect(dry.status).toBe("dry_run");
    expect(dry.would_cancel.map((o) => o.order_id)).toEqual(["E1"]);
    expect(dry.kept.map((o) => o.order_id)).toEqual(["S1"]);
    expect((await call("/api/v1/propr/cancel", tradeKey, { method: "POST", json: { symbol: "BTC", order_id: "S1", dry_run: false } })).status).toBe(409);
    const close = (await (await call("/api/v1/propr/close", tradeKey, { method: "POST", json: { symbol: "BTC" } })).json()) as { status: string; request: Record<string, unknown> };
    expect(close.status).toBe("dry_run");
    expect(close.request).toMatchObject({ type: "market", side: "sell", reduceOnly: true, closePosition: true, quantity: "0.02" });
  });
  test("session-end cron: after SESSION_END, once a day, cancels unfilled entries and flags open positions", async () => {
    const orders = [{ orderId: "E1", type: "limit", reduceOnly: false, status: "open", base: "BTC", positionSide: "long", price: "84000", quantity: "0.01", orderGroupId: "G1" }];
    const positions = [{ positionId: "P1", base: "ETH", positionSide: "short", quantity: "1", entryPrice: "3000", markPrice: "2990", status: "open" }];
    const net = fakeNet({ orders, positions });
    const { app, call, journalKey } = await setup({ PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true", PROPR_ACCOUNT_ID: "urn:prp-account:T", SESSION_END: "09:00", CRON_SECRET: "cs" }, net);
    const cron = () => app(new Request("https://desk.example/api/server?__path=/api/cron/session-end", { headers: { authorization: "Bearer cs" } }));
    const r = (await (await cron()).json()) as { status: string; cancelled: string[]; journal_entry_id: string };
    expect(r.status).toBe("swept");
    expect(r.cancelled).toEqual(["E1"]);
    const e = (await (await call(`/api/v1/journal/${r.journal_entry_id}`, journalKey)).json()) as { kind: string; body: string; tags: string[] };
    expect(e.kind).toBe("market_note");
    expect(e.body).toMatch(/ETH short 1 from 3000/);
    expect(((await (await cron()).json()) as { status: string }).status).toBe("skipped");
    expect((await app(new Request("https://desk.example/api/server?__path=/api/cron/session-end"))).status).toBe(401);
  });
});

describe("MCP /api/mcp (official SDK client)", () => {
  async function connect(key: string, app: (r: Request) => Promise<Response>) {
    const transport = new StreamableHTTPClientTransport(new URL("https://desk.example/api/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => app(new Request(input, init))) as typeof fetch,
    });
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(transport);
    return client;
  }

  test("list tools, add a journal entry, dry-run a ladder", async () => {
    const { app, journalKey, tradeKey, kv } = await setup();
    const j = await connect(journalKey, app);
    const jt = (await j.listTools()).tools.map((t) => t.name).sort();
    expect(jt).toEqual(["calibration", "desk_frame_write", "desk_frames_read", "desk_source_write", "forced_flow", "goal_create", "goal_read", "goal_revise", "goals_list", "guard_upkeep_verdict", "journal_add_entry", "journal_get_entry", "journal_link_trade", "journal_search", "journal_update_entry", "levels_read", "macro_read", "sectors_read", "setup_annotate", "setup_arm", "setup_cancel", "setup_get", "setup_hold", "setup_read", "setup_release", "setup_submit", "setup_update", "setups_inbox", "setups_list", "signals_ack", "signals_list", "tape_read", "thesis_list", "thesis_read", "thesis_revise", "trade_close", "trade_fill", "trade_log", "verdicts_list", "windows_read"]);
    const added = await j.callTool({ name: "journal_add_entry", arguments: { kind: "lesson", raw: "Levels over stories.", tags: ["levels"] } });
    expect(added.isError).toBe(false);
    expect((added.structuredContent as { status: string }).status).toBe("created");
    const bad = await j.callTool({ name: "propr_account", arguments: {} });
    expect(bad.isError).toBe(true);
    await j.close();

    const t = await connect(tradeKey, app);
    expect((await t.listTools()).tools.map((x) => x.name)).toContain("propr_place_ladder");
    const lad = await t.callTool({ name: "propr_place_ladder", arguments: { symbol: "BTC", side: "short", range_low: 96000, range_high: 97000, orders: 5, total_risk_usd: 100, stop: 98000, targets: [88000], leverage: 3, reason: "supply" } });
    expect(lad.isError).toBe(false);
    const sc = lad.structuredContent as { status: string; plan: { rungs: unknown[]; riskUsd: number } };
    expect(sc.status).toBe("dry_run");
    expect(sc.plan.rungs).toHaveLength(5);
    await t.close();
    const tools = ((await readAudit(kv, 20)) as Array<{ tool: string; via: string }>).filter((r) => r.via === "mcp").map((r) => r.tool);
    expect(tools).toEqual(["propr_place_ladder", "propr_account", "journal_add_entry"]);
  });
  test("no key: 401 before any MCP method", async () => {
    const { app } = await setup();
    const r = await app(new Request("https://desk.example/api/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }));
    expect(r.status).toBe(401);
  });
});

describe("seed", () => {
  test("the five lessons go in as agent:claude, period 2026, without tripping the duplicate check on each other", async () => {
    const j = new AgentJournal(new MemoryKv(), stubEditor, () => NOW);
    const out = [];
    for (const b of seedBodies()) out.push(await j.add(parseAddInput(b, "agent:x")));
    expect(out.map((o) => o.status)).toEqual(["created", "created", "created", "created", "created"]);
    expect((await j.all()).every((e) => e.source === "agent:claude" && e.period === "2026" && e.kind === "lesson")).toBe(true);
  });
});
