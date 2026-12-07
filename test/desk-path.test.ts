import { describe, expect, test } from "bun:test";
import { pathStatus, pathText } from "../src/desk/path.ts";
import { loadAccounts, loadDeskConfig, parseAccount } from "../src/desk/rules.ts";
import type { AccountState } from "../src/desk/types.ts";

const accounts = loadAccounts();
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
  test("loads and validates", () => {
    const c = loadDeskConfig();
    expect(c.accounts.map((a) => a.id)).toEqual(["breakout-10k-pro", "breakout-25k-pro"]);
    expect(c.accounts[0]!.rules.leverage.byCoin.BTC).toBe(10);
    expect(c.accounts.map((a) => a.lastRead?.balance)).toEqual([9773.96, 24496.65]);
    expect(c.propr).toEqual({ fromApi: true, policy: { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2, eventBlackout: true } });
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
    const funded = accounts.map((a) => (a.id === "breakout-25k-pro" ? { ...a, stage: "funded" as const } : a));
    const p = pathStatus(funded, [st("breakout-25k-pro", 45000)], { proprEvalPrices: { "100k-pro": 699, "25k-pro": 185 } });
    expect(p.usdcFromPayouts).toBe(16000);
    expect(p.propr.find((x) => x.size === "100k-pro")!.canBuy).toBe(2); // 22 by USDC, 2 under the $200K challenge cap
    expect(p.propr.find((x) => x.size === "25k-pro")!.canBuy).toBe(8);
    const proprFunded = parseAccount({ id: "propr-f", label: "Propr 200K funded", platform: "propr", broker: "propr", plan: "pro", size: 200_000, stage: "funded", policy: { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 } });
    const withFunded = [...funded, proprFunded];
    expect(pathStatus(withFunded, [st("breakout-25k-pro", 45000)], { proprEvalPrices: { "100k-pro": 699 } }).propr[0]!.canBuy).toBe(1); // $100K left under the $300K funded cap
  });
});
