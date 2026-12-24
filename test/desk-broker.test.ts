// The desk's brokers (src/desk/broker*.ts): the manual broker records and alerts once per ticket and does nothing in
// dry run; the Propr broker maps tickets onto src/core/propr.ts (faked here), refuses entries (they go through the execution engine),
// closes and cancels by order id only when live, and hands stop moves to the phone. No network.
import { describe, expect, test } from "bun:test";
import { brokerFactory, type TicketBook } from "../src/desk/broker.ts";
import type { ProprOps } from "../src/desk/broker-propr.ts";
import { parseAccount } from "../src/desk/rules.ts";
import type { AccountState, AlertSink, DeskAccount, Ticket } from "../src/desk/types.ts";

const policy = { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 };
const bo: DeskAccount = parseAccount({ id: "bo-10k", label: "Breakout 10K", platform: "breakout", broker: "manual", plan: "pro", size: 10_000, stage: "eval", policy });
const pr: DeskAccount = parseAccount({ id: "propr-25k", label: "Propr 25K", platform: "propr", broker: "propr", plan: "classic", size: 25_000, stage: "eval", policy });
const st = (a: DeskAccount, over: Partial<AccountState> = {}): AccountState => ({ accountId: a.id, balance: a.size, equity: a.size, dayStartBalance: a.size, highWater: a.size, positions: [], pending: [], updatedAt: "", ...over });
const open = (id: string, accountId: string): Ticket => ({
  id, accountId, intent: { kind: "open", coin: "BTC", side: "long", orderType: "limit", entry: 99_500, stop: 98_500, targets: [102_500], reason: "test" },
  qty: 0.04, notionalUsd: 3980, leverage: 10, riskUsd: 46, riskPct: 0.46, rr: 2.3, checks: [], warnings: [], createdAt: "", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), status: "sent",
});

function setup(o: { dry?: boolean; env?: Record<string, string>; propr?: Partial<ProprOps> } = {}) {
  const recorded: Ticket[] = [];
  const alerts: string[] = [];
  const book: TicketBook = { has: (_a, id) => recorded.some((t) => t.id === id), record: (t) => void recorded.push(t) };
  const phone: AlertSink = { name: "queue", send: async (a) => (alerts.push(a.title), true) };
  const quiet: AlertSink = { name: "console", send: async () => true };
  const calls: Array<[string, Record<string, unknown>]> = [];
  const fake = (name: string, out: unknown) => async (_c: unknown, b: Record<string, unknown>) => (calls.push([name, b]), out);
  const propr = {
    proprClose: fake("close", { status: "dry_run" }),
    proprCancel: fake("cancel", { status: "cancelled" }),
    proprAccount: async () => ({ source: "propr", balance: 25_300, equity: 25_250, day_start_balance: 25_100, open_risk_usd: 40, pending_entry_risk_usd: 0, locked_margin_usd: 900, held: [{ coin: "ETH", side: "short" }] }),
    ...o.propr,
  } as unknown as ProprOps;
  const broker = brokerFactory({ book, sinks: [quiet, phone], dry: () => o.dry ?? false, env: o.env ?? {}, propr });
  return { broker, recorded, alerts, calls };
}

describe("manual broker", () => {
  test("records the ticket and alerts once; a resend is a duplicate", async () => {
    const s = setup();
    const b = s.broker(bo);
    expect(b.kind).toBe("manual");
    const r = await b.send(open("TAB2", bo.id), bo, st(bo));
    expect(r.status).toBe("sent");
    expect(s.recorded.map((t) => t.id)).toEqual(["TAB2"]);
    expect(s.alerts[0]).toContain("LONG BTC");
    expect((await b.send(open("TAB2", bo.id), bo, st(bo))).status).toBe("duplicate");
    expect(s.alerts.length).toBe(1);
  });

  test("dry run records and alerts nothing", async () => {
    const s = setup({ dry: true });
    expect((await s.broker(bo).send(open("TAB3", bo.id), bo, st(bo))).status).toBe("dry_run");
    expect(s.recorded).toEqual([]);
    expect(s.alerts).toEqual([]);
  });

  test("a stop move names the position it acts on", async () => {
    const s = setup();
    const pos = { id: "P-TAB2", accountId: bo.id, coin: "BTC", side: "long" as const, qty: 0.04, entry: 99_500, stop: 98_500, target: 102_500, openedAt: "" };
    const t: Ticket = { ...open("TAB4", bo.id), intent: { kind: "move_stop", positionId: "P-TAB2", stop: 99_500, reason: "breakeven" } };
    await s.broker(bo).send(t, bo, st(bo, { positions: [pos] }));
    expect(s.alerts[0]).toContain("MOVE STOP LONG BTC");
  });
});

describe("propr broker", () => {
  const live = { TRADING_ENABLED: "true", PROPR_API_KEY: "pk_test_x" };
  const own = { ...pr, proprAccountId: "urn:prp-account:acc" } as DeskAccount;
  const pos = { id: "P-1", accountId: pr.id, coin: "ETH", side: "short" as const, qty: 1, entry: 3000, stop: 3100, target: 2800, openedAt: "" };
  const close = (id: string): Ticket => ({ ...open(id, pr.id), intent: { kind: "close", positionId: "P-1", reason: "out" } });

  test("an entry is refused here: it goes through the execution engine, and no ladder is built", async () => {
    const s = setup({ env: live });
    const r = await s.broker(own).send(open("TPR1", pr.id), own, st(pr));
    expect(r.status).toBe("refused");
    expect(r.detail).toContain("execution engine");
    expect(s.calls).toEqual([]);
    expect(s.recorded).toEqual([]);
  });

  test("a close is dry by default and live only with TRADING_ENABLED, the key and the account's own id", async () => {
    const dry = setup();
    expect((await dry.broker(own).send(close("TPR4"), own, st(pr, { positions: [pos] }))).status).toBe("dry_run");
    expect(dry.calls.at(-1)).toEqual(["close", { symbol: "ETH", side: "short", dry_run: true, account: "urn:prp-account:acc" }]);
    const on = setup({ env: live, propr: { proprClose: (async (_c: unknown, b: Record<string, unknown>) => (expect(b.dry_run).toBe(false), { status: "placed" })) as never } });
    const r = await on.broker(own).send(close("TPR5"), own, st(pr, { positions: [pos] }));
    expect(r.status).toBe("placed");
    expect(on.recorded.map((t) => t.id)).toEqual(["TPR5"]);
  });

  test("a stop move goes to the phone", async () => {
    const s = setup();
    const mv: Ticket = { ...open("TPR6", pr.id), intent: { kind: "move_stop", positionId: "P-1", stop: 3050, reason: "tighten" } };
    const r = await s.broker(pr).send(mv, pr, st(pr, { positions: [pos] }));
    expect(r.status).toBe("sent");
    expect(r.detail).toContain("no API path for move_stop");
    expect(s.alerts.length).toBe(1);
  });

  test("the desk's own dry mode and TRADING_ENABLED=false keep closes dry; the kill switch does not stop a close", async () => {
    const d = setup({ dry: true, env: { ...live, PROPR_KILL: "true" } });
    await d.broker(own).send(close("TPR8"), own, st(pr, { positions: [pos] }));
    expect(d.calls.at(-1)![1].dry_run).toBe(true);
    const off = setup({ env: { ...live, TRADING_ENABLED: "false" } });
    await off.broker(own).send(close("TPR8"), own, st(pr, { positions: [pos] }));
    expect(off.calls.at(-1)![1].dry_run).toBe(true);
    const killed = setup({ env: { ...live, PROPR_KILL: "true" } });
    await killed.broker(own).send(close("TPR8"), own, st(pr, { positions: [pos] }));
    expect(killed.calls.at(-1)).toEqual(["close", { symbol: "ETH", side: "short", dry_run: false, account: "urn:prp-account:acc" }]);
  });

  test("a hand-listed account has no id of its own: its close stays dry whatever the environment says", async () => {
    const hand = setup({ env: live });
    await hand.broker(pr).send(close("TPR8"), pr, st(pr, { positions: [pos] }));
    expect(hand.calls.at(-1)).toEqual(["close", { symbol: "ETH", side: "short", dry_run: true, account: undefined }]);
  });

  test("a ticket the ledger holds for a Propr account is not cancelled by symbol", async () => {
    const s = setup({ env: live });
    const c: Ticket = { ...open("TPR9", pr.id), intent: { kind: "cancel", ticketId: "TOLD", reason: "x" } };
    const r = await s.broker(own).send(c, own, st(pr));
    expect(r.status).toBe("refused");
    expect(s.calls).toEqual([]);
  });

  test("cancelOrders cancels each order by its id, for the account's own id, and stops at the first failure", async () => {
    const s = setup({ env: live });
    const r = await s.broker(own).cancelOrders!(own, "BTC", ["o1", "o2"]);
    expect(r.ok).toBe(true);
    expect(s.calls.map(([n, b]) => [n, b.order_id, b.dry_run, b.account, b.symbol])).toEqual([["cancel", "o1", false, "urn:prp-account:acc", "BTC"], ["cancel", "o2", false, "urn:prp-account:acc", "BTC"]]);
    const bad = setup({ env: live, propr: { proprCancel: (async (_c: unknown, b: Record<string, unknown>) => { if (b.order_id === "o1") throw new Error("Propr said no"); return { status: "cancelled" }; }) as never } });
    const f = await bad.broker(own).cancelOrders!(own, "BTC", ["o1", "o2"]);
    expect(f.ok).toBe(false);
    expect(f.note).toContain("Propr said no");
    expect(f.note).not.toContain("o2");
    const late = setup({ env: live, propr: { proprCancel: (async () => ({ status: "partial" })) as never } });
    expect((await late.broker(own).cancelOrders!(own, "BTC", ["o1", "o2"])).ok).toBe(false);
    const dry = setup({ dry: true, env: live });
    expect((await dry.broker(own).cancelOrders!(own, "BTC", ["o1"])).ok).toBe(false);
    expect(dry.calls).toEqual([]);
  });

  test("refresh reads balances only with a key", async () => {
    expect(await setup().broker(pr).refresh!(pr)).toBeNull();
    expect(await setup({ env: { PROPR_API_KEY: "pk_test_x" } }).broker(pr).refresh!(pr)).toEqual({ balance: 25_300, equity: 25_250, dayStartBalance: 25_100, firm: { openRiskUsd: 40, pendingRiskUsd: 0, marginUsd: 900, positions: [{ coin: "ETH", side: "short" }] } });
  });
});
