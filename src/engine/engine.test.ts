// The execution engine (src/engine): sizing math, every check, tightest-limit-wins, full failure lists, per-account sizes.
import { describe, expect, test } from "bun:test";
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
    const s = sizeIntent(intent(), acct({ balance: 10_000, equity: 9_800 }), profile());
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
  });
  test("stop_distance_min_pct and _max_pct", () => {
    expect(fails(run({ stop: 99_800 }), "stop_distance_min_pct")).toBe(true); // 0.2% under the 0.3%
    expect(fails(run({ stop: 90_000, targets: [120_000] }), "stop_distance_max_pct")).toBe(true); // 10% over 8%
  });
  test("stop_distance_min_atr (desk) and a missing ATR", () => {
    expect(fails(run({ market: { mid: 100_200, atr1h: 2_000 } }), "stop_distance_min_atr")).toBe(true);
    expect(fails(run({ market: { mid: 100_200 } }), "stop_distance_min_atr")).toBe(true);
  });
  test("entry_order_type: the API refuses market entries", () => expect(fails(run({ entry: undefined, orderType: "market" }), "entry_order_type")).toBe(true));
  test("entry_distance: rungs must rest and not be a wish", () => {
    expect(fails(run({ entry: 100_300 }), "entry_distance")).toBe(true); // through the mid
    expect(fails(run({ entry: 96_000, stop: 94_000, targets: [102_000] }), "entry_distance")).toBe(true); // 4.2% away over 4%
  });
  test("entry_drift: the price has run from the scan", () => {
    expect(fails(run({ scanEntry: 99_000 }), "entry_drift")).toBe(true); // 1200 / 600 = 2 ATR over 0.3
    expect(fails(run({ scanEntry: 100_100 }), "entry_drift")).toBe(false);
  });
  test("min_rr: below the floor fails", () => expect(fails(run({ targets: [102_000] }), "min_rr")).toBe(true));
  test("max_open_positions counts pending entries too", () => {
    const pos = (coin: string) => ({ coin, side: "long" as const, qty: 1, entry: 100, mark: 100, stop: 95 });
    expect(fails(run({}, { positions: [pos("ETH"), pos("SOL")] }), "max_open_positions")).toBe(true);
    expect(fails(run({}, { positions: [pos("ETH")], pendingEntries: 1 }), "max_open_positions")).toBe(true);
    expect(fails(run({}, { positions: [pos("ETH")] }), "max_open_positions")).toBe(false);
  });
  test("max_entries_per_day", () => expect(fails(run({}, { entriesToday: 2 }), "max_entries_per_day")).toBe(true));
  test("same_coin: an open position or a resting entry", () => {
    expect(fails(run({}, { positions: [{ coin: "BTC", side: "long", qty: 0.01, entry: 99_000, mark: 100_000, stop: 97_000 }] }), "same_coin")).toBe(true);
    expect(fails(run({}, { working: ["btc"] }), "same_coin")).toBe(true);
  });
  test("hedge_ban looks at the other accounts too", () => {
    const other = acct({ id: "manual", source: "manual", positions: [{ coin: "BTC", side: "short", qty: 0.1, entry: 101_000, mark: 100_000, stop: 103_000 }] });
    expect(fails(run({}, {}, profile(), [other]), "hedge_ban")).toBe(true);
  });
  test("one_alt: a second alt across accounts is refused, majors are not", () => {
    const holder = acct({ id: "manual", source: "manual", positions: [{ coin: "LINK", side: "long", qty: 10, entry: 20, mark: 20, stop: 19 }] });
    const alt = { coin: "AVAX", entry: 40, stop: 38, targets: [46], market: { mid: 40.2, atr1h: 0.5 } };
    expect(fails(run(alt, {}, profile(), [holder]), "one_alt")).toBe(true);
    expect(fails(run({}, {}, profile(), [holder]), "one_alt")).toBe(false);
  });
  test("unprotected_positions", () => {
    expect(fails(run({}, { positions: [{ coin: "ETH", side: "long", qty: 1, entry: 3_000, mark: 3_000, stop: null }] }), "unprotected_positions")).toBe(true);
    expect(fails(run({}, { pendingRiskUsd: Infinity }), "unprotected_positions")).toBe(true);
  });
  test("daily_halt: half the daily limit used", () => {
    // equity 9850 = $150 down of the $300 limit
    expect(fails(run({}, { equity: 9_850 }), "daily_halt")).toBe(true);
    expect(fails(run({}, { equity: 9_900 }), "daily_halt")).toBe(false);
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
  test("profit_target: reached means stop", () => expect(fails(run({}, { targetEquity: 10_000 }), "profit_target")).toBe(true));
  test("journal_day_stop, journal_day_losses, journal_week_stop", () => {
    expect(fails(run({}, { equity: 9_840 }), "journal_day_stop")).toBe(true); // 1.6% over 1.5%
    const two = [{ coin: "ETH", at: NOW - 300 * MIN }, { coin: "SOL", at: NOW - 280 * MIN }];
    expect(fails(run({}, { losses: two }), "journal_day_losses")).toBe(true);
    expect(fails(run({}, { weekStartBalance: 10_400, equity: 10_000 }), "journal_week_stop")).toBe(true); // 4% over 3%
  });
  test("journal_cooldown: a loss 10 minutes ago", () => expect(fails(run({}, { losses: [{ coin: "ETH", at: NOW - 10 * MIN }] }), "journal_cooldown")).toBe(true));
  test("coin_cooldown: only that coin, 4 hours", () => {
    expect(fails(run({}, { losses: [{ coin: "BTC", at: NOW - 100 * MIN }] }), "coin_cooldown")).toBe(true);
    expect(fails(run({}, { losses: [{ coin: "BTC", at: NOW - 300 * MIN }] }), "coin_cooldown")).toBe(false);
    expect(fails(run({}, { losses: [{ coin: "ETH", at: NOW - 100 * MIN }] }), "coin_cooldown")).toBe(false);
  });
  test("probation", () => expect(fails(run({}, { probationUntil: NOW + MIN }), "probation")).toBe(true));
  test("size_valid", () => expect(fails(run({ stop: 101_000 }), "size_valid")).toBe(true));
  test("max_risk_per_trade holds the fee-in loss to the tightest risk limit", () => {
    const d = run();
    expect(by(d, "max_risk_per_trade").ok).toBe(true);
    expect(by(d, "max_risk_per_trade").limit).toBe(50);
  });
  test("open_risk_cap: another position already risks the account's 1%", () => {
    const d = run({}, { positions: [{ coin: "ETH", side: "long", qty: 1, entry: 3_000, mark: 3_000, stop: 2_940 }] });
    expect(by(d, "open_risk_cap").ok).toBe(false); // $60 open + about $50 here is over the $100 cap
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
  test("rung_count: more rungs than the API allows", () => {
    const ladder = Array.from({ length: 21 }, (_, k) => ({ price: 100_000 - k * 10, weight: 1 }));
    expect(fails(run({ entry: undefined, ladder }), "rung_count")).toBe(true);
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

  test("entries a day: the executor's 2 beats the desk's 3", () => {
    const d = run({ entriesToday: 2 }, profile());
    expect(by(d, "max_entries_per_day").source).toBe("exec");
    expect(by(d, "max_entries_per_day").limit).toBe(2);
    expect(by(d, "max_entries_per_day").ok).toBe(false);
    // take the executor's block away and the desk's 3 binds
    const d2 = run({ entriesToday: 2 }, profile({ exec: undefined }));
    expect(by(d2, "max_entries_per_day").limit).toBe(3);
    expect(by(d2, "max_entries_per_day").source).toBe("desk");
    expect(by(d2, "max_entries_per_day").ok).toBe(true);
  });

  test("open positions: whichever cap is lower", () => {
    const a = profile();
    expect(by(run({}, { ...a, desk: { ...a.desk!, maxOpenTrades: 4 }, exec: { ...a.exec!, maxOpenPositions: 1 } }), "max_open_positions").source).toBe("exec");
    expect(by(run({}, { ...a, desk: { ...a.desk!, maxOpenTrades: 1 }, exec: { ...a.exec!, maxOpenPositions: 4 } }), "max_open_positions").source).toBe("desk");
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

  test("the R:R floor: the executor's 2.5 beats the journal's 1.2, and a trade at 2.3 is refused", () => {
    const d = evaluate(intent({ targets: [103_700] }), acct(), profile(), NOW);
    expect(by(d, "min_rr").limit).toBe(2.5);
    expect(by(d, "min_rr").source).toBe("exec");
    expect(by(d, "min_rr").ok).toBe(false);
    const j = evaluate(intent({ targets: [103_700] }), acct(), profile({ exec: undefined }), NOW);
    expect(by(j, "min_rr").limit).toBe(1.2);
    expect(by(j, "min_rr").ok).toBe(true);
  });

  test("the coin lock: the desk's 240 minutes and the journal's 4 hours agree; a longer journal lock wins", () => {
    const p = profile({ journal: { ...profile().journal!, coinCooldownHours: 6 } });
    const d = run({ losses: [{ coin: "BTC", at: NOW - 300 * MIN }] }, p);
    expect(by(d, "coin_cooldown").source).toBe("journal");
    expect(by(d, "coin_cooldown").limit).toBe(360);
    expect(by(d, "coin_cooldown").ok).toBe(false);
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
    const d = evaluate(intent({ targets: [102_000] }), a, profile(), NOW);
    expect(d.accepted).toBe(false);
    if (d.accepted) return;
    const names = d.failed.map((c) => c.name);
    for (const n of ["trading_state", "max_entries_per_day", "max_open_positions", "unprotected_positions", "journal_cooldown", "coin_cooldown", "min_rr"]) expect(names).toContain(n);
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
