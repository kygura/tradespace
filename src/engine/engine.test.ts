// The execution engine (src/engine): sizing math, every check, tightest-limit-wins, full failure lists, per-account sizes.
import { cleanLimits } from "../journal/limits.ts";
import { sameSideRiskUsd } from "./room.ts";
import { describe, expect, test } from "bun:test";
import { ENTRY_THROUGH_MID_PCT } from "./checks.ts";
import { evaluate, evaluateAll, defaultProfile, sizeIntent, tightest, wonBy, ALL_CHECKS, CHECKS, runChecks, positionSizeCap, leverageCap, maxRiskPerTrade, openRiskCap } from "./index.ts";
import type { AccountSnapshot, CheckResult, Decision, Intent, RiskProfile } from "./index.ts";

const NOW = Date.UTC(2026, 11, 16, 12, 0); // a Wednesday, noon UTC
const MIN = 60_000;

const acct = (o: Partial<AccountSnapshot> = {}): AccountSnapshot => ({
  id: "propr-10k", source: "propr", firm: "propr", plan: "classic", active: true, mode: "dry",
  balance: 10_000, equity: 10_000, startBalance: 10_000, dayStartBalance: 10_000, weekStartBalance: 10_000,
  positions: [], working: [], pendingEntries: 0, pendingRiskUsd: 0, entriesToday: 0, realisedPnlToday: 0, losses: [],
  ...o,
});
const profile = (o: Partial<RiskProfile> = {}): RiskProfile => ({ ...defaultProfile("propr", "classic"), ...o });
/** A clean BTC long: a 1.5% stop, R:R about 2.9 after fees, the mid above the limit. */
const intent = (o: Partial<Intent> = {}): Intent => ({
  coin: "BTC", side: "long", entry: 100_000, stop: 98_500, targets: [105_000], reason: "test",
  market: { mid: 100_200, atr1h: 600 }, ...o,
});
const by = (d: Decision, name: string): CheckResult => d.checks.find((c) => c.name === name)!;
const failedNames = (d: Decision) => (d.accepted ? [] : d.failed.map((c) => c.name));

describe("the clean case", () => {
  test("every check reports the name it is registered under, and the names are unique", () => {
    const d = evaluate(intent(), acct(), profile(), NOW);
    expect(d.checks.map((c) => c.name)).toEqual(CHECKS.map(([n]) => n));
    expect(new Set(CHECKS.map(([n]) => n)).size).toBe(CHECKS.length);
  });

  test("an ordinary long on a fresh 10K Propr account is accepted, dry", () => {
    const d = evaluate(intent(), acct(), profile(), NOW);
    expect(failedNames(d)).toEqual([]);
    expect(d.accepted).toBe(true);
    if (!d.accepted) return;
    expect(d.action).toBe("dry_run");
    expect(d.checks.length).toBe(ALL_CHECKS.length);
    expect(d.legs.length).toBe(1);
  });

  test("evaluate is deterministic and leaves its inputs alone", () => {
    const i = Object.freeze({ ...intent(), targets: Object.freeze([105_000]) as unknown as number[] });
    const a = Object.freeze(acct());
    const p = Object.freeze(profile());
    expect(JSON.stringify(evaluate(i, a, p, NOW))).toBe(JSON.stringify(evaluate(i, a, p, NOW)));
  });
});

describe("sizing math", () => {
  test("a single entry is cut to the smallest risk budget, fees in", () => {
    const s = sizeIntent(intent(), acct(), profile());
    // desk, exec: 0.5% of 10K = $50 (tied: the first listed names it); api cap $100; journal 0.75% = $75; plan 1% = $100
    expect(s.budgetUsd).toBe(50);
    expect(s.budgetSource).toBe("desk");
    // per unit: the stop distance 1500 + the fees both ways (0.09% of 100000 + 98500)
    const perUnit = 1500 + 0.0009 * (100_000 + 98_500);
    expect(s.qty).toBe(Math.floor((50 / perUnit) * 1e5) / 1e5);
    expect(s.riskWithFeesUsd).toBeLessThanOrEqual(50);
    expect(s.riskWithFeesUsd).toBeGreaterThan(49.9);
    expect(s.riskUsd).toBeCloseTo(s.qty * 1500, 1);
    expect(s.notionalUsd).toBeCloseTo(s.qty * 100_000, 1);
    expect(s.sizedBy).toBe("risk");
    expect(s.leverage).toBeCloseTo(s.notionalUsd / 10_000, 2);
    expect(s.setLeverage).toBe(1);
  });

  test("the budget is a share of the lower of balance and equity for the executor and the API, of balance for the desk", () => {
    const s = sizeIntent(intent(), acct({ balance: 10_000, equity: 9_800, dayStartBalance: 9_800 }), profile());
    const c = Object.fromEntries(s.budgetCandidates.map((x) => [x.source, x.value]));
    expect(c.desk).toBe(50);
    expect(c.exec).toBe(49);
    expect(c.api).toBe(98);
    expect(s.budgetUsd).toBe(49);
    expect(s.budgetSource).toBe("exec");
  });

  test("different balances give proportional sizes", () => {
    const small = sizeIntent(intent(), acct({ balance: 5_000, equity: 5_000, startBalance: 5_000, dayStartBalance: 5_000, weekStartBalance: 5_000 }), profile());
    const big = sizeIntent(intent(), acct(), profile());
    expect(big.budgetUsd).toBe(2 * small.budgetUsd);
    expect(big.qty / small.qty).toBeGreaterThan(1.95);
    expect(big.qty / small.qty).toBeLessThan(2.05);
  });

  test("a ladder is sized on its weighted rungs: the loss at the stop if every rung fills is the budget", () => {
    const ladder = [{ price: 100_000, weight: 1 }, { price: 99_500, weight: 1 }, { price: 99_000, weight: 2 }];
    const s = sizeIntent(intent({ entry: undefined, ladder, market: { mid: 100_200, atr1h: 600 } }), acct(), profile());
    expect(s.ok).toBe(true);
    expect(s.legs.length).toBe(3);
    // the heaviest rung holds twice the quantity of the others (before rounding to the size step)
    const byPx = Object.fromEntries(s.legs.map((l) => [l.price, l.qty]));
    expect(byPx[99_000]!).toBeGreaterThanOrEqual(2 * byPx[100_000]! - 1e-4);
    expect(s.riskWithFeesUsd).toBeLessThanOrEqual(s.budgetUsd + 1e-9);
    expect(s.riskWithFeesUsd).toBeGreaterThan(s.budgetUsd * 0.97);
    // the average entry is the quantity-weighted one
    const q = s.legs.reduce((t, l) => t + l.qty, 0);
    expect(s.avgEntry).toBeCloseTo(s.legs.reduce((t, l) => t + l.qty * l.price, 0) / q, 0);
  });

  test("a rung pair that rounds to one price merges", () => {
    const s = sizeIntent(intent({ entry: undefined, ladder: [{ price: 100_000.1, weight: 1 }, { price: 100_000.2, weight: 1 }] }), acct(), profile());
    expect(s.legs.length).toBe(1);
  });

  test("riskScale only ever shrinks: 0.5 halves the risk, 3 changes nothing", () => {
    const base = sizeIntent(intent(), acct(), profile());
    expect(sizeIntent(intent({ riskScale: 0.5 }), acct(), profile()).budgetUsd).toBe(base.budgetUsd / 2);
    expect(sizeIntent(intent({ riskScale: 3 }), acct(), profile()).budgetUsd).toBe(base.budgetUsd);
  });

  test("a low R:R shrinks the size by the smaller of the desk's and the journal's ramps", () => {
    // first target close: R:R fee-in about 1.6
    const s = sizeIntent(intent({ targets: [102_700] }), acct(), profile());
    expect(s.rr).toBeLessThan(2);
    expect(s.rrScale).toBeLessThan(1);
    expect(s.rrScale).toBeGreaterThan(0);
    // the desk's ramp is (rr / 2)^2 on the fee-in R:R, the journal's linear from 1.2 to 2 on the mean: never above either
    expect(s.rrScale).toBeLessThanOrEqual((s.rr / 2) ** 2 + 0.2);
    expect(s.budgetUsd).toBeCloseTo(50 * s.rrScale, 1);
    expect(s.warnings.join(" ")).toContain("desk ramp");
  });

  test("no reward after fees is no size", () => {
    const s = sizeIntent(intent({ targets: [100_050] }), acct(), profile());
    expect(s.ok).toBe(false);
    expect(s.reason).toContain("no reward after fees");
  });

  test("the notional ceiling cuts the size and the tightest ceiling is named", () => {
    // a 0.3% stop would be 1.7x of equity at $50; the executor's ceiling is set to 0.5x
    const p = profile({ exec: { ...profile().exec!, maxLeverage: 0.5 } });
    const s = sizeIntent(intent({ stop: 99_700 }), acct(), p);
    expect(s.sizedBy).toBe("ceiling");
    expect(s.ceilingSource).toBe("exec");
    expect(s.ceilingUsd).toBe(5_000);
    expect(s.notionalUsd).toBeLessThanOrEqual(5_000);
    expect(s.warnings.join(" ")).toContain("exec");
  });

  test("margin the firm reports locked cuts what is free, over the estimate from the positions", () => {
    const wide = { exec: undefined, api: undefined };
    const at = (o: Partial<AccountSnapshot>) => sizeIntent(intent({ stop: 99_900, targets: [101_000] }), acct(o), profile(wide));
    const s = at({ lockedMarginUsd: 9_900 }); // $100 free
    expect(s.ceilingSource).toBe("desk free margin");
    expect(s.ceilingUsd).toBeLessThan(at({}).ceilingUsd!);
    expect(at({ lockedMarginUsd: 10_000 }).ok).toBe(false);
  });

  test("a firm position cap sizes by position_cap", () => {
    const p = profile({ firm: { ...profile().firm, maxPositionUsdByCoin: { BTC: 1_000 } } });
    const s = sizeIntent(intent(), acct(), p);
    expect(s.sizedBy).toBe("position_cap");
    expect(s.notionalUsd).toBeLessThanOrEqual(1_000);
  });

  test("a market entry is sized at the mid", () => {
    const s = sizeIntent(intent({ entry: undefined, orderType: "market" }), acct(), profile());
    expect(s.legs[0]!.price).toBe(100_200);
  });

  test("bad geometry gives no size", () => {
    expect(sizeIntent(intent({ stop: 101_000 }), acct(), profile()).ok).toBe(false);
    expect(sizeIntent(intent({ entry: undefined }), acct(), profile({})).ok).toBe(true); // falls back to the mid
    expect(sizeIntent(intent({ entry: undefined, market: {} }), acct(), profile()).ok).toBe(false);
    expect(sizeIntent(intent(), acct({ equity: 0 }), profile()).ok).toBe(false);
  });

  test("the near-target cut: risk never exceeds what the target still needs", () => {
    const s = sizeIntent(intent(), acct({ targetEquity: 10_100, equity: 10_000, balance: 10_000 }), profile());
    // 100 left is inside 2% of 10K (200): the cap is 100 / rr, under the $50 budget
    expect(s.budgetSource).toBe("desk near target");
    expect(s.budgetUsd).toBeCloseTo(100 / s.rr, 0);
  });

  test("the journal halves its risk cap once the account is down 4%", () => {
    const hurt = acct({ balance: 9_590, equity: 9_590, dayStartBalance: 9_590, weekStartBalance: 9_590 });
    const s = sizeIntent(intent(), hurt, profile({ desk: undefined, exec: undefined, api: undefined }));
    expect(s.budgetSource).toBe("journal");
    expect(s.budgetUsd).toBeCloseTo(10_000 * 0.00375, 5);
  });
});

describe("each check, pass and fail", () => {
  const fails = (d: Decision, name: string) => failedNames(d).includes(name);
  const run = (i: Partial<Intent> = {}, a: Partial<AccountSnapshot> = {}, p: RiskProfile = profile(), peers: AccountSnapshot[] = []) => evaluate(intent(i), acct(a), p, NOW, peers);

  test("account_active", () => expect(by(run({}, { active: false }), "account_active").ok).toBe(false));
  test("trading_state: the kill switch refuses even a dry run; live needs TRADING_ENABLED", () => {
    expect(fails(run({}, {}, profile({ switches: { tradingEnabled: true, killed: true } })), "trading_state")).toBe(true);
    expect(fails(run({}, { mode: "auto" }, profile({ switches: { tradingEnabled: false, killed: false } })), "trading_state")).toBe(true);
    expect(run({}, { mode: "auto" }, profile({ switches: { tradingEnabled: true, killed: false } })).accepted).toBe(true);
  });
  test("session_window", () => {
    const p = profile({ api: { ...profile().api!, sessionEnd: "12:00", timeZone: "UTC" } });
    expect(fails(run({}, {}, p), "session_window")).toBe(true);
    expect(fails(evaluate(intent(), acct(), p, NOW - 60 * MIN), "session_window")).toBe(false);
  });
  test("event_blackout only where the profile asks for it", () => {
    const m = { mid: 100_200, atr1h: 600, blackout: "CPI in 20 minutes" };
    expect(fails(run({ market: m }), "event_blackout")).toBe(false);
    expect(fails(run({ market: m }, {}, profile({ desk: { ...profile().desk!, eventBlackout: true } })), "event_blackout")).toBe(true);
  });
  test("account_figures", () => expect(fails(run({}, { dayStartBalance: 0 }), "account_figures")).toBe(true));
  test("market_price", () => expect(fails(run({ market: { atr1h: 600 } }), "market_price")).toBe(true));
  test("stop_geometry: stop and targets on the right side", () => {
    expect(fails(run({ stop: 101_000 }), "stop_geometry")).toBe(true);
    expect(fails(run({ targets: [99_000] }), "stop_geometry")).toBe(true);
    expect(fails(run({ entry: undefined, ladder: [{ price: 100_000, weight: 1 }, { price: 98_600, weight: 1 }] }), "stop_geometry")).toBe(false);
    expect(fails(run({ entry: undefined, ladder: [{ price: 100_000, weight: 1 }, { price: 98_000, weight: 1 }] }), "stop_geometry")).toBe(true);
  });
  test("targets_present", () => {
    expect(fails(run({ targets: [] }), "targets_present")).toBe(true);
    expect(fails(run({ targets: [101_000, 102_000, 103_000, 104_000, 105_000] }), "targets_present")).toBe(true);
    // On purpose: the owner decides when to sell. Sized from the stop alone, at the policy's own risk.
    const own = run({ targets: [], exit: "owner" });
    expect(fails(own, "targets_present")).toBe(false);
    expect(own.accepted && own.riskUsd).toBeGreaterThan(0);
    const good = run({ targets: [120_000] });
    expect(own.accepted && good.accepted && own.riskUsd <= good.riskUsd + 1e-9).toBe(true);
  });
  test("stop_distance_min_pct and _max_pct", () => {
    expect(fails(run({ stop: 99_800 }), "stop_distance_min_pct")).toBe(true); // 0.2% under the 0.3%
    expect(fails(run({ stop: 90_000, targets: [120_000] }), "stop_distance_max_pct")).toBe(true); // 10% over 8%
  });
  test("a weekly setup's stop may sit up to 25% away; every other timeframe keeps the 8%", () => {
    const market = { mid: 100_200, atr1h: 600, atrTf: 16_400 }; // BTC's weekly ATR on 23 Dec 2026
    const week = (stop: number, tp: number, o = {}) => run({ timeframe: "1w", market, stop, targets: [tp], ...o });
    const ok = week(82_000, 160_000); // 18%, over one weekly ATR
    expect(ok.accepted).toBe(true);
    expect(by(ok, "stop_distance_max_pct")).toMatchObject({ ok: true, limit: 25, detail: expect.stringContaining("for a weekly setup") });
    expect(fails(week(74_000, 180_000), "stop_distance_max_pct")).toBe(true); // 26%
    expect(week(118_500, 40_000, { side: "short", entry: 100_400 }).accepted).toBe(true); // a short the same way
    expect(fails(week(126_000, 20_000, { side: "short", entry: 100_400 }), "stop_distance_max_pct")).toBe(true);
    for (const timeframe of [undefined, "15m", "1h", "4h", "1d"] as const) expect(by(week(82_000, 160_000, { timeframe }), "stop_distance_max_pct")).toMatchObject({ ok: false, limit: 8 });
  });
  test("a wider weekly stop is a smaller position at the same dollar risk", () => {
    const tight = sizeIntent(intent(), acct(), profile());
    const wide = sizeIntent(intent({ timeframe: "1w", stop: 82_000, targets: [160_000] }), acct(), profile());
    expect(wide.budgetUsd).toBe(tight.budgetUsd);
    expect(wide.riskWithFeesUsd).toBeLessThanOrEqual(wide.budgetUsd);
    expect(wide.qty).toBeLessThan(tight.qty / 5);
  });
  test("stop_distance_min_atr (desk) and a missing ATR", () => {
    expect(fails(run({ market: { mid: 100_200, atr1h: 2_000 } }), "stop_distance_min_atr")).toBe(true);
    expect(fails(run({ market: { mid: 100_200 } }), "stop_distance_min_atr")).toBe(true);
  });
  test("stop_distance_min_atr is measured on the setup's own timeframe", () => {
    const market = { mid: 100_200, atr1h: 600, atrTf: 5_000 };
    // A 1,500 stop clears the 1h noise (600) but sits deep inside a daily candle's (5,000).
    const day = run({ timeframe: "1d", market });
    expect(fails(day, "stop_distance_min_atr")).toBe(true);
    expect(by(day, "stop_distance_min_atr").detail).toContain("x 1d ATR 5000");
    const wide = run({ timeframe: "1d", market, stop: 94_500, targets: [115_000] });
    expect(by(wide, "stop_distance_min_atr").ok).toBe(true);
    // A short the same way.
    expect(fails(run({ side: "short", entry: 100_400, stop: 101_900, targets: [95_000], timeframe: "1d", market }), "stop_distance_min_atr")).toBe(true);
    // 1h named: the 1h ATR, and nothing to add.
    const hour = by(run({ timeframe: "1h", market }), "stop_distance_min_atr");
    expect([hour.ok, hour.note]).toEqual([true, undefined]);
  });
  test("a named timeframe with no ATR fails by name, it never falls back to the 1h", () => {
    const d = run({ timeframe: "1w", market: { mid: 100_200, atr1h: 600 } });
    expect(fails(d, "stop_distance_min_atr")).toBe(true);
    expect(by(d, "stop_distance_min_atr").detail).toContain("no 1w ATR");
  });
  test("with no timeframe the 1h check stands and the result says so, on the check and in the warnings", () => {
    const d = run({});
    expect(by(d, "stop_distance_min_atr")).toMatchObject({ ok: true, detail: expect.stringContaining("no timeframe given, measured against the 1h ATR") });
    expect(d.accepted && d.warnings).toContain("stop distance: no timeframe given, measured against the 1h ATR");
    const named = run({ timeframe: "1h" });
    expect(named.accepted && named.warnings.join()).not.toContain("no timeframe");
  });
  test("stop_vs_day_range says what the stop is worth in normal days and never fails, sizes or warns", () => {
    const name = "stop_vs_day_range";
    const at = (atr1d?: number, i: Partial<Intent> = {}) => run({ market: { mid: 100_200, atr1h: 600, ...(atr1d ? { atr1d } : {}) }, ...i });
    const none = at();
    expect(by(none, name)).toMatchObject({ ok: true, value: null, detail: expect.stringContaining("not applicable") });
    // The stop is 1,500 from the entry: half of a 3,000 day, a tenth of a 15,000 one, 100 times a 15 one.
    for (const [d, x] of [[3_000, "0.50x"], [15_000, "0.10x"], [15, "100.00x"]] as const) {
      const r = at(d);
      expect(by(r, name).ok).toBe(true);
      expect(by(r, name).detail).toContain(`= ${x} a normal 1d range`);
      expect(by(r, name).detail).toContain("a stop one normal day wide would be");
      // Same trade, same size, same warnings as without it.
      const strip = (y: Decision) => ({ ...y, checks: y.checks.filter((c) => c.name !== name) });
      expect(strip(r)).toEqual(strip(none));
    }
    // Half a normal day away is twice the size of a one-day stop.
    const r = at(3_000);
    if (!r.accepted) throw new Error("refused");
    const oneDay = Number(/would be ([\d.]+)/.exec(by(r, name).detail)![1]);
    expect(oneDay).toBeCloseTo(r.riskUsd / 3_000, 3);
    // A trade refused for another reason still says it.
    expect(by(at(3_000, { stop: 101_000 }), name).ok).toBe(true);
  });
  test("entry_order_type: a market entry passes with a note that limit is preferred; a limit entry is plain", () => {
    const d = run({ entry: undefined, orderType: "market" });
    expect(d.accepted).toBe(true);
    expect(by(d, "entry_order_type").ok).toBe(true);
    expect(by(d, "entry_order_type").note).toContain("limit is preferred");
    expect(d.accepted && d.warnings.join(" ")).toContain("limit is preferred");
    expect(by(run(), "entry_order_type").note).toBeUndefined();
  });
  test("stop_present: an intent with no stop is refused outright", () => {
    for (const stop of [0, NaN, undefined as unknown as number]) {
      const d = run({ stop });
      expect(d.accepted).toBe(false);
      expect(fails(d, "stop_present")).toBe(true);
    }
    expect(by(run(), "stop_present").ok).toBe(true);
  });
  test("entry_distance: rungs must rest and not be a wish", () => {
    expect(fails(run({ entry: 100_300 }), "entry_distance")).toBe(true); // through the mid
    expect(fails(run({ entry: 96_000, stop: 94_000, targets: [102_000] }), "entry_distance")).toBe(true); // 4.2% away over 4%
    // A daily or weekly limit may wait as far as 20 of its bars usually carry price: at a 2,000 ATR, 8.9%.
    const m = { mid: 100_200, atr1h: 500, atrTf: 2_000 };
    expect(fails(run({ entry: 93_000, stop: 90_000, targets: [102_000], timeframe: "1d", market: m }), "entry_distance")).toBe(false);
    expect(fails(run({ entry: 88_000, stop: 85_000, targets: [102_000], timeframe: "1d", market: m }), "entry_distance")).toBe(true);
    expect(fails(run({ entry: 93_000, stop: 90_000, targets: [102_000], timeframe: "1d", market: { mid: 100_200, atr1h: 500 } }), "entry_distance")).toBe(true);
    expect(fails(run({ entry: 88_000, stop: 80_000, targets: [120_000], timeframe: "1w", market: { ...m, atrTf: 6_000 } }), "entry_distance")).toBe(false);
  });
  test("entry_distance: a limit at the current price, or up to 0.05% through it, is allowed; clearly through is not", () => {
    // mid 100_200 in this file's intent
    expect(fails(run({ entry: 100_200 }), "entry_distance")).toBe(false); // exactly the mid: a routine take
    expect(fails(run({ entry: 100_250 }), "entry_distance")).toBe(false); // 0.0499% through
    expect(fails(run({ entry: 100_260 }), "entry_distance")).toBe(true); // 0.0599% through
    expect(fails(run({ side: "short", entry: 100_200, stop: 101_700, targets: [95_000] }), "entry_distance")).toBe(false);
    expect(fails(run({ side: "short", entry: 100_150, stop: 101_700, targets: [95_000] }), "entry_distance")).toBe(false); // 0.0499% through
    expect(fails(run({ side: "short", entry: 100_140, stop: 101_700, targets: [95_000] }), "entry_distance")).toBe(true);
    expect(ENTRY_THROUGH_MID_PCT).toBe(0.05);
  });
  test("entry_distance: the tick rounding is judged too, so it cannot carry a rung past the tolerance", () => {
    // mid 1.00006: 1.00056 is inside 0.05% raw, but goes out as 1.0006 (0.054% through)
    const xrp = { coin: "XRP", entry: 1.00056, stop: 0.95, targets: [1.1], market: { mid: 1.00006, atr1h: 0.02, szDecimals: 0 } };
    expect(fails(run(xrp), "entry_distance")).toBe(true);
    expect(fails(run({ ...xrp, entry: 1.00052 }), "entry_distance")).toBe(false);
  });
  test("post_only_rests: a post-only entry may not be through the mid at all, and nothing else asks for it", () => {
    const po = { postOnly: true as const };
    expect(fails(run({ ...po, entry: 100_200 }), "post_only_rests")).toBe(false); // the mid itself is inside the spread
    expect(fails(run({ ...po, entry: 100_210 }), "post_only_rests")).toBe(true);
    expect(fails(run({ entry: 100_210 }), "post_only_rests")).toBe(false);
    expect(fails(run({ ...po, side: "short", entry: 100_190, stop: 101_700, targets: [95_000] }), "post_only_rests")).toBe(true);
    expect(fails(run({ ...po, side: "short", entry: 100_300, stop: 101_700, targets: [95_000] }), "post_only_rests")).toBe(false);
    expect(fails(run({ ...po, entry: undefined, ladder: [{ price: 100_000, weight: 1 }, { price: 100_210, weight: 1 }] }), "post_only_rests")).toBe(true);
    expect(fails(run({ ...po, entry: undefined, orderType: "market" }), "post_only_rests")).toBe(true);
    // It is on top of entry_distance, which refuses what it did.
    expect(fails(run({ ...po, entry: 100_300 }), "entry_distance")).toBe(true);
  });
  test("entry_drift: the price has run from the scan (limit entries only)", () => {
    expect(fails(run({ scanEntry: 99_000 }), "entry_drift")).toBe(true); // 1200 / 600 = 2 ATR over 0.3
    expect(fails(run({ scanEntry: 100_100 }), "entry_drift")).toBe(false);
    expect(fails(run({ entry: undefined, orderType: "market", scanEntry: 99_000 }), "entry_drift")).toBe(false);
  });
  test("min_rr: only the journal's hard floor of 1.2 refuses; 1.1 fails", () => {
    const d = run({ targets: [101_650] });
    expect(by(d, "min_rr").value!).toBeLessThan(1.2);
    expect(fails(d, "min_rr")).toBe(true);
    expect(by(d, "min_rr").limit).toBe(1.2);
    expect(by(d, "min_rr").source).toBe("journal");
  });
  test("max_open_positions counts pending entries too, and is off unless the profile sets it", () => {
    const pos = (coin: string) => ({ coin, side: "long" as const, qty: 1, entry: 100, mark: 100, stop: 95 });
    const on = profile({ locks: { maxOpenPositions: 2 } });
    expect(fails(run({}, { positions: [pos("ETH"), pos("SOL")] }, on), "max_open_positions")).toBe(true);
    expect(fails(run({}, { positions: [pos("ETH")], pendingEntries: 1 }, on), "max_open_positions")).toBe(true);
    expect(fails(run({}, { positions: [pos("ETH")] }, on), "max_open_positions")).toBe(false);
    const off = run({}, { positions: [pos("ETH"), pos("SOL"), pos("AVAX"), pos("LINK")], pendingEntries: 3 });
    expect(by(off, "max_open_positions").ok).toBe(true);
    expect(by(off, "max_open_positions").detail).toBe("off");
  });
  test("max_entries_per_day: off by default, enforced when set", () => {
    expect(by(run({}, { entriesToday: 9 }), "max_entries_per_day").detail).toBe("off");
    expect(fails(run({}, { entriesToday: 9 }), "max_entries_per_day")).toBe(false);
    expect(fails(run({}, { entriesToday: 2 }, profile({ locks: { maxEntriesPerDay: 2 } })), "max_entries_per_day")).toBe(true);
  });
  test("same_coin: an open position or a resting entry", () => {
    expect(fails(run({}, { positions: [{ coin: "BTC", side: "long", qty: 0.01, entry: 99_000, mark: 100_000, stop: 97_000 }] }), "same_coin")).toBe(true);
    expect(fails(run({}, { working: ["btc"] }), "same_coin")).toBe(true);
  });
  test("hedge_ban looks at the other accounts too", () => {
    const other = acct({ id: "manual", source: "manual", positions: [{ coin: "BTC", side: "short", qty: 0.1, entry: 101_000, mark: 100_000, stop: 103_000 }] });
    expect(fails(run({}, {}, profile(), [other]), "hedge_ban")).toBe(true);
    expect(fails(run({ coin: "btc" }, {}, profile(), [other]), "hedge_ban")).toBe(true);
  });
  test("a coin is one coin whatever its case, and goes out as it was asked", () => {
    // The readers give XYZ:TSLA for the market Hyperliquid names xyz:TSLA.
    const held = acct({ id: "propr-peer", positions: [{ coin: "XYZ:TSLA", side: "short", qty: 1, entry: 100_000, mark: 100_000, stop: 101_000 }] });
    const resting = acct({ id: "propr-peer", resting: [{ coin: "XYZ:TSLA", side: "short", riskUsd: 10 }] });
    for (const x of [held, resting]) {
      const d = run({ coin: "xyz:TSLA" }, {}, profile(), [x]);
      expect(fails(d, "hedge_ban")).toBe(true);
      expect(d.coin).toBe("xyz:TSLA");
    }
    expect(fails(run({ coin: "xyz:NVDA" }, {}, profile(), [held]), "hedge_ban")).toBe(false);
  });
  test("one_alt: off by default; when set, a second alt across accounts is refused, majors are not", () => {
    const holder = acct({ id: "manual", source: "manual", positions: [{ coin: "LINK", side: "long", qty: 10, entry: 20, mark: 20, stop: 19 }] });
    const alt = { coin: "AVAX", entry: 40, stop: 38, targets: [46], market: { mid: 40.2, atr1h: 0.5 } };
    const on = profile({ locks: { oneAlt: true } });
    expect(fails(run(alt, {}, profile(), [holder]), "one_alt")).toBe(false);
    expect(by(run(alt, {}, profile(), [holder]), "one_alt").detail).toBe("off");
    expect(fails(run(alt, {}, on, [holder]), "one_alt")).toBe(true);
    expect(fails(run({}, {}, on, [holder]), "one_alt")).toBe(false);
  });
  test("unprotected_positions", () => {
    expect(fails(run({}, { positions: [{ coin: "ETH", side: "long", qty: 1, entry: 3_000, mark: 3_000, stop: null }] }), "unprotected_positions")).toBe(true);
    expect(fails(run({}, { pendingRiskUsd: Infinity }), "unprotected_positions")).toBe(true);
  });
  test("daily_halt: off by default; when set, half the daily limit used", () => {
    // equity 9850 = $150 down of the $300 limit
    expect(by(run({}, { equity: 9_850 }), "daily_halt").detail).toBe("off");
    const on = profile({ locks: { dailyHaltShare: 0.5 } });
    expect(fails(run({}, { equity: 9_850 }, on), "daily_halt")).toBe(true);
    expect(fails(run({}, { equity: 9_900 }, on), "daily_halt")).toBe(false);
  });
  test("daily_loss_room: the worst case must leave the buffer above the daily floor", () => {
    // 9760 equity: floor 9700, the worst case of this trade (about $80) leaves nothing
    expect(fails(run({}, { equity: 9_790, dayStartBalance: 10_000 }), "daily_loss_room")).toBe(true);
  });
  test("drawdown_floor_room: equity near the static floor", () => {
    const d = run({}, { equity: 9_540, balance: 9_540, dayStartBalance: 9_540, weekStartBalance: 9_540 });
    expect(fails(d, "drawdown_floor_room")).toBe(true);
    expect(fails(d, "daily_loss_room")).toBe(false);
  });
  test("both limits bind with no buffer set", () => {
    const bare = { ...profile(), desk: undefined, exec: undefined, api: undefined };
    expect(fails(run({}, { equity: 9_690, dayStartBalance: 10_000 }, bare), "daily_loss_room")).toBe(true);
    expect(fails(run({}, { equity: 9_390, balance: 9_390, dayStartBalance: 9_390 }, bare), "drawdown_floor_room")).toBe(true);
  });
  test("profit_target: reached means stop", () => expect(fails(run({}, { targetEquity: 10_000 }), "profit_target")).toBe(true));
  test("journal_day_stop and journal_week_stop in dollars; journal_day_losses off unless set", () => {
    expect(fails(run({}, { equity: 9_840 }), "journal_day_stop")).toBe(true); // 1.6% over 1.5%
    const two = [{ coin: "ETH", at: NOW - 300 * MIN }, { coin: "SOL", at: NOW - 280 * MIN }];
    expect(fails(run({}, { losses: two }), "journal_day_losses")).toBe(false);
    expect(by(run({}, { losses: two }), "journal_day_losses").detail).toBe("off");
    expect(fails(run({}, { losses: two }, profile({ locks: { maxLossesPerDay: 2 } })), "journal_day_losses")).toBe(true);
    expect(fails(run({}, { weekStartBalance: 10_400, equity: 10_000 }), "journal_week_stop")).toBe(true); // 4% over 3%
  });
  test("journal_cooldown: off by default; when set, a loss 10 minutes ago blocks", () => {
    const a = { losses: [{ coin: "ETH", at: NOW - 10 * MIN }] };
    expect(by(run({}, a), "journal_cooldown").detail).toBe("off");
    expect(fails(run({}, a, profile({ locks: { cooldownMin: 30 } })), "journal_cooldown")).toBe(true);
  });
  test("coin_cooldown: off by default; when set, only that coin", () => {
    const on = profile({ locks: { coinCooldownMin: 240 } });
    expect(fails(run({}, { losses: [{ coin: "BTC", at: NOW - 100 * MIN }] }), "coin_cooldown")).toBe(false);
    expect(fails(run({}, { losses: [{ coin: "BTC", at: NOW - 100 * MIN }] }, on), "coin_cooldown")).toBe(true);
    expect(fails(run({}, { losses: [{ coin: "BTC", at: NOW - 300 * MIN }] }, on), "coin_cooldown")).toBe(false);
    expect(fails(run({}, { losses: [{ coin: "ETH", at: NOW - 100 * MIN }] }, on), "coin_cooldown")).toBe(false);
  });
  test("probation", () => expect(fails(run({}, { probationUntil: NOW + MIN }), "probation")).toBe(true));
  test("size_valid", () => expect(fails(run({ stop: 101_000 }), "size_valid")).toBe(true));
  test("max_risk_per_trade holds the fee-in loss to the tightest risk limit", () => {
    const d = run();
    expect(by(d, "max_risk_per_trade").ok).toBe(true);
    expect(by(d, "max_risk_per_trade").limit).toBe(50);
  });
  test("open_risk_cap: another position already risks the account's 1%; the size shrinks to what is left", () => {
    const d = run({}, { positions: [{ coin: "ETH", side: "long", qty: 1, entry: 3_000, mark: 3_000, stop: 2_940 }] });
    // $60 open + about $50 here is over the $100 cap: the size is cut to the $40 left, so the check holds
    expect(by(d, "open_risk_cap").ok).toBe(true);
    expect(d.accepted && d.riskUsd).toBeLessThanOrEqual(40.01);
  });
  test("leverage_cap is re-checked on the sized notional", () => {
    const d = run();
    expect(by(d, "leverage_cap").ok).toBe(true);
    expect(by(d, "leverage_cap").limit).toBe(3);
  });
  test("position_size_cap, leverage_cap, max_risk_per_trade and open_risk_cap are post-conditions on the sized notional and risk", () => {
    const ctx = (over: object) => {
      const s = sizeIntent(intent(), acct(), profile());
      return { intent: intent(), account: acct(), profile: profile(), now: NOW, sizing: { ...s, ...over }, peers: [] };
    };
    expect(positionSizeCap(ctx({})).ok).toBe(true);
    expect(positionSizeCap(ctx({ notionalUsd: 2_000_000 })).ok).toBe(false);
    expect(leverageCap(ctx({ leverage: 3.5 })).ok).toBe(false);
    expect(maxRiskPerTrade(ctx({ riskWithFeesUsd: 51 })).ok).toBe(false);
    expect(openRiskCap(ctx({ riskUsd: 101 })).ok).toBe(false);
  });
  test("a position cap that the size runs into cuts the size instead (sizedBy position_cap, size_valid still holds)", () => {
    const d = run({}, {}, profile({ firm: { ...profile().firm, maxPositionUsdByCoin: { BTC: 1_000 } } }));
    expect(d.accepted).toBe(true);
    expect(d.accepted && d.sizedBy).toBe("position_cap");
  });
  test("min_order_size: a dust-sized rung", () => {
    // $0.50 of risk on an 8% stop is 0.00006 BTC, $6 of notional: under the $11 minimum
    const d = run({ stop: 92_000, targets: [130_000] }, { balance: 100, equity: 100, startBalance: 100, dayStartBalance: 100, weekStartBalance: 100 });
    expect(fails(d, "min_order_size")).toBe(true);
  });
  test("liquidation_buffer: a stop too far for the leverage the size needs", () => {
    // Breakout is fixed at 10x for BTC: a stop 6% away is outside 0.8 x half the margin distance (4%)
    const b = acct({ id: "b", source: "manual", firm: "breakout", plan: "pro" });
    const d = evaluate(intent({ stop: 94_000, targets: [112_000] }), b, defaultProfile("breakout", "pro"), NOW);
    expect(failedNames(d)).toContain("liquidation_buffer");
  });
  test("rung_count: off by default; when set, more rungs than allowed fail", () => {
    const ladder = Array.from({ length: 21 }, (_, k) => ({ price: 100_000 - k * 10, weight: 1 }));
    expect(fails(run({ entry: undefined, ladder }), "rung_count")).toBe(false);
    expect(fails(run({ entry: undefined, ladder }, {}, profile({ locks: { maxRungs: 20 } })), "rung_count")).toBe(true);
  });
  test("a check that throws becomes a failed result, not an exception", () => {
    const d = runChecks({ intent: intent(), account: acct(), profile: profile({ api: { ...profile().api!, sessionEnd: "09:00", timeZone: "Not/AZone" } }), now: NOW, sizing: sizeIntent(intent(), acct(), profile()), peers: [] });
    const c = d.find((x) => x.name === "session_window")!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain("could not run");
  });
});

describe("the tightest limit wins, and says whose it was", () => {
  const run = (a: Partial<AccountSnapshot>, p: RiskProfile) => evaluate(intent(), acct(a), p, NOW);

  test("tightest() picks the smallest cap or the largest floor, ties to the first listed", () => {
    expect(tightest("min", [{ source: "a", value: 3 }, { source: "b", value: 2 }, { source: "c", value: 2 }])!.source).toBe("b");
    expect(tightest("max", [{ source: "a", value: 1 }, { source: "b", value: 4 }, { source: "c", value: undefined }])!.source).toBe("b");
    expect(tightest("min", [{ source: "a", value: undefined }])).toBeNull();
    expect(wonBy(tightest("min", [{ source: "exec", value: 3 }, { source: "api", value: 5 }])!)).toBe("exec 3 won (also api 5)");
  });

  test("the drawdown floor: Pro's 5% beats the executor's 6%; Classic ties and the firm is named first", () => {
    const pro = evaluate(intent(), acct({ plan: "pro" }), defaultProfile("propr", "pro"), NOW);
    expect(by(pro, "drawdown_floor_room").detail).toContain("drawdown firm 5% won (also exec 6%, api 6%)");
    const classic = run({}, profile());
    expect(by(classic, "drawdown_floor_room").detail).toContain("drawdown firm 6% won");
  });

  test("the drawdown floor: a plan looser than the executor's copy is overruled by it", () => {
    // a firm that allows 8% still gets the executor's and the API's 6%
    const p = profile({ firm: { ...profile().firm, maxDdPct: 8 } });
    expect(by(run({}, p), "drawdown_floor_room").detail).toContain("drawdown exec 6% won (also firm 8%");
  });

  test("an account's own floor in dollars counts when it is higher", () => {
    const d = run({ floorUsd: 9_600 }, profile());
    expect(by(d, "drawdown_floor_room").detail).toContain("(account,");
  });

  test("the room buffer is the largest any path asks", () => {
    const d = run({}, profile());
    expect(by(d, "daily_loss_room").limit).toBe(100); // exec 1% of 10K, api 1%, desk 0.5% of size
    expect(by(d, "drawdown_floor_room").limit).toBe(150); // exec 1.5% of the start
    expect(by(d, "drawdown_floor_room").source).toBe("exec");
  });

  test("the R:R floor: only the journal's 1.2 is a floor; 2.3 is accepted at full size, 1.1 is refused", () => {
    const d = evaluate(intent({ targets: [103_700] }), acct(), profile(), NOW);
    expect(by(d, "min_rr").limit).toBe(1.2);
    expect(by(d, "min_rr").source).toBe("journal");
    expect(by(d, "min_rr").ok).toBe(true);
    expect(d.accepted).toBe(true);
    expect(d.accepted && d.rr).toBeGreaterThan(2);
    const low = evaluate(intent({ targets: [101_650] }), acct(), profile(), NOW);
    expect(low.accepted).toBe(false);
    expect(failedNames(low)).toContain("min_rr");
  });

  test("the leverage cap: the lowest of firm, executor, API and regime", () => {
    const d = evaluate(intent({ regimeMaxLeverage: 1 }), acct(), profile(), NOW);
    expect(by(d, "leverage_cap").source).toBe("regime");
    expect(by(d, "leverage_cap").limit).toBe(1);
  });

  test("the stop's maximum distance: the desk's 8% and the executor's 8% tie; a tighter desk wins", () => {
    const d = run({}, profile({ desk: { ...profile().desk!, maxStopPct: 1 } }));
    expect(by(d, "stop_distance_max_pct").source).toBe("desk");
    expect(by(d, "stop_distance_max_pct").ok).toBe(false);
  });

  test("the minimum order: the larger of the executor's and the API's", () => {
    const p = profile({ api: { ...profile().api!, minOrderUsd: 25 } });
    expect(by(run({}, p), "min_order_size").limit).toBe(25);
    expect(by(run({}, p), "min_order_size").source).toBe("api");
  });
});

describe("a refusal lists every failing check", () => {
  test("several things wrong at once are all named, none hidden behind the first", () => {
    const a = acct({
      mode: "auto",
      entriesToday: 3,
      positions: [
        { coin: "ETH", side: "long", qty: 1, entry: 3_000, mark: 3_000, stop: 2_900 },
        { coin: "SOL", side: "long", qty: 10, entry: 150, mark: 150, stop: null },
      ],
      losses: [{ coin: "BTC", at: NOW - 5 * MIN }],
    });
    const locked = profile({ locks: { maxEntriesPerDay: 2, maxOpenPositions: 2, cooldownMin: 30, coinCooldownMin: 240 } });
    const d = evaluate(intent({ targets: [102_000] }), a, locked, NOW);
    expect(d.accepted).toBe(false);
    if (d.accepted) return;
    const names = d.failed.map((c) => c.name);
    for (const n of ["trading_state", "max_entries_per_day", "max_open_positions", "unprotected_positions", "journal_cooldown", "coin_cooldown"]) expect(names).toContain(n);
    expect(d.reasons.length).toBe(d.failed.length);
    expect(d.reasons.every((r, k) => r.startsWith(`${d.failed[k]!.name}: `))).toBe(true);
    expect(d.checks.length).toBe(ALL_CHECKS.length);
    expect(d.skipped).toBe(false);
    // the size is still shown next to the reasons
    expect(d.sizing?.qty).toBeGreaterThan(0);
  });

  test("a trade with no usable size still runs every check", () => {
    const d = evaluate(intent({ stop: 101_000, targets: [] }), acct(), profile(), NOW);
    expect(d.accepted).toBe(false);
    if (d.accepted) return;
    expect(d.checks.length).toBe(ALL_CHECKS.length);
    expect(d.failed.map((c) => c.name)).toEqual(expect.arrayContaining(["stop_geometry", "targets_present", "size_valid"]));
  });
});

describe("loosened rules: R:R ramp, room shrink, market entries, locks off", () => {
  test("R:R 2.3 is accepted; R:R 1.6 is accepted at a reduced size; R:R 1.1 is refused", () => {
    const full = evaluate(intent({ targets: [103_700] }), acct(), profile(), NOW);
    expect(full.accepted).toBe(true);
    expect(full.accepted && full.riskUsd).toBeGreaterThan(40);
    const mid = evaluate(intent({ targets: [102_700] }), acct(), profile(), NOW);
    expect(mid.accepted).toBe(true);
    if (!mid.accepted || !full.accepted) return;
    expect(mid.rr).toBeLessThan(2);
    expect(mid.riskUsd).toBeLessThan(full.riskUsd);
    expect(mid.warnings.join(" ")).toContain("size");
    expect(evaluate(intent({ targets: [101_650] }), acct(), profile(), NOW).accepted).toBe(false);
  });

  test("a room shortfall shrinks the size and names the limit; the order is accepted", () => {
    // $10K Classic: daily floor 9700 (+$100 buffer), drawdown floor 9400 (+$150 buffer)
    const full = evaluate(intent(), acct(), profile(), NOW);
    expect(full.accepted && full.shrink).toBeNull();
    const daily = evaluate(intent(), acct({ equity: 9_860 }), profile(), NOW);
    expect(daily.accepted).toBe(true);
    if (!daily.accepted || !full.accepted) return;
    expect(daily.shrink!.by).toContain("daily floor");
    expect(daily.riskUsd).toBeLessThan(full.riskUsd);
    expect(daily.budgetSource).toContain("room");
    expect(daily.warnings.join(" ")).toContain("size cut");
    expect(by(daily, "daily_loss_room").ok).toBe(true);
    // equity 9600 with the day starting there: only the drawdown floor (9400 + $150) binds
    const dd = evaluate(intent(), acct({ equity: 9_600, balance: 9_600, dayStartBalance: 9_600, weekStartBalance: 9_600 }), profile(), NOW);
    expect(dd.accepted).toBe(true);
    if (!dd.accepted) return;
    expect(dd.shrink!.by).toContain("drawdown floor");
    expect(dd.shrink!.toRiskUsd).toBeLessThan(dd.shrink!.fromRiskUsd);
    expect(by(dd, "drawdown_floor_room").ok).toBe(true);
  });

  test("a shrink that lands under the $11 minimum order is refused, with the shrink in the reason", () => {
    // equity 9550.1: ten cents of worst case fit above the drawdown floor and its buffer
    const d = evaluate(intent(), acct({ equity: 9_550.1, balance: 9_550.1, dayStartBalance: 9_550.1, weekStartBalance: 9_550.1 }), profile(), NOW);
    expect(d.accepted).toBe(false);
    if (d.accepted) return;
    expect(failedNames(d)).toContain("min_order_size");
    expect(by(d, "min_order_size").detail).toContain("cut to fit the room");
    expect(d.sizing?.shrink?.by).toContain("drawdown floor");
  });

  test("the open-risk cap shrinks the size to what is left of it", () => {
    const d = evaluate(intent(), acct({ positions: [{ coin: "ETH", side: "short", qty: 1, entry: 3_000, mark: 3_000, stop: 3_080 }] }), profile(), NOW);
    expect(d.accepted).toBe(true);
    if (!d.accepted) return;
    expect(d.shrink!.by).toContain("open-risk cap");
    expect(d.riskUsd).toBeLessThanOrEqual(20 + 0.01); // $100 cap less the $80 open
    expect(by(d, "open_risk_cap").ok).toBe(true);
  });

  describe("the cap on one direction", () => {
    const eth = (side: "long" | "short", risk: number) => ({ coin: "ETH", side, qty: 1, entry: 3_000, mark: 3_000, stop: side === "long" ? 3_000 - risk : 3_000 + risk });
    test("a second long is cut to what is left of it; the same trade beside a short is not", () => {
      const d = evaluate(intent(), acct({ positions: [eth("long", 50)] }), profile(), NOW);
      if (!d.accepted) throw new Error("refused");
      expect(d.shrink!.by).toContain("same-direction cap");
      expect(d.riskUsd).toBeLessThanOrEqual(25 + 0.01); // $75 cap less the $50 open
      expect(by(d, "same_side_risk_cap").ok).toBe(true);
      const h = evaluate(intent(), acct({ positions: [eth("short", 50)] }), profile(), NOW);
      expect(h.accepted && h.shrink).toBeNull();
    });
    test("none left: refused", () => {
      expect(evaluate(intent(), acct({ positions: [eth("long", 75)] }), profile(), NOW).accepted).toBe(false);
    });
    test("resting entries count on their own side, and on both when their risk is not known", () => {
      const a = acct({ pendingEntries: 2, pendingRiskUsd: 60, resting: [{ coin: "SOL", side: "short", riskUsd: 40 }, { coin: "ETH", side: "long", riskUsd: 20 }] });
      expect([sameSideRiskUsd(a, "long"), sameSideRiskUsd(a, "short")]).toEqual([20, 40]);
      expect(sameSideRiskUsd({ ...a, resting: [{ coin: "SOL", side: "short" }] }, "long")).toBe(60);
    });
    test("limits saved before it existed: three quarters of the open-risk cap, never under one full trade, never over the cap", () => {
      const of = (x: object) => cleanLimits(x).sameSideRisk;
      expect([of({}), of({ openRisk: 2 }), of({ openRisk: 0.5 }), of({ openRisk: 1, riskPropr: 1 }), of({ openRisk: 1, sameSideRisk: 3 })]).toEqual([0.75, 1.5, 0.5, 1, 1]);
    });
  });

  test("a market entry is accepted, with a note that limit is preferred", () => {
    const d = evaluate(intent({ entry: undefined, orderType: "market" }), acct(), profile(), NOW);
    expect(d.accepted).toBe(true);
    if (!d.accepted) return;
    expect(by(d, "entry_order_type").note).toContain("limit is preferred");
    expect(d.warnings.some((w) => w.includes("limit is preferred"))).toBe(true);
  });

  test("a missing stop is refused", () => {
    const d = evaluate(intent({ stop: undefined as unknown as number }), acct(), profile(), NOW);
    expect(d.accepted).toBe(false);
    expect(failedNames(d)).toContain("stop_present");
  });

  test("the default profile has every lock off; each is enforced once set", () => {
    const p = defaultProfile("propr", "classic");
    expect(p.locks).toBeUndefined();
    const busy = acct({
      entriesToday: 10, pendingEntries: 5,
      positions: [{ coin: "ETH", side: "long", qty: 0.1, entry: 3_000, mark: 3_000, stop: 2_940 }],
      losses: [{ coin: "BTC", at: NOW - 5 * MIN }, { coin: "SOL", at: NOW - 10 * MIN }],
    });
    const off = evaluate(intent(), busy, p, NOW);
    for (const n of ["max_open_positions", "max_entries_per_day", "journal_day_losses", "one_alt", "rung_count", "journal_cooldown", "coin_cooldown", "daily_halt"]) {
      expect(by(off, n).ok).toBe(true);
      expect(by(off, n).detail).toBe("off");
    }
    const on = evaluate(intent(), busy, { ...p, locks: { maxOpenPositions: 2, maxEntriesPerDay: 3, maxLossesPerDay: 2, cooldownMin: 30, coinCooldownMin: 240 } }, NOW);
    expect(failedNames(on)).toEqual(expect.arrayContaining(["max_open_positions", "max_entries_per_day", "journal_day_losses", "journal_cooldown", "coin_cooldown"]));
  });
});

describe("evaluateAll", () => {
  const propr = acct({ id: "propr-10k", mode: "dry" });
  const manual = acct({
    id: "breakout-25k", source: "manual", firm: "breakout", plan: "pro", mode: "approve",
    balance: 25_000, equity: 25_000, startBalance: 25_000, dayStartBalance: 25_000, weekStartBalance: 25_000,
  });
  const live = (p: RiskProfile): RiskProfile => ({ ...p, switches: { tradingEnabled: true, killed: false } });
  const profiles = { "propr-10k": live(defaultProfile("propr", "classic")), "breakout-25k": live(defaultProfile("breakout", "pro")) };

  test("a Propr account and a manual account with different balances get different sizes and actions", () => {
    const out = evaluateAll(intent(), [propr, manual], profiles, NOW);
    const p = out[0]!;
    const m = out[1]!;
    expect(p.accepted).toBe(true);
    expect(m.accepted).toBe(true);
    if (!p.accepted || !m.accepted) return;
    expect(p.accountId).toBe("propr-10k");
    expect(m.accountId).toBe("breakout-25k");
    expect(p.action).toBe("dry_run");
    expect(m.action).toBe("propose");
    expect(p.riskUsd).toBeLessThan(50);
    expect(m.riskUsd).toBeLessThan(125);
    expect(m.riskUsd).toBeGreaterThan(2.4 * p.riskUsd);
    expect(m.qty).toBeGreaterThan(2.4 * p.qty);
    expect(m.budgetUsd).toBe(125);
    expect(p.budgetUsd).toBe(50);
    // Breakout's leverage is fixed by the firm; Propr's is chosen
    expect(m.setLeverage).toBe(10);
    expect(p.setLeverage).toBe(1);
  });

  test("an inactive account is skipped and says why; an account with no profile is never sized on a guess", () => {
    const gone = acct({ id: "breached", active: false });
    const nameless = acct({ id: "no-profile" });
    const out = evaluateAll(intent(), [propr, gone, nameless], profiles, NOW);
    expect(out.map((d) => d.accountId)).toEqual(["propr-10k", "breached", "no-profile"]);
    expect(out[1]!.accepted).toBe(false);
    expect(out[1]!.accepted === false && out[1]!.skipped).toBe(true);
    expect(out[1]!.accepted === false && out[1]!.reasons[0]).toContain("not active");
    expect(out[2]!.accepted === false && out[2]!.skipped).toBe(true);
    expect(out[2]!.accepted === false && out[2]!.reasons[0]).toContain("no risk profile");
  });

  test("profiles may be a function, or a '*' fallback", () => {
    const f = evaluateAll(intent(), [propr, manual], (a) => profiles[a.id as keyof typeof profiles], NOW);
    expect(f.every((d) => d.accepted)).toBe(true);
    const star = evaluateAll(intent(), [propr], { "*": profiles["propr-10k"] }, NOW);
    expect(star[0]!.accepted).toBe(true);
  });

  test("each account sees the others: one account's opposite position bans the hedge on the rest", () => {
    const hedge = acct({ id: "breakout-25k", source: "manual", firm: "breakout", plan: "pro", balance: 25_000, equity: 25_000, startBalance: 25_000, dayStartBalance: 25_000, weekStartBalance: 25_000, positions: [{ coin: "BTC", side: "short", qty: 0.1, entry: 101_000, mark: 100_000, stop: 103_000 }] });
    const [p] = evaluateAll(intent(), [propr, hedge], profiles, NOW);
    expect(p!.accepted).toBe(false);
    expect(failedNames(p!)).toContain("hedge_ban");
  });

  test("an account's own result does not depend on the order of the list", () => {
    const [a1] = evaluateAll(intent(), [propr, manual], profiles, NOW);
    const [, a2] = evaluateAll(intent(), [manual, propr], profiles, NOW);
    expect(JSON.stringify(a1)).toBe(JSON.stringify(a2));
  });
});
