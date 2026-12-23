import { describe, expect, test } from "bun:test";
import { dvolRead } from "../src/sources/deribit.ts";
import { parseRelay, relayFunding, relayOiCoins } from "../src/sources/relay.ts";
import { pickMovers } from "../src/tape/movers.ts";
import { buildTape, liqMap, moveSize, nearestClusters, oiInCoins, oiPercentile, okxOptionLevels, TAPE_TF, tapeBrief, tapeLines, tapeVerdict, venueFunding, type TapeInputs } from "../src/tape/read.ts";
import { tapeSnapshot } from "../src/tape/index.ts";

const H = 3_600_000;

describe("tape read by timeframe", () => {
  test("price against OI, each against what is a move for it; longs and shorts mirror", () => {
    const k = { p: 1, o: 2 };
    expect([tapeVerdict(1.2, 3, k), tapeVerdict(-1.2, 3, k)]).toEqual(["Longs adding", "Shorts adding"]);
    expect([tapeVerdict(1.2, -3, k), tapeVerdict(-1.2, -3, k)]).toEqual(["Shorts covering", "Longs unwinding"]);
    expect([tapeVerdict(1.2, 0, k), tapeVerdict(-1.2, 0, k)]).toEqual(["Up on flat OI", "Down on flat OI"]);
    expect([tapeVerdict(0, 3, k), tapeVerdict(0, -3, k), tapeVerdict(0, 0, k)]).toEqual(["OI building", "OI falling", "Quiet range"]);
    expect(tapeVerdict(5, 5, { p: null, o: 2 })).toBe("No history to size the move");
  });
  test("what counts as a move comes from the series: larger on a wilder one, null without history", () => {
    const wave = (a: number) => Array.from({ length: 300 }, (_, i) => 100 + a * Math.sin(i * 0.9));
    expect(moveSize(wave(4), 4)!).toBeGreaterThan(3 * moveSize(wave(1), 4)!);
    expect(moveSize(wave(4).slice(0, 40), 4)).toBeNull();
  });

  test("OI percentile is the share of the 30 days below the newest value", () => {
    const s = Array.from({ length: 100 }, (_, i) => i);
    expect(oiPercentile(s)).toBe(99);
    expect(oiPercentile([...s.slice(1), 0])).toBe(0);
    expect(oiPercentile([1, 2, 3])).toBeNull();
  });
});

describe("OI in coins", () => {
  const t0 = Date.UTC(2026, 11, 1);
  // Price swings a few percent an hour while the coins held never change.
  const bars = Array.from({ length: 60 }, (_, i) => ({ t: t0 + i * H, o: 100 + 5 * Math.sin(i), c: 100 + 5 * Math.sin(i + 1) }));
  test("a venue stamping the start of the hour and one stamping the end both come out flat", () => {
    for (const k of ["o", "c"] as const) {
      const s = oiInCoins(bars.map((b) => ({ t: b.t, usd: 1000 * b[k] })), bars);
      expect(s).toHaveLength(60);
      for (const p of s) expect(p.oi).toBeCloseTo(1000, 6);
    }
  });
  test("an hour with no bar is dropped", () => {
    expect(oiInCoins([{ t: t0, usd: 1000 }, { t: t0 - H, usd: 1000 }], bars)).toHaveLength(1);
    expect(oiInCoins([], bars)).toEqual([]);
  });
});

describe("liquidation estimate with the taker split", () => {
  // Newest first: OI rose by 100 in the one hour read, at a bar around 100.
  const bar = () => ({ h: 100.2, l: 99.8, c: 100 });
  test("a buy-heavy hour puts more of its new OI on the long side", () => {
    const m = liqMap(100, [1100, 1000], [0.7], bar, 1, 0.15);
    const long = m.long.reduce((a, b) => a + b, 0), short = m.short.reduce((a, b) => a + b, 0);
    expect(long).toBeGreaterThan(short * 2);
    // 10x longs liquidate about 9.5% below, inside ±15%.
    expect(long + short).toBeGreaterThan(0);
  });
  test("new coins are sized in dollars at the hour's price", () => {
    const m = liqMap(100, [1100, 1000], [0.5], bar, 1, 0.15);
    // 100 coins at $100, half long; the 10x to 100x levels all sit within 15%.
    expect(m.long.reduce((a, b) => a + b, 0)).toBeCloseTo(5000, -1);
  });
  test("OI leaving shrinks the open levels; a level traded through is gone", () => {
    const grow = liqMap(100, [900, 1100, 1000], [0.5, 0.5], (i) => (i === 1 ? bar() : { h: 100.2, l: 99.8, c: 100 }), 2, 0.15);
    const once = liqMap(100, [1100, 1000], [0.5], bar, 1, 0.15);
    const sum = (m: typeof once) => [...m.long, ...m.short].reduce((a, b) => a + b, 0);
    expect(sum(grow)).toBeLessThan(sum(once));
    const swept = liqMap(100, [1100, 1100, 1000], [0.5, 0.5], (i) => (i === 0 ? { h: 120, l: 80, c: 100 } : bar()), 2, 0.15);
    expect(sum(swept)).toBe(0);
  });
  test("the nearest cluster holds 40% of its side's largest bin", () => {
    const long = Array(24).fill(0), short = Array(24).fill(0);
    long[2] = 100, long[9] = 30, long[8] = 50; // 30 under 40% of 100: skipped; 50 qualifies
    short[13] = 10, short[20] = 80;
    const c = nearestClusters({ long, short, lo: 88, step: 1 }, 100);
    expect(c.long!.px).toBe(96.5);
    expect(c.long!.usd).toBe(50);
    expect(c.short!.px).toBe(108.5);
  });
});

describe("venues, options, movers, relay", () => {
  test("funding weighted by OI, OI summed", () => {
    const v = venueFunding([{ venue: "okx", oiUsd: 1e9, apr: 10 }, { venue: "binance", oiUsd: 3e9, apr: 2 }, { venue: "bybit", oiUsd: 0, apr: 50 }])!;
    expect(v.apr).toBe(4);
    expect(v.oiUsd).toBe(4e9);
    expect(v.venues).toEqual(["okx", "binance"]);
    expect(venueFunding([])).toBeNull();
  });

  test("OKX options fallback: largest expiry within 10 days, pain, walls, put/call", () => {
    const now = Date.UTC(2026, 11, 20);
    const exps = [{ exp: "20261225", call: 100, put: 80 }, { exp: "20261221", call: 10, put: 5 }, { exp: "20270326", call: 999, put: 999 }];
    const st = [{ k: 40000, call: 1, put: 50 }, { k: 45000, call: 5, put: 20 }, { k: 50000, call: 30, put: 5 }, { k: 55000, call: 40, put: 1 }];
    const r = okxOptionLevels(exps, st, 46000, now)!;
    expect(r.exp).toBe("20261225");
    expect(r.levels).toMatchObject({ source: "okx", callWall: 55000, putWall: 40000, skew25d: null });
    expect(r.levels!.pc).toBeCloseTo(76 / 76, 3);
  });

  test("movers: liquid USDT perps, BTC and ETH aside, by the size of the 24h move", () => {
    const t = (instId: string, last: number, open: number, vol: number) => ({ instId, last, open24h: open, volCcy24h: vol });
    const m = pickMovers([t("BTC-USDT-SWAP", 2, 1, 1e9), t("SOL-USDT-SWAP", 110, 100, 1e6), t("DOGE-USDT-SWAP", 0.08, 0.1, 1e10), t("TINY-USDT-SWAP", 2, 1, 10), t("XRP-USD-SWAP", 2, 1, 1e12)], new Map([["SOL-USDT-SWAP", 5e8]]));
    expect(m.map((x) => x.coin)).toEqual(["DOGE", "SOL"]);
    expect(m[1]).toMatchObject({ chg24hPct: 10, oiUsd: 5e8 });
  });

  test("relay: parsed field by field; funding at 8h; OI in coins", () => {
    expect(() => parseRelay({ error: "ccy must be BTC or ETH" }, "SOL")).toThrow("relay");
    expect(() => parseRelay({ ccy: "BTC" }, "ETH")).toThrow("asked ETH");
    const r = parseRelay({ at: 1, ccy: "BTC", options: { exp: 2, pain: 62000, call: 80000, put: 40000, pc: 0.7, skew: 7, atmIv: 68, oi: 1 }, binance: { fund: 0.0001, oi: [[2 * H, 2e9], [H, 1e9]], taker: [] }, bybit: { fund: "0.00005", oi: 3e9 }, errors: [] }, "BTC");
    expect(r.binance!.oi[0]![0]).toBe(H);
    expect(relayFunding(r).map((q) => [q.venue, Math.round(q.apr * 100) / 100])).toEqual([["binance", 10.95], ["bybit", 5.48]]);
    expect(relayOiCoins(r, (t) => (t === H ? 50000 : 40000)).map((p) => p.oi)).toEqual([20000, 50000]);
  });

  test("DVOL: last hourly close and its change over 24h", () => {
    const rows = Array.from({ length: 27 }, (_, i) => [i * H, 0, 0, 0, 50 + i] as [number, number, number, number, number]);
    expect(dvolRead(rows)).toEqual({ now: 76, chg24h: 24 });
    expect(dvolRead([])).toBeNull();
  });
});

describe("the assembled read", () => {
  const now = Date.UTC(2026, 11, 20, 12);
  const hours = 200;
  const t0 = now - hours * H;
  // Price drifts up 0.01%/h, OKX OI up 0.1%/h; Binance OI flat at half OKX's.
  const bars = Array.from({ length: hours }, (_, i) => {
    const t = t0 + i * H, c = 100 * (1 + 0.0001 * i);
    return { t, o: c, h: c * 1.001, l: c * 0.999, c, usd: 1e6 };
  });
  const okxOi = bars.map((b, i) => ({ t: b.t, usd: 1e7 * (1 + 0.001 * i) * b.c }));
  const inputs = (over: Partial<TapeInputs> = {}): TapeInputs => ({
    coin: "BTC", now, price: bars.at(-1)!.c, okxOi, bars, okxTaker: [], okxFundingApr: 10,
    relay: { at: now, ccy: "BTC", options: { exp: now + 5 * 86_400_000, pain: 101, call: 110, put: 90, pc: 0.8, skew: 3, atmIv: 60, oi: 1 }, binance: { fund: 0.0001, oi: okxOi.map((p) => [p.t, 5e8] as [number, number]), taker: [] }, bybit: { fund: 0.0001, oi: 2e8 }, errors: [] },
    spotLast: 100, coinbase: 100.05, dvol: { now: 55, chg24h: -1.5 }, okxOptions: null, gaps: [], ...over,
  });

  test("combined OI, 30-day percentile, venue funding, options and premium", () => {
    const t = buildTape(inputs())!;
    expect(t.oiVenues).toBe("okx+binance");
    expect(t.setup).toEqual({ oiPct30d: 100 });
    expect(t.oiUnit).toBe("coins");
    expect(t.tf["4h"].oiChg).toBeGreaterThan(0);
    // Binance's flat OI dilutes OKX's 0.1%/h: the 1W OI change sits under OKX's own ~18%.
    expect(t.tf["1W"].oiChg).toBeLessThan(15);
    expect(t.funding!.venues).toEqual(["okx", "binance", "bybit"]);
    expect(t.options).toMatchObject({ source: "deribit", pain: 101, skew25d: 3 });
    expect(t.cbPremiumPct).toBe(0.05);
    const lines = tapeLines(t);
    expect(lines[0]).toContain("LTF 4h");
    expect(lines[0]).toContain("HTF 1D");
    expect(lines.join(" ")).toContain("OKX OI in coins at the 100th pct of 30d");
    expect([...lines, tapeBrief(t)].join(" ")).not.toMatch(/fade|crowded/i);
    expect(tapeBrief(t)).toMatch(/^tape: LTF 4h .*HTF 1D .*OI 100th pct 30d;/);
  });

  test("a price move with the coins unchanged is not an OI change", () => {
    // Price climbs 3% over the last day; dollar OI climbs with it, coins stay put.
    const up = bars.map((b, i) => ({ ...b, o: 100 * (1 + 0.03 * Math.max(0, i - 176) / 24), c: 100 * (1 + 0.03 * Math.max(0, i - 175) / 24) }));
    const t = buildTape(inputs({ bars: up, price: up.at(-1)!.c, okxOi: up.map((b) => ({ t: b.t, usd: 1e7 * b.c })), relay: null }))!;
    expect(t.tf["1D"]).toMatchObject({ oiChg: 0, read: "Up on flat OI" });
  });

  test("no percentile when the bars cover too little of the 30 days; the rest of the read stands", () => {
    const t = buildTape(inputs({ bars: bars.slice(-170) }))!;
    expect(t.setup.oiPct30d).toBeNull();
    expect(t.tf["4h"].oiChg).toBeGreaterThan(0);
  });

  test("without the relay: OKX alone, OKX options fallback, no breakout label ever", () => {
    const t = buildTape(inputs({ relay: null, okxOptions: { source: "okx", exp: now, pain: 99, callWall: null, putWall: null, pc: 1, skew25d: null, atmIv: null } }))!;
    expect(t.oiVenues).toBe("okx");
    expect(t.funding!.venues).toEqual(["okx"]);
    expect(t.options!.source).toBe("okx");
    expect(tapeLines(t).join(" ")).not.toMatch(/breakout|fade/i);
  });

  test("too little OKX history reads nothing", () => {
    expect(buildTape(inputs({ okxOi: okxOi.slice(0, 10) }))).toBeNull();
  });

  test("the snapshot never throws when every source fails", async () => {
    const dead = (async () => new Response("no", { status: 451 })) as unknown as typeof fetch;
    const s = await tapeSnapshot({ fetch: dead, now });
    expect(s.reads).toEqual({});
    expect(s.lines).toEqual([]);
    expect(Object.keys(s.gaps)).toContain("BTC");
  });
});

describe("scan from a US host: Binance and Bybit through perps-relay", () => {
  test("BTC gets Binance's OI and both venues' funding from the relay when the direct calls answer 451", async () => {
    const { scan } = await import("../src/scan.ts");
    const { DEFAULT_CONFIG } = await import("../src/config.ts");
    const now = Date.UTC(2026, 10, 13, 18);
    const bars = Array.from({ length: 45 * 24 }, (_, i) => {
      const t = now - (45 * 24 - i) * H, c = 50 + Math.sin(i / 7);
      return { t, o: c, h: c + 0.2, l: c - 0.2, c, v: 1 };
    });
    const relayed: string[] = [];
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const json = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });
      if (url.includes("hyperliquid")) {
        const body = JSON.parse(String(init?.body));
        if (body.type === "metaAndAssetCtxs") return json([{ universe: [{ name: "BTC", maxLeverage: 40 }] }, [{ markPx: "50", oraclePx: "50", funding: "0.0000125", openInterest: "100", dayNtlVlm: "1e9", prevDayPx: "50" }]]);
        if (body.type === "candleSnapshot") return json(bars.map((x) => ({ t: x.t, o: String(x.o), h: String(x.h), l: String(x.l), c: String(x.c), v: "1" })));
        if (body.type === "fundingHistory") return json([]);
      }
      if (url.includes("perps-relay")) {
        relayed.push(url);
        const oi = bars.slice(-168).map((b, i) => [b.t, 1e6 * (1 + i / 1000)]);
        return json({ at: now, ccy: "BTC", options: null, binance: { fund: 0.0001, oi, taker: [] }, bybit: { fund: 0.00005, oi: 1e6 }, errors: [] });
      }
      return new Response("blocked", { status: 451 });
    }) as typeof fetch;
    const { report } = await scan({ fetch: f, now, config: { ...DEFAULT_CONFIG, core: ["BTC"], emergingSlots: 0 }, regime: false });
    expect(relayed).toEqual(["https://perps-relay-projects-8bb1.vercel.app/api/desk?ccy=BTC"]);
    expect(report.venues.binance).toContain("451");
    expect(report.venues.relay).toStartWith("ok (BTC");
    expect(report.features.BTC!.oiSource).toBe("binance");
    // Hyperliquid 10.95% APR beside the relay's Binance 10.95% and Bybit 5.48%: a spread now exists.
    expect(report.features.BTC!.fundingSpreadApr).toBeCloseTo(5.475, 2);
  });
});

describe("scan from a US host: the other coins through the Fly feed", () => {
  test("SOL takes Binance and Bybit from the feed, BTC from the relay; stale values are left out; the hourly doc is read once", async () => {
    const { scan } = await import("../src/scan.ts");
    const { DEFAULT_CONFIG } = await import("../src/config.ts");
    const { createCexFeedReader, CEX_FEED_KEY, CEX_FEED_1H_KEY } = await import("../src/watch/cexfeed.ts");
    const now = Date.UTC(2026, 10, 13, 18);
    const at = new Date(now - 5 * 60_000).toISOString();
    const bars = Array.from({ length: 45 * 24 }, (_, i) => {
      const t = now - (45 * 24 - i) * H, c = 50 + Math.sin(i / 7);
      return { t, o: c, h: c + 0.2, l: c - 0.2, c, v: 1 };
    });
    const pts = bars.slice(-168).map((b, i) => ({ t: b.t, oi: 1000 + i }));
    const store: Record<string, unknown> = {
      [CEX_FEED_KEY]: { v: 1, at, venues: {}, oi1hAt: at, coins: { SOL: { funding: { binance: { apr: 20, at }, bybit: { apr: 12, at: new Date(now - 3 * H).toISOString() } } }, BTC: { funding: { binance: { apr: 99, at } } } } },
      [CEX_FEED_1H_KEY]: { at, coins: { SOL: { venue: "bybit", points: pts, at } } },
    };
    const reads: string[] = [];
    const kv = { get: async (k: string) => (reads.push(k), store[k] ?? null) };
    const ctx = (name: string) => ({ markPx: "50", oraclePx: "50", funding: "0.0000125", openInterest: "100", dayNtlVlm: "1e9", prevDayPx: "50", name });
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const json = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });
      if (url.includes("hyperliquid")) {
        const body = JSON.parse(String(init?.body));
        if (body.type === "metaAndAssetCtxs") return json([{ universe: [{ name: "BTC", maxLeverage: 40 }, { name: "SOL", maxLeverage: 20 }] }, [ctx("BTC"), ctx("SOL")]]);
        if (body.type === "candleSnapshot") return json(bars.map((x) => ({ t: x.t, o: String(x.o), h: String(x.h), l: String(x.l), c: String(x.c), v: "1" })));
        if (body.type === "fundingHistory") return json([]);
      }
      if (url.includes("perps-relay")) return json({ at: now, ccy: "BTC", options: null, binance: { fund: 0.0001, oi: bars.slice(-168).map((b) => [b.t, 1e6]), taker: [] }, bybit: { fund: 0.00005, oi: 1e6 }, errors: [] });
      return new Response("blocked", { status: 451 });
    }) as typeof fetch;
    const cexFeed = createCexFeedReader(kv);
    const { report } = await scan({ fetch: f, now, config: { ...DEFAULT_CONFIG, core: ["BTC", "SOL"], emergingSlots: 0 }, regime: false, cexFeed });
    expect(report.venues.feed).toContain("via the Fly feed");
    expect(report.features.SOL!.oiSource).toBe("bybit");
    // Hyperliquid 10.95% and Binance 20% from the feed; Bybit's 3h-old value is left out.
    expect(report.features.SOL!.fundingSpreadApr).toBeCloseTo(9.05, 2);
    // BTC ignores the feed's 99%: the relay serves it.
    expect(report.features.BTC!.fundingSpreadApr).toBeCloseTo(5.475, 2);
    // A second scan inside 15m reads nothing from the store.
    await scan({ fetch: f, now: now + 60_000, config: { ...DEFAULT_CONFIG, core: ["BTC", "SOL"], emergingSlots: 0 }, regime: false, cexFeed });
    expect(reads).toEqual([CEX_FEED_KEY, CEX_FEED_1H_KEY]);
  });
});
