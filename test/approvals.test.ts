// Trade modes per account (src/engine/modes.ts): an account with no stored mode is dry, approve proposes, the owner approves
// on the desk and approval evaluates the intent again at the live price; auto sends (test/agent-safety.test.ts).
import { WITHDRAW_KEY } from "../src/engine/expiry.ts";
import { describe, expect, test } from "bun:test";
import { PROPOSALS_KEY, PROPOSAL_MAX_MS, ProposalStore, addProposal, claimProposal, withExpiry, type ProposalInput } from "../src/exec/approvals.ts";
import { MODES_KEY, proprDeskId, proprTradeMode, setMode } from "../src/engine/modes.ts";
import { ladderIntent } from "../src/core/ladder.ts";
import { parseLadderInput } from "../src/core/risk.ts";
import { cleanDeskSettings, mergeSettings, settingsToEnv } from "../src/feed.ts";
import { SETUP_TOOLS } from "../src/agent/setup-tools.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";

const ACCT = "urn:prp-account:TEST";
const KEY = "pk_live_TESTKEY_never_print_me";
const LIVE = { TRADING_ENABLED: "true", PROPR_API_KEY: KEY };
const PASSWORD = "owner-password";
const AGENT_KEY = "k".repeat(16) + "0123456789abcdef";

/** Hyperliquid (a BTC mark, bars and contexts) and a Propr account with nothing open; order posts are recorded. */
function fakeNet(initial = "90000") {
  const price = { mid: initial };
  const posts: Array<{ url: string; body: any }> = [];
  const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status });
  let seq = 0;
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const mid = price.mid;
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.includes("hyperliquid")) {
      if (body?.type === "allMids") return json({ BTC: mid });
      if (body?.type === "candleSnapshot") return json(Array.from({ length: 60 }, (_, i) => ({ t: Date.now() - (60 - i) * 3_600_000, o: mid, h: String(Number(mid) * 1.001), l: String(Number(mid) * 0.999), c: mid, v: "1" })));
      return json([{ universe: [{ name: "BTC", maxLeverage: 40, szDecimals: 5 }] }, [{ markPx: mid, oraclePx: mid, funding: "0", openInterest: "1", dayNtlVlm: "1", prevDayPx: mid }]]);
    }
    const path = new URL(url).pathname.replace("/v1", "");
    if (method === "POST" && path.endsWith("/orders")) {
      posts.push({ url, body });
      return json({ data: body.orders.map((o: any) => ({ orderId: `urn:prp-order:${++seq}`, intentId: o.intentId, type: o.type, status: o.type === "market" ? "filled" : "open" })) }, 201);
    }
    if (path === "/health") return json({ status: "OK" });
    if (path === "/health/services") return json({ core: "OK" });
    if (path === "/leverage-limits/effective") return json({ defaultMax: 2, overrides: { BTC: 5 } });
    if (path === "/challenge-attempts") return json({ data: [{ accountId: ACCT, status: "active", initialBalance: "25000" }] });
    if (path.startsWith("/accounts/") && path.split("/").length === 3) return json({ balance: "25000", marginBalance: "25000", totalUnrealizedPnl: "0" });
    if (path.endsWith("/positions") || path.endsWith("/trades") || path.endsWith("/orders")) return json({ data: [] });
    if (path.endsWith("/margin-config/BTC")) return json({ configId: "urn:prp-margin-config:X", leverage: "1", marginMode: "cross" });
    if (path.includes("/margin-config/") && method === "PUT") return json({ configId: "urn:prp-margin-config:X", leverage: String(body.leverage), marginMode: "cross" });
    return json({ message: "not found" }, 404);
  }) as typeof fetch;
  return { f, posts, price };
}

describe("trade mode: fail closed to approval", () => {
  test("auto only when the store says auto for exactly this account; no store, a missing entry, or another account is approval", async () => {
    const kv = new MemoryKv();
    expect(proprDeskId(ACCT)).toBe("propr-test");
    expect(await proprTradeMode(kv, ACCT)).toBe("approval");
    expect(await proprTradeMode(undefined, ACCT)).toBe("approval");
    await setMode(kv, 0, "propr-other", "auto");
    expect(await proprTradeMode(kv, ACCT)).toBe("approval");
    expect(await proprTradeMode(kv, null)).toBe("approval");
    await setMode(kv, 0, "propr-test", "approve");
    expect(await proprTradeMode(kv, ACCT)).toBe("approval");
    await setMode(kv, 0, "propr-test", "auto");
    expect(await proprTradeMode(kv, ACCT)).toBe("auto");
    await setMode(kv, 0, "propr-test", "dry");
    expect(await proprTradeMode(kv, ACCT)).toBe("approval");
  });
  test("a store that cannot be read is approval", async () => {
    const kv = new MemoryKv();
    await setMode(kv, 0, "propr-test", "auto");
    const broken = { get: async () => { throw new Error("down"); }, getVersioned: async () => { throw new Error("down"); }, setIfVersion: async () => false };
    expect(await proprTradeMode(broken, ACCT)).toBe("approval");
  });
  test("the trade mode is no desk setting and no env variable any more", () => {
    expect(cleanDeskSettings({ tradeMode: "auto", tradeModeAccount: "urn:prp-account:EVIL" })).toEqual({});
    expect(cleanDeskSettings({ riskPct: 0.4, tradeMode: "approval" })).toEqual({ riskPct: 0.4 });
    expect(settingsToEnv({ tradeMode: "auto", tradeModeAccount: ACCT })).toEqual({});
    const serverSaysAuto = { ...LIVE, PROPR_TRADE_MODE: "auto", PROPR_TRADE_MODE_ACCOUNT: ACCT };
    expect(mergeSettings(serverSaysAuto, settingsToEnv({ tradeMode: "auto", tradeModeAccount: ACCT })).PROPR_TRADE_MODE).toBe("auto"); // inert: nothing reads it
  });
  test("desk_mode_set writes the store: a key can set approve, auto is the owner's alone", async () => {
    const kv = new MemoryKv();
    const tool = SETUP_TOOLS.find((t) => t.name === "desk_mode_set")!;
    const ctx = (keyId: string) => ({ env: {}, kv, journal: null as never, caller: { keyId, name: "x" } });
    expect(await tool.run({ account: "propr-test", mode: "approve" }, ctx("tsk_1"))).toEqual({ modes: { "propr-test": "approve" } });
    await expect(tool.run({ account: "propr-test", mode: "auto" }, ctx("tsk_1"))).rejects.toThrow(/yours alone/);
    expect(await tool.run({ account: "propr-test", mode: "auto" }, ctx("owner"))).toEqual({ modes: { "propr-test": "auto" } });
    expect(((await kv.getVersioned(MODES_KEY)).value as { modes: object }).modes).toEqual({ "propr-test": "auto" });
    // Dry also asks for what the system left resting there to be withdrawn.
    expect((await kv.getVersioned(WITHDRAW_KEY)).value).toBeNull();
    expect(await tool.run({ account: "propr-test", mode: "dry" }, ctx("tsk_1"))).toEqual({ modes: {} });
    expect(Object.keys((await kv.getVersioned(WITHDRAW_KEY)).value as object)).toEqual(["propr-test"]);
  });
});

describe("approval queue (pure)", () => {
  const NOW = Date.UTC(2026, 10, 29, 12);
  const intent = ladderIntent(parseLadderInput({ symbol: "BTC", side: "long", range_low: 88_000, range_high: 89_000, orders: 3, risk_pct: 0.5, stop: 86_900, targets: [95_000], leverage: 3, reason: "t" }), { mid: 90_000, szDecimals: 5, atr1h: 90, blackout: null });
  const input = { source: "engine", accountId: "propr-test", intent, sized: { legs: [], stop: 86_900, targets: [95_000], qty: 0.1, avgEntry: 88_500, notionalUsd: 8_850, riskUsd: 125, riskPct: 0.5, rr: 4, leverage: 1, setLeverage: 1, warnings: [] }, label: "Propr 25K", ttlMs: PROPOSAL_MAX_MS } as unknown as ProposalInput;
  test("pending items last at most 4 hours, then read as expired", () => {
    const { list } = addProposal([], input, NOW, "a");
    expect(withExpiry(list, NOW + PROPOSAL_MAX_MS - 1)[0]!.status).toBe("pending");
    expect(withExpiry(list, NOW + PROPOSAL_MAX_MS)[0]!.status).toBe("expired");
    expect(claimProposal(list, "a", "sending", NOW + PROPOSAL_MAX_MS)).toMatchObject({ status: 409, error: expect.stringContaining("expired") });
  });
  test("the same trade is proposed once while pending; a decided item cannot be decided again", () => {
    const one = addProposal([], input, NOW, "a");
    const two = addProposal(one.list, input, NOW + 1, "b");
    expect([two.existing, two.item.id, two.list]).toEqual([true, "a", one.list]);
    const sent = claimProposal(one.list, "a", "sending", NOW);
    if ("error" in sent) throw new Error(sent.error);
    expect(claimProposal(sent.list, "a", "sending", NOW)).toMatchObject({ status: 409 });
    expect(claimProposal(sent.list, "a", "rejected", NOW)).toMatchObject({ status: 409 });
    expect(claimProposal(sent.list, "zz", "rejected", NOW)).toMatchObject({ status: 404 });
    expect(addProposal(sent.list, input, NOW, "c").existing).toBe(false);
  });
});

describe("desk: approve, reject, switch mode (owner session only)", () => {
  /** `mid`: the Hyperliquid price at approval time (the ladder was proposed at 90,000). */
  async function setup(env: Record<string, string> = { ...LIVE, APP_PASSWORD: PASSWORD, AGENT_KEY: AGENT_KEY }, laterMid?: string) {
    const kv = new MemoryKv();
    const net = fakeNet();
    const live = net;
    const app = createApp({ env, journal: new Journal(kv), readRegimeFn: async (_e, now) => ({ at: now, m: null, error: null }), agent: { fetch: net.f }, scanJob: { fetch: live.f } });
    const basic = `Basic ${Buffer.from(`me:${PASSWORD}`).toString("base64")}`;
    const call = async (path: string, init: { method?: string; auth?: string; json?: unknown } = {}) => {
      const r = await app(new Request(`https://desk.example${path}`, { method: init.method ?? "GET", headers: init.auth ? { authorization: init.auth } : {}, body: init.json === undefined ? undefined : JSON.stringify(init.json) }));
      return { status: r.status, body: (await r.json().catch(() => null)) as any };
    };
    // The owner puts the account on approve; an agent ladder then leaves one proposal.
    await setMode(kv, 0, proprDeskId(ACCT), "approve");
    const ks = new (await import("../src/core/auth.ts")).KeyStore(kv);
    const tradeKey = (await ks.create("trader", ["trade:read", "trade:execute"])).key;
    const lad = await app(new Request("https://desk.example/api/server?__path=/api/v1/propr/ladder", { method: "POST", headers: { authorization: `Bearer ${tradeKey}`, "content-type": "application/json" }, body: JSON.stringify({ symbol: "BTC", side: "long", range_low: 88_000, range_high: 89_000, orders: 3, risk_pct: 0.5, stop: 86_900, targets: [95_000], leverage: 3, dry_run: false, reason: "shelf" }) }));
    expect(lad.status).toBe(202);
    const list = await call("/api/propr/proposals", { auth: basic });
    expect(list.status).toBe(200);
    const proposedId = list.body.items[0].id as string;
    if (laterMid) net.price.mid = laterMid;
    return { kv, net, live, call, basic, id: proposedId, list: list.body };
  }

  test("the desk lists the pending order; approving evaluates it at the live price and sends it once", async () => {
    const { net, call, basic, id, list } = await setup();
    expect(list.accountId).toBeUndefined();
    expect(list).toMatchObject({ modes: { "propr-test": "approve" }, items: [{ id, status: "pending", coin: "BTC", side: "long", source: "engine" }] });
    const r = await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: basic });
    expect([r.status, r.body.proposal.status]).toEqual([200, "placed"]);
    expect(net.posts).toHaveLength(3); // three rungs, each with its stop and target
    expect(JSON.stringify(r.body)).not.toContain(KEY);
    const twice = await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: basic });
    expect([twice.status, twice.body.error]).toEqual([409, expect.stringContaining("already placed")]);
  });

  test("a stale proposal (the price moved into the ladder since) is refused with the reason, nothing sent", async () => {
    const { live, call, basic, id } = await setup(undefined, "88500");
    const r = await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: basic });
    expect([r.status, r.body.proposal.status, r.body.proposal.reasons.join()]).toEqual([200, "refused", expect.stringContaining("entry_distance")]);
    expect(live.posts).toHaveLength(0);
  });

  test("a proposal queued by the scan's executor or the agent API before the engine (even one with no `source`) is refused, never sent as it stands", async () => {
    const { kv, live, call, basic, id } = await setup();
    const doc = await kv.getVersioned(PROPOSALS_KEY);
    const legacy = (doc.value as Array<Record<string, unknown>>).map(({ source: _s, ...rest }) => rest);
    expect(legacy[0]).not.toHaveProperty("source");
    await kv.setIfVersion(PROPOSALS_KEY, doc.version, legacy);
    expect((await new ProposalStore(kv).list(Date.now()))[0]).toMatchObject({ id, source: "executor", status: "pending" });
    const r = await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: basic });
    expect([r.status, r.body.proposal.status, r.body.proposal.reasons.join()]).toEqual([200, "refused", expect.stringContaining("before the execution engine took over: nothing sent")]);
    expect(live.posts).toHaveLength(0);
  });

  test("the desk's pause refuses an approval; reject closes it without sending", async () => {
    const { kv, live, call, basic, id } = await setup();
    await kv.set("desk:settings", { settings: { paused: true }, updatedAt: "" });
    const r = await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: basic });
    expect([r.body.proposal.status, r.body.proposal.reasons.join()]).toEqual(["refused", expect.stringMatching(/kill switch|trading_state/)]);
    expect(live.posts).toHaveLength(0);
    const again = await setup();
    const rej = await again.call(`/api/propr/proposals/${again.id}/reject`, { method: "POST", auth: again.basic });
    expect([rej.status, rej.body.proposal.status]).toEqual([200, "rejected"]);
    expect((await again.call(`/api/propr/proposals/${again.id}/approve`, { method: "POST", auth: again.basic })).status).toBe(409);
    expect(again.live.posts).toHaveLength(0);
  });

  test("AGENT_KEY can neither approve nor switch the mode; with no desk password nobody can", async () => {
    const { live, call, id } = await setup();
    const bearer = `Bearer ${AGENT_KEY}`;
    expect((await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: bearer })).status).toBe(401);
    expect((await call("/api/desk-modes", { method: "PUT", auth: bearer, json: { account: "propr-test", mode: "auto" } })).status).toBe(401);
    expect((await call(`/api/v1/propr/proposals/${id}/approve`, { method: "POST", auth: bearer })).status).toBe(403);
    expect(live.posts).toHaveLength(0);
  });

  test("the owner switches an account to automatic and back; the list shows every account's mode", async () => {
    const { call, basic, kv } = await setup();
    const on = await call("/api/desk-modes", { method: "PUT", auth: basic, json: { account: "propr-test", mode: "auto" } });
    expect([on.status, on.body.modes]).toEqual([200, { "propr-test": "auto" }]);
    expect((await call("/api/propr/proposals", { auth: basic })).body.modes).toEqual({ "propr-test": "auto" });
    expect((await call("/api/desk-modes", { auth: basic })).body.modes).toEqual({ "propr-test": "auto" });
    const off = await call("/api/desk-modes", { method: "PUT", auth: basic, json: { account: "propr-test", mode: "dry" } });
    expect(off.body.modes).toEqual({});
    expect((await call("/api/propr/proposals", { auth: basic })).body.modes).toEqual({});
    // The desk settings no longer carry a trade mode: a client that still sends one saves nothing of it.
    const sent = await call("/api/desk-settings", { method: "PUT", auth: basic, json: { riskPct: 0.4, tradeMode: "auto" } });
    expect(sent.body.settings.settings).toEqual({ riskPct: 0.4 });
    expect(((await kv.getVersioned(MODES_KEY)).value as { modes: object }).modes).toEqual({});
  });
});
