import { describe, expect, test } from "bun:test";
import { FEE } from "../src/journal/firms.ts";
import { checkIntent, rrSizeScale, dayStart, qtyDecimals, room } from "../src/desk/risk.ts";
import { loadAccounts, parseAccount } from "../src/desk/rules.ts";
import type { AccountState, DeskAccount, Intent, OpenPosition, Ticket } from "../src/desk/types.ts";

const accts = loadAccounts("test/fixtures/desk-accounts.json");
const a25 = accts.find((a) => a.id === "breakout-25k-pro")!;
const a10 = accts.find((a) => a.id === "breakout-10k-pro")!;
const state = (a: DeskAccount, o: Partial<AccountState> = {}): AccountState => ({ accountId: a.id, balance: a.size, equity: a.size, dayStartBalance: a.size, highWater: a.size, positions: [], pending: [], updatedAt: "", ...o });
const pos = (a: DeskAccount, o: Partial<OpenPosition> = {}): OpenPosition => ({ id: "P1", accountId: a.id, coin: "BTC", side: "long", qty: 0.1, entry: 90000, stop: 89000, target: 93000, openedAt: "", ...o });
type Open = Extract<Intent, { kind: "open" }>;
const open = (o: Partial<Open> = {}): Open => ({ kind: "open", coin: "BTC", side: "long", orderType: "limit", entry: 90000, stop: 89000, targets: [93000], reason: "t", ...o });
const loose = (a: DeskAccount, risk: number): DeskAccount => ({ ...a, policy: { ...a.policy, riskPctPerTrade: risk } });

describe("dayStart", () => {
  test("00:30 UTC reset", () => {
    const t = Date.parse("2026-12-03T00:29:00Z");
    expect(new Date(dayStart(t, 30)).toISOString()).toBe("2026-12-02T00:30:00.000Z");
    expect(new Date(dayStart(t + 2 * 60_000, 30)).toISOString()).toBe("2026-12-03T00:30:00.000Z");
    expect(new Date(dayStart(t, 0)).toISOString()).toBe("2026-12-03T00:00:00.000Z");
  });
});

describe("room", () => {
  test("flat account: daily 3% and static floor 5%", () => {
    const r = room(a25, state(a25));
    expect(r.dailyUsd).toBe(750);
    expect(r.floorUsd).toBe(1250);
    expect(r.toTargetUsd).toBe(3000);
    expect(r.binding).toBe("none");
  });
  test("open stops reduce room by their worst case incl. fees", () => {
    const r = room(a25, state(a25, { positions: [pos(a25)] }), { BTC: 90500 });
    // loss at stop: 0.1 x 1000 = 100 + fees 0.08% x 0.1 x (90000 + 89000) = 14.32
    expect(r.dailyUsd).toBeCloseTo(750 - 114.32, 1);
    expect(r.floorUsd).toBeCloseTo(1250 - 114.32, 1);
  });
  test("a position without a stop counts as a total loss and warns", () => {
    const r = room(a25, state(a25, { positions: [pos(a25, { stop: null })] }));
    expect(r.dailyUsd).toBeLessThan(0);
    expect(r.warnings.join()).toContain("no stop");
  });
  test("pending open tickets reserve their risk", () => {
    const t = { id: "T1", accountId: a25.id, intent: open(), riskUsd: 200, status: "sent", checks: [], warnings: [], createdAt: "", expiresAt: "" } as Ticket;
    expect(room(a25, state(a25, { pending: [t] })).dailyUsd).toBe(550);
  });
  test("daily limit runs off the day-start balance; floor stays on the static start", () => {
    const r = room(a25, state(a25, { balance: 24500, equity: 24500, dayStartBalance: 25000 }));
    expect(r.dailyUsd).toBe(250); // 24500 - (25000 - 750)
    expect(r.floorUsd).toBe(750); // 24500 - 23750
    expect(r.binding).toBe("daily");
  });
});

/** The Propr 10K on 21 Dec 2026, 20:15 UTC: an isolated short the owner opened by hand, not in the desk's ledger. */
describe("an account whose firm reports positions the ledger does not hold", () => {
  const p10: DeskAccount = parseAccount({ id: "propr-10k", label: "Propr 10K", platform: "propr", broker: "propr", plan: "pro", size: 10_000, stage: "eval", policy: a10.policy });
  const firm = { openRiskUsd: 60, pendingRiskUsd: 0, marginUsd: 4_000, positions: [{ coin: "ETH", side: "short" as const }] };
  const held = (o: Partial<typeof firm> = {}) => state(p10, { balance: 9_700, equity: 9_714.5, dayStartBalance: 9_750, firm: { ...firm, ...o } });
  test("room is the firm's equity less the floor and the open stop risk", () => {
    const r = room(p10, held(), { BTC: 90_000 });
    expect(r.floorUsd).toBe(154.5); // 9,714.5 - 60 - 9,500
    expect(r.dailyUsd).toBe(197); // 9,654.5 - 9,750 x 0.97
    expect(room(p10, held({ pendingRiskUsd: 40 })).floorUsd).toBe(114.5);
  });
});

describe("checkIntent", () => {
  const s = state(a25, { positions: [pos(a25)] });
  const ms = (stop: number): Intent => ({ kind: "move_stop", positionId: "P1", stop, reason: "t" });
  test("never loosens a stop", () => {
    expect(checkIntent(a25, s, ms(88000), { BTC: 91000 }).ok).toBe(false);
    expect(checkIntent(a25, s, ms(90000), { BTC: 91000 }).ok).toBe(true);
  });
  test("stop must be behind the mark", () => {
    expect(checkIntent(a25, s, ms(91500), { BTC: 91000 }).ok).toBe(false);
  });
  test("short stops move down only", () => {
    const sh = state(a25, { positions: [pos(a25, { side: "short", entry: 90000, stop: 91000 })] });
    expect(checkIntent(a25, sh, ms(92000), { BTC: 89000 }).ok).toBe(false);
    expect(checkIntent(a25, sh, ms(90500), { BTC: 89000 }).ok).toBe(true);
  });
  test("reduce, close and cancel need something to act on", () => {
    expect(checkIntent(a25, s, { kind: "close", positionId: "P1", reason: "" }).ok).toBe(true);
    expect(checkIntent(a25, s, { kind: "close", positionId: "NOPE", reason: "" }).ok).toBe(false);
    expect(checkIntent(a25, s, { kind: "reduce", positionId: "P1", qtyFrac: 1.5, reason: "" }).ok).toBe(false);
    expect(checkIntent(a25, s, { kind: "cancel", ticketId: "T9", reason: "" }).ok).toBe(false);
  });
});

test("qtyDecimals: table then price-based fallback", () => {
  expect(qtyDecimals("BTC", 90000)).toBe(5);
  expect(qtyDecimals("FOO", 3000)).toBe(4);
  expect(qtyDecimals("FOO", 0.5)).toBe(0);
});

describe("rrSizeScale: smooth (rr / minRR)^2, no cutoff", () => {
  test("full size at and above minRR, shrinking smoothly toward zero under it", () => {
    expect(rrSizeScale(2, 2)).toBe(1);
    expect(rrSizeScale(3.5, 2)).toBe(1);
    expect(rrSizeScale(1.86, 2)).toBeCloseTo(0.8649, 4);
    expect(rrSizeScale(1.2, 2)).toBeCloseTo(0.36, 6);
    expect(rrSizeScale(1, 2)).toBeCloseTo(0.25, 6);
    expect(rrSizeScale(0.5, 2)).toBeCloseTo(0.0625, 6);
    expect(rrSizeScale(0.01, 2)).toBeGreaterThan(0);
  });
  test("monotonic: a lower R:R never sizes larger", () => {
    let prev = 0;
    for (let rr = 0.05; rr <= 2.5; rr += 0.05) {
      const k = rrSizeScale(rr, 2);
      expect(k).toBeGreaterThanOrEqual(prev);
      prev = k;
    }
  });
  test("no reward (rr <= 0 or not a number) is 0; minRR <= 0 means full size for any reward", () => {
    expect(rrSizeScale(0, 2)).toBe(0);
    expect(rrSizeScale(-0.3, 2)).toBe(0);
    expect(rrSizeScale(Number.NaN, 2)).toBe(0);
    expect(rrSizeScale(0.4, 0)).toBe(1);
  });
});

describe("the desk's accounts and the R:R ramp (sizing itself is the engine's: src/engine/engine.test.ts)", () => {
  test("the accounts carry minRR 2 and no rrFloor", () => {
    expect(a25.policy.minRR).toBe(2);
    expect("rrFloor" in a25.policy).toBe(false);
  });
});
