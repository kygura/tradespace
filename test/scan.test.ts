import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { computeFeatures, oiChange } from "../src/features.ts";
import { scan } from "../src/scan.ts";
import { buildIdeas, scoreIdea } from "../src/setups.ts";
import { detectSignals } from "../src/signals.ts";
import { atr, median, spanReturns, zRobust } from "../src/stats.ts";
import type { Bar, CoinData } from "../src/types.ts";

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
