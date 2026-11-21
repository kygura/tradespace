import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { computeFeatures, oiChange } from "../src/features.ts";
import { scan } from "../src/scan.ts";
import { buildIdeas, scoreIdea } from "../src/setups.ts";
import { detectSignals } from "../src/signals.ts";
import { atr, median, spanReturns, zRobust } from "../src/stats.ts";
import { equalLevels, liqFeedShort, liqInWindow, liquidityLevels, resample, roundLevels, sweepOf, type LiqLevel } from "../src/levels.ts";
import { hypertradeBoard } from "../src/sources/hypertrade.ts";
import { OKX_LIQ_PAGE, okxFunding, okxLiquidations } from "../src/sources/okx.ts";
import type { Bar, CoinData, Signal } from "../src/types.ts";

const H = 3_600_000;
const NOW = Date.UTC(2026, 10, 13, 18);

/** Deterministic noise. */
function rng(seed: number) {
  let s = seed;
  return () => ((s = (s * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32) - 0.5;
}

/** 21 days of hourly bars around `base`; the last `spikeBars` bars climb `spikePct` in total. */
function bars(base: number, spikePct = 0, spikeBars = 6, seed = 1): Bar[] {
  const r = rng(seed);
  const out: Bar[] = [];
  let c = base;
  const n = 45 * 24;
  for (let i = 0; i < n; i++) {
    const drift = i >= n - spikeBars ? spikePct / 100 / spikeBars : 0;
    const o = c;
    c = o * (1 + r() * 0.006 + drift);
    out.push({ t: NOW - (n - i) * H, o, h: Math.max(o, c) * 1.002, l: Math.min(o, c) * 0.998, c, v: 1000 });
  }
  return out;
}

function coin(b: Bar[], over: Partial<CoinData> = {}): CoinData {
  return {
    coin: "TEST",
    ctx: { coin: "TEST", mark: b.at(-1)!.c, oracle: b.at(-1)!.c, funding: 0.0000125, oi: 1000, dayNtlVlm: 5e7, prevDayPx: b.at(-25)!.c, maxLeverage: 10 },
    bars1h: b,
    fundingHist: Array.from({ length: 168 }, () => 0.0000125),
    oiHist: null,
    funding: [],
    liq: null,
    ...over,
  };
}

describe("stats", () => {
  test("median and robust z", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(zRobust(20, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 1e-9)).toBeGreaterThan(1);
    expect(zRobust(1, [1, 2], 1e-9)).toBeNull();
  });
  test("span returns walk back without the current bar", () => {
    expect(spanReturns([1, 2, 4, 8], 1, 1)).toHaveLength(2);
  });
  test("atr", () => {
    const b = Array.from({ length: 20 }, (_, i) => ({ h: 11 + i, l: 9 + i, c: 10 + i }));
    expect(atr(b, 14)).toBeCloseTo(2, 5);
  });
});

describe("features and signals", () => {
  test("a quiet market raises no signal", () => {
    const f = computeFeatures(coin(bars(100, 0, 6, 1)), NOW);
    const s = detectSignals(f, DEFAULT_CONFIG, null);
    expect(s).toHaveLength(0);
  });

  test("a sharp rally reads as an extreme deviation and a short fade when funding is crowded", () => {
    const b = bars(100, 12, 6);
    const d = coin(b, { ctx: { ...coin(b).ctx, funding: 0.00008 } });
    const f = computeFeatures(d, NOW);
    expect(f.ret24hZ!).toBeGreaterThan(2);
    const s = detectSignals(f, DEFAULT_CONFIG, null);
    expect(s.map((x) => x.kind)).toContain("price_deviation");
    expect(s.map((x) => x.kind)).toContain("funding_extreme");
    const ideas = buildIdeas("TEST", f, s, DEFAULT_CONFIG);
    expect(ideas[0]?.side).toBe("short");
    expect(ideas[0]!.stop).toBeGreaterThan(ideas[0]!.entry);
    expect(ideas[0]!.target).toBeLessThan(ideas[0]!.entry);
  });

  test("an OI collapse after a drop is a long flush reversion", () => {
    const b = bars(100, -9, 6, 3);
    const pts = b.slice(-168).map((x, i, a) => ({ t: x.t, oi: i < a.length - 6 ? 1000 : 1000 * (1 - 0.03 * (i - (a.length - 7))) }));
    const f = computeFeatures(coin(b, { oiHist: { venue: "binance", points: pts } }), NOW);
    expect(f.oiChg24h!).toBeLessThan(-0.1);
    const s = detectSignals(f, DEFAULT_CONFIG, null);
    expect(s.map((x) => x.kind)).toContain("oi_collapse");
    const ideas = buildIdeas("TEST", f, s, DEFAULT_CONFIG);
    expect(ideas[0]?.setup).toBe("flush_reversion");
    expect(ideas[0]?.side).toBe("long");
  });

  test("oiChange needs enough span", () => {
    expect(oiChange([{ t: 0, oi: 1 }, { t: H, oi: 2 }], 4)).toBeNull();
  });

  test("score grows with confluence", () => {
    const one = scoreIdea([{ kind: "price_deviation", source: "price", z: 3, text: "" }], 2);
    const two = scoreIdea([{ kind: "price_deviation", source: "price", z: 3, text: "" }, { kind: "funding_extreme", source: "flow", z: 1, text: "" }], 2);
    expect(two).toBeGreaterThan(one);
  });
});

describe("scan end to end on a fake exchange", () => {
  const b = bars(50, 15, 6, 7);
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const json = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });
    if (url.includes("hyperliquid")) {
      const body = JSON.parse(String(init?.body));
      if (body.type === "metaAndAssetCtxs")
        return json([
          { universe: [{ name: "BTC", maxLeverage: 40 }, { name: "PUMPY", maxLeverage: 5 }] },
          [
            { markPx: String(b.at(-1)!.c), oraclePx: "1", funding: "0.0000125", openInterest: "100", dayNtlVlm: "1e9", prevDayPx: String(b.at(-25)!.c) },
            { markPx: String(b.at(-1)!.c), oraclePx: "1", funding: "0.0001", openInterest: "100", dayNtlVlm: "9e7", prevDayPx: String(b.at(-25)!.c) },
          ],
        ]);
      if (body.type === "candleSnapshot") return json(b.map((x) => ({ t: x.t, o: String(x.o), h: String(x.h), l: String(x.l), c: String(x.c), v: "1" })));
      if (body.type === "fundingHistory") return json(Array.from({ length: 168 }, (_, i) => ({ fundingRate: "0.0000125", time: NOW - i * H })));
    }
    return new Response("blocked", { status: 451 });
  }) as typeof fetch;

  test("venues that fail are reported, the scan still answers", async () => {
    const { report, state } = await scan({ fetch: fakeFetch, now: NOW, config: { ...DEFAULT_CONFIG, core: ["BTC"], emergingSlots: 1 } });
    expect(report.universe).toEqual(["BTC", "PUMPY"]);
    expect(report.venues.hyperliquid).toBe("ok");
    expect(report.venues.binance).toContain("451");
    expect(state.hlOi.BTC?.oi).toBe(100);
    expect(report.signals.PUMPY!.length).toBeGreaterThan(0);
  });

  test("the cycle overlay: skipped with cycle false, otherwise kept in the state and reused within the UTC day", async () => {
    const cfg = { ...DEFAULT_CONFIG, core: ["BTC"], emergingSlots: 1 };
    const off = await scan({ fetch: fakeFetch, now: NOW, config: cfg, cycle: false });
    expect(off.report.venues.cycle).toBe("off");
    expect(off.state.cycle).toBeUndefined();
    const first = await scan({ fetch: fakeFetch, now: NOW, config: cfg });
    expect(first.report.venues.cycle).toContain("451");
    expect(first.state.cycle?.at).toBe(NOW);
    expect(first.state.cycle?.error).toContain("451");
    const seen: string[] = [];
    const counting = (async (u: RequestInfo | URL, init?: RequestInit) => (seen.push(String(u)), fakeFetch(u, init))) as typeof fetch;
    const prev = { ...first.state, cycle: { at: NOW, overlay: null, error: null } };
    const again = await scan({ fetch: counting, now: NOW + H, config: cfg, state: prev });
    expect(again.report.venues.cycle).toBe(`cached ${new Date(NOW).toISOString().slice(0, 10)}`);
    expect(seen.some((u) => u.includes("coinmetrics") || u.includes("bitcoin-data"))).toBe(false);
    expect(again.state.cycle).toBe(prev.cycle);
  });
});

describe("hyperliquid parsing on a recorded metaAndAssetCtxs answer (from hypertrade's fixtures)", () => {
  test("contexts parse, delisted markets drop out, emerging picks are liquid non-core perps", async () => {
    const { hlContexts } = await import("../src/sources/hyperliquid.ts");
    const { pickEmerging } = await import("../src/scan.ts");
    const raw = await Bun.file(new URL("./fixtures/hl-meta-and-ctxs.json", import.meta.url)).text();
    const ctxs = await hlContexts((async () => new Response(raw)) as unknown as typeof fetch);
    const btc = ctxs.find((c) => c.coin === "BTC")!;
    expect(btc.mark).toBeGreaterThan(1000);
    expect(btc.oi).toBeGreaterThan(0);
    expect(ctxs.some((c) => c.coin === "MATIC")).toBe(false);
    const em = pickEmerging(ctxs, { ...DEFAULT_CONFIG, emergingMinVolumeUsd: 1_000_000 });
    for (const c of em) {
      expect(DEFAULT_CONFIG.core).not.toContain(c);
      expect(ctxs.find((x) => x.coin === c)!.dayNtlVlm).toBeGreaterThanOrEqual(1_000_000);
    }
  });
});

describe("liquidity levels and sweeps", () => {
  const T0 = Date.UTC(2026, 10, 1);
  const H4 = 4 * H;
  /** 4h bars walking linearly through `pts`, `per` bars per leg, wicks 0.1 past the body. */
  function path(pts: number[], per = 6): Bar[] {
    const out: Bar[] = [];
    for (let k = 1; k < pts.length; k++) {
      for (let j = 0; j < per; j++) {
        const o = pts[k - 1]! + ((pts[k]! - pts[k - 1]!) * j) / per;
        const c = pts[k - 1]! + ((pts[k]! - pts[k - 1]!) * (j + 1)) / per;
        out.push({ t: T0 + out.length * H4, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c, v: 1 });
      }
    }
    return out;
  }
  const daily = (c4h: Bar[]) => {
    const out: Bar[] = [];
    for (let i = 0; i + 6 <= c4h.length; i += 6) {
      const g = c4h.slice(i, i + 6);
      out.push({ t: g[0]!.t, o: g[0]!.o, h: Math.max(...g.map((b) => b.h)), l: Math.min(...g.map((b) => b.l)), c: g.at(-1)!.c, v: 6 });
    }
    return out;
  };

  test("equal highs are found, and the levels on top of them merge into one", () => {
    const c4h = path([90, 100, 90, 100.05, 89.95, 99.98, 90.5, 95]);
    const c1d = daily(c4h);
    const now = c4h.at(-1)!.t + H4;
    const atr1d = atr(c1d, 5)!;
    const eq = equalLevels(c4h, atr1d, now);
    expect(eq.find((l) => l.side === "high")).toMatchObject({ source: "equal", touches: 3 });
    expect(eq.find((l) => l.side === "high")!.px).toBeCloseTo(100.15, 6);
    const highs = liquidityLevels({ mark: 95, c4h, c1d, atr1d, now }).filter((l) => l.side === "high");
    const near100 = highs.filter((l) => Math.abs(l.px - 100) < 1);
    expect(near100).toHaveLength(1);
    expect(near100[0]!.source).toBe("equal");
    expect(near100[0]!.touches).toBeGreaterThan(3); // the 4h range high, PDH and round 100 folded in
    expect(near100[0]!.key).toBe("equal highs");
  });

  test("a close beyond the equal highs voids them", () => {
    const c4h = path([90, 100, 90, 100.05, 89.95, 101, 95]);
    expect(equalLevels(c4h, 2, c4h.at(-1)!.t + H4).filter((l) => l.side === "high")).toHaveLength(0);
  });

  test("round levels: the coarsest step within 1 ATR(1d), one per side", () => {
    expect(roundLevels(87_420, 2_500).map((l) => [l.side, l.px])).toEqual([["high", 87_500], ["low", 85_000]]);
    expect(roundLevels(151.3, 10).map((l) => [l.side, l.px])).toEqual([["high", 160], ["low", 150]]);
    expect(roundLevels(0.4237, 0.03).map((l) => [l.side, l.px])).toEqual([["high", 0.45], ["low", 0.4]]);
    expect(roundLevels(151.3, 0.5)).toEqual([]);
  });

  const lv = (px: number, source: LiqLevel["source"], side: LiqLevel["side"] = "low"): LiqLevel => ({ px, side, source, touches: 1, key: source.toUpperCase() });

  test("a sweep through two levels picks the farthest one the wick reached", () => {
    const s = sweepOf({ t: 0, o: 101, h: 102, l: 97, c: 101.5, v: 1 }, [lv(100, "range20"), lv(98, "pdl")], 2);
    expect(s).toMatchObject({ side: "low", tf: "4h", reclaimed: true });
    expect(s!.level.source).toBe("pdl");
    expect(s!.depthAtr).toBeCloseTo(0.5, 9);
    expect(s!.wickShare).toBeCloseTo(0.2, 9);
  });

  test("no sweep when the close is not back inside", () => {
    expect(sweepOf({ t: 0, o: 101, h: 102, l: 97, c: 97.5, v: 1 }, [lv(100, "range20"), lv(98, "pdl")], 2)).toBeNull();
    expect(sweepOf({ t: 0, o: 99, h: 101, l: 98, c: 100.5, v: 1 }, [lv(100, "pdh", "high")], 2)).toBeNull();
  });

  test("a low sweep of PDL on the last closed 4h bar becomes a flow signal and a long sweep_reclaim", () => {
    const b = bars(100, 0, 6, 1);
    const c1d = resample(b, 24 * H, NOW);
    const pdl = c1d.at(-1)!.l;
    const atr4h = atr(resample(b, H4, NOW).slice(0, -1), 14)!;
    // 12:00–16:00 on the last day: wick 0.6 ATR(4h) under yesterday's low, close back above it and above the open.
    const i12 = b.findIndex((x) => x.t === Date.UTC(2026, 10, 13, 12));
    const open = pdl + 0.3 * atr4h;
    b[i12] = { ...b[i12]!, o: open, h: open + 0.05, l: pdl - 0.6 * atr4h, c: pdl + 0.1 * atr4h };
    for (let k = 1; k < 6; k++) {
      const c = pdl + (0.1 + 0.15 * k) * atr4h;
      b[i12 + k] = { ...b[i12 + k]!, o: b[i12 + k - 1]!.c, h: c + 0.02, l: b[i12 + k - 1]!.c - 0.02, c };
    }
    const liq = { venue: "okx" as const, windowMin: 600, longUsd: 2e6, shortUsd: 1e5, count: 9, events: [{ t: Date.UTC(2026, 10, 13, 13, 5), side: "long" as const, usd: 1.5e6 }, { t: Date.UTC(2026, 10, 13, 17), side: "long" as const, usd: 5e5 }, { t: Date.UTC(2026, 10, 13, 13), side: "short" as const, usd: 1e5 }] };
    const f = computeFeatures(coin(b, { liq }), NOW);
    expect(f.sweep).toMatchObject({ tf: "4h", side: "low", extreme: pdl - 0.6 * atr4h, liqUsd: 1.5e6 });
    expect(f.sweep!.level.source).toBe("pdl");
    expect(f.sweep!.depthAtr).toBeCloseTo(0.6, 1);
    const s = detectSignals(f, DEFAULT_CONFIG, null).find((x) => x.kind === "liquidity_sweep")!;
    expect(s.source).toBe("flow");
    expect(s.z).toBeCloseTo(-f.sweep!.depthAtr, 9);
    expect(s.text).toContain("4h swept PDL");
    expect(s.text).toContain("closed back inside");
    expect(s.text).toContain("OKX long liquidations $1.5M");
    const idea = buildIdeas("TEST", f, [s], DEFAULT_CONFIG).find((i) => i.setup === "sweep_reclaim")!;
    expect(idea.side).toBe("long");
    expect(idea.stop).toBeLessThanOrEqual(f.sweep!.extreme - 0.25 * f.atr1h! + 1e-6);
    expect([f.range72h!.mid, f.range72h!.hi].map((x) => Number(x.toFixed(6)))).toContain(idea.target);
  });

  test("sweep_reclaim: stop past the wick + 0.25 ATR (never inside the 0.75 ATR floor), midpoint target when it clears 2:1", () => {
    const base = computeFeatures(coin(bars(100, 0, 6, 1)), NOW);
    const sig: Signal = { kind: "liquidity_sweep", source: "flow", z: -0.5, text: "" };
    const sweep = (side: "high" | "low", extreme: number, px: number) => ({ level: lv(px, side === "low" ? "pdl" : "pdh", side), tf: "4h" as const, side, depthAtr: 0.5, reclaimed: true, wickShare: 0.3, t: 0, spanMs: H4, extreme, atr: 1, liqUsd: null });
    const f = { ...base, mark: 100, atr1h: 1, hi24h: 101, lo24h: 98, range72h: { lo: 95, hi: 110, mid: 102 } };
    // Deep wick: mid gives 2 / 2.25 < 2:1, so the range high.
    const deep = buildIdeas("TEST", { ...f, sweep: sweep("low", 98, 99) }, [sig], DEFAULT_CONFIG)[0]!;
    expect(deep).toMatchObject({ setup: "sweep_reclaim", side: "long", stop: 97.75, target: 110, zone: 99 });
    // Shallow wick: wick − 0.25 is inside the floor, so 0.75 ATR; the midpoint then clears 2:1.
    const shallow = buildIdeas("TEST", { ...f, sweep: sweep("low", 99.8, 99.9) }, [sig], DEFAULT_CONFIG)[0]!;
    expect(shallow).toMatchObject({ stop: 99.25, target: 102 });
    // High sweep: short, stop over the wick, target the range low or midpoint.
    const short = buildIdeas("TEST", { ...f, sweep: sweep("high", 100.5, 100.2) }, [{ ...sig, z: 0.5 }], DEFAULT_CONFIG)[0]!;
    expect(short).toMatchObject({ side: "short", stop: 100.75, target: 95 });
    // No liquidity_sweep signal, no setup.
    expect(buildIdeas("TEST", { ...f, sweep: sweep("low", 98, 99) }, [], DEFAULT_CONFIG)).toEqual([]);
  });

  test("liquidations are summed inside the sweep bar on the swept side", () => {
    const liq = { venue: "okx" as const, windowMin: 60, longUsd: 3, shortUsd: 4, count: 3, events: [{ t: 10, side: "long" as const, usd: 1 }, { t: 20, side: "long" as const, usd: 2 }, { t: 15, side: "short" as const, usd: 4 }] };
    expect(liqInWindow(liq, "long", 10, 10)).toBe(1);
    expect(liqInWindow(liq, "short", 0, 100)).toBe(4);
    expect(liqInWindow({ ...liq, events: undefined }, "long", 0, 100)).toBeNull();
  });

  test("hypertrade's board: read with the bearer, nearest cluster attached to the signal text", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const fake = (async (u: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(u), auth: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify({ rows: [{ coin: "BTC", mark: 90_000, nearestLong: { priceLo: 85_100, priceHi: 85_300, distancePct: 5.2, notionalUsd: 3.2e6 }, nearestShort: null, coverage: {} }], asOf: "x" }));
    }) as typeof fetch;
    const board = await hypertradeBoard("https://ht.example/api/platform/", "tok", fake);
    expect(seen).toEqual([{ url: "https://ht.example/api/platform/liqmap/board", auth: "Bearer tok" }]);
    expect(board.get("BTC")!.nearestShort).toBeNull();
    const base = computeFeatures(coin(bars(100, 0, 6, 1)), NOW);
    const f = { ...base, sweep: { level: lv(87_420, "pdl"), tf: "4h" as const, side: "low" as const, depthAtr: 0.6, reclaimed: true, wickShare: 0.4, t: 0, spanMs: H4, extreme: 87_000, atr: 700, liqUsd: null, hypertrade: board.get("BTC")!.nearestLong } };
    const s = detectSignals(f, DEFAULT_CONFIG, null).find((x) => x.kind === "liquidity_sweep")!;
    expect(s.text).toBe("4h swept PDL 87,420 by 0.6 ATR, closed back inside; hypertrade: nearest long liq cluster 85,100–85,300 ($3.2M, 5.2% away)");
  });
});

describe("audit: OKX feeds are read for what they cover", () => {
  const okxFake = (routes: Record<string, unknown>) =>
    (async (u: RequestInfo | URL) => {
      const url = String(u);
      const hit = Object.entries(routes).find(([k]) => url.includes(k));
      return new Response(JSON.stringify(hit ? hit[1] : { code: "1", msg: "no route", data: [] }), { status: 200 });
    }) as typeof fetch;

  test("funding: a blank nextFundingTime falls back to 8h instead of a negative interval", async () => {
    const f = okxFake({ "funding-rate": { code: "0", msg: "", data: [{ fundingRate: "0.0001", fundingTime: "1795276800000", nextFundingTime: "" }] } });
    const q = await okxFunding("BTC", f);
    expect(q.intervalH).toBe(8);
    expect(q.apr).toBeCloseTo(10.95, 2);
  });

  test("funding: a 4h venue interval is kept", async () => {
    const f = okxFake({ "funding-rate": { code: "0", msg: "", data: [{ fundingRate: "0.0001", fundingTime: "1795276800000", nextFundingTime: String(1795276800000 + 4 * H) }] } });
    expect((await okxFunding("BTC", f)).intervalH).toBe(4);
  });

  test("liquidations: a full page says so and gives its oldest fill", async () => {
    const details = Array.from({ length: OKX_LIQ_PAGE }, (_, i) => ({ posSide: "long", side: "sell", sz: "10", bkPx: "50000", ts: String(NOW - i * 20_000) }));
    const f = okxFake({ instruments: { code: "0", msg: "", data: [{ instId: "BTC-USDT-SWAP", ctVal: "0.01" }] }, "liquidation-orders": { code: "0", msg: "", data: [{ details }] } });
    const l = await okxLiquidations("BTC", 50_000, f, NOW);
    expect(l.full).toBe(true);
    expect(l.oldest).toBe(NOW - (OKX_LIQ_PAGE - 1) * 20_000);
    expect(l.longUsd).toBeCloseTo(OKX_LIQ_PAGE * 10 * 0.01 * 50_000, 6);
    expect(liqFeedShort(l, NOW - H)).toBe(true);
    expect(liqFeedShort({ ...l, full: false }, NOW - H)).toBe(false);
  });

  test("a sweep bar older than a full OKX page is not shown as that bar's liquidations", () => {
    // Same 4h PDL sweep as above (12:00–16:00), but the feed is a full page that only reaches back to 17:30.
    const b = bars(100, 0, 6, 1);
    const c1d = resample(b, 24 * H, NOW);
    const pdl = c1d.at(-1)!.l;
    const atr4h = atr(resample(b, 4 * H, NOW).slice(0, -1), 14)!;
    const i12 = b.findIndex((x) => x.t === Date.UTC(2026, 10, 13, 12));
    const open = pdl + 0.3 * atr4h;
    b[i12] = { ...b[i12]!, o: open, h: open + 0.05, l: pdl - 0.6 * atr4h, c: pdl + 0.1 * atr4h };
    for (let k = 1; k < 6; k++) {
      const c = pdl + (0.1 + 0.15 * k) * atr4h;
      b[i12 + k] = { ...b[i12 + k]!, o: b[i12 + k - 1]!.c, h: c + 0.02, l: b[i12 + k - 1]!.c - 0.02, c };
    }
    const oldest = Date.UTC(2026, 10, 13, 17, 30);
    const liq = { venue: "okx" as const, windowMin: 30, longUsd: 5e5, shortUsd: 0, count: 100, events: [{ t: oldest, side: "long" as const, usd: 5e5 }], oldest, full: true };
    const f = computeFeatures(coin(b, { liq }), NOW);
    expect(f.sweep).toMatchObject({ tf: "4h", side: "low", liqUsd: 0, liqPartialMin: 30 });
    const s = detectSignals(f, DEFAULT_CONFIG, null).find((x) => x.kind === "liquidity_sweep")!;
    expect(s.text).toContain("OKX long liquidations in that bar unknown: its feed reaches back only 30 min");
    expect(s.text).not.toContain("$0k");
  });
});

describe("audit: the Hyperliquid OI fallback says over what span it measured", () => {
  test("a 7.5h diff lands in the 4h slot and the signal names the real span", () => {
    const f = computeFeatures({ ...coin(bars(100)), oiHist: null, ctx: { ...coin(bars(100)).ctx, oi: 900 } }, NOW, { t: NOW - 7.5 * H, oi: 1000 });
    expect(f).toMatchObject({ oiSource: "hl-state", oiSpanH: 7.5 });
    expect(f.oiChg4h).toBeCloseTo(-0.1, 9);
    const s = detectSignals(f, DEFAULT_CONFIG, null).find((x) => x.kind === "oi_collapse")!;
    expect(s.text).toBe("OI collapse (hl-state, Hyperliquid only, measured over 7.5h): 4h -10.0%");
  });
});
