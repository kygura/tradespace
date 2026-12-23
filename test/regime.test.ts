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

/** The same chart upside down in log terms. */
const mirror = (bars: Bar[]): Bar[] => bars.map((b) => ({ ...b, o: 1e7 / b.o, h: 1e7 / b.l, l: 1e7 / b.h, c: 1e7 / b.c }));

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

  test("a break below the range to a new low under stress, and the mirror of it", () => {
    const down = path(3000, [...RANGE_LEGS, [1250, 8]]);
    const a = assetRegime("ETH", down), b = assetRegime("ETH", mirror(down));
    expect(a.label).toBe("stress");
    expect(b.label).toBe("stress");
    for (const x of [a, b]) expect(stanceFor(x.label, x.range?.zone ?? null, x.changeRisk)).toMatchObject({ riskScale: 0.37, maxLeverage: 2 });
  });

  test("no side is favoured: a chart and its inverse get mirrored labels, zones and leans, and the same limits", () => {
    const charts: Array<Array<[number, number]>> = [RANGE_LEGS, [...RANGE_LEGS, [1250, 8]], [...RANGE_LEGS, [3600, 60]], [[60000, 400]], [[900, 400]], [[1000, 200], [500, 20], [800, 60]], [[4000, 100], [1500, 90], [2200, 50]]];
    const flip: Record<string, string> = { trend_up: "trend_down", trend_down: "trend_up", low: "high", high: "low", below: "above", above: "below", breakout: "breakdown", breakdown: "breakout" };
    const f = (x: string | null | undefined) => (x == null ? null : (flip[x] ?? x));
    for (const legs of charts) {
      const bars = path(3000, legs);
      const a = assetRegime("X", bars), b = assetRegime("X", mirror(bars));
      expect(b.label as string).toBe(f(a.label)!);
      expect(b.range?.zone ?? null).toBe(f(a.range?.zone) as never);
      expect(b.changeRisk.lean as string).toBe(f(a.changeRisk.lean)!);
      expect(b.changeRisk.score).toBeCloseTo(a.changeRisk.score, 1);
      const la = stanceFor(a.label, a.range?.zone ?? null, a.changeRisk, a.stretched), lb = stanceFor(b.label, b.range?.zone ?? null, b.changeRisk, b.stretched);
      expect([lb.riskScale, lb.maxLeverage]).toEqual([la.riskScale, la.maxLeverage]);
    }
  });

  test("a steady climb is an uptrend", () => {
    const a = assetRegime("BTC", path(20000, [[60000, 400]]));
    expect(a.label).toBe("trend_up");
    // Far from its one-year low, so it takes the tightest limits; the same climb upside down does too.
    expect(a.stretched).toBe(true);
    expect(stanceFor(a.label, null, a.changeRisk, a.stretched)).toMatchObject({ riskScale: 0.37, maxLeverage: 2 });
  });
});

describe("classify and change risk", () => {
  const base = { range: null, sma50: 100, sma200: 100, slope30: 0, dd365: -0.2, roc30: 0, rv30: 0.5, rv30Pct: 0.5, thr: 0.17, daysSinceLow365: 200, fromLow365: 0.34, daysSinceHigh365: 200, fromHigh365: 0.22 };
  test("rebuilding: a one-year extreme some weeks back, off it, still far from the other side, turning; either way up", () => {
    expect(classify({ ...base, daysSinceLow365: 40, fromLow365: 0.18, fromHigh365: 0.8, sma50: 90 }, 100)).toBe("rebuilding");
    expect(classify({ ...base, daysSinceHigh365: 40, fromHigh365: 0.18, fromLow365: 0.8, sma50: 110 }, 100)).toBe("rebuilding");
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

  test("both sides get the same limits, and neither the side nor the score moves", () => {
    const long = applyRegime(idea({}), m);
    const short = applyRegime(idea({ side: "short", setup: "squeeze_exhaustion", stop: 1900, target: 1700 }), m);
    expect(long.regime).toEqual(short.regime);
    expect([long.score, short.score]).toEqual([3, 3]);
  });

  test("the limits are no looser than the tighter side used to get", () => {
    for (const zone of ["low", "high"] as const) expect(stanceFor("range", zone, m.changeRisk).maxLeverage).toBeLessThanOrEqual(3);
    expect(stanceFor("range", "mid", m.changeRisk).maxLeverage).toBe(2);
    for (const l of ["stress", "rebuilding", "unclear"] as const) expect(stanceFor(l, null, m.changeRisk).maxLeverage).toBe(2);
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
