import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProprClient } from "../src/exec/propr.ts";
import { loadState, setBalance } from "../src/desk/ledger.ts";
import { syncPropr } from "../src/desk/main.ts";
import { discoverPropr, mergePropr, planOf, PROPR_POLICY } from "../src/desk/propr-accounts.ts";
import { loadAccounts, parseDeskConfig, parseLastRead } from "../src/desk/rules.ts";
import type { DeskAccount } from "../src/desk/types.ts";
import { evaluate } from "../src/engine/engine.ts";
import { floorsOf, profileOf } from "../src/engine/readers/profile.ts";
import type { AccountSnapshot, Intent } from "../src/engine/types.ts";
import { LIMITS_DEFAULT } from "../src/journal/limits.ts";

const KEY = "pk_test_abcdefghijklmnop";
const NOW = Date.parse("2026-12-07T15:00:00Z");
const ID = "urn:prp-account:01JABCDEF10KPRO";

/** A fake Propr API that records every method and path it is asked for. */
function api(attempts: unknown[], accounts: Record<string, unknown>) {
  const calls: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    calls.push(`${init?.method ?? "GET"} ${decodeURIComponent(u.pathname)}`);
    if (u.pathname.endsWith("/challenge-attempts")) return new Response(JSON.stringify({ data: attempts }), { status: 200 });
    const id = decodeURIComponent(u.pathname.split("/accounts/")[1] ?? "");
    return id in accounts ? new Response(JSON.stringify(accounts[id]), { status: 200 }) : new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { client: new ProprClient(KEY, undefined, f), calls };
}

describe("Propr accounts from the API", () => {
  test("an active 10K Pro challenge becomes a desk account with the Pro rules and its live balance, by GETs only", async () => {
    const { client, calls } = api(
      [
        { accountId: ID, status: "active", initialBalance: "10000", challenge: { name: "Explorer 1-Step Pro 10K" } },
        { accountId: "urn:prp-account:OLD", status: "failed", initialBalance: "5000" },
      ],
      { [ID]: { balance: "10000", marginBalance: "10000", totalUnrealizedPnl: "0" } },
    );
    const r = await discoverPropr(client, { env: {}, now: NOW });
    expect(r.notes).toEqual([]);
    expect(r.accounts).toHaveLength(1);
    const a = r.accounts[0]!;
    expect([a.id, a.platform, a.broker, a.plan, a.size, a.stage, a.enabled, a.proprAccountId]).toEqual(["propr-ef10kpro", "propr", "propr", "pro", 10_000, "eval", true, ID]);
    expect(a.label).toBe("Propr 10K Pro (ef10kpro)");
    expect([a.rules.targetPct, a.rules.maxDdPct, a.rules.dailyLossPct, a.rules.resetOffsetMin, a.rules.ddType]).toEqual([12, 5, 3, 0, "static"]);
    expect(a.policy).toEqual(PROPR_POLICY);
    expect(a.lastRead).toEqual({ balance: 10_000, equity: 10_000, dayStartBalance: 10_000, readAt: new Date(NOW).toISOString() });
    expect(calls.every((c) => c.startsWith("GET "))).toBe(true);
  });

  test("the margin an isolated position locks is counted: the balance is the closed one, not Propr's bare figure", async () => {
    const { client } = api([{ accountId: ID, status: "active", initialBalance: "10000", challenge: { name: "1-Step Pro" } }], { [ID]: { balance: "5683.66", isolatedPositionMargin: "4000", totalUnrealizedPnl: "30.84", marginBalance: "9714.5" } });
    const r = (await discoverPropr(client, { env: {}, now: NOW })).accounts[0]!.lastRead!;
    expect(r.equity).toBeCloseTo(9714.5, 6);
    expect(r.balance).toBeCloseTo(9683.66, 6);
    expect(r.dayStartBalance).toBeCloseTo(9683.66, 6);
  });

  test("with the plan unnamed it takes PROPR_PLAN, else the strictest floor, and says so", async () => {
    const { client } = api([{ accountId: ID, status: "active", initialBalance: "10000" }], { [ID]: { balance: "9900" } });
    const strict = await discoverPropr(client, { env: {}, now: NOW });
    expect([strict.accounts[0]!.plan, strict.accounts[0]!.rules.maxDdPct]).toEqual(["turbo", 3]);
    expect(strict.notes[0]).toContain("strictest floor");
    const named = await discoverPropr(client, { env: { PROPR_PLAN: "pro" }, now: NOW });
    expect(named.accounts[0]!.plan).toBe("pro");
    expect(named.notes[0]).toContain("PROPR_PLAN");
  });

  test("an account's own limits (propr.accounts) reach that account alone: the engine takes it where the shared ones refuse", async () => {
    const OTHER = "urn:prp-account:zzzzother001";
    const at = (accountId: string) => ({ accountId, status: "active", initialBalance: "5000", challenge: { name: "Turbo 5K" } });
    const bal = { balance: "4914.84", marginBalance: "4914.84", totalUnrealizedPnl: "0" };
    const { client } = api([at(ID), at(OTHER)], { [ID]: bal, [OTHER]: bal });
    const cfg = parseDeskConfig(JSON.stringify({ accounts: [], propr: { fromApi: true, accounts: { "propr-ef10kpro": { _note: "x", floorBufferPct: 0, probation: false } } } }));
    const [mine, other] = (await discoverPropr(client, { env: {}, policy: cfg.propr.policy, own: cfg.propr.own, now: NOW })).accounts as [DeskAccount, DeskAccount];
    expect([mine.own, other.own]).toEqual([{ floorBufferPct: 0, probation: false }, undefined]);
    expect(mine.policy).toEqual(other.policy);
    const decide = (a: DeskAccount, side: "long" | "short", equity = 4914.84) => {
      const s = side === "long" ? 1 : -1;
      const snap = {
        id: a.id, label: a.label, source: "propr", firm: "propr", plan: "turbo", active: true, mode: "auto", balance: equity, equity, startBalance: 5000, dayStartBalance: equity, weekStartBalance: equity,
        ...floorsOf(a, equity), positions: [], working: [], resting: [], pendingEntries: 0, lockedMarginUsd: 0, pendingRiskUsd: 0, entriesToday: 0, realisedPnlToday: 0, losses: [], probationUntil: NOW + 3_600_000,
      } as unknown as AccountSnapshot;
      const intent = { coin: "BTC", side, entry: 100_000, stop: 100_000 - s * 3000, targets: [], exit: "owner", reason: "t", timeframe: "1d", market: { mid: 100_000 + s * 300, atr1h: 500, atrTf: 2500 } } as unknown as Intent;
      return evaluate(intent, snap, { ...profileOf(a, { tradingEnabled: true, killed: false }), journal: LIMITS_DEFAULT }, NOW);
    };
    for (const side of ["long", "short"] as const) {
      const ok = decide(mine, side);
      expect(ok.accepted).toBe(true);
      if (ok.accepted) expect(ok.riskUsd).toBeLessThanOrEqual(4914.84 * 0.005 + 0.01);
      const no = decide(other, side);
      expect(no.accepted).toBe(false);
      if (!no.accepted) expect(no.failed.map((c) => c.name)).toContain("probation");
      // The firm's own floor still holds for the account with its own limits: no room, no trade.
      expect(decide(mine, side, 4851).accepted && (decide(mine, side, 4851) as { riskUsd: number }).riskUsd > 1).toBe(false);
    }
  });

  test("propr.accounts refuses a name it does not know, a bad id and a bad value", () => {
    const cfg = (accounts: unknown) => () => parseDeskConfig(JSON.stringify({ accounts: [], propr: { fromApi: true, accounts } }));
    expect(cfg({ "propr-ef10kpro": { floorBuffer: 0 } })).toThrow(/not a limit an account can set/);
    expect(cfg({ "propr-ef10kpro": { riskPctPerTrade: 5 } })).toThrow(/not a limit an account can set/);
    expect(cfg({ "urn:prp-account:x": {} })).toThrow(/not a desk account id/);
    expect(cfg({ "propr-ef10kpro": { floorBufferPct: -1 } })).toThrow(/0 to 10/);
    expect(cfg({ "propr-ef10kpro": { probation: "no" } })).toThrow(/true or false/);
  });

  test("a passed account is funded; an unreadable balance leaves the account in without a read", async () => {
    const { client } = api([{ accountId: ID, status: "passed", initialBalance: "25000", challenge: { type: "classic" } }], {});
    const r = await discoverPropr(client, { env: {}, now: NOW });
    expect([r.accounts[0]!.stage, r.accounts[0]!.rules.targetPct, r.accounts[0]!.lastRead]).toEqual(["funded", null, undefined]);
    expect(r.notes[0]).toContain("balance unreadable");
    expect(r.notes.join(" ")).not.toContain(KEY);
  });

  test("a 2-Step account is sized against its trailing floor, from the highest equity Propr reports", async () => {
    const phases = [
      { phaseId: "p-1", profitTargetPercent: "5", maxDailyLossPercent: "5", maxDrawdownPercent: "8", drawdownType: "trailing" },
      { phaseId: "p-2", profitTargetPercent: "10", maxDailyLossPercent: "5", maxDrawdownPercent: "8", drawdownType: "trailing" },
    ];
    const at = { accountId: ID, status: "active", initialBalance: "10000", currentPhaseId: "ap-1", phases: [{ attemptPhaseId: "ap-1", phaseId: "p-1" }], challenge: { name: "Classic 2-Step 10K", phases } };
    const { client } = api([at], { [ID]: { balance: "10200", marginBalance: "10200", totalUnrealizedPnl: "0", highWaterMark: "10500" } });
    const r = await discoverPropr(client, { env: {}, now: NOW });
    expect([r.accounts.length, r.exitOnly.length]).toEqual([1, 0]);
    const a = r.accounts[0]!;
    expect(a.enabled).toBe(true);
    expect(a.rules).toMatchObject({ dailyLossPct: 5, maxDdPct: 8, ddType: "trailing", targetPct: 5 });
    expect(a.lastRead!.highWater).toBe(10_500);
    expect(r.notes).toEqual([]);
  });

  test("plan words: one plan named counts, two or none do not", () => {
    expect(planOf({ challenge: { name: "1-Step Turbo" } })).toBe("turbo");
    expect(planOf({ challenge: { name: "Pro or Classic" } })).toBe(null);
    expect(planOf({ challenge: { name: "Professional" } })).toBe(null);
  });

  test("merge adds new accounts, refreshes known ones and disables those the API stopped listing", () => {
    const base = loadAccounts("test/fixtures/desk-accounts.json");
    const list: DeskAccount[] = [...base];
    const mk = (id: string, balance: number): DeskAccount => ({ ...base[0]!, id, platform: "propr", broker: "propr", proprAccountId: `urn:${id}`, lastRead: { balance, equity: balance, dayStartBalance: balance, readAt: new Date(NOW).toISOString() } });
    expect(mergePropr(list, [mk("propr-a", 10_000), mk("propr-b", 5000)])).toEqual({ added: ["propr-a", "propr-b"], dropped: [] });
    expect(mergePropr(list, [mk("propr-a", 10_100)])).toEqual({ added: [], dropped: ["propr-b"] });
    expect(list.find((a) => a.id === "propr-a")!.lastRead!.balance).toBe(10_100);
    expect(list.find((a) => a.id === "propr-b")!.enabled).toBe(false);
    expect(list.filter((a) => a.platform === "breakout").every((a) => a.enabled)).toBe(true);
  });

  test("syncPropr: without a key it changes nothing and journals nothing (expected in dry mode); with the block off it does nothing", async () => {
    const lines: string[] = [];
    const d = { env: {}, accounts: loadAccounts("test/fixtures/desk-accounts.json"), propr: { fromApi: true, policy: {} }, ctx: { journal: (l: string) => void lines.push(l), now: () => NOW } } as unknown as Parameters<typeof syncPropr>[0];
    expect(await syncPropr(d, null)).toEqual([]);
    expect(await syncPropr(d, null)).toEqual([]);
    expect(lines).toEqual([]);
    const { client } = api([{ accountId: ID, status: "active", initialBalance: "10000", challenge: { name: "Pro" } }], { [ID]: { balance: "10000" } });
    expect(await syncPropr(d, client)).toEqual(["propr-ef10kpro"]);
    expect(lines).toEqual(["Propr accounts added from the API: propr-ef10kpro"]);
    // the hourly re-read: the same answer journals nothing more
    expect(await syncPropr(d, client)).toEqual(["propr-ef10kpro"]);
    expect(lines).toHaveLength(1);
    expect(d.accounts.map((a) => a.id)).toContain("propr-ef10kpro");
    const off = { ...d, accounts: loadAccounts("test/fixtures/desk-accounts.json"), propr: { fromApi: false, policy: {} } };
    expect(await syncPropr(off, client)).toEqual([]);
    // Off: nothing from the API (the repo hand-lists no Propr account any more).
    expect(off.accounts.filter((a) => a.platform === "propr").map((a) => a.id)).toEqual([]);
  });
});

describe("ledger seeded from the firm's last read", () => {
  const ctx = (now: number, accounts = loadAccounts("test/fixtures/desk-accounts.json")) => ({ dir: mkdtempSync(join(tmpdir(), "desk-")), now: () => now, accounts, mirror: null });

  test("a new Breakout ledger starts at the dashboard figures, with the day start the daily limit is measured from", () => {
    const c = ctx(Date.parse("2026-12-09T12:00:00Z"));
    const s = loadState("breakout-10k-pro", c);
    expect([s.balance, s.equity, s.dayStartBalance]).toEqual([9773.96, 9773.96, 9773.96]);
    expect(loadState("breakout-25k-pro", c).balance).toBe(24496.65);
  });

  test("an older ledger is replaced by a newer read while flat; a later write wins over the read", () => {
    const start = Date.parse("2026-12-07T01:00:00Z");
    const accounts = loadAccounts("test/fixtures/desk-accounts.json");
    const c = { ...ctx(start, []), accounts: accounts.map(({ lastRead: _, ...a }) => a) };
    setBalance("breakout-10k-pro", 10_000, undefined, c); // what an old desk wrote at 01:00
    const later = { ...c, accounts, now: () => Date.parse("2026-12-09T12:00:00Z") };
    expect(loadState("breakout-10k-pro", later).balance).toBe(9773.96);
    const after = { ...later, now: () => Date.parse("2026-12-09T13:00:00Z") };
    setBalance("breakout-10k-pro", 9800, undefined, after, 9773.96);
    expect([loadState("breakout-10k-pro", after).balance, loadState("breakout-10k-pro", after).dayStartBalance]).toEqual([9800, 9773.96]);
  });

  test("the firm's book is kept with the balance, and an hourly re-read never lowers the day start it came with", () => {
    const now = Date.parse("2026-12-09T12:00:00Z");
    const c = ctx(now);
    const firm = { openRiskUsd: 60, pendingRiskUsd: 0, marginUsd: 4000, positions: [{ coin: "ETH", side: "short" as const }] };
    setBalance("breakout-10k-pro", 9683.66, 9714.5, c, 9750, firm);
    const accounts = c.accounts.map((a) => (a.id === "breakout-10k-pro" ? { ...a, lastRead: { balance: 9683.66, equity: 9720, dayStartBalance: 9683.66, readAt: new Date(now + 60_000).toISOString() } } : a));
    const s = loadState("breakout-10k-pro", { ...c, accounts, now: () => now + 120_000 });
    expect([s.equity, s.dayStartBalance, s.firm]).toEqual([9720, 9750, { ...firm, readAt: new Date(now).toISOString() }]);
  });

  test("lastRead parsing: equity and day start default to the balance; a bad date fails loudly", () => {
    expect(parseLastRead({ balance: 9773.96, readAt: "2026-12-07T13:31Z" })).toEqual({ balance: 9773.96, equity: 9773.96, dayStartBalance: 9773.96, readAt: "2026-12-07T13:31:00.000Z" });
    expect(() => parseLastRead({ balance: 1, readAt: "soon" })).toThrow(/readAt/);
  });
});
