// Branches: the engine and Monte Carlo tests are hypertrade's (src/server/sim/*.test.ts), ported as they were.
import { describe, expect, test } from "bun:test";
import { simulate, NoPriceDataError, resolveSchedule, runBranch, runMonteCarlo, PERP_PROJECTION_SKIPPED, type DailyClose } from "../src/branches/sim.ts";
import { normalizeCoins, parseBranchConfig, type BranchConfig } from "../src/branches/config.ts";
import { binanceDaily, branchCoins, cachedCandles, candleKey, loadCandles } from "../src/branches/candles.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";

const DAY = 86400000;
const d0 = Date.parse("2024-01-01");
const d1 = d0 + DAY;
const d2 = d0 + 2 * DAY;

function candles(prices: number[], start = d0): DailyClose[] {
  return prices.map((c, i) => ({ ts: start + i * DAY, c }));
}

describe("simulate", () => {
  test("single-asset buy-and-hold equity curve", () => {
    const config: BranchConfig = {
      startDate: "2024-01-01",
      initialCapitalUsd: 1000,
      allocations: [{ coin: "BTC", weightPct: 100 }],
      rebalance: "none",
    };
    const result = simulate(config, { BTC: candles([100, 110, 121]) });

    expect(result.equity).toEqual([
      { ts: d0, value: 1000 },
      { ts: d1, value: 1100 },
      { ts: d2, value: 1210 },
    ]);
    // portfolio *is* 100% BTC, so it tracks the BTC benchmark exactly.
    expect(result.benchmarks.btc).toEqual(result.equity);
    expect(result.stats.finalValue).toBe(1210);
    expect(result.stats.vsBtcPct).toBeCloseTo(0, 6);
    expect(result.stats.vsUsdcPct).toBeCloseTo(21, 6);
  });

  test("60/40 two-asset monthly rebalance (hand-computable 3-point series)", () => {
    const jan31 = Date.parse("2024-01-31");
    const feb01 = Date.parse("2024-02-01");
    const feb02 = Date.parse("2024-02-02");
    const config: BranchConfig = {
      startDate: "2024-01-31",
      initialCapitalUsd: 1000,
      allocations: [
        { coin: "ETH", weightPct: 60 },
        { coin: "USDC", weightPct: 40 },
      ],
      rebalance: "monthly",
    };
    const result = simulate(config, {
      // flat BTC candles: only needed to derive the grid + benchmark.
      BTC: [
        { ts: jan31, c: 100 },
        { ts: feb01, c: 100 },
        { ts: feb02, c: 100 },
      ],
      ETH: [
        { ts: jan31, c: 100 },
        { ts: feb01, c: 110 },
        { ts: feb02, c: 121 },
      ],
    });

    expect(result.equity[0]!.value).toBeCloseTo(1000, 6);
    expect(result.equity[1]!.value).toBeCloseTo(1060, 6); // month rolls over -> rebalance
    expect(result.equity[2]!.value).toBeCloseTo(1123.6, 6); // same month -> no rebalance
  });

  test("60/40 two-asset weekly rebalance (hand-computable 3-point series)", () => {
    // Weekly buckets are epoch-anchored (floor(ts / 7 days)), and the Unix
    // epoch was a Thursday, so the bucket boundary falls on Thu 00:00 UTC.
    // 2024-01-03 is a Wednesday and 2024-01-04 is the following Thursday,
    // so the rebalance fires crossing day0->day1 here — same timing as the
    // monthly test above, so the expected values are identical.
    const jan03 = Date.parse("2024-01-03");
    const jan04 = Date.parse("2024-01-04");
    const jan05 = Date.parse("2024-01-05");
    const config: BranchConfig = {
      startDate: "2024-01-03",
      initialCapitalUsd: 1000,
      allocations: [
        { coin: "ETH", weightPct: 60 },
        { coin: "USDC", weightPct: 40 },
      ],
      rebalance: "weekly",
    };
    const result = simulate(config, {
      BTC: [
        { ts: jan03, c: 100 },
        { ts: jan04, c: 100 },
        { ts: jan05, c: 100 },
      ],
      ETH: [
        { ts: jan03, c: 100 },
        { ts: jan04, c: 110 },
        { ts: jan05, c: 121 },
      ],
    });

    expect(result.equity[0]!.value).toBeCloseTo(1000, 6);
    expect(result.equity[1]!.value).toBeCloseTo(1060, 6); // Wed->Thu crosses the epoch-week boundary -> rebalance
    expect(result.equity[2]!.value).toBeCloseTo(1123.6, 6); // still Thursday's week -> no rebalance
  });

  test("threshold5pct rebalance triggers only once drift exceeds 5pp", () => {
    const config: BranchConfig = {
      startDate: "2024-01-01",
      initialCapitalUsd: 1000,
      allocations: [
        { coin: "BTC", weightPct: 50 },
        { coin: "USDC", weightPct: 50 },
      ],
      rebalance: "threshold5pct",
    };
    const result = simulate(config, { BTC: candles([100, 116, 130, 143]) });

    expect(result.equity[1]!.value).toBeCloseTo(1080, 6); // 3.7pp drift, no rebalance
    expect(result.equity[2]!.value).toBeCloseTo(1150, 6); // 6.5pp drift -> rebalances (total unchanged)
    expect(result.equity[3]!.value).toBeCloseTo(1207.5, 6); // post-rebalance qty carries fwd
    expect(result.equity[3]!.value).not.toBeCloseTo(1215, 1); // naive (unrebalanced) hold value
  });

  test("max drawdown on a known series", () => {
    const config: BranchConfig = {
      startDate: "2024-01-01",
      initialCapitalUsd: 100,
      allocations: [{ coin: "BTC", weightPct: 100 }],
      rebalance: "none",
    };
    const result = simulate(config, { BTC: candles([100, 120, 90, 110, 80, 150]) });
    expect(result.stats.maxDrawdownPct).toBeCloseTo(33.3333333, 5);
  });

  test("CAGR over an exact 2-year span", () => {
    const twoYearsLater = d0 + 730 * DAY;
    const config: BranchConfig = {
      startDate: "2024-01-01",
      initialCapitalUsd: 1000,
      allocations: [{ coin: "BTC", weightPct: 100 }],
      rebalance: "none",
    };
    const result = simulate(config, {
      BTC: [
        { ts: d0, c: 100 },
        { ts: twoYearsLater, c: 121 },
      ],
    });
    expect(result.stats.cagrPct).toBeCloseTo(10, 6);
  });

  test("stablecoin allocation stays flat $1 and benchmarks compute independently", () => {
    const config: BranchConfig = {
      startDate: "2024-01-01",
      initialCapitalUsd: 500,
      allocations: [{ coin: "USDC", weightPct: 100 }],
      rebalance: "none",
    };
    const result = simulate(config, { BTC: candles([100, 200, 50]) });

    expect(result.equity).toEqual([
      { ts: d0, value: 500 },
      { ts: d1, value: 500 },
      { ts: d2, value: 500 },
    ]);
    expect(result.benchmarks.btc).toEqual([
      { ts: d0, value: 500 },
      { ts: d1, value: 1000 },
      { ts: d2, value: 250 },
    ]);
    expect(result.benchmarks.usdc).toEqual([
      { ts: d0, value: 500 },
      { ts: d1, value: 500 },
      { ts: d2, value: 500 },
    ]);
  });

  test("allocation coin with an empty candle series fails fast instead of corrupting the result with NaN", () => {
    const config: BranchConfig = {
      startDate: "2024-01-01",
      initialCapitalUsd: 1000,
      allocations: [
        { coin: "BTC", weightPct: 50 },
        { coin: "ETH", weightPct: 50 },
      ],
      rebalance: "none",
    };
    // ETH resolves to [] — e.g. both backfill sources failed for it.
    expect(() => simulate(config, { BTC: candles([100, 110]), ETH: [] })).toThrow(NoPriceDataError);
    expect(() => simulate(config, { BTC: candles([100, 110]) })).toThrow(NoPriceDataError);
  });

  test("before a coin's first candle its first close is used (flat backward extrapolation)", () => {
    const config: BranchConfig = { startDate: "2024-01-01", initialCapitalUsd: 1000, allocations: [{ coin: "ETH", weightPct: 100 }], rebalance: "none" };
    const result = simulate(config, { BTC: candles([100, 100, 100]), ETH: [{ ts: d0 + 2 * DAY, c: 50 }] });
    expect(result.equity.map((p) => p.value)).toEqual([1000, 1000, 1000]);
  });

  test("missing-candle-day carries forward the last known close", () => {
    const d3 = d0 + 3 * DAY;
    const config: BranchConfig = {
      startDate: "2024-01-01",
      initialCapitalUsd: 1000,
      allocations: [{ coin: "ETH", weightPct: 100 }],
      rebalance: "none",
    };
    const result = simulate(config, {
      BTC: candles([100, 100, 100, 100]), // defines the 4-day grid
      ETH: [
        { ts: d0, c: 100 },
        // d1 missing -> carry forward 100
        { ts: d2, c: 100 },
        { ts: d3, c: 110 },
      ],
    });

    expect(result.equity).toEqual([
      { ts: d0, value: 1000 },
      { ts: d1, value: 1000 },
      { ts: d2, value: 1000 },
      { ts: d3, value: 1100 },
    ]);
  });
});

describe("simulate — perp legs and DCA", () => {
  const flatBtc = (n: number, start = d0) => candles(Array(n).fill(100), start);

  test("explicit long/1x allocation is a spot leg: identical to the old shape", () => {
    const base: BranchConfig = {
      startDate: "2024-01-01",
      initialCapitalUsd: 1000,
      allocations: [{ coin: "BTC", weightPct: 50 }, { coin: "USDC", weightPct: 50 }],
      rebalance: "threshold5pct",
    };
    const explicit: BranchConfig = {
      ...base,
      allocations: [{ coin: "BTC", weightPct: 50, side: "long", leverage: 1 }, { coin: "USDC", weightPct: 50 }],
    };
    const btc = { BTC: candles([100, 116, 130, 143]) };
    expect(simulate(explicit, btc)).toEqual(simulate(base, btc));
  });

  test("short 1x gains when price falls", () => {
    const config: BranchConfig = {
      startDate: "2024-01-01",
      initialCapitalUsd: 1000,
      allocations: [{ coin: "ETH", weightPct: 100, side: "short" }],
      rebalance: "none",
    };
    const r = simulate(config, { BTC: flatBtc(3), ETH: candles([100, 90, 80]) });
    // pnl = -1 * 1000 * (px/100 - 1)
    expect(r.equity.map((p) => p.value)).toEqual([1000, 1100, 1200]);
  });

  test("long 3x pnl is 3x the price move on the margin", () => {
    const config: BranchConfig = {
      startDate: "2024-01-01",
      initialCapitalUsd: 1000,
      allocations: [{ coin: "ETH", weightPct: 100, leverage: 3 }],
      rebalance: "none",
    };
    const r = simulate(config, { BTC: flatBtc(3), ETH: candles([100, 110, 105]) });
    expect(r.equity[1]!.value).toBeCloseTo(1300, 6); // 1000 + 3000 * 0.10
    expect(r.equity[2]!.value).toBeCloseTo(1150, 6); // 1000 + 3000 * 0.05
  });

  test("long 3x is liquidated by the intraday low even though the close recovers, and stays 0", () => {
    const config: BranchConfig = {
      startDate: "2024-01-01",
      initialCapitalUsd: 1000,
      allocations: [{ coin: "ETH", weightPct: 50, leverage: 3 }, { coin: "USDC", weightPct: 50 }],
      rebalance: "none",
    };
    const r = simulate(config, {
      BTC: flatBtc(3),
      ETH: [
        { ts: d0, c: 100, l: 50 }, // day-0 low precedes entry at the close: ignored
        { ts: d1, c: 100, l: 66 }, // 500 + 1500 * (66/100 - 1) = -10 -> liquidated
        { ts: d2, c: 120 }, // would be 500 + 1500 * 0.2 = 800 unliquidated
      ],
    });
    expect(r.equity.map((p) => p.value)).toEqual([1000, 500, 500]);
  });

  test("short 2x is liquidated via the intraday high (exactly 100% margin loss)", () => {
    const config: BranchConfig = {
      startDate: "2024-01-01",
      initialCapitalUsd: 1000,
      allocations: [{ coin: "ETH", weightPct: 50, side: "short", leverage: 2 }, { coin: "USDC", weightPct: 50 }],
      rebalance: "none",
    };
    const r = simulate(config, {
      BTC: flatBtc(3),
      ETH: [
        { ts: d0, c: 100 },
        { ts: d1, c: 100, h: 150 }, // 500 - 1000 * 0.5 = 0 -> liquidated
        { ts: d2, c: 50 }, // would be 500 + 1000 * 0.5 = 1000 unliquidated
      ],
    });
    expect(r.equity.map((p) => p.value)).toEqual([1000, 500, 500]);
  });

  test("a rebalance re-funds a liquidated leg at the current price", () => {
    const jan31 = Date.parse("2024-01-31");
    const feb01 = Date.parse("2024-02-01");
    const feb02 = Date.parse("2024-02-02");
    const config: BranchConfig = {
      startDate: "2024-01-31",
      initialCapitalUsd: 1000,
      allocations: [{ coin: "ETH", weightPct: 50, leverage: 3 }, { coin: "USDC", weightPct: 50 }],
      rebalance: "monthly",
    };
    const r = simulate(config, {
      BTC: flatBtc(3, jan31),
      ETH: [
        { ts: jan31, c: 100 },
        { ts: feb01, c: 100, l: 66 }, // liquidated -> 500 left, then month rolls -> margin 250 @ 100, USDC 250
        { ts: feb02, c: 110 }, // 250 + 750 * 0.1 + 250
      ],
    });
    expect(r.equity[1]!.value).toBeCloseTo(500, 6);
    expect(r.equity[2]!.value).toBeCloseTo(575, 6);
  });

  test("weekly DCA moves USDC into ETH (not in allocations), partial last buy, then stops", () => {
    // Epoch weeks roll over on Thursdays: Wed Jan 3 is day 0, each later point is a Thursday.
    const ts = ["2024-01-03", "2024-01-04", "2024-01-11", "2024-01-18", "2024-01-25", "2024-02-01"].map(Date.parse);
    const config: BranchConfig = {
      startDate: "2024-01-03",
      initialCapitalUsd: 250,
      allocations: [{ coin: "USDC", weightPct: 100 }],
      rebalance: "none",
      dca: [{ coin: "ETH", amountUsd: 100, every: "weekly" }],
    };
    const ethPx = [100, 100, 200, 50, 100, 200];
    const r = simulate(config, {
      BTC: ts.map((t) => ({ ts: t, c: 100 })),
      ETH: ts.map((t, i) => ({ ts: t, c: ethPx[i]! })),
    });
    // Equity is marked before that day's buy (a buy at the close doesn't change value).
    // Jan 4: buy 1 ETH @100 (USDC 150). Jan 11: 150+200=350, buy 0.5 @200 (USDC 50).
    // Jan 18: 50+75=125, partial buy 50 -> 1 ETH @50 (USDC 0). Jan 25: 2.5*100.
    // Feb 1: 2.5*200 = 500 — an over-buy on an empty sleeve would show 600.
    expect(r.equity.map((p) => p.value)).toEqual([250, 250, 350, 125, 250, 500]);
  });

  test("DCA coin without candle data fails fast with NoPriceDataError", () => {
    const config: BranchConfig = {
      startDate: "2024-01-01",
      initialCapitalUsd: 1000,
      allocations: [{ coin: "USDC", weightPct: 100 }],
      rebalance: "none",
      dca: [{ coin: "SOL", amountUsd: 100, every: "monthly" }],
    };
    expect(() => simulate(config, { BTC: flatBtc(2) })).toThrow(NoPriceDataError);
  });

  test("monthly rebalance leaves DCA-only coins alone (no value created from nothing)", () => {
    const ts = ["2024-01-31", "2024-02-01", "2024-03-01", "2024-04-01"].map(Date.parse);
    const config: BranchConfig = {
      startDate: "2024-01-31",
      initialCapitalUsd: 1000,
      allocations: [{ coin: "USDC", weightPct: 100 }],
      rebalance: "monthly",
      dca: [{ coin: "ETH", amountUsd: 100, every: "monthly" }],
    };
    const flat = ts.map((t) => ({ ts: t, c: 100 }));
    const r = simulate(config, { BTC: flat, ETH: flat });
    expect(r.equity.map((p) => p.value)).toEqual([1000, 1000, 1000, 1000]);
  });

  test("DCA falls back to the USDT sleeve once USDC is exhausted", () => {
    const ts = ["2024-01-31", "2024-02-01", "2024-03-01", "2024-04-01"].map(Date.parse);
    const config: BranchConfig = {
      startDate: "2024-01-31",
      initialCapitalUsd: 200,
      allocations: [{ coin: "USDC", weightPct: 25 }, { coin: "USDT", weightPct: 75 }],
      rebalance: "none",
      dca: [{ coin: "ETH", amountUsd: 100, every: "monthly" }],
    };
    const ethPx = [100, 100, 100, 200];
    const r = simulate(config, { BTC: ts.map((t) => ({ ts: t, c: 100 })), ETH: ts.map((t, i) => ({ ts: t, c: ethPx[i]! })) });
    // Feb: 50 USDC + 50 USDT -> 1 ETH. Mar: 100 USDT -> 1 ETH (sleeve empty). Apr: 2 ETH @200 = 400.
    expect(r.equity.at(-1)!.value).toBeCloseTo(400, 6);
  });

  test("liquidation without l/h falls back to the close", () => {
    const config: BranchConfig = {
      startDate: "2024-01-01",
      initialCapitalUsd: 1000,
      allocations: [{ coin: "ETH", weightPct: 50, leverage: 2 }, { coin: "USDC", weightPct: 50 }],
      rebalance: "none",
    };
    const r = simulate(config, { BTC: flatBtc(3), ETH: candles([100, 40, 100]) });
    expect(r.equity.map((p) => p.value)).toEqual([1000, 500, 500]);
  });

  test("a startDate after the last candle is an error, not a flat result", () => {
    const config: BranchConfig = {
      startDate: "2030-01-01",
      initialCapitalUsd: 1000,
      allocations: [{ coin: "BTC", weightPct: 100 }],
      rebalance: "none",
    };
    expect(() => simulate(config, { BTC: flatBtc(3) })).toThrow("no price history in range");
  });
});

describe("runMonteCarlo", () => {
  const allocations = [{ coin: "ETH", weightPct: 100 }];
  const scenario = { horizonDays: 30, assumptions: [{ coin: "ETH", annualReturnPct: 40, annualVolPct: 70 }], paths: 200 };
  const startTs = Date.parse("2024-01-01");

  test("is deterministic for a given seed", () => {
    const a = runMonteCarlo(scenario, allocations, 1000, startTs, 42);
    const b = runMonteCarlo(scenario, allocations, 1000, startTs, 42);
    expect(a).toEqual(b);
  });

  test("differs for a different seed", () => {
    const a = runMonteCarlo(scenario, allocations, 1000, startTs, 1);
    const b = runMonteCarlo(scenario, allocations, 1000, startTs, 2);
    expect(a.median.at(-1)!.value).not.toBeCloseTo(b.median.at(-1)!.value, 6);
  });

  test("curves span horizonDays+1 points anchored at the starting value", () => {
    const r = runMonteCarlo(scenario, allocations, 1000, startTs, 7);
    expect(r.median).toHaveLength(31);
    expect(r.p10).toHaveLength(31);
    expect(r.p90).toHaveLength(31);
    expect(r.median[0]).toEqual({ ts: startTs, value: 1000 });
    expect(r.p10[0]).toEqual({ ts: startTs, value: 1000 });
    expect(r.p90[0]).toEqual({ ts: startTs, value: 1000 });
    expect(r.median[1]!.ts).toBe(startTs + DAY);
  });

  test("p10 <= median <= p90 at every step past day 0", () => {
    const r = runMonteCarlo(scenario, allocations, 1000, startTs, 99);
    for (let i = 1; i < r.median.length; i++) {
      expect(r.p10[i]!.value).toBeLessThanOrEqual(r.median[i]!.value);
      expect(r.median[i]!.value).toBeLessThanOrEqual(r.p90[i]!.value);
    }
  });

  test("caps paths at 500 regardless of requested count", () => {
    const r = runMonteCarlo({ ...scenario, paths: 5000 }, allocations, 1000, startTs, 3);
    expect(r.median).toHaveLength(31); // doesn't blow up / still produces a valid curve
  });
});

describe("runBranch", () => {
  const T0 = Date.parse("2024-01-01");
  const data = { BTC: candles([100, 110, 121], T0), ETH: candles([10, 9, 12], T0) };
  const scenario = { horizonDays: 30, paths: 50, assumptions: [{ coin: "ETH", annualReturnPct: 40, annualVolPct: 70 }] };
  const cfg = (eth: BranchConfig["allocations"][number]): BranchConfig => ({ startDate: "2024-01-01", initialCapitalUsd: 1000, allocations: [eth, { coin: "USDC", weightPct: 50 }], rebalance: "none", scenario });

  test("an unlevered long-only branch gets its projection and no warning", () => {
    const r = runBranch(cfg({ coin: "ETH", weightPct: 50 }), data, T0);
    expect(r.montecarlo?.median).toHaveLength(31);
    expect(r.warnings).toEqual([]);
  });

  test.each([[{ side: "short" as const }], [{ leverage: 3 }]])("a perp leg %p skips the projection with a warning; the replay still runs", (leg) => {
    const r = runBranch(cfg({ coin: "ETH", weightPct: 50, ...leg }), data, T0);
    expect(r.montecarlo).toBeUndefined();
    expect(r.warnings).toEqual([PERP_PROJECTION_SKIPPED]);
    expect(r.equity).toHaveLength(3);
  });

  test("an explicit long 1x leg is spot, so the projection runs", () => {
    expect(runBranch(cfg({ coin: "ETH", weightPct: 50, side: "long", leverage: 1 }), data, T0).montecarlo).toBeDefined();
  });
});

describe("parseBranchConfig", () => {
  const base = { startDate: "2024-01-01", initialCapitalUsd: 10000, allocations: [{ coin: "ETH", weightPct: 60 }, { coin: "USDC", weightPct: 40 }], rebalance: "monthly" };

  test("takes hypertrade's shape, with perp legs, DCA and a scenario", () => {
    const raw = { ...base, description: "x", allocations: [{ coin: "SOL", weightPct: 30, side: "long", leverage: 3 }, { coin: "USDC", weightPct: 70 }], dca: [{ coin: "ETH", amountUsd: 100, every: "weekly" }], scenario: { horizonDays: 90, paths: 200, assumptions: [{ coin: "SOL", annualReturnPct: 40, annualVolPct: 80 }] } };
    const r = parseBranchConfig(raw);
    expect(r).toEqual({ ok: true, config: raw as BranchConfig });
  });

  test.each([
    [{ ...base, startDate: "soon" }, "startDate"],
    [{ ...base, rebalance: "daily" }, "rebalance"],
    [{ ...base, initialCapitalUsd: 0 }, "initialCapitalUsd"],
    [{ ...base, allocations: [{ coin: "USDC", weightPct: 100, side: "short" }] }, "stablecoins"],
    [{ ...base, allocations: [{ coin: "ETH", weightPct: 100, leverage: 51 }] }, "leverage"],
    [{ ...base, allocations: [{ coin: "ETH/USD", weightPct: 100 }] }, "coin"],
    [{ ...base, allocations: [{ coin: "ETH", weightPct: 100, extra: 1 }] }, "unknown field"],
    [{ ...base, allocations: Array(11).fill({ coin: "ETH", weightPct: 1 }) }, "at most 10"],
    [{ ...base, scenario: { horizonDays: 4000, paths: 10, assumptions: [] } }, "horizonDays"],
    [{ ...base, dca: [{ coin: "ETH", amountUsd: 10, every: "daily" }] }, "every"],
  ])("refuses %#", (raw, why) => {
    const r = parseBranchConfig(raw);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain(why);
  });

  test("normalizeCoins uppercases plain coins and leaves kPEPE and dex:COIN alone", () => {
    const c = normalizeCoins({ ...(base as BranchConfig), allocations: [{ coin: "eth", weightPct: 50 }, { coin: "kPEPE", weightPct: 25 }, { coin: "xyz:TSLA", weightPct: 25 }], dca: [{ coin: "sol", amountUsd: 1, every: "weekly" }] });
    expect(c.allocations.map((a) => a.coin)).toEqual(["ETH", "kPEPE", "xyz:TSLA"]);
    expect(c.dca![0]!.coin).toBe("SOL");
  });
});

/** A fetch that answers Hyperliquid's candleSnapshot and Binance's klines from fixed daily closes. */
function fakeMarkets(hl: Record<string, [number, number]>, binance: Record<string, [number, number]>, calls: string[] = []) {
  const days = ([from, to]: [number, number], lo: number, hi: number) => {
    const out: number[] = [];
    for (let t = Math.max(from, lo); t <= Math.min(to, hi); t += DAY) out.push(t);
    return out;
  };
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push(u);
    if (u.includes("binance")) {
      const q = new URL(u).searchParams;
      const range = binance[q.get("symbol")!.replace(/USDT$/, "")];
      if (!range) return new Response(JSON.stringify({ code: -1121 }), { status: 400 });
      const ts = days(range, +q.get("startTime")!, +q.get("endTime")!).slice(0, +q.get("limit")!);
      return Response.json(ts.map((t) => [t, "1", "2", "0.5", "1", "9"]));
    }
    const { req } = JSON.parse(String(init!.body));
    const range = hl[req.coin];
    return Response.json(range ? days(range, req.startTime, req.endTime).map((t) => ({ t, h: "120", l: "80", c: "100" })) : []);
  }) as typeof fetch;
}

describe("loadCandles", () => {
  const start = Date.parse("2022-01-01");
  const listed = Date.parse("2023-06-01");
  const now = Date.parse("2024-01-01");
  const cfg = (coins: string[]): BranchConfig => ({ startDate: "2022-01-01", initialCapitalUsd: 1000, allocations: coins.map((coin) => ({ coin, weightPct: 100 / coins.length })), rebalance: "none" });

  test("Hyperliquid alone when it covers the start; stables never fetched", async () => {
    const calls: string[] = [];
    const r = await loadCandles(cfg(["BTC", "USDC"]), now, fakeMarkets({ BTC: [start - DAY, now] }, {}, calls));
    expect(Object.keys(r.candles)).toEqual(["BTC"]);
    expect(r.candles.BTC![0]).toEqual({ ts: start - DAY, c: 100, l: 80, h: 120 });
    expect(r.notes).toEqual([]);
    expect(calls.some((u) => u.includes("binance"))).toBe(false);
  });

  test("Binance spot fills below the listing, paged, with no overlap; kPEPE scaled by 1000", async () => {
    const r = await loadCandles(cfg(["kPEPE"]), now, fakeMarkets({ BTC: [start - DAY, now], kPEPE: [listed, now] }, { PEPE: [start - DAY, now] }));
    const s = r.candles.kPEPE!;
    expect(s[0]!.ts).toBe(start - DAY);
    expect(s.every((b, i) => i === 0 || b.ts - s[i - 1]!.ts === DAY)).toBe(true); // contiguous: > 1000 days of Binance, then HL
    expect(s.find((b) => b.ts === listed - DAY)!.c).toBe(1000);
    expect(s.find((b) => b.ts === listed)!.c).toBe(100);
    expect(r.notes).toEqual(["kPEPE: Binance spot from 2021-12-31, Hyperliquid from 2023-06-01"]);
  });

  test("a coin with no Binance market keeps Hyperliquid's history only", async () => {
    expect(await binanceDaily("NEW", start, listed, fakeMarkets({}, {}))).toEqual([]);
    expect(await binanceDaily("xyz:TSLA", start, listed, fakeMarkets({}, {}))).toEqual([]);
    const r = await loadCandles(cfg(["NEW"]), now, fakeMarkets({ BTC: [start - DAY, now], NEW: [listed, now] }, {}));
    expect(r.candles.NEW![0]!.ts).toBe(listed);
  });
});

describe("branches API", () => {
  const T0 = Date.parse("2024-01-01");
  const fixture = { BTC: candles([100, 110, 121], T0), ETH: candles([10, 9, 12], T0) };
  const app = () => createApp({ env: {}, journal: new Journal(new MemoryKv()), loadCandlesFn: async () => ({ candles: fixture, notes: ["n"] }) });
  const call = (f: (r: Request) => Promise<Response>, method: string, path: string, body?: unknown) =>
    f(new Request("http://x" + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
  const config = { startDate: "2024-01-01", initialCapitalUsd: 1000, allocations: [{ coin: "eth", weightPct: 50 }, { coin: "USDC", weightPct: 50 }], rebalance: "none" };

  test("create, run, read back, edit (which drops the run), delete", async () => {
    const f = app();
    const made = await call(f, "POST", "/api/branches", { name: " Half ETH ", config });
    expect(made.status).toBe(201);
    expect(made.body.name).toBe("Half ETH");
    expect(made.body.config.allocations[0].coin).toBe("ETH");
    const id = made.body.id;

    const run = await call(f, "POST", `/api/branches/${id}/run`);
    expect(run.status).toBe(200);
    expect(run.body.result.stats.finalValue).toBeCloseTo(1100, 6); // 50 ETH-units of $ go 10 → 12, 500 USDC flat
    expect(run.body.notes).toEqual(["n"]);

    const got = await call(f, "GET", `/api/branches/${id}`);
    expect(got.body.result.result.stats.finalValue).toBeCloseTo(1100, 6);
    expect((await call(f, "GET", "/api/branches")).body).toHaveLength(1);

    await call(f, "PUT", `/api/branches/${id}`, { config: { ...config, rebalance: "weekly" } });
    const edited = await call(f, "GET", `/api/branches/${id}`);
    expect(edited.body.config.rebalance).toBe("weekly");
    expect(edited.body.result).toBe(null);

    expect((await call(f, "DELETE", `/api/branches/${id}`)).status).toBe(200);
    expect((await call(f, "GET", `/api/branches/${id}`)).status).toBe(404);
  });

  test("a bad config or name is refused; a coin without candles is a 422 naming it", async () => {
    const f = app();
    expect((await call(f, "POST", "/api/branches", { name: "x", config: { ...config, rebalance: "daily" } })).body.error).toContain("rebalance");
    expect((await call(f, "POST", "/api/branches", { name: " ", config })).status).toBe(400);
    const made = await call(f, "POST", "/api/branches", { name: "x", config: { ...config, allocations: [{ coin: "SOL", weightPct: 100 }] } });
    const run = await call(f, "POST", `/api/branches/${made.body.id}/run`);
    expect(run.status).toBe(422);
    expect(run.body.error).toBe("no price data for SOL");
  });
});

// Scheduled moves and endDate: the same fixtures as hypertrade's src/server/sim/schedule.test.ts, less the cost cases.
describe("schedule", () => {
  const t0 = Date.parse("2025-01-01");
  const d = (i: number) => new Date(t0 + i * DAY).toISOString().slice(0, 10);
  const BTC: DailyClose[] = [100, 80, 50, 100, 150, 120].map((c, i) => ({ ts: t0 + i * DAY, c, l: c, h: c }));
  const base = (o: Partial<BranchConfig> = {}): BranchConfig => ({
    startDate: d(0),
    initialCapitalUsd: 1000,
    allocations: [{ coin: "USDC", weightPct: 100 }],
    rebalance: "none",
    ...o,
  });
  const values = (r: { equity: { value: number }[] }) => r.equity.map((p) => Math.round(p.value * 100) / 100);
  const inAndOut = (lev?: number): BranchConfig["schedule"] => [
    { date: d(2), allocations: [{ coin: "BTC", weightPct: 100, ...(lev && { leverage: lev }) }] },
    { date: d(4), allocations: [{ coin: "USDC", weightPct: 100 }] },
  ];

  test("cash, buy on a date, sell on a date", () => {
    const r = simulate(base({ schedule: inAndOut() }), { BTC });
    expect(values(r)).toEqual([1000, 1000, 1000, 2000, 3000, 3000]);
    expect(r.moves).toEqual([
      { step: 0, date: d(2), valueUsd: 1000 },
      { step: 1, date: d(4), valueUsd: 3000 },
    ]);
    expect(r.stats.maxDrawdownPct).toBe(0);
  });

  test("hindsight windows fill on the low and the high", () => {
    const schedule: BranchConfig["schedule"] = [
      { date: d(0), until: d(3), allocations: [{ coin: "BTC", weightPct: 100 }] },
      { date: d(3), until: d(5), at: "high", allocations: [{ coin: "USDC", weightPct: 100 }] },
    ];
    expect(resolveSchedule(schedule, { BTC }, BTC.map((c) => c.ts))).toEqual([2, 4]);
    expect(values(simulate(base({ schedule }), { BTC }))).toEqual([1000, 1000, 1000, 2000, 3000, 3000]);
  });

  test("a levered leg between moves", () => {
    expect(values(simulate(base({ schedule: inAndOut(2) }), { BTC }))).toEqual([1000, 1000, 1000, 3000, 5000, 5000]);
  });

  test("a move on day 0 replaces the start; a wiped-out leg stays at zero", () => {
    const r = simulate(base({ schedule: [{ date: d(0), allocations: [{ coin: "BTC", weightPct: 100 }] }] }), { BTC });
    expect(values(r)).toEqual([1000, 800, 500, 1000, 1500, 1200]);
    expect(r.moves).toEqual([{ step: 0, date: d(0), valueUsd: 1000 }]);
    const wiped = simulate(
      base({ allocations: [{ coin: "BTC", weightPct: 100, leverage: 10 }], schedule: [{ date: d(3), allocations: [{ coin: "BTC", weightPct: 100 }] }] }),
      { BTC },
    );
    expect(values(wiped)).toEqual([1000, 0, 0, 0, 0, 0]);
  });

  test("endDate stops the replay", () => {
    const r = simulate(base({ endDate: d(3), allocations: [{ coin: "BTC", weightPct: 100 }], schedule: [{ date: d(4), allocations: [{ coin: "USDC", weightPct: 100 }] }] }), { BTC });
    expect(values(r)).toEqual([1000, 800, 500, 1000]);
    expect(r.moves).toEqual([]);
  });

  test("a levered move skips the projection; an unlevered schedule projects from its last holdings", () => {
    const scenario = { horizonDays: 10, paths: 20, assumptions: [{ coin: "BTC", annualReturnPct: 50, annualVolPct: 60 }] };
    expect(runBranch(base({ scenario, schedule: inAndOut(2) }), { BTC }, t0).warnings).toEqual([PERP_PROJECTION_SKIPPED]);
    // Ends in cash: no return, no spread.
    const mc = runBranch(base({ scenario, schedule: inAndOut() }), { BTC }, t0).montecarlo!;
    expect(mc.p10.at(-1)!.value).toBeCloseTo(3000, 6);
    expect(mc.p90.at(-1)!.value).toBeCloseTo(3000, 6);
  });

  test("config: parses hypertrade's schedule and endDate, rejects bad moves, normalizes their coins", () => {
    const raw = {
      ...base(),
      endDate: "2025-12-31",
      schedule: [{ date: "2025-03-01", until: "2025-04-30", at: "low", ref: "eth", note: "buy the low", allocations: [{ coin: "hype", weightPct: 100, leverage: 2 }] }],
    };
    const c = parseBranchConfig(raw);
    expect(c.ok && c.config.schedule![0]!.until).toBe("2025-04-30");
    expect(c.ok && c.config.endDate).toBe("2025-12-31");
    const n = normalizeCoins((c as { config: BranchConfig }).config);
    expect(n.schedule![0]!.allocations[0]!.coin).toBe("HYPE");
    expect(n.schedule![0]!.ref).toBe("ETH");
    expect(branchCoins(n)).toEqual(["BTC", "HYPE", "ETH"]);
    for (const [bad, msg] of [
      [{ ...raw, endDate: "nope" }, "endDate"],
      [{ ...raw, schedule: [{ date: "2025-03-01", allocations: [] }] }, "schedule[0].allocations"],
      [{ ...raw, schedule: [{ date: "2025-03-01", at: "mid", allocations: [{ coin: "BTC", weightPct: 100 }] }] }, "schedule[0].at"],
      [{ ...raw, schedule: [{ date: "2025-03-01", when: 1, allocations: [{ coin: "BTC", weightPct: 100 }] }] }, "unknown field when"],
      [{ ...raw, schedule: [{ date: "2025-03-01", allocations: [{ coin: "USDC", weightPct: 100, leverage: 2 }] }] }, "stablecoins"],
    ] as const) {
      const r = parseBranchConfig(bad);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.error).toContain(msg);
    }
  });
});

// Costs: hypertrade's hand-computed fixtures (src/server/sim/backtest.test.ts there), so both engines charge the same.
describe("costs", () => {
  const jan31 = Date.parse("2024-01-31");
  const feb01 = Date.parse("2024-02-01");
  const feb02 = Date.parse("2024-02-02");
  const series = (pts: [number, number][]): DailyClose[] => pts.map(([ts, c]) => ({ ts, c }));
  const flat = (tss: number[]) => series(tss.map((ts) => [ts, 100]));

  test("entry fee on the traded notional only; the BTC benchmark pays it too", () => {
    const r = simulate(
      { startDate: "2024-01-31", initialCapitalUsd: 1000, allocations: [{ coin: "BTC", weightPct: 100 }], rebalance: "none", costs: { feeBps: 10 } },
      { BTC: series([[jan31, 100], [feb01, 110]]) },
    );
    expect(r.equity[0]!.value).toBeCloseTo(999, 9);
    expect(r.equity[1]!.value).toBeCloseTo(1098.9, 9);
    expect(r.stats.feesUsd).toBeCloseTo(1, 9);
    expect(r.stats.vsBtcPct).toBeCloseTo(0, 9);
  });

  test("rebalance pays the fee on the turnover back to target", () => {
    // entry: 1% of 500 ETH = 5, so 995 in: 4.975 ETH + 497.5 USDC.
    // Feb 1: ETH 120 -> 597 + 497.5 = 1094.5; target 547.25 ETH, turnover 49.75, fee 0.4975.
    const r = simulate(
      {
        startDate: "2024-01-31",
        initialCapitalUsd: 1000,
        allocations: [{ coin: "ETH", weightPct: 50 }, { coin: "USDC", weightPct: 50 }],
        rebalance: "monthly",
        costs: { feeBps: 100 },
      },
      { BTC: flat([jan31, feb01, feb02]), ETH: series([[jan31, 100], [feb01, 120], [feb02, 120]]) },
    );
    expect(r.equity[1]!.value).toBeCloseTo(1094.0025, 9);
    expect(r.equity[2]!.value).toBeCloseTo(1094.0025, 9);
    expect(r.stats.feesUsd).toBeCloseTo(5.4975, 9);
  });

  test("funding: a long pays on its notional each day, a short receives", () => {
    // 36.5% APR = 0.1%/day on 2x notional: 2000 -> 2.000, then 1996 -> 1.996.
    const base = { startDate: "2024-01-31", initialCapitalUsd: 1000, rebalance: "none" as const, costs: { feeBps: 0, fundingAprPct: 36.5 } };
    const candles = { BTC: flat([jan31, feb01, feb02]), ETH: flat([jan31, feb01, feb02]) };
    const long = simulate({ ...base, allocations: [{ coin: "ETH", weightPct: 100, leverage: 2 }] }, candles);
    expect(long.equity.map((p) => p.value)).toEqual([1000, 998, expect.closeTo(996.004, 9)]);
    expect(long.stats.fundingUsd).toBeCloseTo(3.996, 9);
    const short = simulate({ ...base, allocations: [{ coin: "ETH", weightPct: 100, side: "short", leverage: 2 }] }, candles);
    expect(short.equity[2]!.value).toBeCloseTo(1004.004, 9);
    expect(short.stats.fundingUsd).toBeCloseTo(-4.004, 9);
  });

  test("a scheduled move pays only on the change in notional", () => {
    // Same fixture as hypertrade's schedule test. In: turnover 1000, fee 10 -> 19.8 BTC. At 150: 2970. Out: fee 29.7.
    const t0 = Date.parse("2025-01-01");
    const d = (i: number) => new Date(t0 + i * DAY).toISOString().slice(0, 10);
    const BTC: DailyClose[] = [100, 80, 50, 100, 150, 120].map((c, i) => ({ ts: t0 + i * DAY, c }));
    const base: BranchConfig = { startDate: d(0), initialCapitalUsd: 1000, allocations: [{ coin: "USDC", weightPct: 100 }], rebalance: "none", costs: { feeBps: 100 } };
    const r = simulate(
      { ...base, schedule: [{ date: d(2), allocations: [{ coin: "BTC", weightPct: 100 }] }, { date: d(4), allocations: [{ coin: "USDC", weightPct: 100 }] }] },
      { BTC },
    );
    expect(r.equity.map((p) => Math.round(p.value * 100) / 100)).toEqual([1000, 1000, 990, 1980, 2940.3, 2940.3]);
    expect(r.stats.feesUsd).toBeCloseTo(39.7, 9);
    // Halving the position trades half of it: at 100, 1980 of BTC -> 990 target, fee 9.9.
    const half = simulate(
      { ...base, schedule: [{ date: d(2), allocations: [{ coin: "BTC", weightPct: 100 }] }, { date: d(3), allocations: [{ coin: "BTC", weightPct: 50 }, { coin: "USDC", weightPct: 50 }] }] },
      { BTC },
    );
    expect(half.equity[3]!.value).toBeCloseTo(1970.1, 9);
  });

  test("no costs: totals are zero and parse rejects bad costs", () => {
    const r = simulate(
      { startDate: "2024-01-31", initialCapitalUsd: 1000, allocations: [{ coin: "BTC", weightPct: 100 }], rebalance: "monthly" },
      { BTC: series([[jan31, 100], [feb01, 110]]) },
    );
    expect([r.stats.feesUsd, r.stats.fundingUsd]).toEqual([0, 0]);
    const ok = { startDate: "2024-01-01", initialCapitalUsd: 1, allocations: [], rebalance: "none" };
    const good = parseBranchConfig({ ...ok, costs: { feeBps: 4.5, fundingAprPct: 10 } });
    expect(good.ok && good.config.costs).toEqual({ feeBps: 4.5, fundingAprPct: 10 });
    for (const [costs, msg] of [
      [{ feeBps: 600 }, "costs.feeBps"],
      [{ fundingAprPct: 10 }, "costs.feeBps"],
      [{ feeBps: 1, slippage: 2 }, "unknown field slippage"],
    ] as const) {
      const bad = parseBranchConfig({ ...ok, costs });
      expect(!bad.ok && bad.error).toContain(msg);
    }
  });
});

// Cash flows and rolling starts: hypertrade's hand-computed fixtures (src/server/sim/backtest.test.ts there).
describe("cash flows", () => {
  const jan31 = Date.parse("2024-01-31");
  const feb01 = Date.parse("2024-02-01");
  const feb02 = Date.parse("2024-02-02");
  const mar01 = Date.parse("2024-03-01");
  const series = (pts: [number, number][]): DailyClose[] => pts.map(([ts, c]) => ({ ts, c }));
  const flat = (tss: number[]) => series(tss.map((ts) => [ts, 100]));

  test("a monthly contribution is invested at the target weights; growth stats are time-weighted", () => {
    // Feb 1: 10 BTC at 110 = 1100, +100 buys 0.909 BTC -> 1200. Feb 2: 10.909 x 121 = 1320. TWR: 1.1 x 1.1 = 1.21.
    const r = simulate(
      { startDate: "2024-01-31", initialCapitalUsd: 1000, allocations: [{ coin: "BTC", weightPct: 100 }], rebalance: "none", cashflow: { amountUsd: 100, every: "monthly" } },
      { BTC: series([[jan31, 100], [feb01, 110], [feb02, 121]]) },
    );
    expect(r.equity.map((p) => p.value)).toEqual([1000, 1200, expect.closeTo(1320, 9)]);
    expect(r.stats.twrPct).toBeCloseTo(21, 9);
    expect(r.stats.netFlowUsd).toBe(100);
    // The BTC benchmark gets the same deposits, so a 100% BTC branch ties it.
    expect(r.stats.vsBtcPct).toBeCloseTo(0, 9);
    expect(r.twr!.at(-1)!.value).toBeCloseTo(1210, 9);
  });

  test("withdrawals sell pro rata, stop at zero, and do not count as a drawdown", () => {
    const r = simulate(
      { startDate: "2024-01-31", initialCapitalUsd: 1000, allocations: [{ coin: "USDC", weightPct: 100 }], rebalance: "none", cashflow: { amountUsd: -600, every: "monthly" } },
      { BTC: flat([jan31, feb01, mar01]) },
    );
    expect(r.equity.map((p) => p.value)).toEqual([1000, 400, 0]);
    expect(r.stats.netFlowUsd).toBe(-1000);
    expect(r.stats.twrPct).toBeCloseTo(0, 9);
    expect(r.stats.maxDrawdownPct).toBe(0);
  });

  test("a withdrawal pays the fee on what it sells", () => {
    // entry fee 5 -> 995 in; Feb 1 sells 200/995 of everything: BTC notional 497.5 x 0.201 = 100, fee 1.
    const r = simulate(
      {
        startDate: "2024-01-31",
        initialCapitalUsd: 1000,
        allocations: [{ coin: "BTC", weightPct: 50 }, { coin: "USDC", weightPct: 50 }],
        rebalance: "none",
        costs: { feeBps: 100 },
        cashflow: { amountUsd: -200, every: "monthly" },
      },
      { BTC: flat([jan31, feb01]) },
    );
    expect(r.equity[1]!.value).toBeCloseTo(795, 9);
    expect(r.stats.netFlowUsd).toBeCloseTo(-199, 9);
    expect(r.stats.feesUsd).toBeCloseTo(6, 9);
  });

  test("a deposit across a scheduled move: the index chains through the move", () => {
    // USDC until Feb 1 (deposit 100 lands that day: 1100, index 1), then all BTC at 100; Feb 2 at 110: 1210, TWR +10%.
    const r = simulate(
      {
        startDate: "2024-01-31",
        initialCapitalUsd: 1000,
        allocations: [{ coin: "USDC", weightPct: 100 }],
        rebalance: "none",
        cashflow: { amountUsd: 100, every: "monthly" },
        schedule: [{ date: "2024-02-01", allocations: [{ coin: "BTC", weightPct: 100 }] }],
      },
      { BTC: series([[jan31, 100], [feb01, 100], [feb02, 110]]) },
    );
    expect(r.equity.map((p) => Math.round(p.value * 100) / 100)).toEqual([1000, 1100, 1210]);
    expect(r.stats.twrPct).toBeCloseTo(10, 9);
    expect(r.stats.netFlowUsd).toBe(100);
    expect(r.rolling).toBeUndefined();
  });

  test("the projection keeps the withdrawals going; a path that runs out stays at 0", () => {
    const now = Date.parse("2024-03-15");
    const mc = runMonteCarlo({ horizonDays: 120, paths: 50, assumptions: [] }, [{ coin: "USDC", weightPct: 100 }], 1000, now, 1, { cashflow: { amountUsd: -300, every: "monthly" } });
    expect(mc.median.at(-1)!.value).toBe(0);
    expect(mc.p90.at(-1)!.value).toBe(0);
  });

  test("config: cashflow and rollingWindowDays parse with hypertrade's limits", () => {
    const ok = { startDate: "2024-01-01", initialCapitalUsd: 1, allocations: [], rebalance: "none" };
    const good = parseBranchConfig({ ...ok, cashflow: { amountUsd: -2000, every: "monthly" }, rollingWindowDays: 90 });
    expect(good.ok && [good.config.cashflow, good.config.rollingWindowDays]).toEqual([{ amountUsd: -2000, every: "monthly" }, 90]);
    for (const [extra, msg] of [
      [{ cashflow: { amountUsd: 0, every: "monthly" } }, "must not be 0"],
      [{ cashflow: { amountUsd: 5, every: "daily" } }, "cashflow.every"],
      [{ rollingWindowDays: 3000 }, "rollingWindowDays"],
      [{ rollingWindowDays: 1.5 }, "whole number"],
    ] as const) {
      const bad = parseBranchConfig({ ...ok, ...extra });
      expect(!bad.ok && bad.error).toContain(msg);
    }
  });
});

describe("rolling starts", () => {
  const t0 = Date.parse("2022-01-01");
  // 800 days of BTC compounding 0.1% a day.
  const btc = Array.from({ length: 800 }, (_, i) => ({ ts: t0 + i * DAY, c: 100 * 1.001 ** i }));
  const config: BranchConfig = { startDate: "2022-01-01", initialCapitalUsd: 1000, allocations: [{ coin: "BTC", weightPct: 100 }], rebalance: "none" };

  test("defaults to 365-day windows every 7 days when the history fits two of them", () => {
    const r = simulate(config, { BTC: btc });
    expect(r.rolling!.windowDays).toBe(365);
    expect(r.rolling!.stepDays).toBe(7);
    expect(r.rolling!.summary.n).toBe(Math.ceil((800 - 365) / 7));
    for (const p of r.rolling!.points) {
      expect(p.returnPct).toBeCloseTo((1.001 ** 365 - 1) * 100, 6);
      expect(p.vsBtcPct).toBeCloseTo(0, 6);
      expect(p.maxDrawdownPct).toBe(0);
    }
    expect(r.rolling!.summary.positivePct).toBe(100);
  });

  test("a USDC branch never beats a rising BTC in any window", () => {
    const r = simulate({ ...config, allocations: [{ coin: "USDC", weightPct: 100 }], rollingWindowDays: 90 }, { BTC: btc });
    expect(r.rolling!.windowDays).toBe(90);
    expect(r.rolling!.summary.beatBtcPct).toBe(0);
    expect(r.rolling!.summary.median).toBe(0);
  });

  test("rollingWindowDays 0 turns it off; too short a history skips it", () => {
    expect(simulate({ ...config, rollingWindowDays: 0 }, { BTC: btc }).rolling).toBeUndefined();
    expect(simulate(config, { BTC: btc.slice(0, 40) }).rolling).toBeUndefined();
  });
});

// Bootstrap projection and its summary: hypertrade's fixtures (src/server/sim/montecarlo.test.ts there).
describe("runMonteCarlo: bootstrap and cash flows", () => {
  const startTs = Date.parse("2024-01-31");
  const allocations = [{ coin: "ETH", weightPct: 100 }];

  test("bootstrap replays the history: a constant daily return gives one deterministic path", () => {
    const history = Array(100).fill(0.001);
    const r = runMonteCarlo({ horizonDays: 30, assumptions: [], paths: 50, method: "bootstrap", blockDays: 7 }, allocations, 1000, startTs, 1, { history });
    expect(r.p10.at(-1)!.value).toBeCloseTo(1000 * 1.001 ** 30, 9);
    expect(r.p90.at(-1)!.value).toBeCloseTo(1000 * 1.001 ** 30, 9);
    expect(r.summary!.method).toBe("bootstrap");
    expect(r.summary!.lossPct).toBe(0);
  });

  test("bootstrap blocks only draw returns from the history", () => {
    const history = Array.from({ length: 120 }, (_, i) => (i % 2 ? 0.05 : -0.04));
    const r = runMonteCarlo({ horizonDays: 1, assumptions: [], paths: 200, method: "bootstrap", blockDays: 1 }, allocations, 100, startTs, 3, { history });
    for (const q of [r.p10, r.p25!, r.median, r.p75!, r.p90]) expect([96, 105]).toContainEqual(expect.closeTo(q.at(-1)!.value, 9));
  });

  test("bootstrap refuses a history shorter than the minimum", () => {
    expect(() => runMonteCarlo({ horizonDays: 5, assumptions: [], paths: 5, method: "bootstrap" }, allocations, 1000, startTs, 1, { history: [0.01] })).toThrow();
  });

  test("contributions add on the calendar schedule and count as invested", () => {
    const r = runMonteCarlo({ horizonDays: 29, assumptions: [], paths: 10, targetUsd: 1100 }, allocations, 1000, startTs, 1, {
      cashflow: { amountUsd: 100, every: "monthly" },
    });
    expect(r.median.at(-1)!.value).toBeCloseTo(1100, 9);
    expect(r.summary!.investedUsd).toBe(1100);
    expect(r.summary!.lossPct).toBe(0);
    expect(r.summary!.targetPct).toBe(100);
    expect(r.summary!.depletedPct).toBeUndefined();
  });

  test("withdrawals larger than the pot deplete every path and stay at 0", () => {
    const r = runMonteCarlo({ horizonDays: 90, assumptions: [], paths: 10 }, allocations, 1000, startTs, 1, { cashflow: { amountUsd: -400, every: "monthly" } });
    expect(r.median.at(-1)!.value).toBe(0);
    expect(r.summary!.depletedPct).toBe(100);
  });

  test("p25/p75 sit inside p10/p90", () => {
    const r = runMonteCarlo({ horizonDays: 60, assumptions: [{ coin: "ETH", annualReturnPct: 20, annualVolPct: 80 }], paths: 300 }, allocations, 1000, startTs, 5);
    for (let i = 1; i < r.median.length; i++) {
      expect(r.p10[i]!.value).toBeLessThanOrEqual(r.p25![i]!.value);
      expect(r.p25![i]!.value).toBeLessThanOrEqual(r.median[i]!.value);
      expect(r.median[i]!.value).toBeLessThanOrEqual(r.p75![i]!.value);
      expect(r.p75![i]!.value).toBeLessThanOrEqual(r.p90[i]!.value);
    }
  });
});

describe("runBranch projections", () => {
  const t0 = Date.parse("2024-01-01");
  const up = Array.from({ length: 200 }, (_, i) => ({ ts: t0 + i * DAY, c: 100 * 1.002 ** i, l: 100 * 1.002 ** i, h: 100 * 1.002 ** i }));
  const levered: BranchConfig = { startDate: "2024-01-01", initialCapitalUsd: 1000, allocations: [{ coin: "BTC", weightPct: 100, leverage: 2 }], rebalance: "none" };
  const boot = { horizonDays: 30, paths: 50, assumptions: [], method: "bootstrap" as const };

  test("bootstrap covers a levered branch; gbm still skips it", () => {
    const b = runBranch({ ...levered, scenario: boot }, { BTC: up }, t0 + 199 * DAY);
    expect(b.warnings).toEqual([]);
    expect(b.montecarlo!.summary!.method).toBe("bootstrap");
    // Every resampled day is the 2x path's own +0.4%ish return: the whole fan sits above today's value.
    expect(b.montecarlo!.summary!.finalP10).toBeGreaterThan(b.stats.finalValue);
    expect(runBranch({ ...levered, scenario: { ...boot, method: "gbm" } }, { BTC: up }, t0).warnings).toEqual([PERP_PROJECTION_SKIPPED]);
  });

  test("too short a history skips the bootstrap with a reason", () => {
    const b = runBranch({ ...levered, scenario: boot }, { BTC: up.slice(0, 30) }, t0);
    expect(b.montecarlo).toBeUndefined();
    expect(b.warnings[0]).toContain("at least 60 days");
  });

  test("config: method, blockDays and targetUsd parse; bad values are named", () => {
    const ok = { startDate: "2024-01-01", initialCapitalUsd: 1, allocations: [], rebalance: "none" };
    const sc = { horizonDays: 30, paths: 10, assumptions: [] };
    const good = parseBranchConfig({ ...ok, scenario: { ...sc, method: "bootstrap", blockDays: 14, targetUsd: 5000 } });
    expect(good.ok && good.config.scenario).toEqual({ ...sc, method: "bootstrap", blockDays: 14, targetUsd: 5000 });
    for (const [extra, msg] of [
      [{ method: "hist" }, "scenario.method"],
      [{ blockDays: 120 }, "scenario.blockDays"],
      [{ targetUsd: -5 }, "scenario.targetUsd"],
    ] as const) {
      const bad = parseBranchConfig({ ...ok, scenario: { ...sc, ...extra } });
      expect(!bad.ok && bad.error).toContain(msg);
    }
  });
});

describe("cachedCandles", () => {
  const start = Date.parse("2022-01-01");
  const listed = Date.parse("2023-06-01");
  const day1 = Date.parse("2024-01-01") + 15 * 3_600_000; // mid-day: today's bar is still forming
  const cfg = (coins: string[], startDate = "2022-01-01"): BranchConfig => ({ startDate, initialCapitalUsd: 1000, allocations: coins.map((coin) => ({ coin, weightPct: 100 / coins.length })), rebalance: "none" });
  const markets = (calls: string[]) => fakeMarkets({ BTC: [start - 400 * DAY, day1], kPEPE: [listed, day1] }, { PEPE: [start - 400 * DAY, day1] }, calls);
  /** A store that counts its calls. */
  const counting = () => {
    const kv = new MemoryKv();
    const n = { get: 0, set: 0 };
    return { n, kv, store: { get: (k: string) => (n.get++, kv.get(k)), set: (k: string, v: unknown) => (n.set++, kv.set(k, v)) } };
  };

  test("same answer as loadCandles; completed days kept, today's bar returned but not kept", async () => {
    const { store, kv, n } = counting();
    const plain = await loadCandles(cfg(["kPEPE"]), day1, markets([]));
    const cached = await cachedCandles(store, markets([]))(cfg(["kPEPE"]), day1);
    expect(cached).toEqual(plain);
    expect(n.set).toBe(2); // BTC and kPEPE
    const kept = (await kv.get(candleKey("kPEPE"))) as { bars: number[][]; note: string };
    expect(kept.bars.at(-1)![0]).toBe(Date.parse("2023-12-31"));
    expect(cached.candles.kPEPE!.at(-1)!.ts).toBe(Date.parse("2024-01-01"));
    expect(kept.note).toContain("Binance spot");
  });

  test("a later run fetches only the tail from Hyperliquid and writes only when a day completed", async () => {
    const { store, n } = counting();
    await cachedCandles(store, markets([]))(cfg(["kPEPE"]), day1);
    n.set = 0;
    const calls: string[] = [];
    const sameDay = await cachedCandles(store, markets(calls))(cfg(["kPEPE"]), day1 + 3_600_000);
    expect(calls.some((u) => u.includes("binance"))).toBe(false); // no history refetch
    expect(calls).toHaveLength(2); // one small Hyperliquid call per coin
    expect(n.set).toBe(0);
    expect(sameDay.notes[0]).toContain("Binance spot"); // the note survives from the store
    const nextDay = await cachedCandles(store, fakeMarkets({ BTC: [start - 400 * DAY, day1 + DAY], kPEPE: [listed, day1 + DAY] }, {}))(cfg(["kPEPE"]), day1 + DAY);
    expect(n.set).toBe(2);
    expect(nextDay.candles.kPEPE!.at(-1)!.ts).toBe(Date.parse("2024-01-02"));
  });

  test("volume is kept with each day, scaled like the price; an entry from before volume is refetched", async () => {
    const { store, kv } = counting();
    await kv.set(candleKey("kPEPE"), { v: 1, from: start - DAY, bars: [[start, 1, 1, 1]] });
    const first = (await cachedCandles(store, markets([]))(cfg(["kPEPE"]), day1)).candles.kPEPE!;
    expect(first.length).toBeGreaterThan(700);
    expect(first[0]!.v).toBe(0.009); // Binance's 9 PEPE = 0.009 kPEPE
    const again = (await cachedCandles(store, markets([]))(cfg(["kPEPE"]), day1)).candles.kPEPE!;
    expect(again[0]!.v).toBe(0.009);
    expect(again.at(-1)!.v).toBeUndefined(); // the fake Hyperliquid sends none
  });

  test("a start before what is kept refetches the whole range", async () => {
    const { store, kv } = counting();
    await cachedCandles(store, markets([]))(cfg(["BTC"], "2023-01-01"), day1);
    expect(((await kv.get(candleKey("BTC"))) as { from: number }).from).toBe(Date.parse("2023-01-01") - DAY);
    const r = await cachedCandles(store, markets([]))(cfg(["BTC"]), day1);
    expect(r.candles.BTC![0]!.ts).toBe(start - DAY);
    // The kept series now reaches back to the earlier start, so the next run from there is a hit.
    expect(((await kv.get(candleKey("BTC"))) as { from: number }).from).toBe(start - DAY);
  });

  test("one loader reads each coin from the store once, however many paths run", async () => {
    const { store, n } = counting();
    await cachedCandles(store, markets([]))(cfg(["BTC"]), day1);
    n.get = 0;
    const load = cachedCandles(store, markets([]));
    for (let i = 0; i < 3; i++) await load(cfg(["BTC"]), day1);
    expect(n.get).toBe(1);
  });

  test("a failing store falls back to fetching", async () => {
    const broken = { get: async () => Promise.reject(new Error("down")), set: async () => Promise.reject(new Error("down")) };
    const r = await cachedCandles(broken, markets([]))(cfg(["BTC"]), day1);
    expect(r).toEqual(await loadCandles(cfg(["BTC"]), day1, markets([])));
  });
});
