// The outcome adapters (src/engine/outcome.ts): the desk's text, the setups log entries, the agent API's response.
import { describe, expect, test } from "bun:test";
import { PROPR_POLICY } from "../desk/propr-accounts.ts";
import { rulesFor } from "../desk/rules.ts";
import type { DeskAccount } from "../desk/types.ts";
import { evaluate } from "./engine.ts";
import type { ExecResult } from "./executor.ts";
import { agentResponse, deskLines, planOf, setupsOf } from "./outcome.ts";
import type { AccountOutcome } from "./run.ts";
import { defaultProfile, type AccountSnapshot, type Intent } from "./index.ts";

const NOW = Date.UTC(2026, 11, 16, 12, 0);
const mk = (id: string, o: Partial<DeskAccount> = {}): DeskAccount => ({ id, label: `Label ${id}`, platform: "propr", broker: "propr", plan: "classic", size: 10_000, stage: "eval", rules: rulesFor("propr", "classic", "eval"), policy: PROPR_POLICY, status: "active", enabled: true, proprAccountId: `urn:prp-account:${id}`, ...o });
const ACCTS = [mk("propr-aaaa0001"), mk("propr-bbbb0002"), mk("breakout-10k-pro", { platform: "breakout", broker: "manual", plan: "pro", proprAccountId: undefined })];
const snap = (id: string, o: Partial<AccountSnapshot> = {}): AccountSnapshot => ({ id, source: "propr", firm: "propr", plan: "classic", active: true, mode: "auto", balance: 10_000, equity: 10_000, startBalance: 10_000, dayStartBalance: 10_000, weekStartBalance: 10_000, positions: [], working: [], pendingEntries: 0, pendingRiskUsd: 0, entriesToday: 0, realisedPnlToday: 0, losses: [], ...o });
const intent = (o: Partial<Intent> = {}): Intent => ({ coin: "BTC", side: "long", entry: 100_000, stop: 98_500, targets: [105_000, 108_000], reason: "routine take: range low", setup: "routine_range", trigger: "tag of 100k", invalidation: "daily close under 98k", market: { mid: 100_200, atr1h: 600, szDecimals: 5 }, ...o });
const prof = (id: string) => ({ ...defaultProfile("propr", "classic", id), switches: { tradingEnabled: true, killed: false } });
const decide = (i: Intent, s: AccountSnapshot) => evaluate(i, s, prof(s.id), NOW);

const exec = (accountId: string, o: Partial<ExecResult> = {}): ExecResult => ({ status: "placed", accountId, coin: "BTC", side: "long", mode: "auto", approved: false, reasons: [], at: new Date(NOW).toISOString(), riskUsd: 50, staleSnapshotAgeMs: null, orderIds: ["o1", "o2", "o3", "o4"], rows: [{ type: "limit 1", orderId: "o1", status: "open" }, { type: "stop_market 1", orderId: "o2", status: "open" }, { type: "take_profit_market 1", orderId: "o3", status: "open" }, { type: "take_profit_market 1", orderId: "o4", status: "open" }], ...o });
const figures = (s: AccountSnapshot) => ({ source: s.source, equity: s.equity, balance: s.balance });

/** A: accepted and placed. B: refused (a hedge). C: not evaluated (unknown). D: unreadable. */
const outcomes = (i = intent()): AccountOutcome[] => {
  const a = snap("propr-aaaa0001");
  const b = snap("propr-bbbb0002", { positions: [{ coin: "BTC", side: "short", qty: 0.01, entry: 100_000, mark: 100_000, stop: 101_000 }] });
  const da = decide(i, a);
  const db = decide(i, b);
  return [
    { accountId: a.id, label: "Label A", mode: "auto", figures: figures(a), decision: da, result: exec(a.id) },
    { accountId: b.id, label: "Label B", mode: "auto", figures: figures(b), decision: db, rejected: db.accepted ? [] : db.reasons },
    { accountId: "ghost", skipped: "unknown account id: ghost is not on the desk: nothing sent" },
    { accountId: "propr-down", unreadable: "fresh read failed (Propr is down) and no last good snapshot is stored: nothing sent" },
  ];
};

describe("deskLines", () => {
  test("says what the stop is worth in normal days when a 1d range was read, and nothing when it was not", () => {
    expect(deskLines(outcomes())).not.toContain("normal 1d range");
    const d = decide(intent({ market: { mid: 100_200, atr1h: 600, atr1d: 3_000 } }), snap("propr-aaaa0001"));
    expect(deskLines([{ accountId: "x", decision: d, preview: true }])).toContain("= 0.50x a normal 1d range (3.00%)");
  });
  test("one line per account in proposeOpen's format, and no REFUSED while one account accepted", () => {
    const text = deskLines(outcomes());
    const lines = text.split("\n");
    expect(lines).toHaveLength(4);
    expect(text.startsWith("REFUSED")).toBe(false);
    expect(lines[0]).toMatch(/^propr-aaaa0001: placed 4 orders \(o1, o2, o3, o4\) \| qty [\d.]+ BTC risk \$[\d.]+ \([\d.]+%\) R:R [\d.]+ lev \d+x/);
    expect(lines[1]).toMatch(/^propr-bbbb0002: not sent: .*hedge_ban: hedge ban: .* holds short BTC/);
    expect(lines[2]).toBe("ghost: skipped, unknown account id: ghost is not on the desk: nothing sent");
    expect(lines[3]).toMatch(/^propr-down: not sent: fresh read failed/);
  });
  test("a manual ticket reads 'sent', warnings follow after a bar", () => {
    const m = snap("breakout-10k-pro", { source: "manual", firm: "breakout", plan: "pro" });
    const d = evaluate(intent(), m, { ...defaultProfile("breakout", "pro", m.id), switches: { tradingEnabled: true, killed: false } }, NOW);
    if (!d.accepted) throw new Error(d.reasons.join());
    const text = deskLines([{ accountId: m.id, decision: d, result: exec(m.id, { status: "ticketed", ticketId: "E1ABC", reasons: ["E1ABC: sent"], rows: undefined }) }]);
    expect(text).toMatch(/^breakout-10k-pro: sent E1ABC: sent \| qty /);
    if (d.warnings.length) expect(text).toContain(` | ${d.warnings.join("; ")}`);
  });
  test("when no account accepted it starts with REFUSED (the desk loop and propose_order read that prefix), and keeps every account's reason", () => {
    const o = outcomes().filter((x) => !x.result);
    const text = deskLines(o, { coin: "BTC" });
    expect(text.startsWith("REFUSED: BTC: no account accepted it")).toBe(true);
    expect(text).toContain("propr-bbbb0002: not sent: ");
    expect(text).toContain("hedge_ban");
    expect(text).toContain("propr-down: not sent:");
    expect(deskLines([{ accountId: "*", rejected: ["accounts: an empty list names no account"] }]).startsWith("REFUSED")).toBe(true);
    expect(deskLines([]).startsWith("REFUSED")).toBe(true);
  });
  test("an accepted decision in dry mode or a preview is not REFUSED", () => {
    const a = snap("propr-aaaa0001", { mode: "dry" });
    const d = decide(intent(), a);
    expect(deskLines([{ accountId: a.id, decision: d, result: exec(a.id, { status: "dry_run", mode: "dry", reasons: ["dry mode: nothing sent"] }) }])).toMatch(/^propr-aaaa0001: dry_run dry mode: nothing sent \|/);
    expect(deskLines([{ accountId: a.id, decision: d, preview: true }])).toContain("ready (preview, nothing sent)");
  });
  test("an execution that refused or failed is a line, not REFUSED: the engine had accepted it", () => {
    const a = snap("propr-aaaa0001");
    const text = deskLines([{ accountId: a.id, decision: decide(intent(), a), result: exec(a.id, { status: "failed", reasons: ["leg 1 entry rejected"] }) }]);
    expect(text).toMatch(/^propr-aaaa0001: failed leg 1 entry rejected \|/);
  });
});

describe("setupsOf", () => {
  const entries = setupsOf(intent(), outcomes(), { now: NOW, accounts: ACCTS });
  test("one entry per outcome with the intent's text fields and the right status", () => {
    expect(entries.map((e) => [e.accountId, e.status])).toEqual([["propr-aaaa0001", "ready"], ["propr-bbbb0002", "refused"], [null, "skipped"], [null, "refused"]]);
    for (const e of entries) expect(e).toMatchObject({ coin: "BTC", side: "long", source: "routine", trigger: "tag of 100k", reason: "routine take: range low", invalidation: "daily close under 98k", setup: "routine_range", stop: 98_500, targets: [105_000, 108_000], at: new Date(NOW).toISOString() });
  });
  test("an accepted account: sized, with its room and the checks that passed; no ticket id for a Propr account", () => {
    const a = entries[0]!;
    expect(a).toMatchObject({ accountLabel: "Label propr-aaaa0001", platform: "propr", orderType: "limit", entry: 100_000 });
    expect([typeof a.qty, typeof a.riskUsd, typeof a.rr, a.checks.length > 10]).toEqual(["number", "number", "number", true]);
    expect(a.room).toMatchObject({ binding: expect.stringMatching(/daily|floor/) });
    expect(a.riskOfDailyPct).toBeGreaterThan(0);
    expect(a.ticketId).toBeUndefined();
    expect(a.id).toMatch(/^propr-aaaa0001:E/);
  });
  test("a refused account: the refusal text, the checks that did pass, no sizing", () => {
    const b = entries[1]!;
    expect(b.refusal).toContain("hedge_ban");
    expect(b.checks.some((c) => c.startsWith("stop_present:"))).toBe(true);
    expect(b.checks.some((c) => c.startsWith("hedge_ban:"))).toBe(false);
    expect(b.qty).toBeUndefined();
    expect(entries[2]!.refusal).toContain("unknown account id");
    expect(entries[3]!.refusal).toContain("fresh read failed");
  });
  test("a manual ticket keeps its ticket id and expiry; dry and failed map to dry and failed; defaults fill the text", () => {
    const m = snap("breakout-10k-pro", { source: "manual", firm: "breakout", plan: "pro" });
    const i = intent({ trigger: undefined, invalidation: undefined, setup: undefined, reason: "rules-only idea" });
    const d = evaluate(i, m, { ...defaultProfile("breakout", "pro", m.id), switches: { tradingEnabled: true, killed: false } }, NOW);
    const [e] = setupsOf(i, [{ accountId: m.id, decision: d, result: exec(m.id, { status: "ticketed", ticketId: "E9ZZZ", reasons: [], rows: undefined }) }], { now: NOW, accounts: ACCTS });
    expect(e).toMatchObject({ ticketId: "E9ZZZ", status: "ready", source: "rules", trigger: "rules-only idea", invalidation: "a trade below the stop 98500", platform: "breakout" });
    expect(e!.expiresAt).toBe(new Date(NOW + 60 * 60_000).toISOString());
    const [short] = setupsOf(intent({ expiryMin: 15 }), [{ accountId: m.id, decision: evaluate(intent({ expiryMin: 15 }), m, { ...defaultProfile("breakout", "pro", m.id), switches: { tradingEnabled: true, killed: false } }, NOW), result: exec(m.id, { status: "ticketed", ticketId: "E9ZZZ", reasons: [], rows: undefined }) }], { now: NOW, accounts: ACCTS });
    expect(short!.expiresAt).toBe(new Date(NOW + 15 * 60_000).toISOString());
    const a = snap("propr-aaaa0001");
    const da = decide(intent(), a);
    expect(setupsOf(intent(), [{ accountId: a.id, decision: da, result: exec(a.id, { status: "dry_run" }) }], { now: NOW, accounts: ACCTS })[0]!.status).toBe("dry");
    const failed = setupsOf(intent(), [{ accountId: a.id, decision: da, result: exec(a.id, { status: "failed", reasons: ["leg 1 entry rejected"] }) }], { now: NOW, accounts: ACCTS })[0]!;
    expect([failed.status, failed.refusal]).toEqual(["failed", "leg 1 entry rejected"]);
    expect(setupsOf(intent(), [{ accountId: a.id, decision: da, preview: true }], { now: NOW, accounts: ACCTS })[0]!.status).toBe("dry");
  });
});

describe("agentResponse", () => {
  const res = agentResponse(intent(), outcomes());
  test("keeps LadderResult's top-level fields, as the first accepted account's view", () => {
    expect(res).toMatchObject({ status: "partial", mode: "live", account: { source: "propr", equity: 10_000, balance: 10_000 }, market: { symbol: "BTC", mid: 100_200, sz_decimals: 5 }, order_ids: ["o1", "o2", "o3", "o4"] });
    expect(res.plan).toMatchObject({ symbol: "BTC", side: "long", stop: 98_500, targets: [105_000, 108_000] });
    expect(res.plan!.rungs[0]).toMatchObject({ px: 100_000 });
    expect(res.plan!.rr).toHaveLength(2);
    expect(res.result).toEqual([{ rung: 1, role: "entry", order_id: "o1", status: "open" }, { rung: 1, role: "stop", order_id: "o2", status: "open" }, { rung: 1, role: "target 1", order_id: "o3", status: "open" }, { rung: 1, role: "target 2", order_id: "o4", status: "open" }]);
    expect(res.reasons.some((r) => r.startsWith("propr-bbbb0002: ") && r.includes("hedge_ban"))).toBe(true);
  });
  test("a per-account array: every account, with its decision, plan and why", () => {
    expect(res.accounts.map((a) => [a.accountId, a.status])).toEqual([["propr-aaaa0001", "placed"], ["propr-bbbb0002", "refused"], ["ghost", "refused"], ["propr-down", "refused"]]);
    expect(res.accounts[0]).toMatchObject({ label: "Label A", plan: { symbol: "BTC" }, decision: { accepted: true }, order_ids: ["o1", "o2", "o3", "o4"] });
    expect(res.accounts[1]).toMatchObject({ plan: null, decision: { accepted: false } });
    expect(res.accounts[2]!.reasons[0]).toContain("unknown account id");
  });
  test("the plan matches the decision", () => {
    const d = decide(intent(), snap("x"));
    if (!d.accepted) throw new Error();
    const p = planOf(d);
    expect([p.qty, p.avgEntry, p.riskUsd, p.riskBudgetUsd, p.roomAfter.drawdownUsd]).toEqual([d.qty, d.avgEntry, d.riskUsd, d.budgetUsd, d.roomAfter.floorUsd]);
    expect(p.rr[0]!.fromAvg).toBeCloseTo(Math.abs(105_000 - d.avgEntry) / Math.abs(d.avgEntry - 98_500), 1);
  });
  test("overall status: all placed, all refused, proposed, dry_run, failed; preview is dry_run", () => {
    const a = snap("propr-aaaa0001");
    const d = decide(intent(), a);
    const one = (r: Partial<ExecResult>): AccountOutcome[] => [{ accountId: a.id, decision: d, result: exec(a.id, r) }];
    expect(agentResponse(intent(), one({})).status).toBe("placed");
    expect(agentResponse(intent(), one({ status: "ticketed" })).status).toBe("placed");
    expect(agentResponse(intent(), one({ status: "proposed", proposalId: "p1", orderIds: undefined, rows: undefined }))).toMatchObject({ status: "proposed", proposalId: "p1" });
    expect(agentResponse(intent(), one({ status: "dry_run" }))).toMatchObject({ status: "dry_run", mode: "dry_run" });
    expect(agentResponse(intent(), one({ status: "failed", stopRefused: true, undo: { ok: true, cancelled: true, filledQty: 0, closedQty: 0, steps: ["cancelled o1"] } })).accounts[0]).toMatchObject({ status: "failed", undo: { ok: true } });
    expect(agentResponse(intent(), [{ accountId: "*", rejected: ["accounts: empty"] }])).toMatchObject({ status: "refused" });
    expect(agentResponse(intent(), [])).toMatchObject({ status: "refused", plan: null });
    const pv = agentResponse(intent(), [{ accountId: a.id, decision: d, preview: true, requests: [{ orderGroupId: "g", orders: [] }] }], { preview: true });
    expect(pv).toMatchObject({ status: "dry_run", mode: "dry_run", requests: [{ orderGroupId: "g", orders: [] }] });
  });
});
