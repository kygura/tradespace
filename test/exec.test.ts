import { describe, expect, test } from "bun:test";
import { DEFAULT_EXEC, execConfigFromEnv } from "../src/exec/config.ts";
import { bracketRequest, estimateDayStart, resolveMode, runExecutor } from "../src/exec/execute.ts";
import { executionAlert, renderExecution } from "../src/exec/format.ts";
import { accountReasons, floorQty, longShotReasons, openRisk, planOrder, roundPx } from "../src/exec/guards.ts";
import { proprBaseUrl, scrub } from "../src/exec/propr.ts";
import type { AccountSnapshot } from "../src/exec/types.ts";
import { isUlid, ulid } from "../src/exec/ulid.ts";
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
  firmLeverage: { defaultMax: 2, overrides: { BTC: 10, ETH: 10, SOL: 10 } },
  ...over,
});

const plan = (over: Partial<Parameters<typeof planOrder>[0]> = {}) =>
  planOrder({ idea: idea(), features: feats(), livePx: 68918, szDecimals: 5, account: acct(), cfg: DEFAULT_EXEC, ...over });

describe("mode", () => {
  test("dry run unless PROPR_LIVE=true with both key and account id", () => {
    expect(resolveMode({}).mode).toBe("dry_run");
    expect(resolveMode({ PROPR_API_KEY: KEY, PROPR_ACCOUNT_ID: "a" }).mode).toBe("dry_run");
    expect(resolveMode({ PROPR_LIVE: "true", PROPR_API_KEY: KEY }).mode).toBe("dry_run");
    expect(resolveMode({ PROPR_LIVE: "1", PROPR_API_KEY: KEY, PROPR_ACCOUNT_ID: "a" }).mode).toBe("dry_run");
    expect(resolveMode({ PROPR_LIVE: "true", PROPR_API_KEY: KEY, PROPR_ACCOUNT_ID: "a" }).mode).toBe("live");
  });
  test("the kill switch beats the live flag", () => {
    expect(resolveMode({ PROPR_KILL: "true", PROPR_LIVE: "true", PROPR_API_KEY: KEY, PROPR_ACCOUNT_ID: "a" }).mode).toBe("killed");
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
    const { plan: p } = plan({ idea: idea({ coin: "LIT", stop: 68900, target: 73500 }), livePx: 69000, account: acct({ firmLeverage: { defaultMax: 2, overrides: {} } }), cfg: { ...DEFAULT_EXEC, risk: { ...DEFAULT_EXEC.risk, minStopPct: 0.01, maxDriftAtr: 10 } } });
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
    expect(r).toContain("daily-loss floor");
  });
  test("near the static drawdown floor nothing is sized through", () => {
    // Floor 23,500 + 375 buffer; a fresh day at 24,000 passes the daily check but not this one.
    const r = plan({ account: acct({ equity: 24_000, balance: 24_000, dayStartBalance: 24_000 }) }).reasons.join();
    expect(r).toContain("drawdown floor");
  });
  test("same coin already open is refused (no merging, no hedge)", () => {
    const r = plan({ account: acct({ positions: [{ coin: "BTC", side: "short", qty: 0.01, entry: 70000, mark: 68918, stop: 71000 }] }) }).reasons.join();
    expect(r).toContain("already open");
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
  });
  test("bracket = market entry + reduce-only stop and take-profit under one group", () => {
    const req = bracketRequest(plan().plan!, "urn:prp-account:TEST", "seed", NOW);
    expect(isUlid(req.orderGroupId)).toBe(true);
    expect(req.orders.map((o) => o.type)).toEqual(["market", "stop_market", "take_profit_market"]);
    expect(req.orders.map((o) => o.side)).toEqual(["buy", "sell", "sell"]);
    expect(req.orders.map((o) => o.reduceOnly)).toEqual([false, true, true]);
    expect(req.orders[1]!.triggerPrice).toBe("67116");
    expect(req.orders[2]!.triggerPrice).toBe("73500");
    expect(new Set(req.orders.map((o) => o.quantity)).size).toBe(1);
    expect(new Set(req.orders.map((o) => o.intentId)).size).toBe(3);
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
function fakeNet(opts: { stopStatus?: string } = {}) {
  const calls: Call[] = [];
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
    if (path.endsWith("/trades")) return json({ data: [] });
    if (path.endsWith("/margin-config/BTC")) return json({ configId: "urn:prp-margin-config:X", leverage: "1", marginMode: "cross" });
    if (path.endsWith("/orders") && method === "GET") return json({ data: [] });
    if (path.endsWith("/orders") && method === "POST") {
      return json(
        {
          data: body.orders.map((o: any) => ({
            orderId: `urn:prp-order:${o.type}`,
            intentId: o.intentId,
            type: o.type,
            status: o.type === "market" ? "filled" : o.type === "stop_market" ? (opts.stopStatus ?? "open") : "open",
          })),
        },
        201,
      );
    }
    return json({ message: "not found" }, 404);
  }) as typeof fetch;
  return { f, calls };
}

describe("executor end to end", () => {
  test("dry run with no key: logs the exact bracket for BTC, skips ETH, sends nothing", async () => {
    const { f, calls } = fakeNet();
    const e = await runExecutor({ report: report(), env: {}, fetch: f, now: NOW });
    expect(e.mode).toBe("dry_run");
    expect(e.account?.source).toBe("simulated");
    const btc = e.decisions.find((d) => d.coin === "BTC")!;
    expect(btc.status).toBe("would_place");
    expect((btc.request as any).orders).toHaveLength(3);
    expect(e.decisions.find((d) => d.coin === "ETH")!.status).toBe("skipped");
    expect(calls.filter((c) => c.method !== "GET" && !c.url.includes("hyperliquid"))).toHaveLength(0);
    expect(calls.some((c) => c.headers["x-api-key"])).toBe(false);
    expect(renderExecution(e)).toContain("WOULD SEND BTC LONG");
    expect(executionAlert(e)!.title).toContain("would send BTC long");
  });

  test("dry run with a key reads the account but never posts", async () => {
    const { f, calls } = fakeNet();
    const e = await runExecutor({ report: report(), env: { PROPR_API_KEY: KEY }, fetch: f, now: NOW });
    expect(e.account?.source).toBe("propr");
    expect(e.decisions.find((d) => d.coin === "BTC")!.status).toBe("would_place");
    expect(calls.filter((c) => c.method !== "GET" && !c.url.includes("hyperliquid"))).toHaveLength(0);
    expect(JSON.stringify(e)).not.toContain(KEY);
  });

  test("kill switch: no network at all", async () => {
    const { f, calls } = fakeNet();
    const e = await runExecutor({ report: report(), env: { PROPR_KILL: "true", PROPR_LIVE: "true", PROPR_API_KEY: KEY, PROPR_ACCOUNT_ID: "urn:prp-account:TEST" }, fetch: f, now: NOW });
    expect(e.mode).toBe("killed");
    expect(calls).toHaveLength(0);
    expect(e.decisions.every((d) => d.status === "skipped")).toBe(true);
  });

  const LIVE = { PROPR_LIVE: "true", PROPR_API_KEY: KEY, PROPR_ACCOUNT_ID: "urn:prp-account:TEST" };

  test("live: one bracket with stop and take-profit, key only in the header", async () => {
    const { f, calls } = fakeNet();
    const e = await runExecutor({ report: report(), env: LIVE, fetch: f, now: NOW });
    const posts = calls.filter((c) => c.method === "POST" && c.url.includes("propr"));
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.orders.map((o: any) => o.type)).toEqual(["market", "stop_market", "take_profit_market"]);
    expect(posts[0]!.headers["x-api-key"]).toBe(KEY);
    expect(e.decisions.find((d) => d.coin === "BTC")!.status).toBe("placed");
    expect(JSON.stringify(e)).not.toContain(KEY);
    expect(renderExecution(e)).not.toContain(KEY);
  });

  test("live: a refused stop closes the position at market straight away", async () => {
    const { f, calls } = fakeNet({ stopStatus: "rejected" });
    const e = await runExecutor({ report: report(), env: LIVE, fetch: f, now: NOW });
    const posts = calls.filter((c) => c.method === "POST" && c.url.includes("propr"));
    expect(posts).toHaveLength(2);
    expect(posts[1]!.body.orders[0]).toMatchObject({ type: "market", side: "sell", reduceOnly: true, closePosition: true });
    const d = e.decisions.find((x) => x.coin === "BTC")!;
    expect(d.status).toBe("failed");
    expect(d.reasons.join()).toContain("closed at market");
  });

  test("live: an account id that isn't active halts without sending", async () => {
    const { f, calls } = fakeNet();
    const e = await runExecutor({ report: report(), env: { ...LIVE, PROPR_ACCOUNT_ID: "urn:prp-account:OTHER" }, fetch: f, now: NOW });
    expect(e.halted).toContain("not an active");
    expect(calls.filter((c) => c.method === "POST" && c.url.includes("propr"))).toHaveLength(0);
  });

  test("no long shot: Propr is never contacted", async () => {
    const { f, calls } = fakeNet();
    const e = await runExecutor({ report: report({ ideas: [idea({ rr: 2.1 })] }), env: LIVE, fetch: f, now: NOW });
    expect(calls).toHaveLength(0);
    expect(e.decisions[0]!.status).toBe("skipped");
  });
});
