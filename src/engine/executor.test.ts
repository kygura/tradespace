// The executor (src/engine/executor.ts): one accepted decision per account, by the mode read at that moment. Stubs only:
// no network, no env, no disk.
import { describe, expect, test } from "bun:test";
import type { AccountsRead } from "../desk/accounts.ts";
import { PROPR_POLICY } from "../desk/propr-accounts.ts";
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

/** A Propr order port that records every call. Anything that cancels or closes is a spy that must stay at zero. */
function fakeClient(o: { stop?: string; entry?: string } = {}) {
  const calls = { create: [] as Array<{ accountId: string; body: { orderGroupId?: string; orders: Array<Record<string, any>> } }>, orders: 0, margin: 0, lev: [] as number[], cancelOrder: 0, closePosition: 0 };
  const carried: Array<Record<string, unknown>> = [];
  let seq = 0;
  const client = {
    createOrders: async (accountId: string, body: { orderGroupId?: string; orders: Array<Record<string, any>> }) => {
      calls.create.push({ accountId, body });
      const rows = body.orders.map((x) => ({ orderId: `o${++seq}`, intentId: x.intentId, type: x.type, status: x.type === "stop_market" ? (o.stop ?? "open") : x.type === "limit" || x.type === "market" ? (o.entry ?? "open") : "open" }));
      carried.push(...rows);
      return rows;
    },
    orders: async () => (calls.orders++, carried),
    marginConfig: async () => (calls.margin++, { configId: "cfg", leverage: "7", marginMode: "cross" }),
    setLeverage: async (_a: string, _c: string, _asset: string, lev: number) => (calls.lev.push(lev), {}),
    cancelOrder: async () => (calls.cancelOrder++, true),
    closePosition: async () => (calls.closePosition++, {}),
  };
  return { client: client as unknown as OrderPort, calls };
}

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
  test("the executor never cancels, modifies or closes: a refused stop is reported loudly and left alone, and no later leg goes out", async () => {
    const f = fakeClient({ stop: "rejected" });
    const { c, kv } = await ctx("auto", { client: f.client, intent: intent({ ladder: [{ price: 100_000, weight: 1 }, { price: 99_500, weight: 1 }], entry: undefined }) });
    const r = await executeDecision(decide(c.intent), c);
    expect([r.status, r.stopRefused]).toEqual(["failed", true]);
    expect(r.reasons.join()).toContain("PROTECT OR CANCEL IT BY HAND");
    expect(f.calls.create).toHaveLength(1);
    expect([f.calls.cancelOrder, f.calls.closePosition]).toEqual([0, 0]);
    const q = (await readQueue(kv)).queue;
    const item = (await hydrate(kv, q.items)).find((x) => x.kind === "order_failed")!;
    expect([item.severity, (item.payload as { detail: { kind: string } }).detail.kind]).toEqual(["high", "engine_stop_refused"]);
    expect(item.text).toContain("ENGINE STOP REFUSED");
  });
  test("an entry that Propr refuses is a failure with nothing to protect, still nothing cancelled", async () => {
    const f = fakeClient({ entry: "rejected" });
    const { c } = await ctx("auto", { client: f.client });
    const r = await executeDecision(decide(), c);
    expect([r.status, r.stopRefused]).toEqual(["failed", undefined]);
    expect([f.calls.cancelOrder, f.calls.closePosition]).toEqual([0, 0]);
  });
  test("the executor's source holds no cancel or close call", async () => {
    for (const f of ["executor.ts", "orders.ts", "approve.ts", "run.ts", "fresh.ts"]) {
      const text = await Bun.file(new URL(`./${f}`, import.meta.url)).text();
      expect(text.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")).not.toMatch(/cancelOrder|closePosition: true|\.close\(|proprClose|proprCancel/);
    }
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
    const stale = await runIntent(intent(), { ...deps, now: () => later });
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
    return { kv, f, prop: prop as Extract<typeof prop, { source: "engine" }>, p, r, deps: { state: stateDeps(kv, p.src), env: LIVE, kv, client: f.client, now: () => NOW } };
  };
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
  test("a read that fails with no last good snapshot is refused, not sent", async () => {
    const { prop, deps, p, f } = await queued();
    p.st.down = true;
    const a = await approveEngineProposal(prop, deps);
    expect([a.status, a.reasons[0]]).toEqual(["refused", expect.stringContaining("no last good snapshot")]);
    expect(f.calls.create).toHaveLength(0);
  });
});
