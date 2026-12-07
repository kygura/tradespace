// Agent ladders in approval mode (the default): a live POST /api/v1/propr/ladder that passes every check waits in the
// desk's approval queue (src/exec/approvals.ts) instead of going to Propr; the owner's approval runs the ladder path
// again at the live price under the account lock and sends it once. Auto mode sends as before (test/agent-safety.test.ts).
import { describe, expect, test } from "bun:test";
import { KeyStore } from "../src/core/auth.ts";
import type { EditFn } from "../src/core/editor.ts";
import { PROPOSAL_MAX_MS, PROPOSALS_KEY, ProposalStore, type AgentProposal } from "../src/exec/approvals.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { readQueue } from "../src/watch/queue.ts";

const ACCOUNT = "urn:prp-account:T";
const PASSWORD = "pw";
const LIVE_ENV = { PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true", PROPR_ACCOUNT_ID: ACCOUNT, CLAUDE_ROUTINE_URL: "https://routine.example/fire", CLAUDE_ROUTINE_TOKEN: "rt" };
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

async function setup(opts: { env?: Record<string, string | undefined>; kv?: MemoryKv; mode?: { tradeMode: "auto"; tradeModeAccount: string } } = {}) {
  const kv = opts.kv ?? new MemoryKv();
  if (opts.mode) await kv.set("desk:settings", { settings: opts.mode, updatedAt: "" });
  const net = fakeVenue();
  const ks = new KeyStore(kv);
  const tradeKey = (await ks.create("trader", ["trade:read", "trade:execute"])).key;
  const journalKey = (await ks.create("claude", ["journal:read", "journal:write"])).key;
  const app = createApp({ env: { JOURNAL_PASSWORD: PASSWORD, ...LIVE_ENV, ...opts.env }, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), agent: { editor: stubEditor, fetch: net.f } });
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

describe("agent ladder in approval mode: proposed, not sent", () => {
  test("nothing saved is approval: 202 {status: proposed, proposalId, expiresAt}, queued with its legs, one high queue item, nothing sent", async () => {
    const { net, ladder, queue, told } = await setup();
    const t0 = Date.now();
    const r = await ladder();
    expect(r.status).toBe(202);
    const { proposalId, expiresAt } = r.body;
    expect([r.body.status, typeof proposalId, typeof expiresAt, r.body.existing, r.body.mode]).toEqual(["proposed", "string", "string", false, "live"]);
    expect(r.body.plan.rungs).toHaveLength(3);
    expect(r.body.requests).toBeUndefined();
    expect(net.orderPosts()).toHaveLength(0);
    expect(net.sent.some((s) => s.method === "PUT")).toBe(false);
    // Same store, same 4h expiry as the executor's proposals.
    const [p] = (await queue()) as AgentProposal[];
    expect(p).toMatchObject({ id: proposalId, source: "agent", status: "pending", accountId: ACCOUNT, coin: "BTC", side: "long", setup: "agent_ladder", expires: expiresAt, caller: { name: "trader" } });
    expect(p!.input).toMatchObject({ symbol: "BTC", range_low: 88_000, range_high: 89_000, stop: 86_900, reason: "Stall zone under the 89K shelf." });
    expect(p!.ladder.rungs).toHaveLength(3);
    const ttl = Date.parse(p!.expires) - Date.parse(p!.created);
    expect(ttl).toBe(PROPOSAL_MAX_MS);
    expect(Date.parse(p!.created)).toBeGreaterThanOrEqual(t0 - 1000);
    // A high order_proposed item, as the executor's proposals get: coin, side, legs, expiry, where to approve. The watch
    // wakes the routine with it; the agent API never calls the routine itself.
    const items = await told();
    expect(items.map((x) => [x.kind, x.severity, x.coin])).toEqual([["order_proposed", "high", "BTC"]]);
    expect(items[0]!.text).toContain("AWAITING APPROVAL BTC LONG");
    expect(items[0]!.text).toContain("88000");
    expect(items[0]!.text).toContain("stop 86900");
    expect(items[0]!.text).toContain(`until ${expiresAt}`);
    expect(items[0]!.text).toContain("Today page");
    expect(net.routine()).toHaveLength(0);
  });

  test("the same trade is queued once while pending: the second call answers the waiting proposal and queues nothing", async () => {
    const { net, ladder, queue, told } = await setup();
    const one = await ladder();
    const two = await ladder({ range_low: 87_800 });
    expect([two.status, two.body.status, two.body.proposalId, two.body.existing]).toEqual([202, "proposed", one.body.proposalId, true]);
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

  test("auto saved for another account still proposes; auto for this account sends as before", async () => {
    const other = await setup({ mode: { tradeMode: "auto", tradeModeAccount: "urn:prp-account:OLD" } });
    expect((await other.ladder()).body.status).toBe("proposed");
    expect(other.net.orderPosts()).toHaveLength(0);
    const auto = await setup({ mode: { tradeMode: "auto", tradeModeAccount: ACCOUNT } });
    const r = await auto.ladder();
    expect([r.status, r.body.status, r.body.proposalId]).toEqual([200, "placed", undefined]);
    expect(auto.net.orderPosts()).toHaveLength(3);
    expect(await auto.queue()).toHaveLength(0);
  });

  test("fail closed: with the approval queue unavailable the ladder is refused, never sent", async () => {
    class NoQueueKv extends MemoryKv {
      override async getVersioned(key: string) {
        if (key === PROPOSALS_KEY) throw new Error("Storage error: 503");
        return super.getVersioned(key);
      }
    }
    const { ladder, net, told } = await setup({ kv: new NoQueueKv() });
    const r = await ladder();
    expect([r.status, r.body.status]).toEqual([422, "refused"]);
    expect(r.body.reasons.join()).toMatch(/approval queue is unavailable.*nothing sent/);
    expect(net.orderPosts()).toHaveLength(0);
    expect(await told()).toHaveLength(0);
  });
});

describe("approving an agent ladder", () => {
  test("the owner's approval re-runs the ladder checks at the live price, sends it once, and writes the trade review", async () => {
    const { net, ladder, approve, call, basic, journalKey } = await setup();
    const id = (await ladder()).body.proposalId as string;
    // The desk lists it with its source and legs.
    const list = await call("/api/propr/proposals", { auth: basic });
    expect(list.body.items[0]).toMatchObject({ id, source: "agent", status: "pending", ladder: { rungs: expect.any(Array) }, input: { symbol: "BTC" } });
    const r = await approve(id);
    expect([r.status, r.body.proposal.status]).toEqual([200, "placed"]);
    expect(r.body.execution).toMatchObject({ status: "placed", mode: "live" });
    expect(net.orderPosts()).toHaveLength(3);
    expect(r.body.proposal.result.filter((x: { type: string }) => x.type.startsWith("entry"))).toHaveLength(3);
    expect(JSON.stringify(r.body)).not.toContain("pk_live_test");
    const entry = await call(`/api/v1/journal/${r.body.execution.journal_entry_id}`, { auth: `Bearer ${journalKey}` });
    expect(entry.body).toMatchObject({ kind: "trade_review", raw: "Stall zone under the 89K shelf.", source: "agent:trader" });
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
    expect(r.body.proposal.reasons.join()).toMatch(/would cross the current price 88500/);
    expect(net.orderPosts()).toHaveLength(0);
    expect((await approve(id)).status).toBe(409);
  });

  test("the desk's pause, a firm-rule breach since, or another account refuse the approval; nothing sent", async () => {
    const paused = await setup();
    const id = (await paused.ladder()).body.proposalId as string;
    await paused.kv.set("desk:settings", { settings: { paused: true }, updatedAt: "" });
    const p = await paused.approve(id);
    expect([p.body.proposal.status, p.body.proposal.reasons.join()]).toEqual(["refused", expect.stringMatching(/kill switch/)]);
    expect(paused.net.orderPosts()).toHaveLength(0);

    // The account lost half its daily room since it was proposed: the fresh account read halts it for the day.
    const lost = await setup();
    const id2 = (await lost.ladder()).body.proposalId as string;
    Object.assign(lost.net.account, { marginBalance: "24600", totalUnrealizedPnl: "-400" });
    const t = await lost.approve(id2);
    expect([t.body.proposal.status, t.body.proposal.reasons.join()]).toEqual(["refused", expect.stringMatching(/halted for the day/)]);
    expect(lost.net.orderPosts()).toHaveLength(0);

    const moved = await setup();
    const id3 = (await moved.ladder()).body.proposalId as string;
    const doc = (await moved.kv.getVersioned(PROPOSALS_KEY)) as { value: Array<Record<string, unknown>>; version: number };
    await moved.kv.setIfVersion(PROPOSALS_KEY, doc.version, doc.value.map((x) => ({ ...x, accountId: "urn:prp-account:OLD" })));
    const m = await moved.approve(id3);
    expect([m.body.proposal.status, m.body.proposal.reasons.join()]).toEqual(["refused", expect.stringMatching(/another Propr account/)]);
    expect(moved.net.orderPosts()).toHaveLength(0);
  });

  test("the agent key can neither approve, reject nor switch the mode", async () => {
    const { net, ladder, approve, call, tradeKey, queue } = await setup();
    const id = (await ladder()).body.proposalId as string;
    const bearer = `Bearer ${tradeKey}`;
    expect((await approve(id, bearer)).status).toBe(401);
    expect((await call(`/api/propr/proposals/${id}/reject`, { method: "POST", auth: bearer })).status).toBe(401);
    expect((await call("/api/desk-settings", { method: "PUT", auth: bearer, json: { tradeMode: "auto" } })).status).toBe(401);
    for (const act of ["approve", "reject"]) expect((await call(`/api/v1/propr/proposals/${id}/${act}`, { method: "POST", auth: bearer, json: {} })).status).toBe(404);
    // No tool for it either, over REST or MCP.
    const tools = (await call("/api/v1/tools", { auth: bearer })).body.tools as Array<{ name: string }>;
    // desk_mode_set (trade:execute) sets dry or approve only; auto is the signed-in session's
    expect(tools.map((t) => t.name).filter((n) => /approv|reject|mode|settings/.test(n))).toEqual(["desk_mode_set"]);
    expect((await queue())[0]!.status).toBe("pending");
    expect(net.orderPosts()).toHaveLength(0);
  });
});
