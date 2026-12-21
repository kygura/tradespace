// Trade modes per account (src/engine/modes.ts): anything but auto proposes, the owner approves on the desk, and approval
// re-runs every guard at the live price; auto sends as before (test/exec.test.ts).
import { describe, expect, test } from "bun:test";
import { DEFAULT_EXEC } from "../src/exec/config.ts";
import { PROPOSALS_KEY, PROPOSAL_MAX_MS, ProposalStore, addProposal, approvalOutcome, claimProposal, proposalTtlMs, proposer, withExpiry, type ExecutorProposal } from "../src/exec/approvals.ts";
import { MODES_KEY, proprDeskId, proprTradeMode, setMode } from "../src/engine/modes.ts";
import { runExecutor } from "../src/exec/execute.ts";
import { executionItems } from "../src/exec/format.ts";
import { scanItems } from "../src/routine.ts";
import { cleanDeskSettings, mergeSettings, settingsToEnv } from "../src/feed.ts";
import { SETUP_TOOLS } from "../src/agent/setup-tools.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import type { Features, Idea, Report } from "../src/types.ts";

const ACCT = "urn:prp-account:TEST";
const KEY = "pk_live_TESTKEY_never_print_me";
const LIVE = { TRADING_ENABLED: "true", PROPR_API_KEY: KEY, PROPR_ACCOUNT_ID: ACCT };
const PASSWORD = "owner-password";
const AGENT_KEY = "k".repeat(16) + "0123456789abcdef";

const feats = (): Features =>
  ({ mark: 68918, ret4hPct: -0.9, ret24hPct: -4.1, ret4hZ: -1.7, ret24hZ: -3.0, rangeZ: -5.0, range72h: { lo: 66000, hi: 76000, mid: 73500 }, hi24h: 72000, lo24h: 67500, atr1h: 600, fundingApr: 11, fundingZ: 0, fundingSpreadApr: null, oiChg4h: 0.006, oiChg24h: -0.055, oiChg4hZ: null, oiSource: "okx", regime: "long_liquidation", dayVolumeUsd: 3e9, oiUsd: 2e9 }) as Features;
const idea = (over: Partial<Idea> = {}): Idea => ({ coin: "BTC", side: "long", setup: "fade_extension", thesis: "", entry: 68918, stop: 67116, target: 73500, rr: 2.54, invalidation: "", signals: [{ kind: "price_deviation", source: "price", z: -5.0, text: "" }], score: 6.34, ...over });
const report = (now: number): Report => ({ generatedAt: new Date(now).toISOString(), venues: {}, universe: ["BTC"], sizeDecimals: { BTC: 5 }, ideas: [idea()], watch: [], signals: {}, features: { BTC: feats() } });

/** Hyperliquid mids and a Propr account with nothing open; posts are recorded. */
function fakeNet(mid = "68930") {
  const posts: Array<{ url: string; body: any }> = [];
  const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status });
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.includes("hyperliquid")) return json({ BTC: mid });
    const path = new URL(url).pathname.replace("/v1", "");
    if (method === "POST" && path.endsWith("/orders")) {
      posts.push({ url, body });
      return json({ data: body.orders.map((o: any) => ({ orderId: `urn:prp-order:${o.type}`, intentId: o.intentId, type: o.type, status: o.type === "market" ? "filled" : "open" })) }, 201);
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
  return { f, posts };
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
  });
});

describe("approval queue (pure)", () => {
  const NOW = Date.UTC(2026, 10, 29, 12);
  const input = { accountId: ACCT, idea: idea(), features: feats(), szDecimals: 5, plan: {} as ExecutorProposal["plan"], ttlMs: proposalTtlMs(DEFAULT_EXEC) };
  test("pending items last at most 4 hours (or the ladder's shorter life), then read as expired", () => {
    expect(proposalTtlMs(DEFAULT_EXEC)).toBe(PROPOSAL_MAX_MS);
    expect(proposalTtlMs({ ...DEFAULT_EXEC, ladder: { ...DEFAULT_EXEC.ladder, ttlHours: 2 } })).toBe(2 * 3_600_000);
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
  test("only placed and failed count as touching the account; a dry run or a guard is a refusal with its reasons", () => {
    const d = (status: string, reasons: string[] = []) => ({ coin: "BTC", side: "long" as const, setup: "x", status: status as "placed", reasons });
    expect(approvalOutcome({ mode: "live", modeReason: "", decisions: [d("placed")] }, "BTC").status).toBe("placed");
    expect(approvalOutcome({ mode: "live", modeReason: "", decisions: [d("skipped", ["price moved 2.6 ATR since the scan"])] }, "BTC")).toEqual({ status: "refused", reasons: ["price moved 2.6 ATR since the scan"] });
    expect(approvalOutcome({ mode: "dry_run", modeReason: "live flag off", decisions: [d("would_place")] }, "BTC").reasons[0]).toContain("not live");
    expect(approvalOutcome({ mode: "live", modeReason: "", halted: "account not readable", decisions: [] }, "BTC")).toEqual({ status: "refused", reasons: ["account not readable"] });
  });
});

describe("executor in approval mode", () => {
  test("live with no mode saved: proposes to the queue, sends nothing; the next scan does not propose it twice", async () => {
    const kv = new MemoryKv();
    const now = Date.now();
    const net = fakeNet();
    const e = await runExecutor({ report: report(now), env: LIVE, fetch: net.f, now, propose: proposer(kv), kv });
    expect(e.tradeMode).toBe("approval");
    const d = e.decisions[0]!;
    expect([d.status, d.plan?.coin, d.reasons[0]]).toEqual(["proposed", "BTC", expect.stringContaining("awaiting approval")]);
    expect(net.posts).toHaveLength(0);
    // A high queue item asks for the approval: coin, side, levels, expiry and where to approve.
    const [p] = executionItems(e);
    expect([p!.kind, p!.severity, p!.coin]).toEqual(["order_proposed", "high", "BTC"]);
    expect(p!.text).toContain("AWAITING APPROVAL BTC LONG");
    expect(p!.text).toMatch(/stop [\d.]+, target [\d.]+/);
    expect(p!.text).toContain(`awaiting approval on the desk until ${new Date(now + proposalTtlMs(DEFAULT_EXEC)).toISOString()}`);
    expect(p!.text).toContain("Today page");
    expect(scanItems({ ...report(now), execution: e }).map((x) => x.kind)).toContain("order_proposed");
    const again = await runExecutor({ report: report(now), env: LIVE, fetch: net.f, now: now + 60_000, propose: proposer(kv), kv });
    expect([again.decisions[0]!.status, again.decisions[0]!.reasons[0]]).toEqual(["skipped", expect.stringContaining("already awaiting approval")]);
    expect(net.posts).toHaveLength(0);
  });
  test("approval mode with no queue to propose to sends nothing (fail closed)", async () => {
    const net = fakeNet();
    const e = await runExecutor({ report: report(Date.now()), env: LIVE, fetch: net.f, kv: new MemoryKv() });
    expect([e.decisions[0]!.status, e.decisions[0]!.reasons[0]]).toEqual(["skipped", expect.stringContaining("approval mode")]);
    expect(net.posts).toHaveLength(0);
  });
  test("auto saved for another account still proposes", async () => {
    const kv = new MemoryKv();
    const net = fakeNet();
    await setMode(kv, 0, "propr-old", "auto");
    const e = await runExecutor({ report: report(Date.now()), env: LIVE, fetch: net.f, propose: proposer(kv), kv });
    expect(e.decisions[0]!.status).toBe("proposed");
    expect(net.posts).toHaveLength(0);
  });
});

describe("desk: approve, reject, switch mode (owner session only)", () => {
  /** `mid`: the Hyperliquid price at approval time (the scan saw 68930). */
  async function setup(env: Record<string, string> = { ...LIVE, APP_PASSWORD: PASSWORD, THESIS_AGENT_KEY: AGENT_KEY }, mid?: string) {
    const kv = new MemoryKv();
    const net = fakeNet(mid);
    const app = createApp({ env, journal: new Journal(kv), readRegimeFn: async (_e, now) => ({ at: now, m: null, error: null }), scanJob: { fetch: net.f } });
    const basic = `Basic ${Buffer.from(`me:${PASSWORD}`).toString("base64")}`;
    const call = async (path: string, init: { method?: string; auth?: string; json?: unknown } = {}) => {
      const r = await app(new Request(`https://desk.example${path}`, { method: init.method ?? "GET", headers: init.auth ? { authorization: init.auth } : {}, body: init.json === undefined ? undefined : JSON.stringify(init.json) }));
      return { status: r.status, body: (await r.json().catch(() => null)) as any };
    };
    // A scan in approval mode leaves one proposal (the executor's own path, as the scan job runs it).
    const e = await runExecutor({ report: report(Date.now()), env: LIVE, fetch: fakeNet().f, propose: proposer(kv), kv });
    expect(e.decisions[0]!.status).toBe("proposed");
    const list = await call("/api/propr/proposals", { auth: basic });
    expect(list.status).toBe(200);
    return { kv, net, call, basic, id: list.body.items[0].id as string, list: list.body };
  }

  test("the desk lists the pending order with its plan; approving re-runs the guards at the live price and sends it once", async () => {
    const { net, call, basic, id, list } = await setup();
    expect(list.accountId).toBeUndefined();
    expect(list).toMatchObject({ modes: {}, items: [{ id, status: "pending", coin: "BTC", side: "long" }] });
    expect(list.items[0].features).toBeUndefined();
    const r = await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: basic });
    expect([r.status, r.body.proposal.status]).toEqual([200, "placed"]);
    expect(r.body.execution.tradeMode).toBe("approved");
    expect(net.posts).toHaveLength(5);
    expect(JSON.stringify(r.body)).not.toContain(KEY);
    const twice = await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: basic });
    expect([twice.status, twice.body.error]).toEqual([409, expect.stringContaining("already placed")]);
    expect(net.posts).toHaveLength(5);
  });

  test("a stale proposal (the price moved since the scan) is refused with the reason, nothing sent", async () => {
    const { net, call, basic, id } = await setup(undefined, "70500");
    const r = await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: basic });
    expect([r.status, r.body.proposal.status, r.body.proposal.reasons.join()]).toEqual([200, "refused", expect.stringContaining("price moved")]);
    expect(net.posts).toHaveLength(0);
  });

  test("a proposal stored before agent ladders queued (no `source`) still loads as the executor's and approves through it", async () => {
    const { kv, net, call, basic, id } = await setup();
    const doc = await kv.getVersioned(PROPOSALS_KEY);
    const legacy = (doc.value as Array<Record<string, unknown>>).map(({ source: _s, ...rest }) => rest);
    expect(legacy[0]).not.toHaveProperty("source");
    await kv.setIfVersion(PROPOSALS_KEY, doc.version, legacy);
    expect((await new ProposalStore(kv).list(Date.now()))[0]).toMatchObject({ id, source: "executor", coin: "BTC", status: "pending" });
    expect((await call("/api/propr/proposals", { auth: basic })).body.items[0]).toMatchObject({ id, source: "executor" });
    const r = await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: basic });
    expect([r.status, r.body.proposal.status, r.body.execution.tradeMode]).toEqual([200, "placed", "approved"]);
    expect(net.posts).toHaveLength(5);
  });

  test("the desk's pause refuses an approval; reject closes it without sending", async () => {
    const { kv, net, call, basic, id } = await setup();
    await kv.set("desk:settings", { settings: { paused: true }, updatedAt: "" });
    const r = await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: basic });
    expect([r.body.proposal.status, r.body.proposal.reasons.join()]).toEqual(["refused", expect.stringContaining("kill switch")]);
    expect(net.posts).toHaveLength(0);
    const again = await setup();
    const rej = await again.call(`/api/propr/proposals/${again.id}/reject`, { method: "POST", auth: again.basic });
    expect([rej.status, rej.body.proposal.status]).toEqual([200, "rejected"]);
    expect((await again.call(`/api/propr/proposals/${again.id}/approve`, { method: "POST", auth: again.basic })).status).toBe(409);
    expect(again.net.posts).toHaveLength(0);
  });

  test("THESIS_AGENT_KEY can neither approve nor switch the mode; with no desk password nobody can", async () => {
    const { net, call, id } = await setup();
    const bearer = `Bearer ${AGENT_KEY}`;
    expect((await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: bearer })).status).toBe(401);
    expect((await call("/api/desk-modes", { method: "PUT", auth: bearer, json: { account: "propr-test", mode: "auto" } })).status).toBe(401);
    expect((await call(`/api/v1/propr/proposals/${id}/approve`, { method: "POST", auth: bearer })).status).toBe(403);
    expect(net.posts).toHaveLength(0);
    const open = await setup({ ...LIVE, THESIS_AGENT_KEY: AGENT_KEY });
    expect((await open.call(`/api/propr/proposals/${open.id}/approve`, { method: "POST", auth: bearer })).status).toBe(403);
    expect((await open.call(`/api/propr/proposals/${open.id}/approve`, { method: "POST" })).status).toBe(403);
    expect((await open.call("/api/desk-modes", { method: "PUT", json: { account: "propr-test", mode: "auto" } })).status).toBe(403);
    expect(open.net.posts).toHaveLength(0);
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
