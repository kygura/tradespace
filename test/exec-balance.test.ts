// Propr's `balance` leaves out the margin an isolated position holds. The closed balance (src/exec/balance.ts, the
// guard's own formula) puts it back; the executor's, the desk's and the journal's Propr reads all go through it.
import { describe, expect, test } from "bun:test";
import { discoverPropr } from "../src/desk/propr-accounts.ts";
import { closedBalance, proprFigures } from "../src/exec/balance.ts";
import { DEFAULT_EXEC } from "../src/exec/config.ts";
import { estimateDayStart, readAccount } from "../src/exec/execute.ts";
import { ProprClient } from "../src/exec/propr.ts";
import { readPropr } from "../src/journal/propr-sync.ts";

const NOW = Date.UTC(2026, 11, 21, 15, 0);
const ID = "urn:prp-account:ISO00001";
// Seen live: an isolated short holding $1,655 of margin. Bare balance 8,097.87, equity 9,736.68.
const ISO = { balance: "8097.87", isolatedPositionMargin: "1655.41", totalUnrealizedPnl: "-16.6", marginBalance: "9736.68" };

function api(acct: Record<string, unknown>, trades: unknown[] = []) {
  const f = (async (input: RequestInfo | URL) => {
    const p = decodeURIComponent(new URL(String(input)).pathname);
    if (p.endsWith("/challenge-attempts")) return new Response(JSON.stringify({ data: [{ accountId: ID, status: "active", initialBalance: "10000", challenge: { name: "Explorer 1-Step Pro" } }] }), { status: 200 });
    if (p.endsWith("/trades")) return new Response(JSON.stringify({ data: trades }), { status: 200 });
    if (p.endsWith("/positions") || p.endsWith("/orders")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    if (p.includes("/leverage-limits")) return new Response(JSON.stringify({ defaultMax: 10, overrides: {} }), { status: 200 });
    return p.endsWith(ID) ? new Response(JSON.stringify(acct), { status: 200 }) : new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { f, client: new ProprClient("pk_live_TEST_key", undefined, f) };
}

describe("closedBalance", () => {
  test("an isolated position open: the margin is put back, so the daily-loss line is built on money, not locked margin", () => {
    const f = proprFigures({ ...ISO })!;
    expect(f.cash).toBe(8097.87);
    expect(f.equity).toBeCloseTo(9736.68, 2);
    expect(f.balance).toBeCloseTo(9753.28, 2);
    expect(f.balance * 0.97).toBeCloseTo(9460.68, 2);
    expect(f.cash * 0.97).toBeCloseTo(7854.93, 2);
  });
  test("no position: the bare balance stands, whatever equity says", () => {
    expect(proprFigures({ balance: "10000", totalUnrealizedPnl: "0", marginBalance: "10000" })!.balance).toBe(10_000);
    // Unrealised P&L alone does not move it: equity - upnl is the balance.
    expect(proprFigures({ balance: "10000", totalUnrealizedPnl: "120", marginBalance: "10120" })!.balance).toBe(10_000);
  });
  test("a missing margin field is zero margin; a missing balance is unreadable", () => {
    const f = proprFigures({ balance: 9_900, totalUnrealizedPnl: -50 })!;
    expect([f.isoMargin, f.equity, f.balance]).toEqual([0, 9_850, 9_900]);
    expect(proprFigures({ isolatedPositionMargin: "10" })).toBeNull();
  });
  test("never above balance + margin, never below the bare balance", () => {
    // Equity claims more than balance + margin: capped at balance + margin.
    expect(closedBalance(8_000, 500, 9_500, 0)).toBe(8_500);
    // Equity below the bare balance (a loss bigger than the margin): the bare balance stands.
    expect(closedBalance(8_000, 500, 7_000, -200)).toBe(8_000);
  });
  test("agrees with the guard's own formula (src/guard/propr-guard.ts view), over a grid of accounts", async () => {
    const guard = await Bun.file(new URL("../src/guard/propr-guard.ts", import.meta.url)).text();
    expect(guard).toContain("Math.max(cash, Math.min(cash + isoMargin, equity - upnl))");
    const theirs = (cash: number, isoMargin: number, equity: number, upnl: number) => Math.max(cash, Math.min(cash + isoMargin, equity - upnl));
    for (const cash of [0, 5_000, 8_097.87, 10_000])
      for (const iso of [0, 380, 1_655.41])
        for (const upnl of [-300, -16.6, 0, 250])
          for (const equity of [cash + upnl + iso, cash + upnl, cash + upnl + iso + 50, 4_000]) expect(closedBalance(cash, iso, equity, upnl)).toBe(theirs(cash, iso, equity, upnl));
  });
});

describe("the three readers use it, and equity does not change", () => {
  test("the executor's readAccount: balance closed, equity as before, day start built on the closed balance", async () => {
    const { client } = api(ISO);
    const a = await readAccount(client, { PROPR_ACCOUNT_ID: ID }, NOW, DEFAULT_EXEC.firm.fallbackLeverage);
    expect(a.equity).toBeCloseTo(9736.68, 2);
    expect(a.balance).toBeCloseTo(9753.28, 2);
    expect(a.dayStartBalance).toBeCloseTo(9753.28, 2);
    expect(a.dayStartBalance * 0.97).toBeCloseTo(9460.68, 2);
  });
  test("the desk's Propr read: lastRead balance and its day-start fallback are closed; an API field for the day start is kept", async () => {
    const r = await discoverPropr(api(ISO).client, { env: {}, now: NOW });
    expect(r.accounts[0]!.lastRead!.balance).toBeCloseTo(9753.28, 2);
    expect(r.accounts[0]!.lastRead!.equity).toBeCloseTo(9736.68, 2);
    expect(r.accounts[0]!.lastRead!.dayStartBalance).toBeCloseTo(9753.28, 2);
    const field = await discoverPropr(api({ ...ISO, dayStartBalance: "9800" }).client, { env: {}, now: NOW });
    expect(field.accounts[0]!.lastRead!.dayStartBalance).toBe(9_800);
  });
  test("the journal's sync: live balance closed, equity as before", async () => {
    const { f } = api(ISO);
    const { live } = await readPropr({ PROPR_API_KEY: "pk_live_TEST_key", PROPR_ACCOUNT_ID: ID }, NOW, undefined, f);
    expect(live.balance).toBeCloseTo(9753.28, 2);
    expect(live.equity).toBeCloseTo(9736.68, 2);
    expect(live.dayStartBalance).toBeCloseTo(9753.28, 2);
  });
  test("with no position and no margin field every reader gives the bare balance", async () => {
    const acct = { balance: "10000", totalUnrealizedPnl: "0" };
    const a = await readAccount(api(acct).client, { PROPR_ACCOUNT_ID: ID }, NOW, DEFAULT_EXEC.firm.fallbackLeverage);
    expect([a.balance, a.equity, a.dayStartBalance]).toEqual([10_000, 10_000, 10_000]);
    expect((await discoverPropr(api(acct).client, { env: {}, now: NOW })).accounts[0]!.lastRead!.balance).toBe(10_000);
  });
});

describe("the day-start estimate is fed the closed balance", () => {
  test("a loss realised today raises the anchor above the closed balance, never below it", () => {
    const closed = proprFigures(ISO)!.balance;
    const today = new Date(NOW - 3_600_000).toISOString();
    expect(estimateDayStart(closed, {}, [], NOW)).toBe(closed);
    expect(estimateDayStart(closed, {}, [{ executedAt: today, realizedPnl: "-90", fee: "10" }], NOW)).toBeCloseTo(closed + 100, 6);
    // Fed the bare balance the anchor (and the line under it) would sit about $1,655 too low.
    expect(estimateDayStart(8097.87, {}, [], NOW)).toBeLessThan(closed - 1_600);
  });
});
