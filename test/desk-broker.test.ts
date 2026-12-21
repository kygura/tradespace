// The desk's brokers (src/desk/broker*.ts): the manual broker records and alerts once per ticket and does nothing in
// dry run; the Propr broker maps tickets onto src/core/propr.ts (faked here), stays dry unless resolveMode says live,
// and hands stop moves to the phone. No network.
import { describe, expect, test } from "bun:test";
import { brokerFactory, type TicketBook } from "../src/desk/broker.ts";
import { ladderInput, type ProprOps } from "../src/desk/broker-propr.ts";
import { parseAccount } from "../src/desk/rules.ts";
import { parseLadderInput, planLadder, RISK_DEFAULTS } from "../src/core/risk.ts";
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
    placeLadder: fake("ladder", { status: "dry_run", mode: "dry_run", reasons: [], requests: [{}], account: {}, market: {}, plan: null }),
    proprClose: fake("close", { status: "dry_run" }),
    proprCancel: fake("cancel", { status: "dry_run" }),
    proprAccount: async () => ({ source: "propr", balance: 25_300, equity: 25_250, day_start_balance: 25_100 }),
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
  test("dry run by default: the ladder is built, nothing recorded", async () => {
    const s = setup();
    const r = await s.broker(pr).send(open("TPR1", pr.id), pr, st(pr));
    expect(r.status).toBe("dry_run");
    expect(s.calls[0]![0]).toBe("ladder");
    expect(s.calls[0]![1]).toMatchObject({ symbol: "BTC", side: "long", range_low: 99_500, range_high: 99_500, orders: 1, total_risk_usd: 46, leverage: 10, dry_run: true });
    expect(s.recorded).toEqual([]);
  });

  test("live only with TRADING_ENABLED, key and account; a queued proposal is recorded", async () => {
    const s = setup({ env: { TRADING_ENABLED: "true", PROPR_API_KEY: "pk_test_x", PROPR_ACCOUNT_ID: "acc" }, propr: { placeLadder: (async (_c: unknown, b: Record<string, unknown>) => (expect(b.dry_run).toBe(false), { status: "proposed", proposalId: "p1", reasons: [] })) as never } });
    const r = await s.broker(pr).send(open("TPR2", pr.id), pr, st(pr));
    expect(r.status).toBe("proposed");
    expect(s.recorded.map((t) => t.id)).toEqual(["TPR2"]);
  });

  test("the desk's dry mode wins over TRADING_ENABLED", async () => {
    const s = setup({ dry: true, env: { TRADING_ENABLED: "true", PROPR_API_KEY: "pk_test_x", PROPR_ACCOUNT_ID: "acc" } });
    await s.broker(pr).send(open("TPR3", pr.id), pr, st(pr));
    expect(s.calls[0]![1].dry_run).toBe(true);
  });

  test("close goes through proprClose; a stop move goes to the phone", async () => {
    const s = setup();
    const pos = { id: "P-1", accountId: pr.id, coin: "ETH", side: "short" as const, qty: 1, entry: 3000, stop: 3100, target: 2800, openedAt: "" };
    const close: Ticket = { ...open("TPR4", pr.id), intent: { kind: "close", positionId: "P-1", reason: "done" } };
    expect((await s.broker(pr).send(close, pr, st(pr, { positions: [pos] }))).status).toBe("dry_run");
    expect(s.calls.at(-1)).toEqual(["close", { symbol: "ETH", side: "short", dry_run: true }]);
    const mv: Ticket = { ...open("TPR5", pr.id), intent: { kind: "move_stop", positionId: "P-1", stop: 3050, reason: "tighten" } };
    const r = await s.broker(pr).send(mv, pr, st(pr, { positions: [pos] }));
    expect(r.status).toBe("sent");
    expect(r.detail).toContain("no API path for move_stop");
    expect(s.alerts.length).toBe(1);
  });

  test("the kill switch (the desk's pause) stops desk entries, not desk closes; TRADING_ENABLED=false keeps both dry", async () => {
    // An account read from Propr's API carries its own id: a close or cancel is sent for it, not for PROPR_ACCOUNT_ID.
    const own = { ...pr, proprAccountId: "urn:prp-account:acc" } as DeskAccount;
    const live = { TRADING_ENABLED: "true", PROPR_API_KEY: "pk_test_x", PROPR_ACCOUNT_ID: "acc" };
    const pos = { id: "P-1", accountId: pr.id, coin: "ETH", side: "short" as const, qty: 1, entry: 3000, stop: 3100, target: 2800, openedAt: "" };
    const close: Ticket = { ...open("TPR7", pr.id), intent: { kind: "close", positionId: "P-1", reason: "out" } };
    const s = setup({ env: { ...live, PROPR_KILL: "true" } });
    await s.broker(pr).send(open("TPR6", pr.id), pr, st(pr));
    expect(s.calls.at(-1)).toEqual(["ladder", expect.objectContaining({ dry_run: true })]);
    await s.broker(own).send(close, own, st(pr, { positions: [pos] }));
    expect(s.calls.at(-1)).toEqual(["close", { symbol: "ETH", side: "short", dry_run: false, account: "urn:prp-account:acc" }]);
    const off = setup({ env: { ...live, TRADING_ENABLED: "false" } });
    await off.broker(pr).send(open("TPR6", pr.id), pr, st(pr));
    expect(off.calls.at(-1)).toEqual(["ladder", expect.objectContaining({ dry_run: true })]);
    await off.broker(own).send(close, own, st(pr, { positions: [pos] }));
    expect(off.calls.at(-1)).toEqual(["close", { symbol: "ETH", side: "short", dry_run: true, account: "urn:prp-account:acc" }]);
    // The desk's own dry mode still keeps closes dry.
    const d = setup({ dry: true, env: { ...live, PROPR_KILL: "true" } });
    await d.broker(own).send({ ...open("TPR8", pr.id), intent: { kind: "close", positionId: "P-1", reason: "out" } }, own, st(pr, { positions: [pos] }));
    expect(d.calls.at(-1)![1].dry_run).toBe(true);
    // A hand-listed account has no id of its own: PROPR_ACCOUNT_ID no longer makes its close live.
    const hand = setup({ env: live });
    await hand.broker(pr).send(close, pr, st(pr, { positions: [pos] }));
    expect(hand.calls.at(-1)).toEqual(["close", { symbol: "ETH", side: "short", dry_run: true, account: undefined }]);
  });

  test("refresh reads balances only with a key", async () => {
    expect(await setup().broker(pr).refresh!(pr)).toBeNull();
    expect(await setup({ env: { PROPR_API_KEY: "pk_test_x" } }).broker(pr).refresh!(pr)).toEqual({ balance: 25_300, equity: 25_250, dayStartBalance: 25_100 });
  });

  test("ladderInput spans the ladder's prices", () => {
    const t = open("TPR6", pr.id);
    const i = { ...(t.intent as Extract<Ticket["intent"], { kind: "open" }>), ladder: [{ price: 99_000, qtyFrac: 0.5 }, { price: 99_800, qtyFrac: 0.5 }] };
    expect(ladderInput(t, i, true)).toMatchObject({ range_low: 99_000, range_high: 99_800, orders: 2 });
  });
  test("ladderInput sends the desk's own rungs and shares, which the ladder path keeps", () => {
    const t = open("TPR9", pr.id);
    const ladder = [{ price: 99_600, qtyFrac: 0.2 }, { price: 99_100, qtyFrac: 0.3 }, { price: 98_900, qtyFrac: 0.5 }];
    const i = { ...(t.intent as Extract<Ticket["intent"], { kind: "open" }>), ladder };
    const raw = ladderInput(t, i, true);
    expect(raw.rungs).toEqual([{ price: 99_600, weight: 0.2 }, { price: 99_100, weight: 0.3 }, { price: 98_900, weight: 0.5 }]);
    const x = parseLadderInput(raw);
    expect([x.range_low, x.range_high, x.orders]).toEqual([98_900, 99_600, 3]);
    const { plan } = planLadder(x, { equity: 25_000, balance: 25_000, startingBalance: 25_000, dayStartBalance: 25_000, openRiskUsd: 0, pendingRiskUsd: 0, positions: [], working: [] }, { mid: 100_000, szDecimals: 5, firmMaxLeverage: 10 }, { ...RISK_DEFAULTS, maxLeverage: 10 });
    // Not an even spread: the desk's prices, sized by its shares.
    expect(plan!.rungs.map((r) => r.px)).toEqual([99_600, 99_100, 98_900]);
    const q = plan!.rungs.map((r) => r.qty);
    expect(q[2]! / q[0]!).toBeCloseTo(2.5, 1);
    expect(q[1]! / q[0]!).toBeCloseTo(1.5, 1);
    // Every rung filled and stopped loses the ticket's risk, not more.
    expect(plan!.riskUsd).toBeLessThanOrEqual(46);
    expect(plan!.riskUsd).toBeGreaterThan(45);
  });
});
