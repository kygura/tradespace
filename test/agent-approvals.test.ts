// Agent ladders in approve mode: a live POST /api/v1/propr/ladder on an account whose stored mode is approve waits in the
// desk's approval queue (src/exec/approvals.ts, source "engine") instead of going to Propr; the owner's approval evaluates
// it again at the live price and sends it once. An account with no stored mode is dry (nothing sent, nothing queued);
// auto sends (test/agent-safety.test.ts).
import { describe, expect, test } from "bun:test";
import { KeyStore } from "../src/core/auth.ts";
import type { EditFn } from "../src/core/editor.ts";
import { PROPOSAL_MAX_MS, PROPOSALS_KEY, ProposalStore, type EngineProposal } from "../src/exec/approvals.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { proprDeskId, setMode } from "../src/engine/modes.ts";
import { readQueue } from "../src/watch/queue.ts";

const ACCOUNT = "urn:prp-account:T";
const PASSWORD = "pw";
const LIVE_ENV = { PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true", CLAUDE_ROUTINE_URL: "https://routine.example/fire", CLAUDE_ROUTINE_TOKEN: "rt" };
const SZ: Record<string, number> = { BTC: 5, ETH: 4 };

type Row = Record<string, unknown>;

/** Hyperliquid (marks in `px`, changeable between calls), Propr (orders rest and come back) and the routine. */
function fakeVenue() {
  const px: Record<string, number> = { BTC: 90_000, ETH: 3_000 };
  const orders: Row[] = [];
  const account: Row = { balance: "25000", marginBalance: "25000", totalUnrealizedPnl: "0" };
  const sent: Array<{ url: string; method: string; body: unknown; headers: Record<string, string> }> = [];
  let seq = 0;
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const raw = init?.body == null ? undefined : String(init.body);
    let body: unknown = raw;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {}
    sent.push({ url, method, body, headers: (init?.headers ?? {}) as Record<string, string> });
    const ok = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
    if (url.startsWith("https://routine.example/")) return ok({});
    if (url.includes("hyperliquid")) {
      if ((body as { type?: string } | undefined)?.type === "candleSnapshot") {
        const c = px[(body as { req: { coin: string } }).req.coin] ?? 1;
        return ok(Array.from({ length: 60 }, (_, i) => ({ t: Date.now() - (60 - i) * 3_600_000, o: String(c), h: String(c * 1.001), l: String(c * 0.999), c: String(c), v: "1" })));
      }
      if ((body as { type?: string } | undefined)?.type === "allMids") return ok(Object.fromEntries(Object.entries(px).map(([k, v]) => [k, String(v)])));
      const names = Object.keys(px);
      return ok([{ universe: names.map((name) => ({ name, maxLeverage: 40, szDecimals: SZ[name] })) }, names.map((c) => ({ markPx: String(px[c]), oraclePx: String(px[c]), funding: "0", openInterest: "1", dayNtlVlm: "1", prevDayPx: String(px[c]) }))]);
    }
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname).replace(/^\/v1/, "");
    const page = (rows: Row[]) => ok({ data: rows, total: rows.length });
    if (path === "/leverage-limits/effective") return ok({ defaultMax: 5, overrides: {} });
    if (path === "/health") return ok({ status: "OK" });
    if (path === "/health/services") return ok({ core: "OK" });
    if (path === "/challenge-attempts") return page([{ accountId: ACCOUNT, status: "active", initialBalance: 25000 }]);
    if (/^\/accounts\/[^/]+$/.test(path)) return ok(account);
    if (path.endsWith("/positions") || path.endsWith("/trades")) return page([]);
    if (path.endsWith("/orders") && method === "GET") return page(orders);
    if (path.endsWith("/orders") && method === "POST") {
      const b = body as { orderGroupId?: string; orders: Row[] };
      const made = b.orders.map((o) => ({ ...o, orderId: `urn:prp-order:${++seq}`, orderGroupId: b.orderGroupId, status: "open", createdAt: new Date().toISOString() }));
      orders.unshift(...made);
      return ok({ data: made }, 201);
    }
    if (path.includes("/margin-config/") && method === "GET") return ok({ configId: "cfg1", leverage: "1", marginMode: "cross" });
    if (path.includes("/margin-config/") && method === "PUT") return ok({});
    return ok({ message: `unexpected ${method} ${path}` }, 404);
  }) as typeof fetch;
  const orderPosts = () => sent.filter((s) => s.method === "POST" && s.url.includes("propr.xyz") && s.url.endsWith("/orders"));
  const routine = () => sent.filter((s) => s.url.startsWith("https://routine.example/"));
  return { f, px, account, orders, sent, orderPosts, routine };
}

const stubEditor: EditFn = async (r) => ({ title: r.title ?? "Edited", body: r.raw, model: "stub", warnings: [] });

async function setup(opts: { env?: Record<string, string | undefined>; kv?: MemoryKv; mode?: { account: string; mode: "approve" | "auto" } | null } = {}) {
  const kv = opts.kv ?? new MemoryKv();
  // The owner has put the account on approve (an account with no stored mode is dry); `mode: null` leaves it unset.
  if (opts.mode !== null) await setMode(kv, 0, proprDeskId(opts.mode?.account ?? ACCOUNT), opts.mode?.mode ?? "approve");
  const net = fakeVenue();
  const ks = new KeyStore(kv);
  const tradeKey = (await ks.create("trader", ["trade:read", "trade:execute"])).key;
  const journalKey = (await ks.create("claude", ["journal:read", "journal:write"])).key;
  const app = createApp({ env: { APP_PASSWORD: PASSWORD, ...LIVE_ENV, ...opts.env }, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), agent: { editor: stubEditor, fetch: net.f } });
  const basic = `Basic ${Buffer.from(`me:${PASSWORD}`).toString("base64")}`;
  /** Any route, with any Authorization header. */
  const call = async (path: string, init: { method?: string; auth?: string; json?: unknown } = {}) => {
    const r = await app(new Request(`https://desk.example/api/server?__path=${path}`, { method: init.method ?? "GET", headers: { ...(init.auth ? { authorization: init.auth } : {}), ...(init.json !== undefined ? { "content-type": "application/json" } : {}) }, body: init.json === undefined ? undefined : JSON.stringify(init.json) }));
    return { status: r.status, body: (await r.json().catch(() => null)) as Record<string, any> };
  };
  const ladder = (over: Record<string, unknown> = {}) => call("/api/v1/propr/ladder", { method: "POST", auth: `Bearer ${tradeKey}`, json: btcLadder({ dry_run: false, ...over }) });
  const approve = (id: string, auth = basic) => call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth });
  const queue = () => new ProposalStore(kv).list(Date.now());
  /** The signal queue's order_proposed items: how the owner hears of a proposal (the watch wakes the routine). */
  const told = async () => (await readQueue(kv)).queue.items.filter((x) => x.kind === "order_proposed");
  return { kv, net, app, call, ladder, approve, queue, told, basic, tradeKey, journalKey };
}

/** A BTC long ladder under the faked 90,000 mark: three rungs 88,000 to 89,000, stop 86,900. */
const btcLadder = (over: Record<string, unknown> = {}) => ({ symbol: "BTC", side: "long", range_low: 88_000, range_high: 89_000, orders: 3, risk_pct: 0.5, stop: 86_900, targets: [95_000], leverage: 3, reason: "Stall zone under the 89K shelf.", ...over });

describe("agent ladder in approve mode: proposed, not sent", () => {
  test("approve mode: 202 {status: proposed, proposalId}, queued as the engine's proposal, one high queue item, nothing sent", async () => {
    const { net, ladder, queue, told } = await setup();
    const t0 = Date.now();
    const r = await ladder();
    expect(r.status).toBe(202);
    const { proposalId } = r.body;
    expect([r.body.status, typeof proposalId, r.body.mode]).toEqual(["proposed", "string", "live"]);
    expect(r.body.accounts).toHaveLength(1);
    expect(r.body.plan.rungs).toHaveLength(3);
    expect(net.orderPosts()).toHaveLength(0);
    expect(net.sent.some((s) => s.method === "PUT")).toBe(false);
    const [p] = (await queue()) as EngineProposal[];
    expect(p).toMatchObject({ id: proposalId, source: "engine", status: "pending", accountId: "propr-t", coin: "BTC", side: "long" });
    expect(p!.intent).toMatchObject({ coin: "BTC", side: "long", stop: 86_900, reason: "Stall zone under the 89K shelf." });
    const ttl = Date.parse(p!.expires) - Date.parse(p!.created);
    expect(ttl).toBe(PROPOSAL_MAX_MS);
    expect(Date.parse(p!.created)).toBeGreaterThanOrEqual(t0 - 1000);
    // A high order_proposed item: how the owner hears of it (the watch wakes the routine; the agent API never calls it).
    const items = await told();
    expect(items.map((x) => [x.kind, x.severity, x.coin])).toEqual([["order_proposed", "high", "BTC"]]);
    expect(items[0]!.text).toContain("stop 86900");
    expect(items[0]!.text).toContain("Today page");
    expect(net.routine()).toHaveLength(0);
  });

  test("an account with no stored mode is dry: a live ladder sends nothing and queues nothing", async () => {
    const { net, ladder, queue, told } = await setup({ mode: null });
    const r = await ladder();
    expect([r.status, r.body.status, r.body.mode]).toEqual([200, "dry_run", "dry_run"]);
    expect(r.body.proposalId).toBeUndefined();
    expect(net.orderPosts()).toHaveLength(0);
    expect(await queue()).toHaveLength(0);
    expect(await told()).toHaveLength(0);
  });

  test("the same trade is queued once while pending: the second call answers the waiting proposal and queues nothing", async () => {
    const { net, ladder, queue, told } = await setup();
    const one = await ladder();
    const two = await ladder();
    expect([two.status, two.body.status, two.body.proposalId]).toEqual([202, "proposed", one.body.proposalId]);
    expect(two.body.reasons.join()).toMatch(/already awaiting approval/);
    expect(await queue()).toHaveLength(1);
    expect(await told()).toHaveLength(1);
    expect(net.orderPosts()).toHaveLength(0);
  });

  test("a dry run is still a dry run, and a ladder that fails a check is refused, not proposed", async () => {
    const { ladder, queue, told } = await setup();
    expect((await ladder({ dry_run: true })).body.status).toBe("dry_run");
    const bad = await ladder({ stop: 80_000 });
    expect([bad.status, bad.body.status]).toEqual([422, "refused"]);
    expect(await queue()).toHaveLength(0);
    expect(await told()).toHaveLength(0);
  });

  test("approve stored for another account still leaves this one dry; auto for this account sends", async () => {
    const other = await setup({ mode: { account: "urn:prp-account:OLD", mode: "approve" } });
    const o = await other.ladder();
    expect([o.body.status, o.body.proposalId]).toEqual(["dry_run", undefined]);
    expect(other.net.orderPosts()).toHaveLength(0);
    const auto = await setup({ mode: { account: ACCOUNT, mode: "auto" } });
    const r = await auto.ladder();
    expect([r.status, r.body.status, r.body.proposalId]).toEqual([200, "placed", undefined]);
    expect(auto.net.orderPosts()).toHaveLength(3);
    expect(await auto.queue()).toHaveLength(0);
  });

  test("fail closed: with the approval queue unavailable the ladder is not proposed and nothing is sent", async () => {
    class NoQueueKv extends MemoryKv {
      override async getVersioned(key: string) {
        if (key === PROPOSALS_KEY) throw new Error("Storage error: 503");
        return super.getVersioned(key);
      }
    }
    const { ladder, net, told } = await setup({ kv: new NoQueueKv() });
    const r = await ladder();
    expect(r.body.status).toBe("failed");
    expect(r.body.reasons.join()).toMatch(/not proposed, nothing sent/);
    expect(net.orderPosts()).toHaveLength(0);
    expect(await told()).toHaveLength(0);
  });
});

describe("approving an agent ladder", () => {
  test("the owner's approval evaluates the ladder again at the live price and sends it once", async () => {
    const { net, ladder, approve, call, basic } = await setup();
    const id = (await ladder()).body.proposalId as string;
    // The desk lists it with its source and intent.
    const list = await call("/api/propr/proposals", { auth: basic });
    expect(list.body.items[0]).toMatchObject({ id, source: "engine", status: "pending", coin: "BTC" });
    const r = await approve(id);
    expect([r.status, r.body.proposal.status]).toEqual([200, "placed"]);
    expect(net.orderPosts()).toHaveLength(3);
    expect(r.body.proposal.result.filter((x: { type: string }) => x.type.startsWith("limit"))).toHaveLength(3);
    expect(JSON.stringify(r.body)).not.toContain("pk_live_test");
    // Once: a second approval is refused and sends nothing.
    const twice = await approve(id);
    expect([twice.status, twice.body.error]).toEqual([409, expect.stringContaining("already placed")]);
    expect(net.orderPosts()).toHaveLength(3);
  });

  test("stale: the price moved into the range since it was proposed, so it is refused with the reason and nothing is sent", async () => {
    const { net, ladder, approve } = await setup();
    const id = (await ladder()).body.proposalId as string;
    net.px.BTC = 88_500;
    const r = await approve(id);
    expect([r.status, r.body.proposal.status]).toEqual([200, "refused"]);
    expect(r.body.proposal.reasons.join()).toMatch(/entry_distance/);
    expect(net.orderPosts()).toHaveLength(0);
    expect((await approve(id)).status).toBe(409);
  });

  test("the desk's pause, a firm-rule breach since, or an account that left refuse the approval; nothing sent", async () => {
    const paused = await setup();
    const id = (await paused.ladder()).body.proposalId as string;
    await paused.kv.set("desk:settings", { settings: { paused: true }, updatedAt: "" });
    const p = await paused.approve(id);
    expect([p.body.proposal.status, p.body.proposal.reasons.join()]).toEqual(["refused", expect.stringMatching(/kill switch|trading_state/)]);
    expect(paused.net.orderPosts()).toHaveLength(0);

    // The account lost most of its daily room since it was proposed: the fresh account read refuses it.
    const lost = await setup();
    const id2 = (await lost.ladder()).body.proposalId as string;
    Object.assign(lost.net.account, { marginBalance: "24300", totalUnrealizedPnl: "-700" });
    const t = await lost.approve(id2);
    expect([t.body.proposal.status, t.body.proposal.reasons.join()]).toEqual(["refused", expect.stringMatching(/daily_loss_room|drawdown_floor_room|max_risk_per_trade|size/)]);
    expect(lost.net.orderPosts()).toHaveLength(0);

    const moved = await setup();
    const id3 = (await moved.ladder()).body.proposalId as string;
    const doc = (await moved.kv.getVersioned(PROPOSALS_KEY)) as { value: Array<Record<string, unknown>>; version: number };
    await moved.kv.setIfVersion(PROPOSALS_KEY, doc.version, doc.value.map((x) => ({ ...x, accountId: "propr-gone" })));
    const m = await moved.approve(id3);
    expect([m.body.proposal.status, m.body.proposal.reasons.join()]).toEqual(["refused", expect.stringMatching(/not on the desk|propr-gone/)]);
    expect(moved.net.orderPosts()).toHaveLength(0);
  });

  test("a proposal queued by the agent API before the engine took over is refused, never sent as it stands", async () => {
    const { net, approve, kv } = await setup();
    const doc = await kv.getVersioned(PROPOSALS_KEY);
    const legacy = { id: "old1", source: "agent", status: "pending", accountId: ACCOUNT, coin: "BTC", side: "long", setup: "agent_ladder", created: new Date().toISOString(), expires: new Date(Date.now() + 3_600_000).toISOString(), reasons: [], label: "x" };
    await kv.setIfVersion(PROPOSALS_KEY, doc.version, [legacy]);
    const r = await approve("old1");
    expect([r.status, r.body.proposal.status]).toEqual([200, "refused"]);
    expect(r.body.proposal.reasons.join()).toMatch(/before the execution engine took over: nothing sent/);
    expect(net.orderPosts()).toHaveLength(0);
  });

  test("the agent key can neither approve, reject nor switch the mode", async () => {
    const { net, ladder, approve, call, tradeKey, queue } = await setup();
    const id = (await ladder()).body.proposalId as string;
    const bearer = `Bearer ${tradeKey}`;
    expect((await approve(id, bearer)).status).toBe(401);
    expect((await call(`/api/propr/proposals/${id}/reject`, { method: "POST", auth: bearer })).status).toBe(401);
    expect((await call("/api/desk-modes", { method: "PUT", auth: bearer, json: { account: "propr-t", mode: "auto" } })).status).toBe(401);
    for (const act of ["approve", "reject"]) expect((await call(`/api/v1/propr/proposals/${id}/${act}`, { method: "POST", auth: bearer, json: {} })).status).toBe(404);
    // No tool for it either, over REST or MCP.
    const tools = (await call("/api/v1/tools", { auth: bearer })).body.tools as Array<{ name: string }>;
    // desk_mode_set (trade:execute) sets dry or approve only; auto is the signed-in session's
    expect(tools.map((t) => t.name).filter((n) => /approv|reject|mode|settings/.test(n))).toEqual(["desk_mode_set"]);
    expect((await queue())[0]!.status).toBe("pending");
    expect(net.orderPosts()).toHaveLength(0);
  });
});
