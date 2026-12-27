import { chartIdeas, readChart, type ChartRead } from "../src/charts/read.ts";
import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { computeFeatures, oiChange } from "../src/features.ts";
import { scan } from "../src/scan.ts";
import { buildIdeas, scoreIdea } from "../src/setups.ts";
import { detectSignals } from "../src/signals.ts";
import { atr, median, spanReturns, zRobust } from "../src/stats.ts";
import { equalLevels, liqInWindow, liquidityLevels, resample, roundLevels, sweepOf, type LiqLevel } from "../src/levels.ts";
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

  test("the scan has no side: a market and its inverse give mirrored signals and ideas", () => {
    const flip = (b: Bar[]): Bar[] => b.map((x) => ({ ...x, o: 1e4 / x.o, h: 1e4 / x.l, l: 1e4 / x.h, c: 1e4 / x.c }));
    const r = rng(9);
    const fund = Array.from({ length: 168 }, () => r() * 0.00002);
    const oiOf = (b: Bar[], end: number) => ({ venue: "binance" as const, points: b.slice(-168).map((x, i) => ({ t: x.t, oi: 1000 * (1 + 0.01 * Math.sin(i)) * (i < 162 ? 1 : 1 + (end * (i - 161)) / 6) })) });
    let seen = 0;
    for (const [spike, rate, end] of [[12, 0.00008, 0.15], [9, 0.00001, -0.15], [0, 0.00008, 0.15], [-9, -0.00008, 0], [0, 0.00001, 0]] as const) {
      const b = bars(100, spike, 6, 3), m = flip(b);
      const of = (x: Bar[], sign: 1 | -1) => {
        const d = coin(x, { oiHist: oiOf(x, end), fundingHist: fund.map((f) => sign * f) });
        const f = computeFeatures({ ...d, ctx: { ...d.ctx, funding: sign * rate } }, NOW);
        const s = detectSignals(f, DEFAULT_CONFIG, null).filter((x) => x.kind !== "liquidity_sweep"); // round-number levels do not mirror
        return { s, ideas: buildIdeas("TEST", f, s, DEFAULT_CONFIG) };
      };
      const a = of(b, 1), c = of(m, -1);
      const sideless = ["oi_collapse", "funding_divergence"];
      const key = (x: Signal, k: 1 | -1) => `${x.kind} ${((sideless.includes(x.kind) ? 1 : k) * x.z!).toFixed(1)}`;
      expect(c.s.map((x) => key(x, -1))).toEqual(a.s.map((x) => key(x, 1)));
      const pair: Record<string, string> = { flush_reversion: "squeeze_exhaustion", squeeze_exhaustion: "flush_reversion", short_squeeze_loading: "long_squeeze_loading", long_squeeze_loading: "short_squeeze_loading" };
      expect(c.ideas.map((i) => `${i.side === "long" ? "short" : "long"} ${pair[i.setup] ?? i.setup}`).sort()).toEqual(a.ideas.map((i) => `${i.side} ${i.setup}`).sort());
      seen += a.ideas.length;
    }
    expect(seen).toBeGreaterThan(3);
  });

  test("oiChange needs enough span", () => {
    expect(oiChange([{ t: 0, oi: 1 }, { t: H, oi: 2 }], 4)).toBeNull();
  });

  test("score grows with confluence", () => {
    const one = scoreIdea([{ kind: "price_deviation", source: "price", z: 3, text: "" }]);
    const two = scoreIdea([{ kind: "price_deviation", source: "price", z: 3, text: "" }, { kind: "funding_extreme", source: "flow", z: 1, text: "" }]);
    expect(two).toBeGreaterThan(one);
    // Surprise × confluence only: the quoted R:R is not in the score.
    expect(one).toBe(3);
    expect(two).toBe(3.75);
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

  test("the daily volatility read reaches every coin's idea as evidence and changes nothing else about it", async () => {
    const DAY = 24 * H, today = Math.floor(NOW / DAY) * DAY;
    const px = b.at(-1)!.c;
    const daily = Array.from({ length: 420 }, (_, i) => ({ t: today - (419 - i) * DAY, o: String(px), h: String(px * (1.02 + (i % 7) / 500)), l: String(px * 0.98), c: String(px * (1 + (i % 5) / 200)), v: "1" }));
    const withDays = (async (u: RequestInfo | URL, init?: RequestInit) => {
      const body = String(u).includes("hyperliquid") ? JSON.parse(String(init?.body)) : null;
      return body?.type === "candleSnapshot" && body.req.interval === "1d" ? Response.json(daily) : fakeFetch(u, init);
    }) as typeof fetch;
    const noDays = (async (u: RequestInfo | URL, init?: RequestInit) => {
      const body = String(u).includes("hyperliquid") ? JSON.parse(String(init?.body)) : null;
      return body?.type === "candleSnapshot" && body.req.interval === "1d" ? Response.json([]) : fakeFetch(u, init);
    }) as typeof fetch;
    // No core coin has a regime in either run, so the only difference is the volatility read.
    const cfg = { ...DEFAULT_CONFIG, core: [], emergingSlots: 2 };
    const [a, z] = await Promise.all([scan({ fetch: withDays, now: NOW, config: cfg, cycle: false }), scan({ fetch: noDays, now: NOW, config: cfg, cycle: false })]);
    expect(Object.keys(a.report.dayVol!)).toEqual(a.report.universe);
    expect(z.report.dayVol).toEqual({});
    expect(z.report.venues.dayvol).toContain("too few closed 1d candles");
    const all = [...a.report.ideas, ...a.report.watch];
    expect(all.length).toBeGreaterThan(0);
    for (const i of all) expect(i.evidence).toContain(`${i.coin} normal 1d range`);
    const bare = (r: typeof a) => [...r.report.ideas, ...r.report.watch].map(({ evidence: _, ...i }) => i);
    expect(bare(a)).toEqual(bare(z));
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
    const prev = { ...first.state, cycle: { at: NOW, overlay: null, error: null, history: null } };
    const again = await scan({ fetch: counting, now: NOW + H, config: cfg, state: prev });
    expect(again.report.venues.cycle).toBe(`cached ${new Date(NOW).toISOString().slice(0, 10)}`);
    expect(seen.some((u) => u.includes("coinmetrics") || u.includes("bitcoin-data"))).toBe(false);
    expect(again.state.cycle).toBe(prev.cycle);
  });
  test("narratives annotate the ideas and change nothing else about them", async () => {
    const cfg = { ...DEFAULT_CONFIG, core: ["BTC"], emergingSlots: 1 };
    const n = (coin: string) => ({ slug: `n-${coin}`, title: `${coin} narrative`, status: "open" as const, outcome: "x", odds: 0.8, assets: [{ symbol: coin, ifYes: "up" as const }], tells: [], history: [] });
    const plain = await scan({ fetch: fakeFetch, now: NOW, config: cfg, cycle: false });
    const tagged = await scan({ fetch: fakeFetch, now: NOW, config: cfg, cycle: false, narratives: { list: [n("BTC"), n("PUMPY")], note: "2 open of 2 (test)" } });
    expect(tagged.report.venues.narratives).toBe("2 open of 2 (test)");
    const strip = (r: typeof plain.report) => [...r.ideas, ...r.watch].map(({ narratives, ...rest }) => rest);
    expect(strip(tagged.report)).toEqual(strip(plain.report));
    for (const i of [...tagged.report.ideas, ...tagged.report.watch]) {
      expect(i.narratives?.tags.map((t) => t.slug)).toEqual([`n-${i.coin}`]);
      expect(i.narratives?.alignment).toBe(i.side === "long" ? "with" : "against");
    }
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
    // The idea is the 4h chart's: its stop and range are measured on 4h bars, and the hourly read proposes none.
    expect(buildIdeas("TEST", f, [s], DEFAULT_CONFIG).some((i) => i.setup === "sweep_reclaim")).toBe(false);
    const set = DEFAULT_CONFIG.charts["4h"]!;
    const r = readChart("4h", set, { bars1h: b, liq }, NOW)!;
    const idea = chartIdeas("TEST", r, f.mark, set, DEFAULT_CONFIG).find((i) => i.setup === "sweep_reclaim")!;
    expect(idea).toMatchObject({ side: "long", tf: "4h" });
    expect(idea.stop).toBeLessThanOrEqual(f.sweep!.extreme - 0.25 * r.atr + 1e-6);
    expect([r.range!.mid, r.range!.hi].map((x) => Number(x.toFixed(6)))).toContain(idea.target);
  });

  test("sweep_reclaim: stop past the wick + 0.25 ATR (never inside one ATR of its chart), midpoint target when it clears 2:1", () => {
    const set = DEFAULT_CONFIG.charts["4h"]!;
    const sweep = (side: "high" | "low", extreme: number, px: number) => ({ level: lv(px, side === "low" ? "pdl" : "pdh", side), tf: "4h" as const, side, depthAtr: 0.5, reclaimed: true, wickShare: 0.3, t: 0, spanMs: H4, extreme, atr: 1, liqUsd: null });
    const read = (sw: ReturnType<typeof sweep> | null): ChartRead => ({ tf: "4h", closedAt: "", close: 100, atr: 1, hi: 101, lo: 98, moves: [], range: { bars: 72, lo: 95, hi: 110, mid: 102, z: 0 }, sweep: sw });
    const of = (sw: ReturnType<typeof sweep> | null) => chartIdeas("TEST", read(sw), 100, set, DEFAULT_CONFIG);
    // Deep wick: mid gives 2 / 2.25 < 2:1, so the range high.
    expect(of(sweep("low", 98, 99))[0]).toMatchObject({ setup: "sweep_reclaim", side: "long", stop: 97.75, target: 110, zone: 99 });
    // Shallow wick: wick − 0.25 is inside the floor, so one ATR; the midpoint then clears 2:1.
    expect(of(sweep("low", 99.8, 99.9))[0]).toMatchObject({ stop: 99, target: 102 });
    // High sweep: short, stop over the wick, target the range low or midpoint.
    expect(of(sweep("high", 100.5, 100.2))[0]).toMatchObject({ side: "short", stop: 101, target: 95 });
    expect(of(null)).toEqual([]);
  });

  test("liquidations are summed inside the sweep bar on the swept side", () => {
    const liq = { venue: "okx" as const, windowMin: 60, longUsd: 3, shortUsd: 4, count: 3, events: [{ t: 10, side: "long" as const, usd: 1 }, { t: 20, side: "long" as const, usd: 2 }, { t: 15, side: "short" as const, usd: 4 }] };
    expect(liqInWindow(liq, "long", 10, 10, 3_600_000)).toBe(1);
    expect(liqInWindow(liq, "short", 0, 100, 3_600_000)).toBe(4);
    expect(liqInWindow({ ...liq, events: undefined }, "long", 0, 100, 3_600_000)).toBeNull();
    // The feed was read back 60 minutes and the bar opened before that: unknown, not a small number.
    expect(liqInWindow(liq, "long", 10, 10, 3_600_011)).toBeNull();
  });
});
