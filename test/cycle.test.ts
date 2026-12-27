import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readRegimeNow } from "../src/journal/regime.ts";
import { CYCLE_MAX_TRIES, CYCLE_RETRY_MS, computeCycle, fetchCycleInputs, newerCache, refreshCycle, type CycleCache, type CycleInputs } from "../src/cycle/index.ts";
import { clamp, carry, commitWithHysteresis, DAY, onSpine, percentileRank, realizedVol, roc, rollMean, sma } from "../src/cycle/indicators.ts";
import { computeHtf } from "../src/cycle/htf.ts";
import { BG_METRICS, fetchBitcoinData, fetchCoinMetrics, parseBgSeries, parseCoinMetricsPages, parseStablecoins } from "../src/cycle/sources.ts";
import { commitRegime, computeRegime, downsideSemivol, makeCtx, momentumScore, rawState, riskOffShare, rollMedian, stateSince, wocPhase, type RegimeState } from "../src/cycle/vector.ts";

const T0 = Date.UTC(2024, 5, 1);
const D = (s: string) => Date.parse(`${s}T00:00:00Z`);
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("indicators", () => {
  test("sma, roc, clamp", () => {
    expect(sma([1, 2, 3, 4], 2)).toEqual([null, 1.5, 2.5, 3.5]);
    const r = roc([100, 110, 121], 2);
    expect(r[1]).toBeNull();
    expect(r[2]).toBeCloseTo(0.21, 10);
    expect(clamp(5, 0, 1)).toBe(1);
    expect(clamp(-5, 0, 1)).toBe(0);
  });

  test("percentileRank counts itself and needs a minimum window", () => {
    const r = percentileRank([10, 20, 30], 3, 1);
    expect(r[2]).toBeCloseTo(2.5 / 3, 6);
    expect(r[1]).toBeCloseTo(0.75, 6);
    expect(percentileRank([1, 2], 5, 3)).toEqual([null, null]);
  });

  test("realizedVol is the annualized sample stdev of log returns", () => {
    const c = [100, 101, 99, 102, 100];
    const lr = [Math.log(101 / 100), Math.log(99 / 101), Math.log(102 / 99), Math.log(100 / 102)];
    const m = lr.reduce((a, b) => a + b, 0) / 4;
    const sd = Math.sqrt(lr.reduce((a, b) => a + (b - m) ** 2, 0) / 3);
    expect(realizedVol(c, 4, 365)[4]).toBeCloseTo(sd * Math.sqrt(365), 12);
    expect(realizedVol(c, 4, 365)[3]).toBeNull();
  });

  test("commitWithHysteresis needs a run length", () => {
    expect(commitWithHysteresis(["A", "B", "B", "A", "A"], () => 2)).toEqual(["A", "A", "B", "B", "A"]);
    expect(commitWithHysteresis(["A", null, "B"], () => 5)).toEqual(["A", null, "A"]);
  });

  test("carry fills at most the given number of days; onSpine zero-fills only inside the row range", () => {
    const c = carry([1, ...Array(12).fill(null)], 10);
    expect(c.slice(0, 11)).toEqual(Array(11).fill(1));
    expect(c[11]).toBeNull();
    const spine = [0, 1, 2, 3, 4].map((i) => T0 + i * DAY);
    expect(onSpine([{ t: spine[1]!, v: 5 }, { t: spine[3]!, v: 7 }], spine, true)).toEqual([null, 5, 0, 7, null]);
    expect(rollMean([1, 2, null, 4], 2)).toEqual([null, 1.5, null, null]);
  });
});

describe("regime rules (MODEL 8.3)", () => {
  test("four-state rule", () => {
    expect(rawState(0, 10, 1)).toBe("strong_risk_on");
    expect(rawState(0, 10, -1)).toBe("mild_risk_on");
    expect(rawState(0, 10, null)).toBe("mild_risk_on");
    expect(rawState(1 / 6, 10, 1)).toBe("mild_risk_on");
    expect(rawState(2 / 6, 10, 1)).toBe("mild_risk_off");
    expect(rawState(0.5, -1, 1)).toBe("strong_risk_off");
    expect(rawState(0.5, 1, 1)).toBe("mild_risk_off");
    expect(rawState(1 / 6, -5, 1)).toBe("mild_risk_off");
    expect(rawState(null, 10, 1)).toBeNull();
  });

  test("riskOff never renormalises: a missing condition counts as not stressed", () => {
    expect(riskOffShare([true, null, false, true, null, null])).toBeCloseTo(2 / 6, 12);
  });

  test("a new state commits only after 3 consecutive closes; since is the start of the current run", () => {
    const on: RegimeState = "mild_risk_on";
    const off: RegimeState = "mild_risk_off";
    const c = commitRegime([on, on, off, off, on, off, off, off]);
    expect(c).toEqual([on, on, on, on, on, on, on, off]);
    const t = c.map((_, i) => T0 + i * DAY);
    expect(stateSince(t, c)).toBe(T0 + 7 * DAY);
    expect(stateSince(t, [...c.slice(0, 7), null])).toBeNull();
  });

  test("momentum is bounded and signed, and matches the closed form on a constant-return path", () => {
    const up = Array.from({ length: 300 }, (_, i) => 100 * 1.01 ** i);
    const m = momentumScore(up);
    expect(m[199]).toBeNull();
    expect(m[299]!).toBeGreaterThan(0);
    expect(m[299]!).toBeLessThanOrEqual(100);
    expect(momentumScore([...up].reverse())[299]!).toBeLessThan(0);
    const r = 0.002;
    const c = Array.from({ length: 260 }, (_, i) => Math.exp(r * i));
    const expected = (100 * [20, 50, 200].reduce((a, k) => a + Math.tanh((r * Math.sqrt(k)) / 0.035), 0)) / 3;
    expect(momentumScore(c)[250]!).toBeCloseTo(expected, 9);
  });

  test("downside semivol ignores up moves; rollMedian needs a full window", () => {
    const up = Array.from({ length: 40 }, (_, i) => 100 + i);
    expect(downsideSemivol(up)[35]).toBe(0);
    expect(rollMedian([1, 3, 2, null, 5], 3)).toEqual([null, null, 2, null, null]);
    expect(rollMedian([4, 1, 3, 2], 4)[3]).toBe(2.5);
  });

  test("WoC phase rule", () => {
    expect(wocPhase(100, 90, 95)).toBe("strong_uptrend");
    expect(wocPhase(80, 90, 95)).toBe("capitulation");
    expect(wocPhase(80, 95, 90)).toBe("bear");
    expect(wocPhase(92, 90, 95)).toBe("transition");
    expect(wocPhase(92, null, 95)).toBeNull();
  });
});

describe("HTF phase model", () => {
  const bar = (i: number, c = 100) => ({ t: T0 + i * DAY, c });

  test("a bar counts once its day has ended: t + DAY === now is in, one ms earlier is out", () => {
    const tClosed = T0 + DAY;
    expect(computeHtf([bar(0), { t: tClosed, c: 100 }], tClosed + DAY).length).toBe(2);
    expect(computeHtf([bar(0), { t: tClosed, c: 100 }], tClosed + DAY - 1).length).toBe(1);
  });

  test("missing days are forward-filled", () => {
    const p = computeHtf([bar(0, 10), bar(3, 40)], T0 + 10 * DAY);
    expect(p.map((x) => x.c)).toEqual([10, 10, 10, 40]);
    expect(p.map((x) => x.t)).toEqual([0, 1, 2, 3].map((i) => T0 + i * DAY));
  });

  test("warmup is null, then a steady climb reads expansion or euphoria", () => {
    const bars = Array.from({ length: 900 }, (_, i) => bar(i, 100 * 1.003 ** i));
    const p = computeHtf(bars, T0 + 900 * DAY);
    expect(p[100]!.phase).toBeNull();
    expect(p[228]!.trend).toBeNull();
    expect(p[229]!.trend).not.toBeNull();
    expect(p[899]!.drawdown).toBe(0);
    expect(["expansion", "euphoria"]).toContain(p[899]!.phase as string);
  });

  test("a deep slide reads markdown, accumulation or capitulation, never expansion", () => {
    const bars = Array.from({ length: 900 }, (_, i) => bar(i, i < 700 ? 100 * 1.004 ** i : 100 * 1.004 ** 700 * 0.985 ** (i - 700)));
    const last = computeHtf(bars, T0 + 900 * DAY).at(-1)!;
    expect(["markdown", "accumulation", "capitulation"]).toContain(last.phase as string);
    expect(last.drawdown!).toBeLessThan(-0.5);
  });
});

describe("regime on synthetic inputs (carry-forward and staleness)", () => {
  const bars = Array.from({ length: 700 }, (_, i) => ({ t: T0 + i * DAY, c: 20_000 * 1.002 ** i * (1 + 0.02 * Math.sin(i / 7)) }));
  const htf = computeHtf(bars, T0 + 700 * DAY);
  const last = htf.at(-1)!.t;
  const spine = htf.map((p) => p.t);
  const price = htf.map((p) => p.c);
  const rows = (endAgo: number, f: (c: number, i: number) => number) => htf.filter((p) => p.t <= last - endAgo * DAY).map((p, i) => ({ t: p.t, v: f(p.c, i) }));
  const series = (cbAgo: number) => ({
    "sth-realized-price": rows(cbAgo, (c) => c * 1.5), // above price: stressed while fresh
    "true-market-mean": rows(0, (c) => c * 0.8),
    "sth-sopr": rows(0, () => 1.02),
    totalStablecoinMcapUSD: rows(0, (_, i) => 1e11 + i * 1e8),
    RealizedCapUSD: rows(0, (_, i) => 1e11 + i * 1e8),
  });
  const run = (s: Record<string, { t: number; v: number }[]>) => computeRegime(makeCtx(spine, price, s));
  const cond = (r: ReturnType<typeof run>, key: string) => r.conditions.find((c) => c.key === key)!;

  test("an input up to 10 days old is carried and counted", () => {
    const r = run(series(5));
    expect(cond(r, "price_below_sth").on).toBe(true);
    expect(cond(r, "price_below_sth").asOf).toBe(last - 5 * DAY);
    expect(r.stale).toBe(true); // etf-flow-btc is missing entirely
    expect(r.cur).not.toBeNull();
  });

  test("beyond 10 days the input counts as not stressed and marks the regime stale", () => {
    const etf = { "etf-flow-btc": rows(0, () => 10) };
    const fresh = run({ ...series(5), ...etf });
    const old = run({ ...series(12), ...etf });
    expect(fresh.stale).toBe(false);
    expect(old.stale).toBe(true);
    expect(cond(old, "price_below_sth").on).toBe(false);
    expect(old.oldestInputAsOf).toBe(last - 12 * DAY);
  });

  test("ETF tail: zero-filled up to the last row, carried after it, revised when delayed rows land", () => {
    const etf = rows(3, () => 10).filter((r) => r.t !== last - 5 * DAY);
    const base = series(0);
    // days last-9..last-3 sum to 60 with the gap read as 0, carried to the last close: not an outflow
    expect(cond(run({ ...base, "etf-flow-btc": etf }), "etf_outflow_7d").on).toBe(false);
    const late = [-3, -2, -1, 0].map((k) => ({ t: last + k * DAY, v: k === -3 ? 10 : -100 }));
    const revised = run({ ...base, "etf-flow-btc": [...etf.filter((r) => r.t < last - 3 * DAY), ...late] });
    expect(cond(revised, "etf_outflow_7d").on).toBe(true);
  });

  test("before the ETF launch the ETF condition reads false and is not stale", () => {
    const t0 = Date.UTC(2022, 0, 1);
    const b = Array.from({ length: 700 }, (_, i) => ({ t: t0 + i * DAY, c: 20_000 * 1.002 ** i * (1 + 0.02 * Math.sin(i / 7)) }));
    const h = computeHtf(b, t0 + 700 * DAY);
    const end = h.at(-1)!.t;
    expect(end).toBeLessThan(Date.UTC(2024, 0, 11));
    const all = (f: (c: number, i: number) => number) => h.map((p, i) => ({ t: p.t, v: f(p.c, i) }));
    const r = computeRegime(
      makeCtx(h.map((p) => p.t), h.map((p) => p.c), {
        "sth-realized-price": all((c) => c * 0.9),
        "true-market-mean": all((c) => c * 0.8),
        "sth-sopr": all(() => 1.02),
        totalStablecoinMcapUSD: all((_, i) => 1e11 + i * 1e8),
        RealizedCapUSD: all((_, i) => 1e11 + i * 1e8),
      }),
    );
    expect(r.cur).not.toBeNull();
    expect(cond(r, "etf_outflow_7d").on).toBe(false);
    expect(cond(r, "etf_outflow_7d").asOf).toBe(end);
    expect(r.stale).toBe(false);
  });
});

describe("computeCycle against hl-cycles' own model", () => {
  // test/fixtures/cycle/expected.json is hl-cycles' backend model (computeHtf and computeRegime) run on inputs.json.
  const fx = (n: string) => Bun.file(join(import.meta.dir, "fixtures/cycle", n)).json();

  test("the final day matches, and so do the last 400 days of state, risk-off share, HTF and WoC phase", async () => {
    const { now, price, series } = await fx("inputs.json");
    const expected = await fx("expected.json");
    const o = computeCycle({ price, series }, now);
    expect(o).toEqual({ ...expected.final, compass: null, source: "tradespace" });

    // The per-day walk: the same inputs cut at each of the last days must give that day's gold row.
    for (const [day, state, riskOff, htf, woc] of (expected.tail400 as [string, string, number, string, string][]).filter((_, i) => i % 40 === 39 || i === 0)) {
      const t = Date.parse(`${day}T00:00:00Z`);
      const cut = computeCycle({ price: price.filter((r: { t: number }) => r.t <= t), series }, t + DAY);
      expect([cut.asOf, cut.vectorState, cut.riskOff, cut.htfPhase, cut.wocPhase]).toEqual([day, state, Math.round(riskOff * 1000) / 1000, htf, woc]);
    }
  });

  test("no price history gives an empty overlay", () => {
    expect(computeCycle({ price: [], series: {} }, T0)).toEqual({ vectorState: null, vectorSince: null, riskOff: null, wocPhase: null, htfPhase: null, compass: null, asOf: null, source: "tradespace" });
  });
});

describe("sources", () => {
  const cmPage = {
    data: [
      { asset: "btc", time: "2026-09-28T00:00:00.000000000Z", PriceUSD: "70000.5", CapMrktCurUSD: "1400000000000", CapMVRVCur: "2", "CapMVRVCur-status": "flash" },
      { asset: "btc", time: "2026-09-29T00:00:00.000000000Z", PriceUSD: "71000", CapMrktCurUSD: "1420000000000", CapMVRVCur: "2" },
      { asset: "btc", time: "2026-09-30T00:00:00.000000000Z", PriceUSD: "", CapMrktCurUSD: "1430000000000" },
    ],
  };

  test("coinmetrics: string decimals, blanks dropped, realized cap derived", () => {
    const s = parseCoinMetricsPages([cmPage]);
    expect(s.PriceUSD).toEqual([{ t: D("2026-09-28"), v: 70000.5 }, { t: D("2026-09-29"), v: 71000 }]);
    expect(s.RealizedCapUSD).toEqual([{ t: D("2026-09-28"), v: 7e11 }, { t: D("2026-09-29"), v: 7.1e11 }]);
  });

  test("coinmetrics: requests only the three metrics, follows next_page_url inside the API", async () => {
    const urls: string[] = [];
    const next = "https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?page_token=2";
    const f = (async (url: string) => {
      urls.push(url);
      return json(urls.length === 1 ? { data: cmPage.data.slice(0, 1), next_page_url: next } : { data: cmPage.data.slice(1) });
    }) as unknown as typeof fetch;
    const r = await fetchCoinMetrics(f);
    expect(urls[0]).toContain("metrics=PriceUSD,CapMrktCurUSD,CapMVRVCur");
    expect(urls[1]).toBe(next);
    expect(r.errors).toEqual([]);
    expect(r.series.PriceUSD).toHaveLength(2);
  });

  test("coinmetrics: refuses a next_page_url that leaves the API", async () => {
    for (const next of ["https://evil.example/x", "https://community-api.coinmetrics.io/v4/timeseries/asset-metrics.evil.example/?a=1"]) {
      const f = (async () => json({ data: cmPage.data, next_page_url: next })) as unknown as typeof fetch;
      const r = await fetchCoinMetrics(f);
      expect(r.errors.join(" ")).toContain("refusing next_page_url");
      expect(r.series).toEqual({});
    }
  });

  test("bitcoin-data: string and numeric value keys; blank and ambiguous rows are dropped", () => {
    expect(parseBgSeries([{ d: "2026-09-22", unixTs: "1790035200", sthRealizedPrice: "72763.08" }, { d: "2026-09-23", unixTs: 1790121600, v: 5 }])).toEqual([
      { t: 1790035200000, v: 72763.08 },
      { t: 1790121600000, v: 5 },
    ]);
    expect(parseBgSeries([{ d: "2026-01-01", unixTs: "1767225600", x: "" }, { d: "2026-01-02", a: 1, b: 2 }])).toEqual([]);
    expect(() => parseBgSeries({ not: "an array" })).toThrow();
  });

  test("bitcoin-data: asks for four metrics, one call each, with the token as a query parameter", async () => {
    const urls: string[] = [];
    const f = (async (url: string) => (urls.push(url), json([{ d: "2026-09-22", unixTs: 1790035200, v: 1 }]))) as unknown as typeof fetch;
    const r = await fetchBitcoinData(f, "sekret");
    expect(urls).toEqual(BG_METRICS.map((m) => `https://bitcoin-data.com/v1/${m}?token=sekret`));
    expect(BG_METRICS).toEqual(["sth-realized-price", "true-market-mean", "sth-sopr", "etf-flow-btc"]);
    expect(Object.keys(r.series)).toEqual([...BG_METRICS]);
    expect(r.errors).toEqual([]);
  });

  test("bitcoin-data: a 429 stops the loop without a retry and names the missing metrics", async () => {
    let calls = 0;
    const f = (async () => (++calls === 1 ? json([{ d: "2026-09-22", unixTs: 1790035200, v: 1 }]) : json({}, 429))) as unknown as typeof fetch;
    const r = await fetchBitcoinData(f);
    expect(calls).toBe(2);
    expect(Object.keys(r.series)).toEqual(["sth-realized-price"]);
    expect(r.errors.join(" ")).toContain("rate limited; missing true-market-mean, sth-sopr, etf-flow-btc");
  });

  test("bitcoin-data: stops when the hourly quota header reads 0", async () => {
    let calls = 0;
    const f = (async () => (calls++, json([{ d: "2026-09-22", unixTs: 1790035200, v: 1 }], 200, { "X-RateLimit-Remaining-Hour": "0" }))) as unknown as typeof fetch;
    const r = await fetchBitcoinData(f);
    expect(calls).toBe(1);
    expect(r.errors.join(" ")).toContain("hourly quota exhausted");
  });

  test("bitcoin-data: another failure is recorded and the next metric is still tried; the token never appears in errors", async () => {
    let calls = 0;
    const f = (async () => {
      if (++calls === 1) throw new Error("connect failed https://bitcoin-data.com/v1/x?token=sekret");
      return json([{ d: "2026-09-22", unixTs: 1790035200, v: 1 }]);
    }) as unknown as typeof fetch;
    const r = await fetchBitcoinData(f, "sekret");
    expect(calls).toBe(4);
    expect(r.errors.join(" ")).not.toContain("sekret");
    expect(Object.keys(r.series)).toHaveLength(3);
  });

  test("defillama: sums every peg's USD circulating supply per day", () => {
    const s = parseStablecoins([
      { date: "1511913600", totalCirculatingUSD: { peggedUSD: 110000, peggedEUR: 5, peggedXYZ: null } },
      { date: 1790812800, totalCirculatingUSD: { peggedUSD: "312370612190.2" } },
      { date: "x", totalCirculatingUSD: { peggedUSD: 1 } },
    ]);
    expect(s.totalStablecoinMcapUSD).toEqual([{ t: 1511913600000, v: 110005 }, { t: 1790812800000, v: 312370612190.2 }]);
  });
});

// ---------- refreshCycle ----------

type Fx = { now: number; price: { t: number; v: number }[]; series: Record<string, { t: number; v: number }[]> };
const fx = (await Bun.file(join(import.meta.dir, "fixtures/cycle/inputs.json")).json()) as Fx;
const NOW = fx.now;

/** The fixture served as the three sources would serve it. */
function net(opts: { bg429After?: number; fail?: boolean } = {}) {
  const calls = { cm: 0, llama: 0, bg: 0 };
  const f = (async (input: string | URL | Request) => {
    const url = String(input);
    if (opts.fail) return new Response("down", { status: 500 });
    if (url.includes("coinmetrics")) {
      calls.cm++;
      const rcap = new Map(fx.series.RealizedCapUSD!.map((r) => [r.t, r.v]));
      return json({ data: fx.price.map((r) => ({ time: new Date(r.t).toISOString(), PriceUSD: String(r.v), CapMrktCurUSD: String(rcap.get(r.t) ?? ""), CapMVRVCur: rcap.has(r.t) ? "1" : "" })) });
    }
    if (url.includes("llama")) {
      calls.llama++;
      return json(fx.series.totalStablecoinMcapUSD!.map((r) => ({ date: String(r.t / 1000), totalCirculatingUSD: { peggedUSD: r.v } })));
    }
    if (url.includes("bitcoin-data.com")) {
      const n = ++calls.bg;
      if (opts.bg429After != null && n > opts.bg429After) return json({}, 429);
      const metric = url.split("/v1/")[1]!.split("?")[0]!;
      return json(fx.series[metric]!.map((r) => ({ d: new Date(r.t).toISOString().slice(0, 10), unixTs: String(r.t / 1000), value: String(r.v) })));
    }
    return new Response("blocked", { status: 451 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe("fetchCycleInputs and refreshCycle", () => {
  test("a clean fetch computes the overlay the fixture's model gives", async () => {
    const { f, calls } = net();
    const { inputs, errors } = await fetchCycleInputs(f, {});
    expect(errors).toEqual([]);
    expect(calls).toEqual({ cm: 1, llama: 1, bg: 4 });
    const c = await refreshCycle(null, { fetch: f, env: {}, now: NOW });
    expect(c.error).toBeNull();
    expect(c.at).toBe(NOW);
    expect(c.overlay).toEqual(computeCycle(inputs as CycleInputs, NOW));
    expect(c.overlay?.vectorState).toBe("strong_risk_off");
    expect(c.overlay?.source).toBe("tradespace");
  });

  test("a cache from the same UTC day is returned unchanged with no fetch", async () => {
    const { f, calls } = net();
    const first = await refreshCycle(null, { fetch: f, env: {}, now: NOW });
    const used = { ...calls };
    const again = await refreshCycle(first, { fetch: f, env: {}, now: NOW + 5 * 3_600_000 });
    expect(again).toBe(first);
    expect(calls).toEqual(used);
  });

  test("the next UTC day fetches again", async () => {
    const { f, calls } = net();
    const first = await refreshCycle(null, { fetch: f, env: {}, now: NOW });
    const next = await refreshCycle(first, { fetch: f, env: {}, now: first.at + DAY });
    expect(next).not.toBe(first);
    expect(next.at).toBe(first.at + DAY);
    expect(calls).toEqual({ cm: 2, llama: 2, bg: 8 });
  });

  test("a failed fetch keeps the previous overlay and records the error", async () => {
    const good = await refreshCycle(null, { fetch: net().f, env: {}, now: NOW });
    const bad = await refreshCycle(good, { fetch: net({ fail: true }).f, env: {}, now: NOW + DAY });
    expect(bad.overlay).toEqual(good.overlay);
    expect(bad.at).toBe(NOW + DAY);
    expect(bad.error).toContain("HTTP 500");
  });

  test("a failed first fetch has no overlay and the error; it is retried after an hour, not before", async () => {
    const failing = net({ fail: true });
    const bad = await refreshCycle(null, { fetch: failing.f, env: {}, now: NOW });
    expect(bad.overlay).toBeNull();
    expect(bad.error).toContain("HTTP 500");
    const soon = await refreshCycle(bad, { fetch: net().f, env: {}, now: NOW + CYCLE_RETRY_MS - 1 });
    expect(soon).toBe(bad);
    const later = await refreshCycle(bad, { fetch: net().f, env: {}, now: NOW + CYCLE_RETRY_MS });
    expect(later.error).toBeNull();
    expect(later.overlay?.vectorState).toBe("strong_risk_off");
  });

  test("at most CYCLE_MAX_TRIES fetches a UTC day, then the cache holds until the next day", async () => {
    const failing = net({ fail: true });
    const day0 = Math.floor(NOW / DAY) * DAY;
    let c: CycleCache | null = null;
    for (let k = 0; k < CYCLE_MAX_TRIES + 2; k++) c = await refreshCycle(c, { fetch: failing.f, env: {}, now: day0 + k * CYCLE_RETRY_MS });
    expect(c!.tries).toBe(CYCLE_MAX_TRIES);
    const next = await refreshCycle(c, { fetch: net().f, env: {}, now: day0 + DAY });
    expect(next.tries).toBe(1);
    expect(next.error).toBeNull();
  });

  test("a bitcoin-data 429 stops its calls, keeps the previous overlay and names what is missing", async () => {
    const good = await refreshCycle(null, { fetch: net().f, env: {}, now: NOW });
    const limited = net({ bg429After: 1 });
    const r = await refreshCycle(good, { fetch: limited.f, env: {}, now: NOW + DAY });
    expect(limited.calls.bg).toBe(2); // one answer, then the 429, and no more calls
    expect(r.overlay).toEqual(good.overlay);
    expect(r.error).toContain("rate limited; missing true-market-mean, sth-sopr, etf-flow-btc");
    // With nothing cached the degraded overlay is still returned: the HTF phase needs no bitcoin-data.
    const first = await refreshCycle(null, { fetch: net({ bg429After: 0 }).f, env: {}, now: NOW });
    expect(first.error).toContain("rate limited");
    expect(first.overlay?.htfPhase).toBe("expansion");
    expect(first.overlay?.vectorState).toBeNull();
  });

  test("the BGEOMETRICS_TOKEN env var reaches bitcoin-data", async () => {
    const urls: string[] = [];
    const base = net().f;
    const f = (async (u: string) => (urls.push(String(u)), base(u))) as unknown as typeof fetch;
    await fetchCycleInputs(f, { BGEOMETRICS_TOKEN: " abc " });
    expect(urls.filter((u) => u.includes("bitcoin-data.com")).every((u) => u.endsWith("?token=abc"))).toBe(true);
  });

  test("a fetch that throws is caught", async () => {
    const f = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const r = await refreshCycle(null, { fetch: f, env: {}, now: NOW });
    expect(r.overlay).toBeNull();
    expect(r.error).toContain("offline");
  });

  test("newerCache picks the later fetch", () => {
    const a: CycleCache = { at: 1, overlay: null, error: null };
    const b: CycleCache = { at: 2, overlay: null, error: null };
    expect(newerCache(a, b)).toBe(b);
    expect(newerCache(b, a)).toBe(b);
    expect(newerCache(undefined, a)).toBe(a);
    expect(newerCache(null, undefined)).toBeNull();
  });
});

describe("the journal's hourly regime read", () => {
  const blocked = () => {
    const urls: string[] = [];
    const f = (async (u: string | URL | Request) => (urls.push(String(u)), new Response("blocked", { status: 451 }))) as unknown as typeof fetch;
    return { f, urls };
  };
  const cached: CycleCache = { at: NOW, overlay: computeCycle({ price: fx.price, series: fx.series }, NOW), error: null, history: null };

  test("a cycle cache from the same UTC day is reused and handed back; the sources are not called", async () => {
    const { f, urls } = blocked();
    const r = await readRegimeNow({}, NOW + 3_600_000, cached, f);
    expect(r.cycle).toBe(cached);
    expect(urls.some((u) => u.includes("coinmetrics") || u.includes("bitcoin-data") || u.includes("llama"))).toBe(false);
  });

  test("the next day refetches, and a failed fetch keeps the overlay with the error", async () => {
    const { f, urls } = blocked();
    const r = await readRegimeNow({}, NOW + DAY, cached, f);
    expect(urls.some((u) => u.includes("coinmetrics"))).toBe(true);
    expect(r.cycle?.overlay).toEqual(cached.overlay);
    expect(r.cycle?.error).toContain("451");
  });

  test("CYCLE=off makes no cycle request", async () => {
    const { f, urls } = blocked();
    await readRegimeNow({ CYCLE: "off" }, NOW + DAY, null, f);
    expect(urls.some((u) => u.includes("coinmetrics") || u.includes("bitcoin-data"))).toBe(false);
  });
});
