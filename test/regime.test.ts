import { describe, expect, test } from "bun:test";
import { applyRegime, assetRegime, changeRisk, classify, findRange, marketRegime, stanceFor, zigzag } from "../src/regime.ts";
import { regimeRow } from "../src/feed.ts";
import type { Bar, Idea, Report } from "../src/types.ts";

const D = 86_400_000;
const T0 = Date.UTC(2025, 8, 1);

/** Daily bars through the given waypoints (price, days to reach it), log-linear with a little deterministic noise. */
function path(start: number, legs: Array<[px: number, days: number]>): Bar[] {
  const out: Bar[] = [];
  let px = start;
  let s = 7;
  const noise = () => ((s = (s * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32 - 0.5) * 0.01;
  for (const [to, days] of legs) {
    const step = Math.log(to / px) / days;
    for (let d = 0; d < days; d++) {
      const o = px;
      px = px * Math.exp(step + noise());
      out.push({ t: T0 + out.length * D, o, h: Math.max(o, px) * 1.01, l: Math.min(o, px) * 0.99, c: px, v: 1 });
    }
    px = to;
  }
  return out;
}

// ETH-like: a markdown from 4,000 into a range between ~1,500 and ~2,800 with ~35-70% legs, now in the lower part.
const RANGE_LEGS: Array<[number, number]> = [
  [4000, 40],
  [1800, 120],
  [2400, 48],
  [1500, 32],
  [2800, 81],
  [1830, 43],
];

const idea = (over: Partial<Idea>): Idea => ({
  coin: "ETH",
  side: "long",
  setup: "flush_reversion",
  thesis: "",
  entry: 1830,
  stop: 1780,
  target: 1950,
  rr: 2.4,
  invalidation: "",
  signals: [],
  score: 3,
  ...over,
});

describe("swings and range", () => {
  test("zigzag confirms alternating pivots", () => {
    const bars = path(3000, RANGE_LEGS);
    const { pivots } = zigzag(bars, 0.17);
    for (let i = 1; i < pivots.length; i++) expect(pivots[i]!.kind).not.toBe(pivots[i - 1]!.kind);
    expect(pivots.length).toBeGreaterThanOrEqual(5);
  });

  test("the range starts after the trend leg that led into it", () => {
    const bars = path(3000, RANGE_LEGS);
    const { pivots, open } = zigzag(bars, 0.17);
    const r = findRange(bars, pivots, open)!;
    expect(r).not.toBeNull();
    expect(r.lo).toBeGreaterThan(1400);
    expect(r.lo).toBeLessThan(1600);
    expect(r.hi).toBeGreaterThan(2700);
    expect(r.hi).toBeLessThan(3000);
  });

  test("an ETH-like chart reads as a range, lower part, with a mature down leg", () => {
    const a = assetRegime("ETH", path(3000, RANGE_LEGS));
    expect(a.label).toBe("range");
    expect(a.range!.zone).toBe("low");
    expect(a.swings.leg!.dir).toBe("down");
    expect(a.swings.leg!.maturity!).toBeGreaterThan(0.6);
    expect(a.summary).toContain("ETH");
  });

  test("a breakdown below the range with forced selling is capitulation", () => {
    const a = assetRegime("ETH", path(3000, [...RANGE_LEGS, [1250, 8]]));
    expect(a.label).toBe("capitulation");
    expect(stanceFor(a.label, a.range?.zone ?? null, a.changeRisk).riskScale).toBe(0.5);
  });

  test("a steady climb is an uptrend", () => {
    const a = assetRegime("BTC", path(20000, [[60000, 400]]));
    expect(a.label).toBe("trend_up");
  });
});

describe("classify and change risk", () => {
  const base = { range: null, sma50: 100, sma200: 100, slope30: 0, dd365: -0.2, roc30: 0, rv30: 0.5, rv30Pct: 0.5, daysSinceLow365: 200, lowFromLow365: 0.4 };
  test("bottoming: 365d low 10-150 days back, well off it, deep drawdown, price over the 50-day", () => {
    expect(classify({ ...base, daysSinceLow365: 40, lowFromLow365: 0.2, dd365: -0.55, sma50: 90 }, 100)).toBe("bottoming");
  });
  test("downtrend without a range", () => {
    expect(classify({ ...base, sma200: 120, slope30: -0.05 }, 100)).toBe("trend_down");
  });
  test("an old range near its low with lower lows and a risk-off cycle leans breakdown", () => {
    const range = { lo: 100, hi: 180, widthPct: 80, pos: 0.1, zone: "low" as const, startT: 0, ageDays: 330, testsLow: 12, testsHigh: 0, lowerLows: 2, higherHighs: 0 };
    const cr = changeRisk({ ...base, label: "range", range }, 106, { dir: "down", fromT: 0, fromPx: 170, pct: -38, days: 40, maturity: 1.3 }, {
      vectorState: "strong_risk_off",
      vectorSince: null,
      riskOff: 1,
      wocPhase: "capitulation",
      htfPhase: null,
      compass: 30,
      asOf: null,
      source: "tradespace",
    });
    expect(cr.lean).toBe("breakdown");
    expect(cr.band).toBe("high");
    expect(cr.drivers.length).toBeGreaterThan(0);
  });
});

describe("ideas under the regime", () => {
  const assets = { BTC: assetRegime("BTC", path(60000, [[100000, 40], [60000, 120], [80000, 48], [55000, 32], [90000, 81], [62000, 43]])), ETH: assetRegime("ETH", path(3000, RANGE_LEGS)) };
  const m = marketRegime(assets, null)!;

  test("the market read leads with BTC and carries a stance and a prop line", () => {
    expect(m.lead).toEqual(["BTC", "ETH"]);
    expect(m.prop.length).toBeGreaterThan(20);
    expect(m.headline).toContain("BTC");
  });

  test("a flush long at the range low is with the regime and outranks a short", () => {
    const long = applyRegime(idea({}), m);
    const short = applyRegime(idea({ side: "short", setup: "squeeze_exhaustion", stop: 1900, target: 1700 }), m);
    expect(long.regime!.fit).toBe("with");
    expect(short.regime!.fit).toBe("against");
    expect(long.score).toBeGreaterThan(short.score);
  });

  test("leverage: up to 10x with the range-low regime, 3x against it, 2x in capitulation", () => {
    expect(applyRegime(idea({}), m).regime!.maxLeverage).toBe(10);
    expect(applyRegime(idea({ side: "short", setup: "squeeze_exhaustion" }), m).regime!.maxLeverage).toBeLessThanOrEqual(3);
    expect(stanceFor("capitulation", null, m.changeRisk).maxLeverage).toBe(2);
    expect(stanceFor("bottoming", null, m.changeRisk).maxLeverage).toBe(2);
  });

  test("the regime never raises risk", () => {
    for (const side of ["long", "short"] as const) expect(applyRegime(idea({ side }), m).regime!.riskScale).toBeLessThanOrEqual(1);
  });

  test("a coin without its own read uses the market's", () => {
    const r = applyRegime(idea({ coin: "PUMP" }), m);
    expect(r.regime!.note.startsWith("market")).toBe(true);
  });

  test("the feed row is compact and keeps the stance", () => {
    const row = regimeRow({ regime: m } as unknown as Report)!;
    expect(row.stance.text.length).toBeGreaterThan(10);
    expect(Object.keys(row.assets)).toEqual(["BTC", "ETH"]);
    expect(JSON.stringify(row).length).toBeLessThan(8000);
  });
});

describe("cycle overlay in the market read", () => {
  const bars = path(60000, [[100000, 40], [60000, 120], [80000, 48], [55000, 32], [90000, 81], [62000, 43]]);
  const overlay = (vectorState: "strong_risk_on" | "strong_risk_off", extra = {}) => ({ vectorState, vectorSince: "2026-10-31", riskOff: 1, wocPhase: "capitulation", htfPhase: "expansion", compass: null, asOf: "2026-11-16", source: "tradespace", ...extra });
  const read = (cycle: ReturnType<typeof overlay> | null) => marketRegime({ BTC: assetRegime("BTC", bars, cycle) }, cycle)!;

  test("the headline names the Vector state and the Wall-of-Cost phase", () => {
    const m = read(overlay("strong_risk_off"));
    expect(m.cycle?.htfPhase).toBe("expansion");
    expect(m.headline).toContain("Cycle Vector strong risk off, WoC capitulation.");
    expect(read(null).headline).not.toContain("Cycle Vector");
  });

  test("only the Vector state moves change risk: risk-off adds a breakdown driver, risk-on a breakout one", () => {
    const none = read(null);
    const off = read(overlay("strong_risk_off"));
    const on = read(overlay("strong_risk_on"));
    expect(off.assets.BTC!.changeRisk.drivers.join(" ")).toContain("Cycle Vector reads strong risk off");
    expect(on.assets.BTC!.changeRisk.drivers.join(" ")).toContain("Cycle Vector reads strong risk on");
    expect(off.changeRisk.score).toBeGreaterThanOrEqual(none.changeRisk.score);
    expect(read(overlay("strong_risk_off", { wocPhase: null, htfPhase: null, riskOff: null })).changeRisk).toEqual(off.changeRisk);
  });
});
