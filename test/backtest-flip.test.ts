// The 2025 flip backtest engine (src/backtest/flip.ts): liquidation math, PnL and funding signs on hand-computable bars.
import { describe, expect, test } from "bun:test";
import { crossDistToLiq, isolatedLiqPx, runFlip, type Bar, type FlipConfig, type Order } from "../src/backtest/flip.ts";

const days = ["2025-01-01", "2025-01-02", "2025-01-03", "2025-01-04"];
function bars(rows: [number, number, number, number?][]): Bar[] {
  // [close, low, high, funding]
  return rows.map(([c, l, h, f], i) => ({ date: days[i]!, o: c, h, l, c, fund: f ?? 0 }));
}
function cfg(orders: Order[], over: Partial<FlipConfig> = {}): FlipConfig {
  return {
    capitalUsd: 1000,
    weights: { BTC: 1 },
    leverage: { short: 2, long: 3 },
    margin: "isolated",
    takerBps: 0,
    slippageBps: { BTC: 0 },
    mmr: { BTC: 0.05 },
    orders,
    start: days[0]!,
    end: days.at(-1)!,
    ...over,
  };
}

describe("liquidation prices", () => {
  test("isolated long and short", () => {
    expect(isolatedLiqPx({ sign: 1, qty: 1, entry: 100, margin: 50 }, 0.01)).toBeCloseTo(50 / 0.99, 9);
    expect(isolatedLiqPx({ sign: -1, qty: 1, entry: 100, margin: 50 }, 0.01)).toBeCloseTo(150 / 1.01, 9);
  });
  test("cross: uniform adverse move that meets maintenance", () => {
    // Long 10 @ 100, cash 0 beyond the position's own PnL, so equity = 10*(p-100)... with 500 cash:
    // eq(x) = 500 - 1000x, maint = 0.05*1000*(1-x). Zero at 500 - 1000x = 50 - 50x -> x = 450/950.
    const x = crossDistToLiq(500, [{ sign: 1, qty: 10, entry: 100, px: 100, mmr: 0.05 }]);
    expect(x).toBeCloseTo(450 / 950, 6);
  });
});

describe("runFlip", () => {
  test("a 2x short from 100 to 80 makes 2 x 1000 x 20%", () => {
    const r = runFlip(
      cfg([
        { date: days[0]!, coin: "BTC", phase: "short", action: "open", frac: 1 },
        { date: days[2]!, coin: "BTC", phase: "short", action: "close", frac: 1 },
      ]),
      { BTC: bars([[100, 100, 100], [90, 90, 100], [80, 80, 90], [80, 80, 80]]) },
    );
    expect(r.pnlUsd).toBeCloseTo(400, 6);
    expect(r.finalEquity).toBeCloseTo(1400, 6);
    expect(r.liquidations).toHaveLength(0);
  });

  test("positive funding is paid by the long", () => {
    const r = runFlip(
      cfg([{ date: days[0]!, coin: "BTC", phase: "long", action: "open", frac: 1 }]),
      { BTC: bars([[100, 100, 100], [100, 100, 100, 0.001], [100, 100, 100, 0.001], [100, 100, 100]]) },
    );
    // 30 BTC of notional at 100 = 3000; two days at 0.1% = 6 paid.
    expect(r.fundingUsd).toBeCloseTo(6, 6);
    expect(r.finalEquity).toBeCloseTo(994, 6);
  });

  test("a 3x isolated long dies when the wick crosses its liquidation price", () => {
    // qty 30, margin 1000: liq = (3000 - 1000) / (30 * 0.95) = 70.18.
    const r = runFlip(
      cfg([{ date: days[0]!, coin: "BTC", phase: "long", action: "open", frac: 1 }]),
      { BTC: bars([[100, 100, 100], [95, 69, 100], [100, 95, 100], [100, 100, 100]]) },
    );
    expect(r.liquidations).toHaveLength(1);
    expect(r.liquidations[0]!.date).toBe(days[1]!);
    expect(r.finalEquity).toBeCloseTo(0, 6);
    expect(r.legs[0]!.minDistToLiqPct).toBe(0);
    // Collateral that would have survived the 69 wick: maintenance at 69 plus the loss to 69.
    expect(r.legs[0]!.liquidationProofMargin).toBeCloseTo(0.05 * 30 * 69 + 30 * 31, 6);
  });

  test("the same wick only dents a cross account with spare cash", () => {
    const r = runFlip(
      cfg([{ date: days[0]!, coin: "BTC", phase: "long", action: "open", frac: 1 }], { leverage: { short: 2, long: 1 }, margin: "cross" }),
      { BTC: bars([[100, 100, 100], [95, 69, 100], [100, 95, 100], [100, 100, 100]]) },
    );
    expect(r.liquidations).toHaveLength(0);
    expect(r.finalEquity).toBeCloseTo(1000, 6);
    expect(r.maxDrawdownIntrabarPct).toBeCloseTo(31, 6);
  });
});

describe("margin caps", () => {
  const up = bars([[100, 100, 100], [150, 100, 150], [150, 150, 150], [150, 150, 150]]);
  const open: Order[] = [{ date: days[0]!, coin: "BTC", phase: "long", action: "open", frac: 1 }];
  test("a fixed budget sizes off it, not off equity", () => {
    // $500 of margin at 3x = $1500 notional = 15 BTC; +50% = +750.
    const r = runFlip(cfg(open, { margin: "cross", marginBudgetUsd: 500 }), { BTC: up });
    expect(r.legs[0]!.postedMargin).toBeCloseTo(500, 6);
    expect(r.finalEquity).toBeCloseTo(1750, 6);
  });
  test("a ceiling trims the leg back to it at the close", () => {
    // Day 2: 15 BTC at 150 = 2250 notional, 750 margin at 3x > 500, so a third is sold at 150.
    const r = runFlip(cfg(open, { margin: "cross", marginBudgetUsd: 500, marginCeilingUsd: 500 }), { BTC: up });
    expect(r.trimmedNotionalUsd).toBeCloseTo(750, 6);
    expect(r.days[1]!.grossNotional).toBeCloseTo(1500, 6);
    expect(r.finalEquity).toBeCloseTo(1750, 6);
  });
});
