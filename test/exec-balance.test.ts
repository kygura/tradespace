// Propr's `balance` leaves out the margin an isolated position holds. The closed balance (proprFigures in
// src/exec/propr.ts, which the guard uses too) puts it back; the executor's, the desk's and the journal's Propr reads all go through it.
import { describe, expect, test } from "bun:test";
import { discoverPropr } from "../src/desk/propr-accounts.ts";
import { DEFAULT_EXEC } from "../src/exec/config.ts";
import { estimateDayStart, readAccount } from "../src/exec/execute.ts";
import { ProprClient, proprFigures } from "../src/exec/propr.ts";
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

describe("the closed balance", () => {
  test("an isolated position open: the margin is put back, so the daily-loss line is built on money, not locked margin", () => {
    const f = proprFigures({ ...ISO })!;
    expect(f.equity).toBeCloseTo(9736.68, 2);
    expect(f.balance).toBeCloseTo(9753.28, 2);
    expect(f.balance * 0.97).toBeCloseTo(9460.68, 2);
    expect(f.marginUsd).toBe(1655.41);
  });
  test("no position: the bare balance stands, whatever equity says", () => {
    expect(proprFigures({ balance: "10000", totalUnrealizedPnl: "0", marginBalance: "10000" })!.balance).toBe(10_000);
    expect(proprFigures({ balance: "10000", totalUnrealizedPnl: "120", marginBalance: "10120" })!.balance).toBe(10_000);
  });
  test("a missing margin field is zero margin; a missing balance is unreadable", () => {
    expect(proprFigures({ balance: 9_900, totalUnrealizedPnl: -50 })).toEqual({ balance: 9_900, equity: 9_850, marginUsd: 0 });
    expect(proprFigures({ isolatedPositionMargin: "10" })).toBeNull();
  });
  test("never above balance + margin, never below the bare balance", () => {
    expect(proprFigures({ balance: 8_000, isolatedPositionMargin: 500, marginBalance: 9_500 })!.balance).toBe(8_500);
    expect(proprFigures({ balance: 8_000, isolatedPositionMargin: 500, totalUnrealizedPnl: -200, marginBalance: 7_000 })!.balance).toBe(8_000);
  });
});

describe("the three readers use it, and equity does not change", () => {
  test("the account reader's readAccount: balance closed, equity as before, day start built on the closed balance", async () => {
    const { client } = api(ISO);
    const a = await readAccount(client, ID, NOW, DEFAULT_EXEC.firm.fallbackLeverage);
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
    const a = await readAccount(api(acct).client, ID, NOW, DEFAULT_EXEC.firm.fallbackLeverage);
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
