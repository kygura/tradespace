import { describe, expect, test } from "bun:test";
import { collect, HL_OI1H_MIN, type SlowCache } from "../src/watch/collect.ts";
import { fetchCexFeed, freshFrom, type CexFeed } from "../src/watch/cexfeed.ts";
import { HlTakerFlow } from "../src/watch/hlflow.ts";
import { pushHourly } from "../src/watch/measure.ts";
import { firstOf, isGeoBlock, VenueGate } from "../src/watch/sources.ts";
import { okxLongShort, okxOiHistory, okxTakerFlow } from "../src/sources/okx.ts";
import type { Asset } from "../src/watch/assets.ts";
import type { OiPoint } from "../src/types.ts";

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 8, 16, 2);
const BTC: Asset = { symbol: "BTC", class: "crypto", venues: ["breakout"], hl: "BTC", cex: true };
const ctx = (mark: number, oi = 1000) => ({ markPx: String(mark), oraclePx: String(mark), funding: "0.00001", openInterest: String(oi), dayNtlVlm: "1", prevDayPx: String(mark) });
const okxWrap = (data: unknown) => Response.json({ code: "0", msg: "", data });

/** A host where Hyperliquid and OKX answer and Binance and Bybit refuse (Ample's US address). */
function usHost(calls: string[], extra: (u: URL) => Response | null = () => null) {
  return (async (url: string, init?: RequestInit) => {
    const u = new URL(String(url));
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push(body ? `hl:${body.type}` : `${u.host}${u.pathname}`);
    if (body?.type === "metaAndAssetCtxs") return Response.json([{ universe: [{ name: "BTC", maxLeverage: 40 }] }, [ctx(90_000)]]);
    if (body?.type === "candleSnapshot") {
      const step = body.req.interval === "15m" ? 15 * 60_000 : H;
      const n = body.req.interval === "15m" ? 72 : 48;
      return Response.json(Array.from({ length: n }, (_, i) => ({ t: Math.floor(NOW / step) * step - (n - 1 - i) * step, o: "90000", h: "90100", l: "89900", c: "90000", v: "1" })));
    }
    if (body?.type === "fundingHistory") return Response.json([{ fundingRate: "0.00001", premium: "0", time: NOW - H }]);
    const x = extra(u);
    if (x) return x;
    if (u.host === "fapi.binance.com") return new Response("restricted", { status: 451 });
    if (u.host === "api.bybit.com") return new Response("forbidden", { status: 403 });
    if (u.pathname.endsWith("/funding-rate")) return okxWrap([{ fundingRate: "0.0001", fundingTime: String(NOW), nextFundingTime: String(NOW + 8 * H) }]);
    if (u.pathname.endsWith("/instruments")) return okxWrap([{ instId: "BTC-USDT-SWAP", ctVal: "0.01" }]);
    if (u.pathname.endsWith("/liquidation-orders")) return okxWrap([]);
    if (u.pathname.endsWith("/open-interest-volume")) {
      const p = u.searchParams.get("period") === "5m" ? 5 * 60_000 : H;
      return okxWrap(Array.from({ length: 30 }, (_, i) => [String(Math.floor(NOW / p) * p - i * p), String(9e9), "1"]));
    }
    if (u.pathname.endsWith("/taker-volume")) return okxWrap(Array.from({ length: 48 }, (_, i) => [String(Math.floor(NOW / 300_000) * 300_000 - i * 300_000), "40", "60"]));
    if (u.pathname.endsWith("/long-short-account-ratio")) return okxWrap([[String(NOW - 300_000), "1.8"], [String(NOW - 600_000), "1.5"]]);
    return new Response("?", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("venue gate", () => {
  test("a 451 or 403 parks the venue for RADAR_BLOCKED_RETRY, anything else does not", () => {
    expect(isGeoBlock("fapi.binance.com 451")).toBe(true);
    expect(isGeoBlock("api.bybit.com 403")).toBe(true);
    expect(isGeoBlock("fapi.binance.com 502")).toBe(false);
    const g = new VenueGate({ RADAR_BLOCKED_RETRY: "1h" });
    expect(g.observe("binance", "fapi.binance.com 500", NOW)).toBe(false);
    expect(g.blocked("binance", NOW)).toBe(false);
    expect(g.observe("binance", "fapi.binance.com 451", NOW)).toBe(true);
    expect(g.blocked("binance", NOW + 59 * 60_000)).toBe(true);
    expect(g.note("binance", NOW)).toBe("blocked (451) until 2026-12-08T17:02Z");
    expect(g.blocked("binance", NOW + H)).toBe(false);
    expect(new VenueGate({}).retryMs).toBe(6 * H);
  });

  test("firstOf skips a parked venue without calling it and stamps what it takes", async () => {
    const g = new VenueGate({});
    g.observe("binance", "x 451", NOW);
    const venues: Record<string, string> = {};
    let binanceCalled = false;
    const p = await firstOf<number[]>(
      [
        { label: "okx:oi", run: async () => [] },
        { label: "binance:oi", run: async () => ((binanceCalled = true), [1]) },
        { label: "bybit:oi", run: async () => { throw new Error("api.bybit.com 403"); } },
        { label: "feed:oi", run: async () => [2] },
      ],
      g,
      venues,
      NOW,
      (v) => !v.length,
    );
    expect(binanceCalled).toBe(false);
    expect(p).toEqual({ value: [2], source: { venue: "feed", at: new Date(NOW).toISOString() } });
    expect(venues.binance).toStartWith("blocked (451)");
    expect(venues.bybit).toStartWith("blocked (403)");
  });
});

describe("collect on a host Binance and Bybit refuse", () => {
  test("Hyperliquid first, OKX fills, Binance and Bybit parked after one refusal each, every value stamped", async () => {
    const calls: string[] = [];
    const gate = new VenueGate({});
    const { raws, venues } = await collect([BTC], {}, {}, usHost(calls), NOW, { gate });
    const r = raws[0]!;
    expect(r.funding).toEqual({ binance: null, bybit: null, okx: expect.any(Number) });
    expect(r.cexOi?.venue).toBe("okx");
    expect(r.cexOi!.points[0]!.oi).toBeCloseTo(100_000, 0); // 9e9 USD at 90,000 = 100,000 coins
    expect(r.cexOi1h?.length).toBe(30);
    expect(r.longShort).toMatchObject({ accounts: 1.8, accountsVenue: "okx", okxAccounts: 1.8, binanceAccounts: null, bybitAccounts: null });
    expect(r.taker?.at(-1)).toMatchObject({ buy: 60, sell: 40 });
    expect(r.sources).toMatchObject({
      "funding.hl": { venue: "hyperliquid" },
      "funding.okx": { venue: "okx" },
      "oi.cex": { venue: "okx" },
      "oi.1h": { venue: "okx" },
      taker: { venue: "okx" },
      longShort: { venue: "okx" },
      liq: { venue: "okx" },
    });
    expect(r.sources!["funding.binance"]).toBeUndefined();
    expect(venues.binance).toStartWith("blocked (451) until");
    expect(venues.bybit).toStartWith("blocked (403) until");
    // The next tick asks neither of them.
    calls.length = 0;
    await collect([BTC], {}, {}, usHost(calls), NOW + 300_000, { gate });
    expect(calls.filter((c) => c.includes("binance") || c.includes("bybit"))).toEqual([]);
  });

  test("Binance and Bybit come from a fresh CEX feed, stamped 'via feed'; a stale one is ignored", async () => {
    const at = new Date(NOW - 4 * 60_000).toISOString();
    const feed: CexFeed = {
      v: 1,
      at,
      venues: {},
      coins: {
        BTC: {
          funding: { binance: { apr: 11, at }, bybit: { apr: 9, at } },
          longShort: { binanceAccounts: 2.1, binanceTop: 1.4, bybitAccounts: 1.9, at },
          taker: { venue: "binance", rows: [{ t: NOW - 300_000, buy: 1, sell: 3 }], at },
        },
      },
    };
    const { raws } = await collect([BTC], {}, {}, usHost([]), NOW, { feed });
    const r = raws[0]!;
    expect(r.funding).toMatchObject({ binance: 11, bybit: 9 });
    expect(r.sources!["funding.binance"]).toEqual({ venue: "binance via feed", at });
    expect(r.longShort).toMatchObject({ accounts: 1.8, accountsVenue: "okx", binanceAccounts: 2.1, binanceTop: 1.4, bybitAccounts: 1.9 });
    const stale = { ...feed, coins: { BTC: { ...feed.coins.BTC, funding: { binance: { apr: 11, at: new Date(NOW - 20 * 60_000).toISOString() } } } } };
    const s = await collect([BTC], {}, {}, usHost([]), NOW, { feed: stale });
    expect(s.raws[0]!.funding.binance).toBeNull();
  });

  test("with OKX down too, the feed's Binance series fill OI and taker flow", async () => {
    const at = new Date(NOW - 60_000).toISOString();
    const pts: OiPoint[] = [{ t: NOW - 25 * H, oi: 1 }, { t: NOW - 60_000, oi: 2 }];
    const feed: CexFeed = { v: 1, at, venues: {}, coins: { BTC: { oi15m: { venue: "binance", points: pts, at }, oi1h: { venue: "bybit", points: pts, at }, taker: { venue: "binance", rows: [{ t: NOW - 300_000, buy: 1, sell: 3 }], at } } } };
    const okxDown = (u: URL) => (u.host === "www.okx.com" ? new Response("down", { status: 503 }) : null);
    const { raws, venues } = await collect([BTC], {}, {}, usHost([], okxDown), NOW, { feed });
    const r = raws[0]!;
    expect(r.cexOi).toEqual({ venue: "binance", points: pts });
    expect(r.sources!["oi.cex"]).toEqual({ venue: "binance via feed", at });
    expect(r.sources!["oi.1h"]).toEqual({ venue: "bybit via feed", at });
    expect(r.sources!.taker).toEqual({ venue: "binance via feed", at });
    expect(venues["okx:oi"]).toStartWith("failed: www.okx.com 503");
  });

  test("once the watch's own Hyperliquid samples span 24h and 7 days, no CEX OI is fetched", async () => {
    const calls: string[] = [];
    const ring = Array.from({ length: 300 }, (_, i) => ({ t: NOW - 25 * H + i * 300_000, oi: 1000 }));
    const hourly = Array.from({ length: HL_OI1H_MIN }, (_, i) => ({ t: Math.floor(NOW / H) * H - (HL_OI1H_MIN - 1 - i) * H, oi: 1000 }));
    const { raws } = await collect([BTC], {}, {}, usHost(calls), NOW, { prev: { hlOi: { BTC: ring }, hlOi1h: { BTC: hourly } } });
    const r = raws[0]!;
    expect(r.cexOi).toBeNull();
    expect(r.cexOi1h).toBe(hourly);
    expect(r.sources!["oi.1h"]!.venue).toBe("hyperliquid");
    expect(calls.filter((c) => c.includes("open-interest") && !c.endsWith("/public/open-interest"))).toEqual([]);
  });

  test("taker flow comes from Hyperliquid's stream once it has run 4h, also for an asset with no CEX perp", async () => {
    const calls: string[] = [];
    const flow = { rows: (coin: string) => (coin === "BTC" ? [{ t: NOW - 300_000, buy: 7, sell: 3 }] : null) };
    const { raws } = await collect([BTC], {}, {}, usHost(calls), NOW, { flow });
    expect(raws[0]!.taker).toEqual([{ t: NOW - 300_000, buy: 7, sell: 3 }]);
    expect(raws[0]!.sources!.taker!.venue).toBe("hyperliquid");
    expect(calls.filter((c) => c.includes("taker"))).toEqual([]);
  });

  test("the hourly fallback series is kept with the slow cache for the hour, with its source", async () => {
    const calls: string[] = [];
    const cache: SlowCache = {};
    await collect([BTC], {}, cache, usHost(calls), NOW);
    expect(cache.BTC!.oi1hSource!.venue).toBe("okx");
    calls.length = 0;
    const { raws } = await collect([BTC], {}, cache, usHost(calls), NOW + 60_000);
    expect(raws[0]!.sources!["oi.1h"]!.venue).toBe("okx");
    expect(calls.filter((c) => c.includes("period=1H") || c.endsWith("open-interest-volume")).length).toBeLessThanOrEqual(1); // only the 5m read
  });
});

describe("Hyperliquid hourly OI and taker flow", () => {
  test("pushHourly keeps one sample per UTC hour, stamped at the hour, for 7 days and 2 hours", () => {
    let s: OiPoint[] = [];
    s = pushHourly(s, NOW, 100);
    s = pushHourly(s, NOW + 20 * 60_000, 120);
    expect(s).toEqual([{ t: Math.floor(NOW / H) * H, oi: 100 }]);
    s = pushHourly(s, NOW + H, 130);
    expect(s.map((p) => p.oi)).toEqual([100, 130]);
    s = pushHourly(s, NOW + 8 * 24 * H, 140);
    expect(s.map((p) => p.oi)).toEqual([140]);
  });

  test("buckets fills by aggressor and answers only after 4h unbroken", () => {
    let now = NOW;
    const flow = new HlTakerFlow({ now: () => now });
    flow.live("BTC", NOW);
    flow.ingest([
      { coin: "BTC", side: "B", sz: "2", time: NOW + 1000 },
      { coin: "BTC", side: "A", sz: "0.5", time: NOW + 2000 },
      { coin: "BTC", side: "B", sz: "1", time: NOW + 6 * 60_000 },
    ]);
    expect(flow.rows("BTC")).toBeNull();
    now = NOW + 4 * H;
    const rows = flow.rows("BTC")!;
    expect(rows.map((r) => [r.buy, r.sell])).toEqual([[2, 0.5], [1, 0]]);
  });

  test("a dropped stream starts the 4h over", () => {
    let now = NOW;
    const sockets: Array<{ onclose: (() => void) | null; onmessage: ((e: { data: unknown }) => void) | null; onopen: (() => void) | null }> = [];
    const flow = new HlTakerFlow({
      now: () => now,
      ws: () => {
        const s = { readyState: 1, send() {}, close() { this.onclose?.(); }, onopen: null, onmessage: null, onclose: null, onerror: null } as any;
        sockets.push(s);
        return s;
      },
    });
    flow.follow(["BTC"]);
    sockets[0]!.onopen?.();
    sockets[0]!.onmessage?.({ data: JSON.stringify({ channel: "subscriptionResponse", data: { method: "subscribe", subscription: { type: "trades", coin: "BTC" } } }) });
    now = NOW + 5 * H;
    expect(flow.coveredMs("BTC")).toBe(5 * H);
    flow.stop();
    expect(flow.coveredMs("BTC")).toBe(0);
  });
});

describe("a silent Hyperliquid stream", () => {
  test("counts as down and is opened again, even when the socket never reports its close", async () => {
    let now = NOW;
    const sockets: any[] = [];
    const flow = new HlTakerFlow({ now: () => now, pingMs: 5, ws: () => { const s = { readyState: 1, send() {}, close() {}, onopen: null, onmessage: null, onclose: null, onerror: null }; sockets.push(s); return s as any; } });
    flow.follow(["BTC"]);
    sockets[0].onopen();
    sockets[0].onmessage({ data: JSON.stringify({ channel: "subscriptionResponse", data: { subscription: { type: "trades", coin: "BTC" } } }) });
    now = NOW + 5 * H;
    await Bun.sleep(30);
    expect(flow.rows("BTC")).toBeNull();
    await Bun.sleep(1_100);
    expect(sockets).toHaveLength(2);
    flow.stop();
  });
});

describe("OKX Rubik readers", () => {
  test("taker volume rows are [ts, sell, buy]; the long/short ratio is the newest row; 5m OI converts at the bar's close", async () => {
    const f = (async (url: string) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/taker-volume")) return okxWrap([["200", "30", "70"], ["100", "50", "50"]]);
      if (u.pathname.endsWith("/long-short-account-ratio")) return okxWrap([["100", "1.1"], ["200", "1.3"]]);
      return okxWrap([["600000", "2000"], ["0", "1000"]]);
    }) as unknown as typeof fetch;
    expect(await okxTakerFlow("BTC", 48, f)).toEqual([{ t: 100, buy: 50, sell: 50 }, { t: 200, buy: 70, sell: 30 }]);
    expect(await okxLongShort("BTC", f)).toBe(1.3);
    const bars = [{ t: 0, o: 1, h: 1, l: 1, c: 10, v: 1 }, { t: 900_000, o: 1, h: 1, l: 1, c: 20, v: 1 }];
    expect(await okxOiHistory("BTC", bars, f, "5m")).toEqual([{ t: 0, oi: 100 }, { t: 600_000, oi: 200 }]);
  });
});

describe("CEX feed", () => {
  test("stamps each value with its fetch time and keeps the hourly OI within its hour", async () => {
    const calls: string[] = [];
    const f = (async (url: string) => {
      const u = new URL(url);
      calls.push(`${u.host}${u.pathname}${u.search}`);
      if (u.pathname === "/fapi/v1/premiumIndex") return Response.json([{ symbol: "BTCUSDT", lastFundingRate: "0.0001" }]);
      if (u.pathname === "/fapi/v1/fundingInfo") return Response.json([]);
      if (u.pathname === "/futures/data/openInterestHist") return Response.json([{ sumOpenInterest: "500", timestamp: NOW - H }]);
      if (u.pathname.includes("LongShort")) return Response.json([{ longShortRatio: "1.7" }]);
      if (u.pathname === "/futures/data/takerlongshortRatio") return Response.json([{ buyVol: "1", sellVol: "2", timestamp: NOW - 300_000 }]);
      if (u.pathname === "/v5/market/tickers") return Response.json({ retCode: 0, retMsg: "", result: { list: [{ symbol: "BTCUSDT", fundingRate: "0.0002" }] } });
      if (u.pathname === "/v5/market/instruments-info") return Response.json({ retCode: 0, retMsg: "", result: { list: [] } });
      if (u.pathname === "/v5/market/account-ratio") return Response.json({ retCode: 0, retMsg: "", result: { list: [{ buyRatio: "0.6", sellRatio: "0.4" }] } });
      return new Response("?", { status: 404 });
    }) as unknown as typeof fetch;
    const doc = await fetchCexFeed(["BTC"], f, NOW, null);
    const at = new Date(NOW).toISOString();
    expect(doc.coins.BTC!.funding!.binance).toEqual({ apr: expect.any(Number), at });
    expect(doc.coins.BTC!.oi15m).toMatchObject({ venue: "binance", at });
    expect(doc.coins.BTC!.oi1h).toMatchObject({ venue: "binance", at });
    expect(doc.coins.BTC!.taker).toMatchObject({ venue: "binance", at });
    expect(doc.coins.BTC!.longShort).toMatchObject({ binanceAccounts: 1.7, at });
    calls.length = 0;
    const next = await fetchCexFeed(["BTC"], f, NOW + 5 * 60_000, doc);
    expect(calls.filter((c) => c.includes("period=1h"))).toEqual([]);
    expect(next.coins.BTC!.oi1h!.at).toBe(at);
    // Read side: fresh within the max age, the hourly series for 75 minutes.
    expect(freshFrom(next, "BTC", NOW + 25 * 60_000, 15 * 60_000).oi15m).toBeUndefined();
    expect(freshFrom(next, "BTC", NOW + 25 * 60_000, 15 * 60_000).oi1h).toBeDefined();
  });
});

describe("the CEX feed role", () => {
  test("RADAR_ROLE=cexfeed runs the feed instead of the watch, and refuses to start without a store", () => {
    const env = { ...process.env, RADAR_ROLE: "cexfeed", KV_REST_API_URL: "", UPSTASH_REDIS_REST_URL: "", JOURNAL_DATA: "" };
    const r = Bun.spawnSync(["bun", "src/watch-cli.ts", "--once"], { env, stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(1);
    expect(r.stdout.toString()).toContain("cexfeed no store");
  });
});

describe("the CEX feed is opt-in on both sides", () => {
  test("reading (RADAR_CEX_FEED) and writing while standing by (RADAR_STANDBY_FEED) are off unless set", async () => {
    const { cexFeedReadOn, standbyFeedOn } = await import("../src/watch/cexfeed.ts");
    expect(cexFeedReadOn({})).toBe(false);
    expect(standbyFeedOn({})).toBe(false);
    expect(cexFeedReadOn({ RADAR_CEX_FEED: "0" })).toBe(false);
    expect(cexFeedReadOn({ RADAR_CEX_FEED: "1" })).toBe(true);
    expect(standbyFeedOn({ RADAR_STANDBY_FEED: "true" })).toBe(true);
  });
});

describe("the standby feed writer", () => {
  const dirWith = async (assets: unknown[]) => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const dir = mkdtempSync(`${(await import("node:os")).tmpdir()}/feed-`);
    writeFileSync(`${dir}/assets.json`, JSON.stringify({ assets }));
    return dir;
  };
  const binanceBybit = (calls: string[]) =>
    (async (url: string) => {
      const u = new URL(url);
      calls.push(`${u.pathname}${u.search}`);
      if (u.pathname === "/fapi/v1/premiumIndex") return Response.json([{ symbol: "BTCUSDT", lastFundingRate: "0.0001" }]);
      if (u.pathname === "/fapi/v1/fundingInfo") return Response.json([]);
      if (u.pathname === "/futures/data/openInterestHist") return Response.json([{ sumOpenInterest: "500", timestamp: NOW - H }]);
      if (u.pathname.includes("LongShort")) return Response.json([{ longShortRatio: "1.7" }]);
      if (u.pathname === "/futures/data/takerlongshortRatio") return Response.json([{ buyVol: "1", sellVol: "2", timestamp: NOW - 300_000 }]);
      if (u.pathname === "/v5/market/tickers") return Response.json({ retCode: 0, retMsg: "", result: { list: [{ symbol: "BTCUSDT", fundingRate: "0.0002" }] } });
      if (u.pathname === "/v5/market/instruments-info") return Response.json({ retCode: 0, retMsg: "", result: { list: [] } });
      if (u.pathname === "/v5/market/account-ratio") return Response.json({ retCode: 0, retMsg: "", result: { list: [{ buyRatio: "0.6", sellRatio: "0.4" }] } });
      return new Response("?", { status: 404 });
    }) as unknown as typeof fetch;
  const refused = (async () => new Response("restricted location", { status: 451 })) as unknown as typeof fetch;

  test("writes a pass that read values, keeps the last document when every venue refused, and reuses the stored hourly OI", async () => {
    const { MemoryKv } = await import("../src/journal/store.ts");
    const { createFeedWriter } = await import("../src/watch/cexfeed-cli.ts");
    const { CEX_FEED_KEY } = await import("../src/watch/cexfeed.ts");
    const dir = await dirWith([{ symbol: "BTC", class: "crypto", venues: ["breakout"], hl: "BTC", cex: true }]);
    const env = { RADAR_CONTROL_DIR: dir };
    const kv = new MemoryKv(() => NOW);
    const lines: string[] = [];
    const calls: string[] = [];
    const w = createFeedWriter({ env, kv, fetch: binanceBybit(calls), log: (m) => lines.push(m) });
    const doc = await w.pass(NOW);
    expect(doc?.coins.BTC?.funding?.binance?.apr).toEqual(expect.any(Number));
    expect(((await kv.get(CEX_FEED_KEY)) as { at: string }).at).toBe(new Date(NOW).toISOString());
    expect(w.lastAt()).toBe(NOW);

    // A host that is refused everywhere (Ample's US address) writes nothing over the good document.
    const bad = createFeedWriter({ env, kv, fetch: refused, log: (m) => lines.push(m) });
    expect(await bad.pass(NOW + 5 * 60_000)).toBeNull();
    expect(((await kv.get(CEX_FEED_KEY)) as { at: string }).at).toBe(new Date(NOW).toISOString());
    expect(lines.some((l) => l.includes("nothing read, kept the last document"))).toBe(true);

    // A fresh writer (a restart) takes the stored document, so the hourly OI is not refetched within its hour.
    calls.length = 0;
    const again = createFeedWriter({ env, kv, fetch: binanceBybit(calls), log: () => {} });
    const next = await again.pass(NOW + 5 * 60_000);
    expect(calls.filter((c) => c.includes("period=1h"))).toEqual([]);
    expect(next?.coins.BTC?.oi1h?.at).toBe(new Date(NOW).toISOString());
  });

  test("the hourly OI sits under its own key, written once an hour, and the reader puts it back", async () => {
    const { MemoryKv } = await import("../src/journal/store.ts");
    const { createFeedWriter } = await import("../src/watch/cexfeed-cli.ts");
    const { CEX_FEED_1H_KEY, CEX_FEED_KEY, mergeFeed, splitFeed } = await import("../src/watch/cexfeed.ts");
    const dir = await dirWith([{ symbol: "BTC", class: "crypto", venues: ["breakout"], hl: "BTC", cex: true }]);
    const kv = new MemoryKv(() => NOW);
    const sets: string[] = [];
    const counted = new Proxy(kv, { get: (o, p) => (p === "set" ? (k: string, v: unknown) => (sets.push(k), o.set(k, v)) : typeof (o as any)[p] === "function" ? (o as any)[p].bind(o) : (o as any)[p]) }) as typeof kv;
    const w = createFeedWriter({ env: { RADAR_CONTROL_DIR: dir }, kv: counted, fetch: binanceBybit([]), log: () => {} });
    const doc = (await w.pass(NOW))!;
    await w.pass(NOW + 5 * 60_000);
    // Two passes in one hour: the document twice, the hourly series once.
    expect(sets).toEqual([CEX_FEED_1H_KEY, CEX_FEED_KEY, CEX_FEED_KEY]);
    const main = (await kv.get(CEX_FEED_KEY)) as Parameters<typeof mergeFeed>[0];
    expect(main.coins.BTC?.oi1h).toBeUndefined();
    expect(main.oi1hAt).toBe(doc.coins.BTC?.oi1h?.at);
    const merged = mergeFeed(main, (await kv.get(CEX_FEED_1H_KEY)) as never);
    expect(merged.coins.BTC?.oi1h).toEqual(doc.coins.BTC?.oi1h);
    // A document from an older writer, with the series inline, reads as it is.
    const inline = { ...doc, oi1hAt: undefined };
    expect(mergeFeed(inline, null)).toBe(inline);
    expect(splitFeed({ ...doc, coins: { BTC: { ...doc.coins.BTC, oi1h: undefined } } }).hourly).toBeNull();
  });
});
