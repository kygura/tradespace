// Cash out (src/branches/liquidity.ts): fills through a day's volume, the venues, the funding cache and the route.
import { describe, expect, test } from "bun:test";
import { dailyFunding, dailyVol, drawdown, execute, falls, fundingKey, liquidationDrop, survival, parseLiquidityInput, type ExecuteOptions } from "../src/branches/liquidity.ts";
import type { DailyClose } from "../src/branches/sim.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";

const DAY = 86_400_000;
const t0 = Date.parse("2025-12-01");
/** Flat days (high = low = close) with a volume in coins. */
const bars = (rows: [price: number, volume: number, low?: number][]): DailyClose[] => rows.map(([c, v, l], i) => ({ ts: t0 + i * DAY, c, h: c, l: l ?? c, v }));
const opts = (o: Partial<ExecuteOptions> = {}): ExecuteOptions => ({ accountUsd: 10_000, notionalUsd: 1000, leverage: 1, share: 0.1, feeRate: 0, maintenance: () => 1 / 6, slippageX: 0, funding: new Map(), ...o });

describe("execute", () => {
  test("the entry waits for volume and the exit starts early enough to be flat on the last day", () => {
    // $1000 at 10% of $5000 a day: two days in. 75 coins out at 10% of 500 a day: two days out.
    const b = bars([[10, 500], [20, 250], [30, 500], [40, 500], [40, 500], [50, 500]]);
    const r = execute(b, 0, 5, opts());
    expect(r.entry).toMatchObject({ from: "2025-12-01", to: "2025-12-02", days: 2, peakSharePct: 10, usd: 1000 });
    expect(r.entry!.avgPx).toBeCloseTo(1000 / 75, 9); // 50 coins at $10, 25 at $20
    expect(r.exit).toMatchObject({ from: "2025-12-05", to: "2025-12-06", days: 2 });
    expect(r.pnlUsd).toBeCloseTo(50 * 50 + 25 * 40 - 1000, 6);
    expect(r.leftoverUsd).toBe(0);
    expect(r.equity.at(-1)!.value).toBeCloseTo(10_000 + r.pnlUsd, 6);
  });

  test("slippage is volatility x sqrt(share), against the trade both ways", () => {
    const b = bars([[10, 1e6], [11, 1e6], [10, 1e6], [11, 1e6], [10, 1e6], [11, 1e6], [10, 1000], [10, 1000]]);
    const r = execute(b, 6, 7, opts({ slippageX: 1 }));
    const slip = dailyVol(b, 6) * Math.sqrt(0.1);
    expect(slip).toBeGreaterThan(0.02);
    expect(r.entry!.avgPx).toBeCloseTo(10 * (1 + slip), 9);
    expect(r.pnlUsd).toBeLessThan(0); // the price never moved: slippage is the whole result
  });

  test("fees on both sides; funding is charged on what is held, and a negative rate pays", () => {
    const b = bars([[10, 1e6], [10, 1e6], [10, 1e6]]);
    const funding = new Map([[t0, 0.5], [t0 + DAY, -0.01], [t0 + 2 * DAY, 0.002]]); // day 0: nothing held yet
    const r = execute(b, 0, 2, opts({ feeRate: 0.001, funding }));
    expect(r.feesUsd).toBeCloseTo(2, 9);
    expect(r.fundingUsd).toBeCloseTo(-8, 9);
    expect(r.pnlUsd).toBeCloseTo(6, 9);
  });

  test("a low through maintenance loses the margin; the recovery after it doesn't count", () => {
    const b = bars([[10, 1e6], [10, 1e6, 7.9], [50, 1e6]]);
    const five = execute(b, 0, 2, opts({ leverage: 3 }));
    expect(five.liquidatedOn).toBe("2025-12-02"); // equity 1/3 - 21% = 12.3% of entry, under 1/6 of $7.9
    expect(five.pnlUsd).toBeCloseTo(-1000 / 3, 6);
    expect(execute(b, 0, 2, opts()).pnlUsd).toBeCloseTo(4000, 6);
  });

  test("coins no day had room for are left over, not counted as cash; no volume means no entry", () => {
    const r = execute(bars([[10, 1e6], [20, 100], [20, 100]]), 0, 2, opts());
    expect(r.pnlUsd).toBeCloseTo(20 * 10, 6); // 20 of 100 coins sold
    expect(r.leftoverUsd).toBeCloseTo(80 * 20, 6);
    const none = execute(bars([[10, 0], [20, 0], [20, 0]]), 0, 2, opts());
    expect(none).toMatchObject({ entry: null, exit: null, pnlUsd: 0, unfilledUsd: 1000 });
  });
});

test("drawdown and falls: high to low before the high is passed again, and the profit each took", () => {
  const b = bars([[10, 1], [20, 1], [15, 1], [10, 1], [18, 1], [25, 1], [24, 1], [30, 1], [21, 1]]);
  const equity = b.map((x) => ({ ts: x.ts, value: 1000 + (x.c - 10) * 10 }));
  expect(drawdown(equity)).toEqual({ usd: 100, pct: (100 / 1100) * 100, from: "2025-12-02", to: "2025-12-04" });
  const f = falls(b, equity, 1000);
  expect(f.map((x) => [x.from, x.to, Math.round(x.pricePct), Math.round(x.lostUsd), Math.round(x.ofProfitPct!)])).toEqual([
    ["2025-12-02", "2025-12-04", 50, 100, 100],
    ["2025-12-08", "2025-12-09", 30, 90, 45], // still open at the end counts
  ]);
});

test("survival counts the entry days no later low would have closed", () => {
  expect(liquidationDrop(1, 1 / 6)).toBe(1);
  expect(liquidationDrop(3, 1 / 6)).toBeCloseTo(0.2, 9);
  // Entries at 10, 20 and 10 with lows 10, 9, 10 after them: only the one at 20 falls 20%.
  const b = bars([[10, 1], [20, 1, 10], [10, 1, 9], [12, 1, 10]]);
  expect(survival(b, 0.2)).toBeCloseTo((2 / 3) * 100, 9);
  expect(survival(b, 1)).toBe(100);
});

test("dailyFunding sums hours per day, keeps completed days and then asks only for the rest", async () => {
  const kv = new MemoryKv();
  const starts: number[] = [];
  const net = (async (_: unknown, init: RequestInit) => {
    const { startTime } = JSON.parse(String(init.body));
    starts.push(startTime);
    return Response.json(Array.from({ length: 500 }, (_, i) => ({ time: startTime + i * 3_600_000 + 50, fundingRate: "0.001" })).filter((r) => r.time <= now));
  }) as unknown as typeof fetch;
  let now = t0 + 30 * DAY + 5 * 3_600_000;
  const days = await dailyFunding("VVV", t0, now, kv, net);
  expect(starts).toHaveLength(2);
  expect(days.get(t0)).toBeCloseTo(0.024, 9);
  expect(days.get(t0 + 20 * DAY)).toBeCloseTo(0.024, 9); // no hour lost or doubled across pages
  expect(((await kv.get(fundingKey("VVV"))) as { days: unknown[] }).days).toHaveLength(30);
  starts.length = 0;
  now += DAY;
  expect(await dailyFunding("VVV", t0 + DAY, now, kv, net)).toHaveProperty("size", 32);
  expect(starts).toEqual([t0 + 30 * DAY]);
});

test("input: the first thing wrong is named", () => {
  const ok = { coin: "VVV", accountUsd: 2e6, positionsUsd: [5e4, 1e5], leverages: [1, 3, 5], startDate: "2025-12-01", sharePct: 10 };
  const now = Date.parse("2026-12-25");
  expect(parseLiquidityInput(ok, now)).toEqual({ ok: true, input: { ...ok, sizeIs: "margin", slippageX: 1 } });
  for (const [bad, field] of [[{ coin: "a b" }, "coin"], [{ accountUsd: 0 }, "accountUsd"], [{ positionsUsd: [] }, "positionsUsd"], [{ positionsUsd: [3e6] }, "positionsUsd"], [{ leverages: [0.5] }, "leverages"], [{ startDate: "2026-12-25" }, "startDate"], [{ endDate: "2025-11-01" }, "startDate"], [{ sharePct: 0 }, "sharePct"], [{ sizeIs: "x" }, "sizeIs"]] as const) {
    const r = parseLiquidityInput({ ...ok, ...bad }, now);
    expect(!r.ok && r.error).toContain(field);
  }
  expect(parseLiquidityInput({ ...ok, positionsUsd: [3e6], leverages: [3], sizeIs: "notional" }, now).ok).toBe(true);
});

describe("cash-out route", () => {
  // A year from a $1 low to $30 on any coin; Hyperliquid caps it at 3x, Bitget lists it at 20x with little volume.
  const n = 200;
  const from = Math.floor(Date.now() / DAY) * DAY - n * DAY;
  const px = (i: number) => (i < 40 ? 1 + (i % 2) * 0.05 : 1 + ((i - 40) / (n - 40)) * 29);
  const series = (v: number): DailyClose[] => Array.from({ length: n + 1 }, (_, i) => ({ ts: from + i * DAY, c: px(i), h: px(i), l: px(i), v }));
  const start = new Date(from + 40 * DAY).toISOString().slice(0, 10);
  const net = (async (url: unknown, init?: RequestInit) => {
    const u = new URL(String(url));
    if (u.host.includes("bitget")) {
      const row = (b: DailyClose) => [b.ts, b.c, b.h, b.l, b.c, b.v, 0].map(String);
      if (u.pathname.endsWith("/contracts")) return Response.json({ data: [{ maxLever: "20", takerFeeRate: "0.0006" }] });
      if (u.pathname.endsWith("/query-position-lever")) return Response.json({ data: [{ endUnit: "600000", leverage: "20", keepMarginRate: "0.025" }, { endUnit: "1000000", leverage: "2", keepMarginRate: "0.3" }] });
      if (u.pathname.endsWith("/open-interest")) return Response.json({ data: { openInterestList: [{ size: "1000" }] } });
      if (u.pathname.endsWith("/candles")) return Response.json({ data: series(50_000).slice(-2).map(row) });
      return Response.json({ data: series(50_000).filter((b) => b.ts < +u.searchParams.get("endTime")!).slice(-90).map(row) });
    }
    const body = JSON.parse(String(init!.body));
    if (body.type === "metaAndAssetCtxs") return Response.json([{ universe: [{ name: "VVV", maxLeverage: 3 }] }, [{ markPx: "30", oraclePx: "30", funding: "0", openInterest: "2000000", dayNtlVlm: "1", prevDayPx: "30" }]]);
    return Response.json([]);
  }) as unknown as typeof fetch;
  const post = (body: unknown) =>
    createApp({ env: {}, journal: new Journal(new MemoryKv()), loadCandlesFn: async () => ({ candles: { VVV: series(1e6), BTC: series(1) }, notes: [] }), liquidityFetch: net })(
      new Request("http://x/api/branches/liquidity", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    ).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
  const ask = { coin: "vvv", accountUsd: 2e6, positionsUsd: [1e5], leverages: [1, 3, 5, 30], startDate: start, sharePct: 10 };

  test("each run gets a venue that allows its leverage, and the gap adds up", async () => {
    const { status, body } = await post(ask);
    expect(status).toBe(200);
    expect(body.runs.map((r: any) => r.venue)).toEqual(["Hyperliquid", "Hyperliquid", "Bitget", undefined]);
    expect(body.runs[3].error).toContain("Hyperliquid allows 3x");
    expect(body.runs[0].config.allocations[0]).toEqual({ coin: "VVV", weightPct: 5 });
    expect(body.runs[0].paper.pnlUsd).toBeCloseTo(1e5 * 29, 0);
    expect(body.runs[1].paper.pnlUsd).toBeCloseTo(3e5 * 29, 0);
    for (const r of body.runs.slice(0, 3)) {
      const g = r.gap;
      expect(r.paper.pnlUsd + g.timingUsd + g.slippageUsd + g.uncashedUsd + g.feesUsd + g.fundingUsd).toBeCloseTo(r.real.pnlUsd, 2);
      expect(r.real.pnlUsd).toBeLessThan(r.paper.pnlUsd);
    }
    // 1000 coins open on Bitget: the 5x run could not exist there.
    expect(body.runs[2].size.oiPct).toBeGreaterThan(100);
    expect(body.runs[2].warnings[0]).toContain("Not a real position");
  });

  test("every leverage side by side; a size the venue won't open at that leverage is a ghost", async () => {
    const { body } = await post(ask);
    const [{ runs }] = body.levels;
    expect(runs.map((r: any) => r.leverage)).toEqual([1, 2, 3, 4, 5, 10, 20, 30]);
    expect(runs[0].paper).toBeUndefined(); // no curves here
    const at = (l: number) => runs.find((r: any) => r.leverage === l);
    expect(at(2).ghost).toBe(false);
    expect(at(10).warnings[0]).toContain("at $1M it allows 2x"); // $100k x 10
    expect(at(20).warnings[0]).toContain("no position");
    expect(at(1).survivalPct).toBe(100);
    expect(at(1).liquidationDropPct).toBe(100);
  });

  test("a start before the coin's first bar is a 422; a bad input a 400", async () => {
    const early = await post({ ...ask, startDate: new Date(from - 5 * DAY).toISOString().slice(0, 10) });
    expect(early.status).toBe(422);
    expect(early.body.error).toContain("no daily bars before");
    expect((await post({ ...ask, sharePct: 0 })).status).toBe(400);
  });
});
