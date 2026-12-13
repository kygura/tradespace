import { describe, expect, test } from "bun:test";
import { DEFAULT_RR_FLOOR, checkIntent, dayStart, ladderAvg, qtyDecimals, room, sizeOpen } from "../src/desk/risk.ts";
import { loadAccounts, parseAccount } from "../src/desk/rules.ts";
import type { AccountState, DeskAccount, Intent, OpenPosition, Ticket } from "../src/desk/types.ts";

const accts = loadAccounts();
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

describe("sizeOpen", () => {
  test("sizes to the policy risk", () => {
    const z = sizeOpen(a25, state(a25), open());
    expect(z.ok).toBe(true);
    expect(z.riskUsd).toBeLessThanOrEqual(125); // 0.5% of 25,000 (radar/desk-accounts.json)
    expect(z.riskUsd).toBeGreaterThan(120);
    expect(z.leverage).toBe(10);
    expect(z.sizedBy).toBe("risk");
    expect(z.qty).toBe(Math.floor(z.qty * 1e5) / 1e5);
  });
  test("refuses R:R below minimum, wrong-side stop, no target", () => {
    expect(sizeOpen(a25, state(a25), open({ targets: [90500] })).reason).toContain("R:R");
    expect(sizeOpen(a25, state(a25), open({ stop: 91000 })).reason).toContain("wrong side");
    expect(sizeOpen(a25, state(a25), open({ targets: [] })).ok).toBe(false);
  });
  test("refuses at maxOpenTrades, counting pending tickets", () => {
    const s = state(a25, { positions: [pos(a25, { coin: "ETH", entry: 3000, stop: 2950, qty: 1 }), pos(a25, { id: "P2", coin: "SOL", entry: 150, stop: 145, qty: 10 })] });
    expect(sizeOpen(a25, s, open()).reason).toContain("max open");
  });
  test("fixed per-coin leverage caps the size", () => {
    const a = loose(a10, 2); // $200 risk
    const z = sizeOpen(a, state(a), open({ coin: "ETH", entry: 3000, stop: 2995, targets: [3030] }));
    expect(z.ok).toBe(true);
    expect(z.sizedBy).toBe("leverage");
    expect(z.leverage).toBe(5);
    expect(z.notionalUsd).toBeLessThanOrEqual(50_000);
    expect(z.riskUsd).toBeLessThan(200);
  });
  test("the firm's position cap binds", () => {
    const a = loose(a25, 2);
    const z = sizeOpen(a, state(a), open({ coin: "LIT", entry: 1, stop: 0.9992, targets: [1.01] }));
    expect(z.ok).toBe(true);
    expect(z.sizedBy).toBe("position_cap");
    expect(z.notionalUsd).toBeLessThanOrEqual(25_000);
  });
  test("hedge ban across accounts", () => {
    const other = state(a10, { positions: [pos(a10, { side: "short", entry: 90000, stop: 91000 })] });
    const z = sizeOpen(a25, state(a25), open(), {}, [state(a25), other]);
    expect(z.ok).toBe(false);
    expect(z.reason).toContain("hedge ban");
    expect(sizeOpen(a25, state(a25), open({ side: "short", entry: 90000, stop: 91000, targets: [87000] }), {}, [state(a25), other]).ok).toBe(true);
  });
  test("refuses with no room, and inside the buffer", () => {
    const broke = state(a25, { balance: 24250, equity: 24250, dayStartBalance: 25000 });
    expect(sizeOpen(a25, broke, open()).reason).toContain("no room");
    const tight = state(a25, { balance: 24600, equity: 24600, dayStartBalance: 25000 }); // daily room 350, buffer 125 -> 225 left
    const z = sizeOpen(a25, tight, open());
    expect(z.ok).toBe(true);
    expect(z.riskUsd).toBeLessThanOrEqual(225);
    const z2 = sizeOpen(a25, state(a25, { balance: 24300, equity: 24300, dayStartBalance: 25000 }), open());
    expect(z2.reason).toContain("buffer");
  });
  test("room limits the risk and reports it", () => {
    const s = state(a25, { balance: 24480, equity: 24480, dayStartBalance: 25000 }); // daily room 230, buffer 125 -> 105
    const z = sizeOpen(a25, s, open());
    expect(z.sizedBy).toBe("room");
    expect(z.riskUsd).toBeLessThanOrEqual(105);
  });
  test("near the target the risk is cut to toTarget / R:R", () => {
    const s = state(a25, { balance: 27800, equity: 27800, dayStartBalance: 27800, highWater: 27800 }); // $200 left
    const z = sizeOpen(a25, s, open());
    expect(z.ok).toBe(true);
    expect(z.riskUsd).toBeLessThanOrEqual(200 / z.rr! + 1);
    expect(z.warnings.join()).toContain("near target");
    const done = state(a25, { balance: 28000, equity: 28000, dayStartBalance: 28000 });
    expect(sizeOpen(a25, done, open()).reason).toContain("target reached");
  });
  test("margin of existing positions counts against free equity", () => {
    const a = loose(a10, 2);
    const s = state(a, { positions: [pos(a, { qty: 0.9, entry: 100000, stop: 99900 })] }); // margin 9000 of 10000 at 10x
    const z = sizeOpen(a, s, open({ coin: "BTC", side: "long", entry: 100000, stop: 99000, targets: [103000] }));
    expect(z.notionalUsd).toBeLessThanOrEqual(10_000);
  });
  test("disabled account", () => {
    expect(sizeOpen({ ...a25, enabled: false }, state(a25), open()).ok).toBe(false);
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

describe("ladder sizing", () => {
  test("ladderAvg weights rungs by fraction and rejects bad rungs", () => {
    expect(ladderAvg(undefined)).toBeNull();
    expect(ladderAvg([{ price: 100, qtyFrac: 1 }, { price: 90, qtyFrac: 3 }])).toBeCloseTo(92.5);
    expect(ladderAvg([{ price: 100, qtyFrac: 0 }])).toBe("bad");
  });
});

describe("soft R:R sizing (full size from minRR, in step down to rrFloor, refused under it)", () => {
  const full = () => sizeOpen(a25, state(a25), open({ targets: [93500] }));
  test("the accounts carry rrFloor 1.2 and minRR 2", () => {
    expect([a25.policy.rrFloor, a25.policy.minRR]).toEqual([1.2, 2]);
  });
  test("R:R at or above minRR gets full size and no scale line", () => {
    const z = full();
    expect(z.ok).toBe(true);
    expect(z.rr!).toBeGreaterThanOrEqual(2);
    expect(z.riskUsd).toBeGreaterThan(120);
    expect(z.warnings.join()).not.toContain("full size from");
  });
  test("R:R 1.86 still trades, at the linear share of the risk, and says so", () => {
    const z = sizeOpen(a25, state(a25), open({ targets: [92272] }));
    expect(z.ok).toBe(true);
    expect(z.rr!).toBeCloseTo(1.86, 1);
    const share = (z.rr! - 1.2) / (2 - 1.2); // about 0.83
    expect(z.riskUsd).toBeGreaterThan(125 * share - 3);
    expect(z.riskUsd).toBeLessThanOrEqual(125 * share + 0.5);
    expect(z.riskUsd).toBeLessThan(full().riskUsd);
    expect(z.warnings.join()).toMatch(/size 8[0-4]% at R:R 1\.8/);
    expect(z.checks.join()).toContain("refused under 1.2");
  });
  test("R:R under the floor refuses", () => {
    const z = sizeOpen(a25, state(a25), open({ targets: [91300] }));
    expect(z.ok).toBe(false);
    expect(z.reason).toContain("floor 1.2");
    expect(z.rr!).toBeLessThan(1.2);
  });
  test("no rrFloor in the policy: the 1.2 default; a higher floor refuses more", () => {
    const { rrFloor: _f, ...rest } = a25.policy;
    const bare: DeskAccount = { ...a25, policy: rest };
    expect(DEFAULT_RR_FLOOR).toBe(1.2);
    expect(sizeOpen(bare, state(bare), open({ targets: [91750] })).ok).toBe(true); // R:R about 1.4
    const strict: DeskAccount = { ...a25, policy: { ...a25.policy, rrFloor: 1.5 } };
    expect(sizeOpen(strict, state(strict), open({ targets: [91750] })).reason).toContain("floor 1.5");
  });
  test("a confidence/read riskScale multiplies on top of the R:R scale", () => {
    const z = sizeOpen(a25, state(a25), open({ targets: [92272] }));
    const half = sizeOpen(a25, state(a25), open({ targets: [92272], riskScale: 0.5 }));
    expect(half.riskUsd).toBeCloseTo(z.riskUsd / 2, 0);
  });
  test("an rrFloor above minRR is a config error", () => {
    const raw = { id: "x", label: "x", platform: "breakout", broker: "manual", plan: "pro", size: 10_000, stage: "eval", policy: { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, rrFloor: 2.5, protectNearTargetPct: 2 } };
    expect(() => parseAccount(raw)).toThrow("rrFloor");
    expect(parseAccount({ ...raw, policy: { ...raw.policy, rrFloor: 1.2 } }).policy.rrFloor).toBe(1.2);
  });
});
