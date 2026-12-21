// capMode, accounts the fan-out lists but cannot trade, hand-listed tickets sent outside the desk, and the approval queue's
// replace-and-expire rules.
import { describe, expect, test } from "bun:test";
import type { AccountsRead, ManualEntry } from "../desk/accounts.ts";
import { PROPR_POLICY } from "../desk/propr-accounts.ts";
import { rulesFor } from "../desk/rules.ts";
import type { DeskAccount } from "../desk/types.ts";
import { addProposal, SENDING_STALE_MS, withExpiry, type Proposal, type ProposalInput } from "../exec/approvals.ts";
import { MemoryKv } from "../journal/store.ts";
import { queueManualSend } from "./approve.ts";
import { capMode } from "./executor.ts";
import { setMode } from "./modes.ts";
import { outsideKey } from "./outside.ts";
import type { StateDeps } from "./readers/accounts.ts";
import { agentResponse, deskLines } from "./outcome.ts";
import { runIntent } from "./run.ts";
import type { AccountMode, Intent } from "./types.ts";
import { A, BTC, LIVE, NOW, PA, setup } from "./venue.fixture.ts";

describe("capMode", () => {
  const modes: AccountMode[] = ["dry", "approve", "auto"];
  test("never raises a mode: the result is the mode or lower, whatever the cap", () => {
    const rank = { dry: 0, approve: 1, auto: 2 };
    for (const m of modes) for (const c of [...modes, undefined]) expect(rank[capMode(m, c)]).toBeLessThanOrEqual(rank[m]);
    expect(capMode("dry", "auto")).toBe("dry");
    expect(capMode("dry", "approve")).toBe("dry");
    expect(capMode("approve", "auto")).toBe("approve");
    expect(capMode("auto", "approve")).toBe("approve");
    expect(capMode("auto", "dry")).toBe("dry");
    expect(capMode("auto", undefined)).toBe("auto");
    expect(capMode("dry", "nonsense" as AccountMode)).toBe("dry");
    expect(capMode("auto", "nonsense" as AccountMode)).toBe("auto");
  });
});

const M = "breakout-10k-pro";
const manual = (o: Partial<DeskAccount> = {}): DeskAccount => ({ id: M, label: "Breakout 10K Pro", platform: "breakout", broker: "manual", plan: "pro", size: 10_000, stage: "eval", rules: rulesFor("breakout", "pro", "eval"), policy: PROPR_POLICY, status: "active", enabled: true, ...o });
const entryOf = (a: DeskAccount): ManualEntry => ({ id: a.id, label: a.label, platform: a.platform, size: a.size, status: a.status });

describe("accounts listed but not tradable", () => {
  test("an intent that names none reports each one with its reason, and they do not turn an accepted answer into a refusal", async () => {
    const t = await setup();
    const breached = manual({ status: "breached" });
    const state: StateDeps = { ...t.state, accounts: async (): Promise<AccountsRead> => ({ accounts: t.state.accounts ? (await t.state.accounts()).accounts : [], manual: [entryOf(breached)], notes: [], error: null, at: new Date(NOW).toISOString() }) };
    const intent: Intent = BTC();
    const out = await runIntent(intent, { ...t.deps, state });
    expect(out.map((o) => o.accountId)).toContain(M);
    const skipped = out.find((o) => o.accountId === M)!;
    expect(skipped.skipped).toContain("breached");
    expect(skipped.unnamed).toBe(true);
    expect(out.find((o) => o.accountId === A)!.result?.status).toBe("placed");
    // the answer is still a placement, and the desk text is not REFUSED
    const answer = agentResponse(intent, out);
    expect(answer.status).toBe("placed");
    expect(answer.accounts.map((a) => a.accountId)).toContain(M);
    expect(deskLines(out, { coin: "BTC" })).not.toContain("REFUSED");
    expect(deskLines(out, { coin: "BTC" })).toContain(`${M}: skipped`);
    // with nothing else tradable it is a refusal that says why
    const only = await runIntent(intent, { ...t.deps, state: { ...state, accounts: async () => ({ accounts: [], manual: [entryOf(breached)], notes: [], error: null, at: "" }) } });
    expect(deskLines(only, { coin: "BTC" })).toContain("REFUSED");
    expect(agentResponse(intent, only).status).toBe("refused");
    expect(agentResponse(intent, only).reasons.join()).toContain("breached");
  });
});

describe("a hand-listed account's ticket sent outside the desk is recorded where the reader sees it", () => {
  const rig = async () => {
    const kv = new MemoryKv();
    await setMode(kv, NOW, M, "auto");
    const state: StateDeps = { accounts: async (): Promise<AccountsRead> => ({ accounts: [], manual: [entryOf(manual())], notes: [], error: null, at: "" }), propr: null, kv, switches: { tradingEnabled: true, killed: false } };
    const accounts = async (): Promise<AccountsRead> => ({ accounts: [manual()], manual: [], notes: [], error: null, at: "" });
    return { kv, deps: { state: { ...state, accounts }, env: LIVE, kv, client: null, manual: queueManualSend(kv, () => NOW), now: () => NOW } };
  };
  const BTCm = (o: Partial<Intent> = {}): Intent => BTC(o);
  test("a second call sees the first one's ticket and does not send another full-size one", async () => {
    const { kv, deps } = await rig();
    const first = await runIntent(BTCm(), deps);
    expect(first[0]!.result?.status).toBe("ticketed");
    expect(((await kv.get(outsideKey(M))) as unknown[]).length).toBe(1);
    const second = await runIntent(BTCm(), deps);
    expect(second[0]!.result).toBeUndefined();
    expect(second[0]!.rejected?.join()).toContain("same_coin");
    // a different coin is sized on the room the first one left
    const eth = await runIntent({ ...BTCm(), coin: "ETH", entry: 3_000, stop: 2_900, targets: [3_300], market: { mid: 3_010, atr1h: 20, szDecimals: 4 } }, deps);
    const used = (first[0]!.decision as { riskUsd: number }).riskUsd;
    if (eth[0]!.result?.status === "ticketed") expect((eth[0]!.decision as { riskUsd: number }).riskUsd + used).toBeLessThanOrEqual(100.01);
    expect(((await kv.get(outsideKey(M))) as unknown[]).length).toBeLessThanOrEqual(2);
  });
  test("two at once on one account: the second is decided on what the first recorded", async () => {
    const { deps } = await rig();
    const [x, y] = await Promise.all([runIntent(BTCm(), deps), runIntent(BTCm(), deps)]);
    expect([x[0]!.result?.status ?? "refused", y[0]!.result?.status ?? "refused"].sort()).toEqual(["refused", "ticketed"]);
  });
  test("when the ticket cannot be recorded it is not sent", async () => {
    const { kv, deps } = await rig();
    const bad = { ...kv, getVersioned: kv.getVersioned.bind(kv), setIfVersion: async () => false } as unknown as MemoryKv;
    const send = queueManualSend(bad, () => NOW);
    const r = await send({ id: "T1", accountId: M, intent: { kind: "open", coin: "BTC", side: "long", orderType: "limit", entry: 1, stop: 1, targets: [], reason: "" }, createdAt: "", expiresAt: new Date(NOW + 3_600_000).toISOString(), status: "sent", checks: [], warnings: [], notionalUsd: 1, leverage: 1 } as never, manual());
    expect(r.status).toBe("refused");
    expect(deps.kv).toBeDefined();
  });
  test("a record that has expired no longer counts", async () => {
    const { kv, deps } = await rig();
    await runIntent(BTCm(), deps);
    const later = NOW + 3 * 3_600_000; // past the ticket's 60 minutes
    const again = await runIntent(BTCm(), { ...deps, now: () => later });
    expect(again[0]!.rejected?.join() ?? "").not.toContain("same_coin");
    void kv;
  });
});

describe("the approval queue", () => {
  const sized = { legs: [], stop: 98_500, targets: [105_000], qty: 1, avgEntry: 100_000, notionalUsd: 100_000, riskUsd: 50, riskPct: 0.5, rr: 3, leverage: 1, setLeverage: 1, warnings: [] };
  const input = (o: Partial<Intent> = {}): ProposalInput => ({ source: "engine", accountId: A, intent: { ...BTC(), setup: "agent_ladder", ...o }, sized, ttlMs: 4 * 3_600_000 });
  test("an identical idea is the same proposal; a different one replaces it and the old one says so", () => {
    const a = addProposal([], input(), NOW, "p1");
    const same = addProposal(a.list, input({ reason: "other words", market: { mid: 100_300 } }), NOW + 1_000, "p2");
    expect([same.existing, same.item.id]).toEqual([true, "p1"]);
    const diff = addProposal(a.list, input({ stop: 98_000 }), NOW + 1_000, "p3");
    expect([diff.existing, diff.item.id]).toEqual([false, "p3"]);
    expect(diff.list.find((p) => p.id === "p1")).toMatchObject({ status: "superseded" });
    expect(diff.list.filter((p) => p.status === "pending").map((p) => p.id)).toEqual(["p3"]);
    const bigger = addProposal(a.list, input({ riskCap: { usd: 20 } }), NOW + 1_000, "p4");
    expect(bigger.existing).toBe(false);
  });
  test("one that is already sending is never replaced", () => {
    const a = addProposal([], input(), NOW, "p1");
    const sending = a.list.map((p) => ({ ...p, status: "sending", decidedAt: new Date(NOW).toISOString() }) as Proposal);
    const next = addProposal(sending, input({ stop: 98_000 }), NOW + 1_000, "p2");
    expect(next.list.find((p) => p.id === "p1")!.status).toBe("sending");
    expect(next.list.find((p) => p.id === "p2")!.status).toBe("pending");
  });
  test("a proposal stuck in sending after a crash becomes unknown, never pending again", () => {
    const a = addProposal([], input(), NOW, "p1");
    const sending = a.list.map((p) => ({ ...p, status: "sending", decidedAt: new Date(NOW).toISOString() }) as Proposal);
    expect(withExpiry(sending, NOW + SENDING_STALE_MS - 1_000)[0]!.status).toBe("sending");
    const stuck = withExpiry(sending, NOW + SENDING_STALE_MS + 1_000)[0]!;
    expect(stuck.status).toBe("unknown");
    expect(stuck.reasons.join()).toContain("check the Propr account before resubmitting");
    // and it is not offered again as a trade to approve
    expect(addProposal(sending, input(), NOW + SENDING_STALE_MS + 1_000, "p9").existing).toBe(false);
  });
});
