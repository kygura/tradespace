// The live risk profile (src/engine/readers/live.ts): built from the server env, the desk's saved settings and the
// stored journal limits; refuses with a named reason when a source cannot be read; never turns on a count or time lock.
import { describe, expect, test } from "bun:test";
import type { AccountsRead } from "../../desk/accounts.ts";
import { PROPR_POLICY } from "../../desk/propr-accounts.ts";
import { rulesFor } from "../../desk/rules.ts";
import type { DeskAccount } from "../../desk/types.ts";
import { ProposalStore } from "../../exec/approvals.ts";
import { LIMITS_DEFAULT } from "../../journal/limits.ts";
import { MemoryKv } from "../../journal/store.ts";
import { approveEngineProposal } from "../approve.ts";
import { evaluate } from "../engine.ts";
import { setMode } from "../modes.ts";
import { runIntent } from "../run.ts";
import type { OrderPort } from "../executor.ts";
import type { Intent, AccountSnapshot } from "../types.ts";
import { liveDeps, readAccounts, type StateDeps } from "./accounts.ts";
import { liveProfiles } from "./live.ts";
import type { ProprSource } from "./propr.ts";

const NOW = Date.UTC(2026, 11, 16, 12, 0);
const PID = "urn:prp-account:live0001";
const ID = "propr-live0001";
const acct: DeskAccount = { id: ID, label: "Propr 10K Classic (live0001)", platform: "propr", broker: "propr", plan: "classic", size: 10_000, stage: "eval", rules: rulesFor("propr", "classic", "eval"), policy: PROPR_POLICY, status: "active", enabled: true, proprAccountId: PID };
const intent = (o: Partial<Intent> = {}): Intent => ({ coin: "BTC", side: "long", entry: 100_000, stop: 98_500, targets: [105_000], reason: "test", market: { mid: 100_200, atr1h: 600, szDecimals: 5 }, ...o });
const settings = (kv: MemoryKv, s: Record<string, unknown>) => kv.set("desk:settings", { settings: s, updatedAt: new Date(NOW).toISOString() });
const ENV = { TRADING_ENABLED: "true" };

describe("what the profile is built from", () => {
  test("the server env: the api and exec limits, and the session end", async () => {
    const kv = new MemoryKv();
    const { profileFor } = await liveProfiles({ ...ENV, MAX_RISK_PCT: "0.3", MAX_LEVERAGE: "2", RULE_BUFFER_PCT: "2", SESSION_END: "21:30", PROPR_LEVERAGE: "4" }, kv, NOW);
    const p = profileFor(acct);
    expect([p.api!.maxRiskPct, p.api!.maxLeverage, p.api!.ruleBufferPct, p.api!.sessionEnd, p.exec!.maxLeverage]).toEqual([0.3, 2, 2, "21:30", 4]);
    expect(p.switches).toEqual({ tradingEnabled: true, killed: false });
    expect(p.blocked).toBeUndefined();
  });
  test("the day and week stops are off for a Hyperliquid account only", async () => {
    const { profileFor } = await liveProfiles(ENV, new MemoryKv(), NOW);
    const off = (platform: DeskAccount["platform"]) => profileFor({ ...acct, platform }).lossStops;
    expect([off("propr"), off("breakout"), off("hyperliquid")]).toEqual([undefined, undefined, false]);
  });
  test("the desk's saved settings sit on top of the env", async () => {
    const kv = new MemoryKv();
    await settings(kv, { riskPct: 0.2, leverage: 2 });
    const p = (await liveProfiles({ ...ENV, PROPR_RISK_PCT: "0.9" }, kv, NOW)).profileFor(acct);
    expect([p.exec!.riskPct, p.exec!.maxLeverage]).toEqual([0.2, 2]);
  });
  test("the stored journal limits, or the defaults when none are stored", async () => {
    const kv = new MemoryKv();
    expect((await liveProfiles(ENV, kv, NOW)).profileFor(acct).journal).toEqual(LIMITS_DEFAULT);
    await kv.set("journal", { gate: { limits: { ...LIMITS_DEFAULT, riskPropr: 0.25, openRisk: 0.5 }, pending: null, updatedAt: null } });
    const p = (await liveProfiles(ENV, kv, NOW)).profileFor(acct);
    expect([p.journal!.riskPropr, p.journal!.openRisk]).toEqual([0.25, 0.5]);
  });
  test("the account's own rules stand unless the env names a tighter loss figure", async () => {
    const kv = new MemoryKv();
    const plain = (await liveProfiles(ENV, kv, NOW)).profileFor(acct);
    expect([plain.exec!.dailyLossPct, plain.exec!.maxDrawdownPct]).toEqual([acct.rules.dailyLossPct, acct.rules.maxDdPct]);
    const tight = (await liveProfiles({ ...ENV, PROPR_DAILY_LOSS_PCT: "2", PROPR_MAX_DRAWDOWN_PCT: "9" }, kv, NOW)).profileFor(acct);
    expect([tight.exec!.dailyLossPct, tight.api!.dailyLossPct, tight.exec!.maxDrawdownPct]).toEqual([2, 2, acct.rules.maxDdPct]);
  });
});

describe("count and time locks stay off", () => {
  test("whatever the env or the desk settings say about entries a day or open positions", async () => {
    const kv = new MemoryKv();
    await settings(kv, { maxEntriesPerDay: 1 });
    const p = (await liveProfiles({ ...ENV, PROPR_MAX_ENTRIES_PER_DAY: "1", PROPR_MAX_OPEN_POSITIONS: "1" }, kv, NOW)).profileFor(acct);
    expect(p.locks).toBeUndefined();
    const snap: AccountSnapshot = { id: ID, source: "propr", firm: "propr", plan: "classic", active: true, mode: "auto", balance: 10_000, equity: 10_000, startBalance: 10_000, dayStartBalance: 10_000, weekStartBalance: 10_000, positions: [{ coin: "ETH", side: "long", qty: 1, entry: 3000, mark: 3000, stop: 2900 }, { coin: "SOL", side: "long", qty: 1, entry: 150, mark: 150, stop: 140 }], working: [], pendingEntries: 3, pendingRiskUsd: 0, entriesToday: 9, realisedPnlToday: 0, losses: [{ coin: "BTC", at: NOW - 60_000 }] };
    const d = evaluate(intent(), snap, p, NOW);
    for (const name of ["max_open_positions", "max_entries_per_day", "journal_day_losses", "journal_cooldown", "coin_cooldown", "one_alt"]) expect(d.checks.find((c) => c.name === name)).toMatchObject({ ok: true, detail: "off" });
  });
});

describe("refusals", () => {
  test("a paused desk refuses: every entry fails trading_state, and a send does not happen", async () => {
    const kv = new MemoryKv();
    await settings(kv, { paused: true });
    await setMode(kv, NOW, ID, "auto");
    const p = (await liveProfiles(ENV, kv, NOW)).profileFor(acct);
    expect(p.switches.killed).toBe(true);
    const sent: unknown[] = [];
    const client = { createOrders: async (_a: string, b: unknown) => (sent.push(b), []), orders: async () => [], marginConfig: async () => ({}), setLeverage: async () => ({}), cancelOrder: async () => true } as unknown as OrderPort;
    const src: ProprSource = { activeAttempts: async () => [{ accountId: PID, status: "active", initialBalance: 10_000 }], account: async () => ({ balance: 10_000, totalUnrealizedPnl: 0 }), positions: async () => [] as never, orders: async () => [], trades: async () => [] as never };
    const state: StateDeps = { ...liveDeps(ENV, kv), accounts: async (): Promise<AccountsRead> => ({ accounts: [acct], manual: [], notes: [], error: null, at: "" }), propr: src };
    const out = await runIntent(intent(), { state, env: ENV, kv, client, now: () => NOW });
    expect(out[0]!.rejected!.join()).toContain("trading_state: kill switch on");
    expect(sent).toEqual([]);
  });
  test("unreadable stored limits refuse the entry with the reason named, as the old gateway does", async () => {
    const kv = new MemoryKv();
    const bad = Object.create(kv) as MemoryKv;
    bad.get = async (k: string) => {
      if (k === "journal") throw new Error("store down");
      return kv.get(k);
    };
    const { profileFor, blocked } = await liveProfiles(ENV, bad, NOW);
    expect(blocked).toContain("journal limits not readable (store down)");
    const p = profileFor(acct);
    expect(p.journal).toBeUndefined();
    const snap: AccountSnapshot = { id: ID, source: "propr", firm: "propr", plan: "classic", active: true, mode: "auto", balance: 10_000, equity: 10_000, startBalance: 10_000, dayStartBalance: 10_000, weekStartBalance: 10_000, positions: [], working: [], pendingEntries: 0, pendingRiskUsd: 0, entriesToday: 0, realisedPnlToday: 0, losses: [] };
    const d = evaluate(intent(), snap, p, NOW);
    expect(d.accepted).toBe(false);
    if (!d.accepted) expect(d.reasons.find((r) => r.startsWith("profile_ready"))).toContain("journal limits not readable (store down): no new entry");
  });
  test("unreadable desk settings refuse too: whether the desk is paused is unknown", async () => {
    const kv = new MemoryKv();
    const bad = Object.create(kv) as MemoryKv;
    bad.get = async (k: string) => {
      if (k === "desk:settings") throw new Error("store down");
      return kv.get(k);
    };
    expect((await liveProfiles(ENV, bad, NOW)).blocked).toContain("without knowing whether the desk is paused");
    expect((await liveProfiles(ENV, null, NOW)).blocked).toContain("no store");
  });
  test("the session end gate comes from env: past it, entries are refused", async () => {
    const kv = new MemoryKv();
    const p = (await liveProfiles({ ...ENV, SESSION_END: "00:00", SESSION_TZ: "UTC" }, kv, NOW)).profileFor(acct);
    const snap: AccountSnapshot = { id: ID, source: "propr", firm: "propr", plan: "classic", active: true, mode: "auto", balance: 10_000, equity: 10_000, startBalance: 10_000, dayStartBalance: 10_000, weekStartBalance: 10_000, positions: [], working: [], pendingEntries: 0, pendingRiskUsd: 0, entriesToday: 0, realisedPnlToday: 0, losses: [] };
    const d = evaluate(intent(), snap, p, NOW);
    expect(d.accepted).toBe(false);
    if (!d.accepted) expect(d.failed.map((c) => c.name)).toContain("session_window");
  });
});

describe("readAccounts and approval use it", () => {
  const src: ProprSource = { activeAttempts: async () => [{ accountId: PID, status: "active", initialBalance: 10_000 }], account: async () => ({ balance: 10_000, totalUnrealizedPnl: 0 }), positions: async () => [] as never, orders: async () => [], trades: async () => [] as never };
  const deps = (kv: MemoryKv, env: Record<string, string>): StateDeps => ({ ...liveDeps(env, kv), accounts: async (): Promise<AccountsRead> => ({ accounts: [acct], manual: [], notes: [], error: null, at: "" }), propr: src });

  test("readAccounts hands out the profile built live, and one for any account (a stale snapshot's)", async () => {
    const kv = new MemoryKv();
    await settings(kv, { riskPct: 0.2 });
    const st = await readAccounts(deps(kv, ENV), NOW);
    expect(st.profiles[ID]!.exec!.riskPct).toBe(0.2);
    expect(st.profileFor(acct).exec!.riskPct).toBe(0.2);
  });
  test("a send on the live profile uses the desk's risk, and approving it is held to the desk's pause", async () => {
    const kv = new MemoryKv();
    await setMode(kv, NOW, ID, "approve");
    const client = { createOrders: async (_a: string, b: { orders: Array<Record<string, unknown>> }) => b.orders.map((x, i) => ({ orderId: `o${i}`, intentId: x.intentId, status: "open" })), orders: async () => [], marginConfig: async () => ({ configId: "c", leverage: "7", marginMode: "cross" }), setLeverage: async () => ({}), cancelOrder: async () => true } as unknown as OrderPort;
    const run = await runIntent(intent(), { state: deps(kv, ENV), env: ENV, kv, client, now: () => NOW });
    expect(run[0]!.result?.status).toBe("proposed");
    const [prop] = await new ProposalStore(kv).list(NOW);
    // The owner pauses the desk before approving: the approval is refused with the failing check named.
    await settings(kv, { paused: true });
    const paused = await approveEngineProposal(prop as never, { state: deps(kv, ENV), env: ENV, kv, client, now: () => NOW, mid: async () => 100_200 });
    expect(paused.status).toBe("refused");
    expect(paused.reasons[0]).toMatch(/^checks now failing: .*trading_state/);
    // Unpaused, it goes through on the same profile.
    await settings(kv, {});
    const ok = await approveEngineProposal(prop as never, { state: deps(kv, ENV), env: ENV, kv, client, now: () => NOW, mid: async () => 100_200 });
    expect(ok.status).toBe("placed");
  });
});
