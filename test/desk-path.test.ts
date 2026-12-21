import { describe, expect, test } from "bun:test";
import { pathStatus, pathText } from "../src/desk/path.ts";
import { activeAccounts, loadAccounts, loadDeskConfig, parseAccount, proprRules } from "../src/desk/rules.ts";
import type { AccountState } from "../src/desk/types.ts";
import { handPropr } from "./fixtures/propr-hand.ts";

const accounts = loadAccounts("test/fixtures/desk-accounts.json");
const st = (accountId: string, balance: number): AccountState => ({ accountId, balance, equity: balance, dayStartBalance: balance, highWater: balance, positions: [], pending: [], updatedAt: "" });

describe("pathStatus", () => {
  test("eval progress, nothing payable yet", () => {
    const p = pathStatus(accounts, [st("breakout-10k-pro", 10600), st("breakout-25k-pro", 25000)], { proprEvalPrices: { "25k": 250 } });
    const a = p.accounts.find((x) => x.accountId === "breakout-10k-pro")!;
    expect(a.progress).toBe(0.5); // 600 of 1200
    expect(a.targetLeftUsd).toBe(600);
    expect(a.payoutNowUsd).toBe(0);
    expect(a.payoutIfPassedUsd).toBe(960); // 1200 x 80%
    expect(p.usdcAvailable).toBe(0);
    expect(p.propr[0]).toEqual({ size: "25k", priceUsd: 250, canBuy: 0 });
  });
  test("funded payouts and wallet USDC buy Propr evals", () => {
    const funded = accounts.map((a) => (a.id === "breakout-10k-pro" ? { ...a, stage: "funded" as const } : a));
    const p = pathStatus(funded, [st("breakout-10k-pro", 11000)], { proprEvalPrices: { "25k": 250, "50k": null }, usdcInWallet: 100 });
    expect(p.usdcFromPayouts).toBe(800);
    expect(p.usdcAvailable).toBe(900);
    expect(p.propr).toEqual([{ size: "25k", priceUsd: 250, canBuy: 3 }, { size: "50k", priceUsd: null, canBuy: null }]);
    expect(p.headline).toBe("3 x Propr 25K");
    const txt = pathText(p);
    expect(txt).toContain("USDC available $900");
    expect(txt).toContain("50K: price unknown");
  });
  test("unknown prices are said so", () => {
    expect(pathStatus(accounts, [], { proprEvalPrices: { "25k": null } }).headline).toContain("not set");
  });
});

describe("desk-accounts.json", () => {
  test("the live list: the Breakout evaluations are breached, so nothing sizes for them; Propr comes from the API", () => {
    const c = loadDeskConfig();
    for (const id of ["breakout-10k-pro", "breakout-25k-pro"]) expect(c.accounts.find((a) => a.id === id)).toMatchObject({ status: "breached", enabled: false });
    expect(activeAccounts(c.accounts)).toEqual([]);
    expect(c.propr.fromApi).toBe(true);
  });
  test("a status that is neither active nor breached is refused; an older enabled:false reads as breached", () => {
    const base = { id: "x", label: "x", platform: "breakout", broker: "manual", plan: "pro", size: 10_000, stage: "eval", policy: { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 } };
    expect(() => parseAccount({ ...base, status: "planned" })).toThrow(/active or breached/);
    expect(parseAccount({ ...base, enabled: false })).toMatchObject({ status: "breached", enabled: false });
    expect(parseAccount(base)).toMatchObject({ status: "active", enabled: true });
  });
  test("loads and validates", () => {
    const c = loadDeskConfig("test/fixtures/desk-accounts.json");
    expect(c.accounts.map((a) => a.id)).toEqual(["breakout-10k-pro", "breakout-25k-pro"]);
    expect(c.accounts[0]!.rules.leverage.byCoin.BTC).toBe(10);
    // Each account carries the owner's latest dashboard read (9 Dec 2026).
    expect(c.accounts.map((a) => a.lastRead?.balance)).toEqual([9773.96, 24496.65]);
    // Propr accounts come from the API since 13 Dec 2026 (the loader refuses a hand-listed one alongside).
    expect(c.propr).toEqual({ fromApi: true, policy: { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2, eventBlackout: false } });
  });
  test("the Propr Explorer 1-Step Pro 10K: manual tickets, the owner's rules from platform propr + plan pro", () => {
    const a = handPropr();
    expect([a.platform, a.broker, a.plan, a.stage, a.size, a.enabled, a.proprAccountId]).toEqual(["propr", "manual", "pro", "eval", 10_000, true, undefined]);
    // 12% target, 5% static floor on equity, 3% daily from the 00:00 UTC closed balance, no time limit (no minimum days).
    expect([a.rules.targetPct, a.rules.maxDdPct, a.rules.ddType, a.rules.dailyLossPct, a.rules.resetOffsetMin, a.rules.minTradingDays, a.rules.consistencyPct]).toEqual([12, 5, "static", 3, 0, 0, null]);
    expect(a.rules.leverage.mode).toBe("chosen");
    expect(a.policy).toEqual({ riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2, eventBlackout: false });
    expect(a.rules).toEqual(proprRules("pro", "eval"));
  });
  test("an rrFloor left in a config file (account, profile or propr block) is ignored, not rejected", () => {
    const { writeFileSync, mkdtempSync } = require("node:fs");
    const p = require("node:path").join(mkdtempSync(require("node:os").tmpdir() + "/d-"), "a.json");
    const policy = { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, rrFloor: 1.2, protectNearTargetPct: 2 };
    writeFileSync(p, JSON.stringify({
      profiles: { ev: { policy: { ...policy, rrFloor: 3 } } },
      accounts: [
        { id: "x", label: "x", platform: "breakout", broker: "manual", plan: "pro", size: 10_000, stage: "eval", policy },
        { id: "y", label: "y", platform: "breakout", broker: "manual", plan: "pro", size: 10_000, stage: "eval", profile: "ev" },
      ],
      propr: { fromApi: false, policy },
    }));
    const c = loadDeskConfig(p);
    for (const a of c.accounts) expect(a.policy).toEqual({ riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 });
    expect("rrFloor" in c.propr.policy).toBe(false);
  });
  test("fails loudly on bad input", () => {
    const { writeFileSync, mkdtempSync } = require("node:fs");
    const p = require("node:path").join(mkdtempSync(require("node:os").tmpdir() + "/d-"), "a.json");
    writeFileSync(p, JSON.stringify({ accounts: [{ id: "x", label: "x", platform: "breakout", broker: "propr", plan: "pro", size: 1, stage: "eval", policy: {} }] }));
    expect(() => loadDeskConfig(p)).toThrow(/broker/);
  });
});

describe("Propr aggregate caps", () => {
  test("can-buy counts are capped by account value left under the cap", () => {
    // The Breakout accounts alone: a Propr 10K would take $10K of the challenge cap (below).
    const funded = accounts.filter((a) => a.platform === "breakout").map((a) => (a.id === "breakout-25k-pro" ? { ...a, stage: "funded" as const } : a));
    const p = pathStatus(funded, [st("breakout-25k-pro", 45000)], { proprEvalPrices: { "100k-pro": 699, "25k-pro": 185 } });
    expect(p.usdcFromPayouts).toBe(16000);
    expect(p.propr.find((x) => x.size === "100k-pro")!.canBuy).toBe(2); // 22 by USDC, 2 under the $200K challenge cap
    expect(p.propr.find((x) => x.size === "25k-pro")!.canBuy).toBe(8);
    const proprFunded = parseAccount({ id: "propr-f", label: "Propr 200K funded", platform: "propr", broker: "propr", plan: "pro", size: 200_000, stage: "funded", policy: { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 } });
    const withFunded = [...funded, proprFunded];
    expect(pathStatus(withFunded, [st("breakout-25k-pro", 45000)], { proprEvalPrices: { "100k-pro": 699 } }).propr[0]!.canBuy).toBe(1); // $100K left under the $300K funded cap
    // With the Propr 10K evaluation counted (the API lists it; here the old hand-listed copy), $190K is left under the
    // $200K challenge cap: one 100K, not two.
    const all = [...accounts, handPropr()].map((a) => (a.id === "breakout-25k-pro" ? { ...a, stage: "funded" as const } : a));
    expect(pathStatus(all, [st("breakout-25k-pro", 45000)], { proprEvalPrices: { "100k-pro": 699 } }).propr[0]!.canBuy).toBe(1);
  });
});
