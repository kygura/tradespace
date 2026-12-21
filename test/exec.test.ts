import { MemoryKv } from "../src/journal/store.ts";
import { setMode } from "../src/engine/modes.ts";

/** A store with the Propr test account (urn:prp-account:TEST) on auto: the executor sends only for such an account. */
async function autoKv() {
  const kv = new MemoryKv();
  await setMode(kv, 0, "propr-test", "auto");
  return kv;
}
import { describe, expect, test } from "bun:test";
import { convictionScore, DEFAULT_EXEC, execConfigFromEnv } from "../src/exec/config.ts";
import { countEntriesToday, estimateDayStart, ladderRequests, pendingLadderRisk, readAccount, resolveMode, runExecutor, sweepLadders } from "../src/exec/execute.ts";
import { executionItems, renderExecution } from "../src/exec/format.ts";
import { accountReasons, floorQty, ladderEdge, longShotReasons, openRisk, planOrder, roundPx } from "../src/exec/guards.ts";
import { ProprClient, proprBaseUrl, scrub } from "../src/exec/propr.ts";
import { fillsSince, readPropr } from "../src/journal/propr-sync.ts";
import type { AccountSnapshot } from "../src/exec/types.ts";
import { LADDER_ID_BUCKET_MS, idBucket, isLadderId, isUlid, ladderId, ulid, ulidTime } from "../src/exec/ulid.ts";
import type { Features, Idea, Report } from "../src/types.ts";

const NOW = Date.UTC(2026, 10, 14, 9, 13);
const KEY = "pk_live_TESTKEY_never_print_me";

const feats = (over: Partial<Features> = {}): Features => ({
  mark: 68918,
  ret4hPct: -0.9,
  ret24hPct: -4.1,
  ret4hZ: -1.7,
  ret24hZ: -3.0,
  rangeZ: -5.0,
  range72h: { lo: 66000, hi: 76000, mid: 73500 },
  hi24h: 72000,
  lo24h: 67500,
  atr1h: 600,
  fundingApr: 11,
  fundingZ: 0,
  fundingSpreadApr: null,
  oiChg4h: 0.006,
  oiChg24h: -0.055,
  oiChg4hZ: null,
  oiSource: "okx",
  regime: "long_liquidation",
  dayVolumeUsd: 3e9,
  oiUsd: 2e9,
  ...over,
});

// Today's first live idea from the radar (13 Nov 17:58 UTC sample), R:R 2.54.
const idea = (over: Partial<Idea> = {}): Idea => ({
  coin: "BTC",
  side: "long",
  setup: "fade_extension",
  thesis: "",
  entry: 68918,
  stop: 67116,
  target: 73500,
  rr: 2.54,
  invalidation: "",
  signals: [{ kind: "price_deviation", source: "price", z: -5.0, text: "Extreme move" }],
  score: 6.34,
  ...over,
});

const acct = (over: Partial<AccountSnapshot> = {}): AccountSnapshot => ({
  source: "simulated",
  accountId: "urn:prp-account:TEST",
  startingBalance: 25_000,
  balance: 25_000,
  equity: 25_000,
  dayStartBalance: 25_000,
  positions: [],
  entriesToday: 0,
  pendingRisk: 0,
  working: [],
  firmLeverage: { defaultMax: 2, overrides: { BTC: 10, ETH: 10, SOL: 10 } },
  ...over,
});

// One rung = the single-entry sizing; the ladder default is tested on its own below.
const SINGLE = { ...DEFAULT_EXEC, ladder: { ...DEFAULT_EXEC.ladder, rungs: 1 } };
const plan = (over: Partial<Parameters<typeof planOrder>[0]> = {}) =>
  planOrder({ idea: idea(), features: feats(), livePx: 68918, szDecimals: 5, account: acct(), cfg: SINGLE, ...over });
const ladder = (over: Partial<Parameters<typeof planOrder>[0]> = {}) =>
  planOrder({ idea: idea({ zone: 67500 }), features: feats(), livePx: 68918, szDecimals: 5, account: acct(), cfg: DEFAULT_EXEC, ...over });

// No Propr key: a simulated account needs a named size (there is no default account to size against).
const SIM = { PROPR_SIM_BALANCE: "25000" };

describe("mode", () => {
  test("dry run unless TRADING_ENABLED=true with both key and account id", () => {
    expect(resolveMode({}).mode).toBe("dry_run");
    expect(resolveMode({ PROPR_API_KEY: KEY, PROPR_ACCOUNT_ID: "a" }).mode).toBe("dry_run");
    expect(resolveMode({ TRADING_ENABLED: "true", PROPR_API_KEY: KEY }).mode).toBe("dry_run");
    expect(resolveMode({ TRADING_ENABLED: "false", PROPR_API_KEY: KEY, PROPR_ACCOUNT_ID: "a" }).mode).toBe("dry_run");
    expect(resolveMode({ PROPR_LIVE: "true", PROPR_API_KEY: KEY, PROPR_ACCOUNT_ID: "a" }).mode).toBe("dry_run");
    expect(resolveMode({ TRADING_ENABLED: "true", PROPR_API_KEY: KEY, PROPR_ACCOUNT_ID: "a" }).mode).toBe("live");
  });
  test("the kill switch beats the live flag", () => {
    expect(resolveMode({ PROPR_KILL: "true", TRADING_ENABLED: "true", PROPR_API_KEY: KEY, PROPR_ACCOUNT_ID: "a" }).mode).toBe("killed");
  });
  test("overrides are clamped", () => {
    const c = execConfigFromEnv({ PROPR_RISK_PCT: "5", PROPR_MAX_ENTRIES_PER_DAY: "50", PROPR_MAX_OPEN_POSITIONS: "-3" });
    expect(c.risk.riskPct).toBe(1);
    expect(c.risk.maxEntriesPerDay).toBe(3);
    expect(c.risk.maxOpenPositions).toBe(0);
  });
});

describe("long-shot filter", () => {
  test("today's BTC idea qualifies", () => {
    expect(longShotReasons(idea(), feats(), DEFAULT_EXEC)).toEqual([]);
  });
  test("mild, low R:R, repeated or thin ideas do not", () => {
    expect(longShotReasons(idea({ signals: [{ kind: "price_deviation", source: "price", z: 2.2, text: "" }] }), feats(), DEFAULT_EXEC).join()).toContain("not extreme");
    expect(longShotReasons(idea({ rr: 2.1 }), feats(), DEFAULT_EXEC).join()).toContain("R:R");
    expect(longShotReasons(idea({ repeat: true }), feats(), DEFAULT_EXEC).join()).toContain("already sent");
    expect(longShotReasons(idea(), feats({ oiUsd: 5e6 }), DEFAULT_EXEC).join()).toContain("open interest");
  });
});

describe("sizing and per-trade guards", () => {
  test("risk is 0.5% of the balance and the bracket keeps its levels", () => {
    const { plan: p, reasons } = plan();
    expect(reasons).toEqual([]);
    // $125 risk over a $1,802 stop = 0.06936 BTC, floored to 5 decimals.
    expect(p!.qty).toBe(0.06936);
    expect(p!.riskUsd).toBeLessThanOrEqual(125);
    expect(p!.riskUsd).toBeGreaterThan(124);
    expect(p!.stop).toBe(67116);
    expect(p!.target).toBe(73500);
    expect(p!.leverage).toBeLessThan(0.2);
  });
  test("leverage cap shrinks the size instead of letting it through", () => {
    const { plan: p } = plan({ idea: idea({ coin: "LIT", stop: 68900, target: 73500 }), livePx: 69000, account: acct({ firmLeverage: { defaultMax: 2, overrides: {} } }), cfg: { ...SINGLE, risk: { ...DEFAULT_EXEC.risk, minStopPct: 0.01, maxDriftAtr: 10 } } });
    expect(p!.notionalUsd).toBeLessThanOrEqual(2 * 25_000);
  });
  test("a price that ran away from the scan is skipped", () => {
    expect(plan({ livePx: 68918 + 400 }).reasons.join()).toContain("ATR since the scan");
  });
  test("a stop on the wrong side of the live price is refused", () => {
    expect(plan({ livePx: 67000, features: feats({ atr1h: 10_000 }) }).reasons.join()).toContain("wrong side");
  });
  test("tiny stops and R:R that decayed at the live price are refused", () => {
    expect(plan({ idea: idea({ stop: 68800 }) }).reasons.join()).toContain("under 0.3%");
    expect(plan({ livePx: 69150 }).reasons.join()).toContain("at the live price");
  });
  test("near the daily-loss floor nothing is sized through", () => {
    // Day start 25,000, floor 24,250, buffer 250: equity 24,560 leaves 310, a $125 trade at 1.5x slip eats it.
    const r = plan({ account: acct({ equity: 24_560, balance: 24_560 }) }).reasons.join();
    expect(r).toContain("daily-loss limit");
  });
  test("near the static drawdown floor nothing is sized through", () => {
    // Floor 23,500 + 375 buffer; a fresh day at 24,000 passes the daily check but not this one.
    const r = plan({ account: acct({ equity: 24_000, balance: 24_000, dayStartBalance: 24_000 }) }).reasons.join();
    expect(r).toContain("max drawdown");
  });
  test("same coin already open is refused (no merging, no hedge)", () => {
    const r = plan({ account: acct({ positions: [{ coin: "BTC", side: "short", qty: 0.01, entry: 70000, mark: 68918, stop: 71000 }] }) }).reasons.join();
    expect(r).toContain("already open");
  });
});

describe("leverage and conviction", () => {
  const tight = idea({ stop: 68704, target: 75000, rr: 29 });
  test("Propr's 10x is reachable, never past it", () => {
    expect(execConfigFromEnv({ PROPR_MAX_LEVERAGE: "25" }).risk.maxLeverage).toBe(10);
    expect(execConfigFromEnv({ PROPR_MAX_LEVERAGE: "0.2" }).risk.maxLeverage).toBe(1);
    expect(execConfigFromEnv({}).risk.maxLeverage).toBe(3);
    const c = execConfigFromEnv({ PROPR_HIGH_CONVICTION_RISK_PCT: "3", PROPR_HIGH_CONVICTION_LEVERAGE: "12", PROPR_HIGH_CONVICTION_SIGMA: "1" });
    expect(c.conviction).toEqual({ minSurprise: 3.5, minRR: 5, riskPct: 1, maxLeverage: 10 });
  });
  test("a tight stop at 1% risk is held at the 3x ceiling, and reaches 3.3x with a 10x ceiling", () => {
    const k = { ...DEFAULT_EXEC.risk, riskPct: 1 };
    const at3 = plan({ idea: tight, cfg: { ...SINGLE, risk: k } }).plan!;
    expect(at3.sizedBy).toBe("ceiling");
    expect(at3.leverage).toBeLessThanOrEqual(3);
    const at10 = plan({ idea: tight, cfg: { ...SINGLE, risk: { ...k, maxLeverage: 10 } } }).plan!;
    expect(at10.sizedBy).toBe("risk");
    expect(at10.leverage).toBeGreaterThan(3.2);
  });
  test("the firm's own cap for the coin still binds under a 10x ceiling", () => {
    const p = plan({ idea: tight, account: acct({ firmLeverage: { defaultMax: 2, overrides: {} } }), cfg: { ...SINGLE, risk: { ...DEFAULT_EXEC.risk, riskPct: 1, maxLeverage: 10 } } }).plan!;
    expect(p.sizedBy).toBe("ceiling");
    expect(p.leverage).toBeLessThanOrEqual(2);
  });
  const full = idea({ target: 78000, signals: [{ kind: "price_deviation", source: "price", z: -6.5, text: "Extreme move" }] });
  const conv = { ...DEFAULT_EXEC.conviction, riskPct: 1, maxLeverage: 10 };
  test("conviction scores σ and R:R from the filter's minimum to full", () => {
    expect(convictionScore(DEFAULT_EXEC, 3, 2.5)).toBe(0);
    expect(convictionScore(DEFAULT_EXEC, 6, 5)).toBe(1);
    expect(convictionScore(DEFAULT_EXEC, 9, 9)).toBe(1);
    expect(convictionScore(DEFAULT_EXEC, 4.5, 2.5)).toBe(0.25);
    expect(plan({ idea: full }).plan!.conviction).toBe(1);
    expect(plan().plan!.conviction).toBeCloseTo(0.34, 2);
  });
  test("risk and leverage slide from the base to the full-conviction values", () => {
    const hi = plan({ idea: full, cfg: { ...SINGLE, conviction: conv } }).plan!;
    expect(hi.riskPct).toBe(1);
    expect(hi.proprLeverage).toBe(10);
    const mid = plan({ idea: idea({ target: 75000 }), cfg: { ...SINGLE, conviction: conv } }).plan!;
    expect(mid.conviction).toBeCloseTo(0.51, 2);
    expect(mid.riskPct).toBeCloseTo(0.76, 2);
    expect(mid.proprLeverage).toBe(7);
    const base = plan({ idea: idea({ signals: [{ kind: "price_deviation", source: "price", z: -3, text: "x" }] }), cfg: { ...SINGLE, conviction: conv } }).plan!;
    expect(base.riskPct).toBeCloseTo(0.5 + 0.5 * base.conviction, 1);
  });
  test("the firm's cap still holds Propr's setting under full conviction", () => {
    const p = plan({ idea: { ...full, coin: "LIT" }, account: acct({ firmLeverage: { defaultMax: 2, overrides: {} } }), cfg: { ...SINGLE, conviction: conv } }).plan!;
    expect(p.proprLeverage).toBe(2);
  });
  test("with nothing set, conviction changes nothing: base risk and the default leverage", () => {
    const p = plan({ idea: full }).plan!;
    expect(p.conviction).toBe(1);
    expect(p.riskPct).toBe(0.5);
    expect(p.riskUsd).toBeLessThanOrEqual(125);
    expect(p.proprLeverage).toBe(3);
  });
  test("conviction lifts the ladder leverage you set toward the full-conviction level", () => {
    const L = { ...DEFAULT_EXEC.ladder, rungs: 1, leverage: { mode: "total" as const, x: 0.1, byCoin: {} } };
    const lo = plan({ cfg: { ...SINGLE, ladder: L } }).plan!;
    const hi = plan({ idea: full, cfg: { ...SINGLE, ladder: L, conviction: { ...DEFAULT_EXEC.conviction, maxLeverage: 10 } } }).plan!;
    expect(lo.sizedBy).toBe("leverage");
    expect(lo.leverage).toBeLessThanOrEqual(0.1);
    expect(hi.sizedBy).toBe("risk");
  });
  test("PROPR_LEVERAGE sets the default leverage", () => {
    expect(execConfigFromEnv({ PROPR_LEVERAGE: "2" }).risk.maxLeverage).toBe(2);
  });
});

describe("ladder", () => {
  test("five equal rungs from the live price to the 24h low, same $125 at risk if all fill", () => {
    const { plan: p, reasons } = ladder();
    expect(reasons).toEqual([]);
    expect(p!.rungs.map((r) => r.px)).toEqual([68918, 68564, 68209, 67855, 67500]);
    expect(new Set(p!.rungs.map((r) => r.qty))).toEqual(new Set([0.02286]));
    expect(p!.rungs.map((r) => r.market)).toEqual([true, false, false, false, false]);
    expect(p!.qty).toBe(0.1143);
    expect(p!.riskUsd).toBeLessThanOrEqual(125);
    expect(p!.riskUsd).toBeGreaterThan(124);
    expect(p!.stop).toBe(67116);
    expect(p!.avgEntry).toBe(68209);
    expect(p!.rrAvg).toBeGreaterThan(p!.rr);
  });
  test("the last rung keeps room before the stop", () => {
    // Zone right on top of the stop: pulled back to 20% of the entry-to-stop distance (360) above it.
    expect(ladderEdge("long", 68918, 67116, 67150, 600, DEFAULT_EXEC)).toBeCloseTo(67476.4, 1);
    expect(ladderEdge("short", 1000, 1100, 1095, 10, DEFAULT_EXEC)).toBe(1080);
    // No level from the setup: halfway to the stop.
    expect(ladderEdge("long", 100, 90, undefined, 0.5, DEFAULT_EXEC)).toBe(95);
  });
  test("a zone too narrow to split is one entry", () => {
    const { plan: p } = ladder({ idea: idea({ zone: 68850 }) });
    expect(p!.rungs).toHaveLength(1);
  });
  test("rungs drop until each one clears the $11 minimum", () => {
    const { plan: p, reasons } = ladder({ account: acct({ balance: 1000, equity: 1000, dayStartBalance: 1000, startingBalance: 1000 }), cfg: { ...DEFAULT_EXEC, risk: { ...DEFAULT_EXEC.risk, riskPct: 0.05 } } });
    expect(p!.rungs).toHaveLength(2);
    expect(p!.rungs.every((r) => r.qty * r.px >= 11)).toBe(true);
    expect(reasons).toEqual([]);
  });
  test("rung count is configurable, in general and per coin", () => {
    const L = DEFAULT_EXEC.ladder;
    expect(ladder({ cfg: { ...DEFAULT_EXEC, ladder: { ...L, rungs: 3 } } }).plan!.rungs).toHaveLength(3);
    const p = ladder({ cfg: { ...DEFAULT_EXEC, ladder: { ...L, rungs: 3, rungsByCoin: { BTC: 8 } } } }).plan!;
    expect(p.rungs).toHaveLength(8);
    expect(p.riskUsd).toBeLessThanOrEqual(125);
    expect(p.riskUsd).toBeGreaterThan(124);
  });
  test("leverage set for the whole ladder caps its size", () => {
    const base = ladder().plan!;
    expect(base.sizedBy).toBe("risk");
    const lev = { mode: "total" as const, x: 0.2, byCoin: {} };
    const { plan: p, reasons } = ladder({ cfg: { ...DEFAULT_EXEC, ladder: { ...DEFAULT_EXEC.ladder, leverage: lev } } });
    expect(reasons).toEqual([]);
    expect(p!.sizedBy).toBe("leverage");
    expect(p!.leverage).toBeLessThanOrEqual(0.2);
    expect(p!.leverage).toBeGreaterThan(0.19);
    expect(p!.riskUsd).toBeLessThan(base.riskUsd);
  });
  test("leverage set per rung caps each rung, so the ladder reaches rungs × x", () => {
    const lev = { mode: "per_rung" as const, x: 0.04, byCoin: {} };
    const p = ladder({ cfg: { ...DEFAULT_EXEC, ladder: { ...DEFAULT_EXEC.ladder, leverage: lev } } }).plan!;
    expect(p.rungs).toHaveLength(5);
    expect(p.sizedBy).toBe("leverage");
    expect(p.leverage).toBeLessThanOrEqual(0.2);
    expect(p.leverage).toBeGreaterThan(0.19);
  });
  test("a per-coin leverage wins over the general one, and nothing goes past 10x", () => {
    const lev = { mode: "total" as const, x: 0.2, byCoin: { BTC: 3 } };
    expect(ladder({ cfg: { ...DEFAULT_EXEC, ladder: { ...DEFAULT_EXEC.ladder, leverage: lev } } }).plan!.sizedBy).toBe("risk");
    const c = execConfigFromEnv({ PROPR_LADDER_LEVERAGE: "10", PROPR_LADDER_LEVERAGE_BY_COIN: "btc:9, sol:0.5, junk" });
    expect(c.ladder.leverage.x).toBe(10);
    expect(c.ladder.leverage.byCoin).toEqual({ BTC: 9, SOL: 0.5 });
  });
  test("ladder settings from repo variables, clamped", () => {
    const c = execConfigFromEnv({ PROPR_LADDER_RUNGS: "50", PROPR_LADDER_RUNGS_BY_COIN: "BTC:8,LIT=0,ETH:4.7", PROPR_LADDER_LEVERAGE: "1.5", PROPR_LADDER_LEVERAGE_MODE: "per-rung" });
    expect(c.ladder.rungs).toBe(20);
    expect(c.ladder.rungsByCoin).toEqual({ BTC: 8, LIT: 1, ETH: 4 });
    expect(c.ladder.leverage).toEqual({ mode: "per_rung", x: 1.5, byCoin: {} });
    expect(execConfigFromEnv({}).ladder.leverage.x).toBeNull();
  });
  test("resting entries on the coin block a second ladder", () => {
    expect(ladder({ account: acct({ working: ["BTC"] }) }).reasons.join()).toContain("already resting");
  });
  test("unfilled rungs of other ladders count against the floors", () => {
    expect(ladder({ account: acct({ pendingRisk: 0 }) }).reasons).toEqual([]);
    expect(ladder({ account: acct({ pendingRisk: 400 }) }).reasons.join()).toContain("daily-loss limit");
  });
  test("each rung is its own group: entry, stop and take-profit for that rung's size", () => {
    const p = ladder().plan!;
    const reqs = ladderRequests(p, "urn:prp-account:TEST", "seed", NOW);
    expect(reqs).toHaveLength(5);
    expect(reqs.map((r) => r.orders[0]!.type)).toEqual(["market", "limit", "limit", "limit", "limit"]);
    expect(reqs[1]!.orders[0]).toMatchObject({ type: "limit", timeInForce: "GTC", price: "68564", quantity: "0.02286", reduceOnly: false });
    for (const r of reqs) {
      expect(isUlid(r.orderGroupId)).toBe(true);
      expect(r.orders.map((o) => o.type).slice(1)).toEqual(["stop_market", "take_profit_market"]);
      expect(r.orders.slice(1).every((o) => o.reduceOnly && o.quantity === "0.02286")).toBe(true);
      expect(r.orders[1]!.triggerPrice).toBe("67116");
      expect(r.orders[2]!.triggerPrice).toBe("73500");
      expect(r.orders.every((o) => isLadderId(o.intentId))).toBe(true);
    }
    expect(new Set(reqs.flatMap((r) => r.orders.map((o) => o.intentId))).size).toBe(15);
    expect(Math.abs(ulidTime(reqs[3]!.orders[0]!.intentId) - NOW)).toBe(0);
  });
  test("a whole ladder is one entry for the day; your own orders count one each", () => {
    const t = new Date(NOW - 60_000).toISOString();
    const lad = (rung: number) => ({ type: rung ? "limit" : "market", reduceOnly: false, status: "open", base: "BTC", createdAt: t, intentId: ladderId(NOW - 60_000, "x", rung, "entry") });
    const mine = { type: "limit", reduceOnly: false, status: "open", base: "ETH", createdAt: t, intentId: ulid(NOW, "manual") };
    expect(countEntriesToday([lad(0), lad(1), lad(2), mine], NOW)).toBe(2);
    // Two ladders on one coin in one id bucket (a long that closed, then a short) are two entries, not one.
    const other = (rung: number) => ({ ...lad(rung), positionSide: "short", intentId: ladderId(NOW - 60_000, "y", rung, "entry") });
    expect(countEntriesToday([lad(0), lad(1), other(0), other(1)], NOW)).toBe(2);
  });
  test("pending risk: what unfilled rungs lose at their own stop; a rung with no stop is unknown risk", () => {
    const g = "G1";
    const entry = { type: "limit", reduceOnly: false, status: "open", base: "BTC", price: "68000", quantity: "0.02", cumulativeQuantity: "0", orderGroupId: g, intentId: ladderId(NOW, "x", 1, "entry") };
    const stop = { type: "stop_market", reduceOnly: true, status: "open", base: "BTC", triggerPrice: "67000", quantity: "0.02", orderGroupId: g, intentId: ladderId(NOW, "x", 1, "stop") };
    expect(pendingLadderRisk([entry, stop])).toBeCloseTo(20, 6);
    expect(pendingLadderRisk([entry])).toBe(Infinity);
  });
});

describe("ladder housekeeping (live only)", () => {
  const T0 = NOW - 2 * 3_600_000;
  const o = (rung: number, type: string, status: string, extra: Record<string, unknown> = {}) => ({
    orderId: `urn:prp-order:${rung}-${type}`,
    intentId: ladderId(T0, "s", rung, type === "limit" || type === "market" ? "entry" : type === "stop_market" ? "stop" : "tp"),
    type,
    status,
    base: "BTC",
    positionSide: "long",
    reduceOnly: type !== "limit" && type !== "market",
    ...extra,
  });
  function client(positionsNow: unknown[] | "down" = []) {
    const cancelled: string[] = [];
    const f = (async (input: RequestInfo | URL) => {
      const path = decodeURIComponent(new URL(String(input)).pathname);
      const m = /orders\/(.+)\/cancel$/.exec(path);
      if (m) cancelled.push(m[1]!);
      if (path.endsWith("/positions") && positionsNow === "down") return new Response(JSON.stringify({ message: "upstream down" }), { status: 503 });
      if (path.endsWith("/positions")) return new Response(JSON.stringify({ data: positionsNow }), { status: 200 });
      return new Response("{}", { status: 201 });
    }) as typeof fetch;
    return { c: new ProprClient(KEY, undefined, f), cancelled };
  }
  const ladderOrders = (firstFilled: boolean) => [o(0, "market", firstFilled ? "filled" : "open"), o(0, "stop_market", "open"), o(0, "take_profit_market", "open"), o(1, "limit", "open"), o(1, "stop_market", "open"), o(1, "take_profit_market", "open")];
  const manual = { orderId: "urn:prp-order:manual", intentId: ulid(NOW, "m"), type: "limit", status: "open", base: "BTC", reduceOnly: false };

  test("trade closed (a rung filled, position gone): every resting order of that ladder goes, yours stay", async () => {
    const { c, cancelled } = client();
    const out = await sweepLadders(c, "urn:prp-account:TEST", [...ladderOrders(true), manual], [], NOW, DEFAULT_EXEC);
    expect(cancelled.sort()).toEqual(["urn:prp-order:0-stop_market", "urn:prp-order:0-take_profit_market", "urn:prp-order:1-limit", "urn:prp-order:1-stop_market", "urn:prp-order:1-take_profit_market"].sort());
    expect(out.join()).toContain("trade is closed");
  });
  test("a fill with an empty positions read right after it is lag, not a closed trade: the stops stay", async () => {
    // The ladder was placed a minute ago and its market rung filled; the positions list has not caught up.
    const fresh = ladderOrders(true).map((x) => ({ ...x, intentId: ladderId(NOW - 60_000, "s", Number(x.orderId.split(":")[2]![0]), x.type === "limit" || x.type === "market" ? "entry" : x.type === "stop_market" ? "stop" : "tp") }));
    const { c, cancelled } = client();
    expect(await sweepLadders(c, "urn:prp-account:TEST", fresh, [], NOW, DEFAULT_EXEC)).toEqual([]);
    expect(cancelled).toEqual([]);
    // An old ladder whose resting rung filled a minute ago (the order's own stamp says so): the same.
    const late = ladderOrders(true).map((x) => (x.orderId === "urn:prp-order:1-limit" ? { ...x, status: "filled", updatedAt: new Date(NOW - 60_000).toISOString() } : x));
    const b = client();
    expect(await sweepLadders(b.c, "urn:prp-account:TEST", late, [], NOW, DEFAULT_EXEC)).toEqual([]);
    expect(b.cancelled).toEqual([]);
  });
  test("past the grace period a second read of the positions must agree before any stop is cancelled", async () => {
    const { c, cancelled } = client([{ positionId: "P", base: "BTC", positionSide: "long", quantity: "0.02", status: "open" }]);
    expect(await sweepLadders(c, "urn:prp-account:TEST", ladderOrders(true), [], NOW, DEFAULT_EXEC)).toEqual([]);
    expect(cancelled).toEqual([]);
  });
  test("a second positions read that fails agrees with nothing: no stop is cancelled", async () => {
    const { c, cancelled } = client("down");
    expect(await sweepLadders(c, "urn:prp-account:TEST", ladderOrders(true), [], NOW, DEFAULT_EXEC)).toEqual([]);
    expect(cancelled).toEqual([]);
  });
  describe("an old all-limit ladder whose resting rung just filled", () => {
    // Two hours old; rung 1 (a limit) filled a minute ago and the positions list has not caught up. Propr put only
    // createdAt on the order: that is when the rung was placed, not when it filled.
    const placed = new Date(T0).toISOString();
    const lad = [o(0, "limit", "open", { createdAt: placed }), o(0, "stop_market", "open"), o(0, "take_profit_market", "open"), o(1, "limit", "filled", { createdAt: placed }), o(1, "stop_market", "open"), o(1, "take_profit_market", "open")];
    const trade = (orderId: string, at: number) => ({ orderId, executedAt: new Date(at).toISOString(), realizedPnl: "0", fee: "0" });

    test("no fill time anywhere: the stops and targets stay, and the run says so", async () => {
      const { c, cancelled } = client();
      const out = await sweepLadders(c, "urn:prp-account:TEST", lad, [], NOW, DEFAULT_EXEC, [trade("urn:prp-order:someone-else", NOW - 60_000)]);
      expect(cancelled).toEqual([]);
      expect(out.join()).toMatch(/BTC: stops and targets kept/);
    });
    test("a trade that names the order gives the fill time: inside the grace period nothing is cancelled", async () => {
      const { c, cancelled } = client();
      expect(await sweepLadders(c, "urn:prp-account:TEST", lad, [], NOW, DEFAULT_EXEC, [trade("urn:prp-order:1-limit", NOW - 60_000)])).toEqual([]);
      expect(cancelled).toEqual([]);
    });
    test("a trade older than the grace period, and a second read that agrees: the ladder is tidied", async () => {
      const { c, cancelled } = client();
      const out = await sweepLadders(c, "urn:prp-account:TEST", lad, [], NOW, DEFAULT_EXEC, [trade("urn:prp-order:1-limit", NOW - 30 * 60_000)]);
      expect(cancelled).toHaveLength(5);
      expect(out.join()).toContain("trade is closed");
    });
    test("past its TTL the unfilled entries still go, the stops stay", async () => {
      const { c, cancelled } = client();
      await sweepLadders(c, "urn:prp-account:TEST", lad, [], NOW + 7 * 3_600_000, DEFAULT_EXEC);
      expect(cancelled).toEqual(["urn:prp-order:0-limit"]);
    });
    test("a market rung with no stamp is taken as filled by the end of its id bucket, not at the bucket's start", async () => {
      // Bucket 09:00, really placed 09:12, run at 09:13: twelve minutes after the bucket began is past a grace
      // period counted from there, one minute after the placement is not.
      const born = idBucket(NOW, LADDER_ID_BUCKET_MS);
      const young = ladderOrders(true).map((x) => ({ ...x, intentId: ladderId(born, "s", Number(x.orderId.split(":")[2]![0]), x.type === "limit" || x.type === "market" ? "entry" : x.type === "stop_market" ? "stop" : "tp") }));
      const { c, cancelled } = client();
      expect(NOW - born).toBeGreaterThan(DEFAULT_EXEC.ladder.closedGraceMin * 60_000);
      expect(await sweepLadders(c, "urn:prp-account:TEST", young, [], NOW, DEFAULT_EXEC)).toEqual([]);
      expect(cancelled).toEqual([]);
    });
  });
  test("two ladders on one coin in one id bucket are swept apart: a closed long does not take a live short's stop and target", async () => {
    const short = (rung: number, type: string, status: string) => ({ ...o(rung, type, status), orderId: `urn:prp-order:short-${rung}-${type}`, positionSide: "short", intentId: ladderId(T0, "other setup", rung, type === "limit" || type === "market" ? "entry" : type === "stop_market" ? "stop" : "tp") });
    const liveShort = [short(0, "market", "filled"), short(0, "stop_market", "open"), short(0, "take_profit_market", "open")];
    const shortPos = { coin: "BTC", side: "short" as const, qty: 0.02, entry: 68900, mark: 68500, stop: 70000 };
    // The second read shows the short too, and only the short.
    const { c, cancelled } = client([{ positionId: "P", base: "BTC", positionSide: "short", quantity: "0.02", status: "open" }]);
    const out = await sweepLadders(c, "urn:prp-account:TEST", [...ladderOrders(true), ...liveShort], [shortPos], NOW, DEFAULT_EXEC);
    expect(cancelled.filter((id) => id.includes("short"))).toEqual([]);
    expect(cancelled).toHaveLength(5);
    expect(out).toHaveLength(1);
  });
  test("a position spelled in another case than its orders is still the ladder's position", async () => {
    const { c, cancelled } = client();
    const pos = [{ coin: "btc", side: "long" as const, qty: 0.02, entry: 68900, mark: 68500, stop: 67116 }];
    expect(await sweepLadders(c, "urn:prp-account:TEST", ladderOrders(true), pos, NOW, DEFAULT_EXEC)).toEqual([]);
    expect(cancelled).toEqual([]);
  });
  test("trade still open and young: nothing is touched", async () => {
    const { c, cancelled } = client();
    const pos = [{ coin: "BTC", side: "long" as const, qty: 0.02, entry: 68900, mark: 68500, stop: 67116 }];
    expect(await sweepLadders(c, "urn:prp-account:TEST", ladderOrders(true), pos, NOW, DEFAULT_EXEC)).toEqual([]);
    expect(cancelled).toEqual([]);
  });
  test("a resting stop Propr reports as untriggered or new counts as the position's stop", async () => {
    const stop = (status: string) => ({ orderId: "S", type: "stop_market", status, base: "BTC", positionSide: "long", reduceOnly: true, quantity: "0.02", triggerPrice: "67000" });
    for (const status of ["untriggered", "new", "open"]) {
      const f = (async (input: RequestInfo | URL) => {
        const p = new URL(String(input)).pathname;
        const data = p.endsWith("/challenge-attempts") ? [{ accountId: "A", status: "active", initialBalance: "25000" }] : p.endsWith("/positions") ? [{ positionId: "P", base: "BTC", positionSide: "long", quantity: "0.02", entryPrice: "68900", markPrice: "68900", status: "open" }] : p.endsWith("/orders") ? [stop(status)] : [];
        return new Response(JSON.stringify(p.endsWith("/A") ? { balance: "25000" } : { data }), { status: 200 });
      }) as typeof fetch;
      const a = await readAccount(new ProprClient(KEY, undefined, f), { PROPR_ACCOUNT_ID: "A" }, NOW, DEFAULT_EXEC.firm.fallbackLeverage);
      expect([status, a.positions[0]!.stop]).toEqual([status, 67000]);
    }
  });
  test("past its TTL with the trade open: only unfilled entries go, the stops stay", async () => {
    const { c, cancelled } = client();
    const pos = [{ coin: "BTC", side: "long" as const, qty: 0.02, entry: 68900, mark: 68500, stop: 67116 }];
    await sweepLadders(c, "urn:prp-account:TEST", ladderOrders(true), pos, NOW + 7 * 3_600_000, DEFAULT_EXEC);
    expect(cancelled).toEqual(["urn:prp-order:1-limit"]);
  });
});

describe("account guards", () => {
  test("an open position without a stop blocks everything", () => {
    const a = acct({ positions: [{ coin: "ETH", side: "long", qty: 1, entry: 1900, mark: 1900, stop: null }] });
    expect(openRisk(a)).toBe(Infinity);
    expect(accountReasons(a, DEFAULT_EXEC).join()).toContain("without a stop");
  });
  test("daily entry and open-position caps", () => {
    expect(accountReasons(acct({ entriesToday: 2 }), DEFAULT_EXEC).join()).toContain("entries today");
    const two = [1, 2].map((i) => ({ coin: `C${i}`, side: "long" as const, qty: 1, entry: 10, mark: 10, stop: 9 }));
    expect(accountReasons(acct({ positions: two }), DEFAULT_EXEC).join()).toContain("positions open");
  });
  test("halts for the day once half the daily limit is gone", () => {
    expect(accountReasons(acct({ equity: 24_600 }), DEFAULT_EXEC).join()).toContain("halted for the day");
  });
  test("open risk counts only what is left to each stop", () => {
    expect(openRisk(acct({ positions: [{ coin: "ETH", side: "long", qty: 2, entry: 2000, mark: 1950, stop: 1900 }] }))).toBe(100);
    expect(openRisk(acct({ positions: [{ coin: "ETH", side: "short", qty: 2, entry: 2000, mark: 1950, stop: 1940 }] }))).toBe(0);
  });
  test("day-start anchor never comes out lower than the balance", () => {
    const today = new Date(NOW - 3_600_000).toISOString();
    expect(estimateDayStart(25_100, {}, [{ executedAt: today, realizedPnl: "120", fee: "20" }], NOW)).toBe(25_100);
    expect(estimateDayStart(24_900, {}, [{ executedAt: today, realizedPnl: "-90", fee: "10" }], NOW)).toBe(25_000);
    expect(estimateDayStart(24_900, { startOfDayBalance: "25200" }, [], NOW)).toBe(25_200);
  });
});

describe("order shape", () => {
  test("Hyperliquid price and size rounding", () => {
    expect(roundPx(68918.4, 5)).toBe(68918);
    expect(roundPx(1938.27, 4)).toBe(1938.3);
    expect(roundPx(0.0496812, 0)).toBe(0.049681);
    expect(floorQty(0.069369, 5)).toBe(0.06936);
  });
  test("ULIDs are valid and deterministic per seed", () => {
    expect(isUlid(ulid(NOW, "a"))).toBe(true);
    expect(ulid(NOW, "a")).toBe(ulid(NOW, "a"));
    expect(ulid(NOW, "a")).not.toBe(ulid(NOW, "b"));
    // The time part is in the id: the same seed a millisecond later is another id, unless the time is bucketed.
    expect(ulid(NOW + 1, "a")).not.toBe(ulid(NOW, "a"));
    const slot = idBucket(NOW, LADDER_ID_BUCKET_MS);
    expect(idBucket(NOW + 1, LADDER_ID_BUCKET_MS)).toBe(slot);
    expect(idBucket(slot + LADDER_ID_BUCKET_MS - 1, LADDER_ID_BUCKET_MS)).toBe(slot);
    expect(idBucket(slot + LADDER_ID_BUCKET_MS, LADDER_ID_BUCKET_MS)).toBe(slot + LADDER_ID_BUCKET_MS);
    expect(isUlid(ulid(slot, "a"))).toBe(true);
  });
  test("only Propr's own https hosts, and keys are scrubbed", () => {
    expect(proprBaseUrl(undefined)).toBe("https://api.propr.xyz/v1");
    expect(proprBaseUrl("https://api.beta.propr.xyz/v1/")).toBe("https://api.beta.propr.xyz/v1");
    expect(() => proprBaseUrl("https://evil.example/v1")).toThrow();
    expect(() => proprBaseUrl("http://api.propr.xyz/v1")).toThrow();
    expect(scrub(`bad key ${KEY}`)).toBe("bad key pk_***");
  });
});

// ---------------------------------------------------------------- end to end on a fake Hyperliquid + Propr
const report = (over: Partial<Report> = {}): Report => ({
  generatedAt: new Date(NOW).toISOString(),
  venues: { hyperliquid: "ok" },
  universe: ["BTC", "ETH"],
  sizeDecimals: { BTC: 5, ETH: 4 },
  ideas: [idea(), idea({ coin: "ETH", entry: 1938, stop: 1884, target: 2046, rr: 2.0, signals: [{ kind: "price_deviation", source: "price", z: -2.9, text: "" }] })],
  watch: [],
  signals: {},
  features: { BTC: feats(), ETH: feats({ mark: 1938, atr1h: 20 }) },
  ...over,
});

type Call = { method: string; url: string; body?: any; headers: Record<string, string> };
function fakeNet(opts: { stopStatus?: string; limitStopStatus?: string; orders?: Array<Record<string, unknown>>; trades?: Array<Record<string, unknown>>; lostReply?: boolean } = {}) {
  const calls: Call[] = [];
  /** Orders Propr took while the answer was lost (lostReply): they come back on the next read. */
  const taken: Array<Record<string, unknown>> = [];
  const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status });
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body, headers: (init?.headers ?? {}) as Record<string, string> });
    if (url.includes("hyperliquid")) return json({ BTC: "68930", ETH: "1940" });
    const path = new URL(url).pathname.replace("/v1", "");
    if (path === "/health") return json({ status: "OK" });
    if (path === "/health/services") return json({ core: "OK" });
    if (path === "/leverage-limits/effective") return json({ defaultMax: 2, overrides: { BTC: 5, ETH: 5 } });
    if (path === "/challenge-attempts") return json({ data: [{ accountId: "urn:prp-account:TEST", status: "active", initialBalance: "25000" }] });
    if (path === "/accounts/urn%3Aprp-account%3ATEST" || path === "/accounts/urn:prp-account:TEST") return json({ balance: "25000", marginBalance: "25000", totalUnrealizedPnl: "0" });
    if (path.endsWith("/positions")) return json({ data: [] });
    if (path.endsWith("/trades")) return json({ data: opts.trades ?? [] });
    if (path.endsWith("/margin-config/BTC")) return json({ configId: "urn:prp-margin-config:X", leverage: "1", marginMode: "cross" });
    if (path.includes("/margin-config/") && method === "PUT") return json({ configId: "urn:prp-margin-config:X", leverage: String(body.leverage), marginMode: body.marginMode });
    if (path.endsWith("/orders") && method === "GET") return json({ data: [...(opts.orders ?? []), ...taken] });
    if (path.endsWith("/cancel") && method === "POST") return json({}, 201);
    if (path.endsWith("/orders") && method === "POST") {
      const resting = body.orders.some((o: any) => o.type === "limit");
      const data = body.orders.map((o: any) => ({
        orderId: `urn:prp-order:${o.type}`,
        intentId: o.intentId,
        type: o.type,
        status: o.type === "market" ? "filled" : o.type === "stop_market" ? ((resting ? opts.limitStopStatus : opts.stopStatus) ?? "open") : "open",
      }));
      if (opts.lostReply) {
        taken.push(...data);
        return json({ message: "gateway timeout" }, 504);
      }
      return json({ data }, 201);
    }
    return json({ message: "not found" }, 404);
  }) as typeof fetch;
  return { f, calls };
}

describe("Propr reader: every page, not the first", () => {
  /** A Propr that pages by limit/offset and, like the real one, serves 20 rows when no limit is asked. */
  function paged(lists: Record<string, Array<Record<string, unknown>>>, ignoreOffset = false) {
    const urls: string[] = [];
    const f = (async (input: RequestInfo | URL) => {
      const u = new URL(String(input));
      urls.push(u.pathname.replace("/v1", "") + u.search);
      const name = Object.keys(lists).find((k) => u.pathname.endsWith(k));
      if (!name) return new Response(JSON.stringify({ balance: "25000" }), { status: 200 });
      const limit = Number(u.searchParams.get("limit") ?? 20);
      const offset = ignoreOffset ? 0 : Number(u.searchParams.get("offset") ?? 0);
      const all = lists[name]!.filter((r) => !u.searchParams.get("status") || r.status === u.searchParams.get("status"));
      return new Response(JSON.stringify({ data: all.slice(offset, offset + limit) }), { status: 200 });
    }) as typeof fetch;
    return { c: new ProprClient(KEY, undefined, f), urls, f };
  }
  const filler = (k: number) => Array.from({ length: k }, (_, i) => ({ orderId: `old-${i}`, type: "limit", status: "cancelled", base: "ETH", reduceOnly: false, createdAt: "2026-11-01T00:00:00Z" }));

  test("an open stop behind 150 older orders is still found, so its position is not read as unprotected", async () => {
    const stop = { orderId: "S", type: "stop_market", status: "open", base: "BTC", positionSide: "long", reduceOnly: true, quantity: "0.02", triggerPrice: "67000" };
    const { c, urls } = paged({
      "/challenge-attempts": [{ accountId: "urn:prp-account:TEST", status: "active", initialBalance: "25000" }],
      "/positions": [{ positionId: "P", base: "BTC", positionSide: "long", quantity: "0.02", entryPrice: "68900", markPrice: "68900", status: "open" }],
      "/orders": [...filler(150), stop],
      "/trades": [],
    });
    expect(await c.orders("urn:prp-account:TEST")).toHaveLength(151);
    expect(urls.filter((u) => u.includes("/orders?"))).toEqual(["/accounts/urn%3Aprp-account%3ATEST/orders?limit=100&offset=0", "/accounts/urn%3Aprp-account%3ATEST/orders?limit=100&offset=100"]);
    const a = await readAccount(c, { PROPR_ACCOUNT_ID: "urn:prp-account:TEST" }, NOW, DEFAULT_EXEC.firm.fallbackLeverage);
    expect(a.positions[0]!.stop).toBe(67000);
    expect(accountReasons(a, DEFAULT_EXEC)).toEqual([]);
  });
  test("the account is found past the first page of attempts, and a passed (funded) one counts; failed ones do not", async () => {
    const attempts = [...Array.from({ length: 120 }, (_, i) => ({ accountId: `urn:prp-account:OLD${i}`, status: "failed" })), { accountId: "urn:prp-account:FUNDED", status: "passed", initialBalance: "50000" }];
    const { c } = paged({ "/challenge-attempts": attempts, "/positions": [], "/orders": [], "/trades": [] });
    expect((await c.activeAttempts()).map((a) => a.accountId)).toEqual(["urn:prp-account:FUNDED"]);
    expect((await readAccount(c, { PROPR_ACCOUNT_ID: "urn:prp-account:FUNDED" }, NOW, DEFAULT_EXEC.firm.fallbackLeverage)).startingBalance).toBe(50_000);
  });
  test("isolated margin is part of the balance and the day start, in the executor's read and the journal's", async () => {
    const f = (async (input: RequestInfo | URL) => {
      const p = new URL(String(input)).pathname;
      const data = p.endsWith("/challenge-attempts") ? [{ accountId: "A", status: "active", initialBalance: "10000" }] : [];
      return new Response(JSON.stringify(p.endsWith("/A") ? { balance: "5683.66", isolatedPositionMargin: "4000", totalUnrealizedPnl: "-20", marginBalance: "9663.66" } : { data }), { status: 200 });
    }) as typeof fetch;
    const a = await readAccount(new ProprClient(KEY, undefined, f), { PROPR_ACCOUNT_ID: "A" }, NOW, DEFAULT_EXEC.firm.fallbackLeverage);
    for (const x of [a, (await readPropr({ PROPR_API_KEY: KEY }, NOW, undefined, f)).live]) {
      expect(x.balance).toBeCloseTo(9683.66, 6);
      expect(x.equity).toBeCloseTo(9663.66, 6);
      expect(x.dayStartBalance).toBeCloseTo(9683.66, 6);
    }
    expect(a.marginUsd).toBe(4000);
  });
  test("with no PROPR_ACCOUNT_ID only an active challenge is picked; a passed or funded account has to be named", async () => {
    const funded = { accountId: "urn:prp-account:FUNDED", status: "passed", initialBalance: "50000" };
    const challenge = { accountId: "urn:prp-account:CHALLENGE", status: "active", initialBalance: "25000" };
    const lists = { "/positions": [], "/orders": [], "/trades": [] };
    const both = paged({ ...lists, "/challenge-attempts": [funded, challenge] });
    expect((await readAccount(both.c, {}, NOW, DEFAULT_EXEC.firm.fallbackLeverage)).accountId).toBe("urn:prp-account:CHALLENGE");
    expect((await readAccount(both.c, { PROPR_ACCOUNT_ID: "urn:prp-account:FUNDED" }, NOW, DEFAULT_EXEC.firm.fallbackLeverage)).accountId).toBe("urn:prp-account:FUNDED");
    const only = paged({ ...lists, "/challenge-attempts": [funded] });
    await expect(readAccount(only.c, {}, NOW, DEFAULT_EXEC.firm.fallbackLeverage)).rejects.toThrow("no active Propr account");
    // The journal's sync picks the same way.
    const sync = await readPropr({ PROPR_API_KEY: KEY }, NOW, undefined, both.f);
    expect(sync.live.accountId).toBe("urn:prp-account:CHALLENGE");
    await expect(readPropr({ PROPR_API_KEY: KEY }, NOW, undefined, only.f)).rejects.toThrow("no active Propr account");
  });
  test("an API that ignores offset does not hand the same rows back ten times: a stop is counted once", async () => {
    // A stop for a tenth of the position among a hundred orders. Ten identical pages would add up to full cover.
    const stop = { orderId: "S", type: "stop_market", status: "open", base: "BTC", positionSide: "long", reduceOnly: true, quantity: "0.002", triggerPrice: "67000" };
    const { c, urls } = paged(
      {
        "/challenge-attempts": [{ accountId: "urn:prp-account:TEST", status: "active", initialBalance: "25000" }],
        "/positions": [{ positionId: "P", base: "BTC", positionSide: "long", quantity: "0.02", entryPrice: "68900", markPrice: "68900", status: "open" }],
        "/orders": [stop, ...filler(150)],
        "/trades": Array.from({ length: 150 }, (_, i) => ({ tradeId: `T${i}`, orderId: "one order, many fills", executedAt: new Date(NOW - i * 1000).toISOString(), realizedPnl: "-1", fee: "0" })),
      },
      true,
    );
    expect(await c.orders("urn:prp-account:TEST")).toHaveLength(100);
    // The second page brought nothing new, so there is no third.
    expect(urls.filter((u) => u.includes("/orders?"))).toHaveLength(2);
    const a = await readAccount(c, { PROPR_ACCOUNT_ID: "urn:prp-account:TEST" }, NOW, DEFAULT_EXEC.firm.fallbackLeverage);
    expect(a.positions[0]!.stop).toBeNull();
    expect(accountReasons(a, DEFAULT_EXEC).join()).toContain("without a stop");
    // Trades are told apart by their own id, not their order's: the day's loss is counted once, fill by fill.
    expect(a.dayStartBalance).toBe(25_100);
  });
  test("the journal's sync reads trades back to the start of the day or its oldest open row, not every page", async () => {
    const trades = Array.from({ length: 450 }, (_, i) => ({ tradeId: `T${i}`, executedAt: new Date(NOW - i * 3 * 60_000).toISOString(), realizedPnl: "-1", fee: "0" }));
    const lists = { "/challenge-attempts": [{ accountId: "urn:prp-account:TEST", status: "active", initialBalance: "25000" }], "/positions": [], "/orders": [], "/trades": trades };
    const row = (over: Record<string, unknown>) => ({ account: "propr", status: "open", propr_key: "P", opened: new Date(NOW - 3_600_000).toISOString(), ...over }) as unknown as Parameters<typeof fillsSince>[0][number];
    const midnight = Date.UTC(2026, 10, 14);
    expect(fillsSince([], NOW)).toBe(midnight);
    expect(fillsSince([row({})], NOW)).toBe(midnight);
    const twoDays = NOW - 2 * 86_400_000;
    expect(fillsSince([row({ opened: new Date(twoDays).toISOString() }), row({ status: "closed", opened: "2026-01-01T00:00:00Z" })], NOW)).toBe(twoDays);
    expect(fillsSince([row({ opened: null })], NOW)).toBeUndefined();
    const bounded = paged(lists);
    await readPropr({ PROPR_API_KEY: KEY }, NOW, fillsSince([], NOW), bounded.f);
    expect(bounded.urls.filter((u) => u.includes("/trades?"))).toHaveLength(2);
    const unbounded = paged(lists);
    await readPropr({ PROPR_API_KEY: KEY }, NOW, undefined, unbounded.f);
    expect(unbounded.urls.filter((u) => u.includes("/trades?"))).toHaveLength(5);
  });
  test("pages are bounded at ten, and trades stop at the start of the day", async () => {
    const many = paged({ "/orders": filler(1500) });
    expect(await many.c.orders("A")).toHaveLength(1000);
    expect(many.urls).toHaveLength(10);
    const day = Date.UTC(2026, 10, 14);
    const trades = Array.from({ length: 450 }, (_, i) => ({ executedAt: new Date(NOW - i * 3 * 60_000).toISOString(), realizedPnl: "-1", fee: "0" }));
    const t = paged({ "/trades": trades });
    const got = await t.c.trades("A", day);
    // 09:13 back to midnight at one trade every three minutes is 185 trades: two pages, not five.
    expect(t.urls).toHaveLength(2);
    expect(estimateDayStart(25_000, {}, got, NOW)).toBe(25_185);
  });
});

describe("executor end to end", () => {
  test("no key and no simulated size: halts instead of sizing against an account that does not exist", async () => {
    const e = await runExecutor({ kv: new MemoryKv(), report: report(), env: {}, fetch: fakeNet().f, now: NOW });
    expect(e.halted).toContain("no Propr account to size against");
  });
  test("dry run with no key: logs the exact ladder for BTC, skips ETH, sends nothing", async () => {
    const { f, calls } = fakeNet();
    const e = await runExecutor({ kv: new MemoryKv(), report: report(), env: SIM, fetch: f, now: NOW });
    expect(e.mode).toBe("dry_run");
    expect(e.account?.source).toBe("simulated");
    const btc = e.decisions.find((d) => d.coin === "BTC")!;
    expect(btc.status).toBe("would_place");
    expect(btc.request as any[]).toHaveLength(5);
    expect((btc.request as any[]).every((r) => r.orders.length === 3)).toBe(true);
    expect(e.decisions.find((d) => d.coin === "ETH")!.status).toBe("skipped");
    expect(calls.filter((c) => c.method !== "GET" && !c.url.includes("hyperliquid"))).toHaveLength(0);
    expect(calls.some((c) => c.headers["x-api-key"])).toBe(false);
    expect(renderExecution(e)).toContain("WOULD SEND BTC LONG");
    // A dry run's "would send" is no queue item: the run summary and the Today page carry it.
    expect(executionItems(e)).toEqual([]);
  });

  test("dry run with a key reads the account but never posts", async () => {
    const { f, calls } = fakeNet();
    const e = await runExecutor({ kv: new MemoryKv(), report: report(), env: { PROPR_API_KEY: KEY }, fetch: f, now: NOW });
    expect(e.account?.source).toBe("propr");
    expect(e.decisions.find((d) => d.coin === "BTC")!.status).toBe("would_place");
    expect(calls.filter((c) => c.method !== "GET" && !c.url.includes("hyperliquid"))).toHaveLength(0);
    expect(JSON.stringify(e)).not.toContain(KEY);
  });

  test("kill switch: no network at all", async () => {
    const { f, calls } = fakeNet();
    const e = await runExecutor({ kv: new MemoryKv(), report: report(), env: { PROPR_KILL: "true", TRADING_ENABLED: "true", PROPR_API_KEY: KEY, PROPR_ACCOUNT_ID: "urn:prp-account:TEST" }, fetch: f, now: NOW });
    expect(e.mode).toBe("killed");
    expect(calls).toHaveLength(0);
    expect(e.decisions.every((d) => d.status === "skipped")).toBe(true);
  });

  // Automatic mode for this account (autoKv); the approval path is tested in test/approvals.test.ts.
  const LIVE = { TRADING_ENABLED: "true", PROPR_API_KEY: KEY, PROPR_ACCOUNT_ID: "urn:prp-account:TEST" };

  test("live: one request per rung, each with its stop and take-profit, key only in the header", async () => {
    const { f, calls } = fakeNet();
    const e = await runExecutor({ kv: await autoKv(), report: report(), env: LIVE, fetch: f, now: NOW });
    const posts = calls.filter((c) => c.method === "POST" && c.url.includes("propr"));
    expect(posts).toHaveLength(5);
    expect(posts[0]!.body.orders.map((o: any) => o.type)).toEqual(["market", "stop_market", "take_profit_market"]);
    expect(posts[4]!.body.orders.map((o: any) => o.type)).toEqual(["limit", "stop_market", "take_profit_market"]);
    expect(posts[0]!.headers["x-api-key"]).toBe(KEY);
    const put = calls.find((c) => c.method === "PUT" && c.url.includes("margin-config"))!;
    expect(put.body).toMatchObject({ asset: "BTC", marginMode: "cross", leverage: 3 });
    expect(e.decisions.find((d) => d.coin === "BTC")!.status).toBe("placed");
    expect(JSON.stringify(e)).not.toContain(KEY);
    expect(renderExecution(e)).not.toContain(KEY);
  });

  test("idempotency: a re-run of the slot sends the same intent ids, whatever its clock or the report's timestamp", async () => {
    const ids = async (now: number, generatedAt: string) => {
      const { f, calls } = fakeNet();
      await runExecutor({ kv: await autoKv(), report: report({ generatedAt }), env: LIVE, fetch: f, now });
      const posts = calls.filter((c) => c.method === "POST" && c.url.includes("propr"));
      expect(posts).toHaveLength(5);
      return posts.flatMap((p) => [p.body.orderGroupId, ...p.body.orders.map((o: any) => o.intentId)]);
    };
    const first = await ids(NOW, new Date(NOW).toISOString());
    expect(first.every((id) => isUlid(id))).toBe(true);
    expect(new Set(first).size).toBe(first.length);
    // A retry a millisecond later, and a fresh scan of the same slot two minutes later.
    expect(await ids(NOW + 1, new Date(NOW).toISOString())).toEqual(first);
    expect(await ids(NOW + 90_000, new Date(NOW + 80_000).toISOString())).toEqual(first);
    // The window: the next bucket is a new ladder.
    expect(await ids(NOW + LADDER_ID_BUCKET_MS, new Date(NOW).toISOString())).not.toEqual(first);
  });

  test("ids the account already carries are not sent again: a ladder that opened and closed in this slot is skipped, not reported as placed", async () => {
    // Run one, to learn the slot's ids.
    const one = fakeNet();
    await runExecutor({ kv: await autoKv(), report: report(), env: LIVE, fetch: one.f, now: NOW });
    const sent = one.calls.filter((c) => c.method === "POST" && c.url.includes("propr")).flatMap((p) => p.body.orders as Array<Record<string, unknown>>);
    expect(sent).toHaveLength(15);
    // The ladder filled and stopped out minutes later: every order is closed, the stop reads cancelled, no position.
    const closed = sent.map((o, i) => ({ ...o, orderId: `urn:prp-order:old-${i}`, status: o.type === "market" ? "filled" : "cancelled", createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW + 60_000).toISOString() }));
    // A second run of the same slot with no memory of the first (separate repeat state): same idea, same bucket.
    for (const env of [LIVE, { PROPR_API_KEY: KEY }]) {
      const two = fakeNet({ orders: closed });
      const e = await runExecutor({ kv: await autoKv(), report: report(), env, fetch: two.f, now: NOW + 90_000 });
      const d = e.decisions.find((x) => x.coin === "BTC")!;
      expect([d.status, d.reasons.join()]).toEqual(["skipped", expect.stringContaining("already sent in this slot")]);
      // Nothing new, and above all no reduce-only market close off the old stop's "cancelled".
      expect(two.calls.filter((c) => c.method !== "GET" && c.url.includes("propr"))).toHaveLength(0);
      expect(executionItems(e).filter((x) => x.kind === "order_placed")).toEqual([]);
    }
    // The next slot is a new ladder.
    const next = fakeNet({ orders: closed });
    const e = await runExecutor({ kv: await autoKv(), report: report(), env: LIVE, fetch: next.f, now: NOW + LADDER_ID_BUCKET_MS });
    expect(e.decisions.find((x) => x.coin === "BTC")!.status).toBe("placed");
  });

  test("live: a refused stop closes the position at market straight away", async () => {
    const { f, calls } = fakeNet({ stopStatus: "rejected" });
    const e = await runExecutor({ kv: await autoKv(), report: report(), env: LIVE, fetch: f, now: NOW });
    const posts = calls.filter((c) => c.method === "POST" && c.url.includes("propr"));
    expect(posts).toHaveLength(2);
    expect(posts[1]!.body.orders[0]).toMatchObject({ type: "market", side: "sell", reduceOnly: true, closePosition: true });
    const d = e.decisions.find((x) => x.coin === "BTC")!;
    expect(d.status).toBe("failed");
    expect(d.reasons.join()).toContain("closed at market");
  });

  test("live: an account id that isn't active halts without sending", async () => {
    const { f, calls } = fakeNet();
    const e = await runExecutor({ kv: await autoKv(), report: report(), env: { ...LIVE, PROPR_ACCOUNT_ID: "urn:prp-account:OTHER" }, fetch: f, now: NOW });
    expect(e.halted).toContain("not an active");
    expect(calls.filter((c) => c.method === "POST" && c.url.includes("propr"))).toHaveLength(0);
  });

  test("no long shot: a dry run only reads public prices and limits (for the previews); a live run only reads and tidies, never opens", async () => {
    const dry = fakeNet();
    const d = await runExecutor({ kv: await autoKv(), report: report({ ideas: [idea({ rr: 2.1 })] }), env: SIM, fetch: dry.f, now: NOW });
    expect(dry.calls.every((c) => c.method === "GET" || c.url.includes("hyperliquid"))).toBe(true);
    expect(dry.calls.some((c) => c.headers["x-api-key"])).toBe(false);
    expect(d.decisions[0]!.status).toBe("skipped");
    const live = fakeNet();
    await runExecutor({ kv: await autoKv(), report: report({ ideas: [idea({ rr: 2.1 })] }), env: LIVE, fetch: live.f, now: NOW });
    expect(live.calls.filter((c) => c.method === "POST" && !c.url.includes("hyperliquid"))).toHaveLength(0);
  });

  test("live: a resting rung whose stop is refused is cancelled before it can fill", async () => {
    const { f, calls } = fakeNet({ limitStopStatus: "rejected" });
    const e = await runExecutor({ kv: await autoKv(), report: report(), env: LIVE, fetch: f, now: NOW });
    const cancels = calls.filter((c) => c.url.endsWith("/cancel"));
    expect(cancels).toHaveLength(4);
    const d = e.decisions.find((x) => x.coin === "BTC")!;
    expect(d.status).toBe("placed");
    expect(d.reasons.join()).toContain("1 of 5 rungs working");
  });
});

describe("previews for the Trading Desk", () => {
  test("every idea gets a ladder, the filtered one says why, and nothing extra is sent", async () => {
    const { f, calls } = fakeNet();
    const e = await runExecutor({ kv: await autoKv(), report: report(), env: SIM, fetch: f, now: NOW });
    expect(e.previews).toHaveLength(2);
    const btc = e.previews!.find((d) => d.coin === "BTC")!;
    expect(btc.auto).toBe(true);
    expect(btc.status).toBe("would_place");
    expect(btc.plan!.rungs.length).toBeGreaterThan(1);
    const eth = e.previews!.find((d) => d.coin === "ETH")!;
    expect(eth.auto).toBe(false);
    expect(eth.status).toBe("skipped");
    expect(eth.plan).toBeDefined();
    expect(eth.reasons.join(" ")).toContain("not extreme enough");
    expect(calls.filter((c) => c.method !== "GET" && !c.url.includes("hyperliquid"))).toHaveLength(0);
  });

  test("a run whose ideas are all filtered still previews them", async () => {
    const { f } = fakeNet();
    const e = await runExecutor({ kv: await autoKv(), report: report({ ideas: [idea({ rr: 2.1 })] }), env: SIM, fetch: f, now: NOW });
    expect(e.decisions.every((d) => d.status === "skipped")).toBe(true);
    expect(e.previews).toHaveLength(1);
    expect(e.previews![0]!.plan).toBeDefined();
  });

  test("no ideas, dry run: no account read, no previews", async () => {
    const { f, calls } = fakeNet();
    const e = await runExecutor({ kv: await autoKv(), report: report({ ideas: [] }), env: SIM, fetch: f, now: NOW });
    expect(e.previews).toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});

describe("regime limits", () => {
  const reg = (riskScale: number, maxLeverage: number) => ({ label: "capitulation" as const, zone: null, fit: "neutral" as const, weight: 1, riskScale, maxLeverage, note: "" });
  test("the regime scales risk down and caps Propr leverage", () => {
    const base = plan().plan!;
    const cut = plan({ idea: idea({ regime: reg(0.5, 2) }) }).plan!;
    expect(cut.riskPct).toBeCloseTo(base.riskPct * 0.5, 3);
    expect(cut.proprLeverage).toBeLessThanOrEqual(2);
    expect(cut.leverage).toBeLessThanOrEqual(2);
  });
  test("a regime scale above 1 is ignored", () => {
    const base = plan().plan!;
    const up = plan({ idea: idea({ regime: reg(3, 50) }) }).plan!;
    expect(up.riskPct).toBe(base.riskPct);
    expect(up.proprLeverage).toBe(base.proprLeverage);
  });
});

describe("executor through the order gateway", () => {
  const LIVE = { TRADING_ENABLED: "true", PROPR_API_KEY: KEY, PROPR_ACCOUNT_ID: "urn:prp-account:TEST" };
  const btcOf = (e: Awaited<ReturnType<typeof runExecutor>>) => e.decisions.find((d) => d.coin === "BTC")!;
  const posts = (calls: Call[]) => calls.filter((c) => c.method === "POST" && c.url.includes("propr") && c.url.endsWith("/orders"));

  test("TRADING_ENABLED=false keeps it a dry run: no order is sent", async () => {
    const off = fakeNet();
    const e = await runExecutor({ kv: await autoKv(), report: report(), env: { ...LIVE, TRADING_ENABLED: "false" }, fetch: off.f, now: NOW });
    expect(e.mode).toBe("dry_run");
    expect(e.modeReason).toMatch(/TRADING_ENABLED not true/);
    expect(posts(off.calls)).toHaveLength(0);
    expect(resolveMode(LIVE).mode).toBe("live");
    expect(resolveMode({ ...LIVE, TRADING_ENABLED: "true" }).mode).toBe("live");
  });
  test("live without the desk's store: nothing sent", async () => {
    const { f, calls } = fakeNet();
    const e = await runExecutor({ report: report(), env: LIVE, fetch: f, now: NOW });
    expect(btcOf(e).status).toBe("skipped");
    expect(btcOf(e).reasons.join()).toMatch(/journal limits need the desk's store/);
    expect(posts(calls)).toHaveLength(0);
  });
  test("a loss 10 minutes ago: the cooldown holds the idea back", async () => {
    const loss = { tradeId: "T1", positionId: "P1", base: "ETH", realizedPnl: "-120", fee: "0", executedAt: new Date(NOW - 10 * 60_000).toISOString() };
    const { f, calls } = fakeNet({ trades: [loss] });
    const e = await runExecutor({ kv: await autoKv(), report: report(), env: LIVE, fetch: f, now: NOW });
    expect(btcOf(e).reasons.join()).toMatch(/journal limit: cooldown after a loss/);
    expect(posts(calls)).toHaveLength(0);
  });
  test("his limits tightened on the desk (risk per trade 0.1%): refused with the cap", async () => {
    const kv = await autoKv();
    await kv.set("journal", { gate: { limits: { riskPropr: 0.1 }, pending: null, updatedAt: null } });
    const { f, calls } = fakeNet();
    const e = await runExecutor({ kv, report: report(), env: LIVE, fetch: f, now: NOW });
    expect(btcOf(e).reasons.join()).toMatch(/over the 0.1% cap for BTC/);
    expect(posts(calls)).toHaveLength(0);
  });
  test("a lost reply after Propr took the rung: read back by intentId, not reported unsent", async () => {
    const { f } = fakeNet({ lostReply: true });
    const e = await runExecutor({ kv: await autoKv(), report: report(), env: LIVE, fetch: f, now: NOW });
    expect(btcOf(e).status).toBe("placed");
    expect(btcOf(e).reasons.join()).toMatch(/the send errored but Propr has its orders/);
  });
});
