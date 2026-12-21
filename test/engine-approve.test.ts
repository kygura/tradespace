// Approving an engine proposal on the desk (POST /api/propr/proposals/:id/approve): owner only; the intent is evaluated
// again on the account read fresh, and only then sent. Switching an account to auto is the owner's alone too.
import { describe, expect, test } from "bun:test";
import type { AccountsRead } from "../src/desk/accounts.ts";
import { PROPR_POLICY } from "../src/desk/propr-accounts.ts";
import { rulesFor } from "../src/desk/rules.ts";
import type { DeskAccount } from "../src/desk/types.ts";
import { evaluate } from "../src/engine/engine.ts";
import { executeDecision, type OrderPort } from "../src/engine/executor.ts";
import { setMode } from "../src/engine/modes.ts";
import { defaultProfile, type AcceptedDecision, type AccountSnapshot, type Intent } from "../src/engine/index.ts";
import type { ProprSource } from "../src/engine/readers/index.ts";
import { KeyStore } from "../src/core/auth.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { ProposalStore } from "../src/exec/approvals.ts";

const NOW = Date.now();
const PID = "urn:prp-account:appr0001";
const ID = "propr-appr0001";
const PASSWORD = "owner-password";
const AGENT_KEY = "k".repeat(16) + "0123456789abcdef";
const ENV = { TRADING_ENABLED: "true", APP_PASSWORD: PASSWORD, THESIS_AGENT_KEY: AGENT_KEY };

const account: DeskAccount = { id: ID, label: "Propr 10K Classic (appr0001)", platform: "propr", broker: "propr", plan: "classic", size: 10_000, stage: "eval", rules: rulesFor("propr", "classic", "eval"), policy: PROPR_POLICY, status: "active", enabled: true, proprAccountId: PID };
const snap: AccountSnapshot = { id: ID, source: "propr", firm: "propr", plan: "classic", active: true, mode: "approve", balance: 10_000, equity: 10_000, startBalance: 10_000, dayStartBalance: 10_000, weekStartBalance: 10_000, positions: [], working: [], pendingEntries: 0, pendingRiskUsd: 0, entriesToday: 0, realisedPnlToday: 0, losses: [] };
const intent: Intent = { coin: "BTC", side: "long", entry: 100_000, stop: 98_500, targets: [105_000], reason: "test", market: { mid: 100_200, atr1h: 600, szDecimals: 5 } };

async function setup() {
  const kv = new MemoryKv();
  await setMode(kv, NOW, ID, "approve");
  const sent: Array<{ accountId: string; orders: Array<Record<string, any>> }> = [];
  const client = {
    createOrders: async (accountId: string, body: { orders: Array<Record<string, any>> }) => (sent.push({ accountId, orders: body.orders }), body.orders.map((o, i) => ({ orderId: `o${sent.length}-${i}`, intentId: o.intentId, status: "open" }))),
    orders: async () => [],
    marginConfig: async () => ({ configId: "c", leverage: "1", marginMode: "cross" }),
    setLeverage: async () => ({}),
  } as unknown as OrderPort;
  const propr: ProprSource = { activeAttempts: async () => [{ accountId: PID, status: "active", initialBalance: 10_000 }], account: async () => ({ balance: 10_000, totalUnrealizedPnl: 0 }), positions: async () => [] as never, orders: async () => [], trades: async () => [] as never };
  const accounts = async (): Promise<AccountsRead> => ({ accounts: [account], manual: [], notes: [], error: null, at: new Date(NOW).toISOString() });
  let mid = 100_200;
  const app = createApp({
    env: ENV,
    journal: new Journal(kv),
    readRegimeFn: async (_e, now) => ({ at: now, m: null, error: null }),
    engine: { state: { accounts, propr, kv, switches: { tradingEnabled: true, killed: false } }, client, now: () => NOW, mid: async () => mid },
  });
  const basic = `Basic ${Buffer.from(`me:${PASSWORD}`).toString("base64")}`;
  const call = async (path: string, init: { method?: string; auth?: string; json?: unknown } = {}) => {
    const r = await app(new Request(`https://desk.example${path}`, { method: init.method ?? "GET", headers: init.auth ? { authorization: init.auth } : {}, body: init.json === undefined ? undefined : JSON.stringify(init.json) }));
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };
  const d = evaluate(intent, snap, { ...defaultProfile("propr", "classic", ID), switches: { tradingEnabled: true, killed: false } }, NOW) as AcceptedDecision;
  const q = await executeDecision(d, { env: ENV, kv, now: () => NOW, intent, account, client });
  expect(q.status).toBe("proposed");
  return { kv, sent, call, basic, id: q.proposalId!, setMid: (x: number) => (mid = x) };
}

describe("engine proposals on the desk", () => {
  test("the list shows the proposal with its sized numbers and every account's mode", async () => {
    const { call, basic, id } = await setup();
    const r = await call("/api/propr/proposals", { auth: basic });
    expect(r.body.modes).toEqual({ [ID]: "approve" });
    expect(r.body.items[0]).toMatchObject({ id, source: "engine", coin: "BTC", side: "long", status: "pending", sized: { stop: 98_500 } });
  });
  test("the owner approves: it is evaluated again on the fresh account and sent once", async () => {
    const { call, basic, id, sent } = await setup();
    const r = await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: basic });
    expect([r.status, r.body.proposal.status]).toEqual([200, "placed"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.accountId).toBe(PID);
    expect((await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: basic })).status).toBe(409);
    expect(sent).toHaveLength(1);
  });
  test("a check that now fails refuses it, with the check names, and sends nothing", async () => {
    const { call, basic, id, sent, setMid } = await setup();
    setMid(98_000);
    const r = await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: basic });
    expect([r.body.proposal.status, r.body.proposal.reasons[0]]).toEqual(["refused", expect.stringContaining("checks now failing")]);
    expect(sent).toHaveLength(0);
  });
  test("a key cannot approve; reject closes it without sending", async () => {
    const { call, basic, id, sent, kv } = await setup();
    const bearer = `Bearer ${AGENT_KEY}`;
    expect((await call(`/api/propr/proposals/${id}/approve`, { method: "POST", auth: bearer })).status).toBe(401);
    expect((await new ProposalStore(kv).list(NOW))[0]!.status).toBe("pending");
    const rej = await call(`/api/propr/proposals/${id}/reject`, { method: "POST", auth: basic });
    expect(rej.body.proposal.status).toBe("rejected");
    expect(sent).toHaveLength(0);
  });
});

describe("switching an account to auto is the owner's alone", () => {
  test("the owner's session can; a key (web or v1) and an open desk cannot, but a key can set approve", async () => {
    const { call, basic, kv } = await setup();
    const bearer = `Bearer ${AGENT_KEY}`;
    expect((await call("/api/desk-modes", { method: "PUT", auth: basic, json: { account: ID, mode: "auto" } })).body.modes).toEqual({ [ID]: "auto" });
    expect((await call("/api/desk-modes", { method: "PUT", auth: bearer, json: { account: ID, mode: "auto" } })).status).toBe(401);
    const key = (await new KeyStore(kv).create("trader", ["trade:read", "trade:execute"])).key;
    expect((await call("/api/v1/desk-modes", { method: "PUT", auth: `Bearer ${key}`, json: { account: ID, mode: "auto" } })).status).toBe(409);
    expect((await call("/api/v1/desk-modes", { method: "PUT", auth: `Bearer ${key}`, json: { account: ID, mode: "approve" } })).body.modes).toEqual({ [ID]: "approve" });
    const open = createApp({ env: { TRADING_ENABLED: "true" }, journal: new Journal(new MemoryKv()) });
    const r = await open(new Request("https://desk.example/api/desk-modes", { method: "PUT", body: JSON.stringify({ account: ID, mode: "auto" }) }));
    expect(r.status).toBe(403);
  });
});
