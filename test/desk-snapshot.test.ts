import { describe, expect, test } from "bun:test";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { closeAt, getDeskSnapshot, rubikPaced, structureLevels, takerNet, unitOk, volumePair } from "../src/sources/desk-snapshot.ts";

const H = 3_600_000;
const NOW = Date.parse("2026-12-20T17:30:00Z");
const HOUR = Math.floor(NOW / H) * H;

const ctx = (mark: number, prev: number, funding: number, oi: number, vlm = 2e9) => ({
  markPx: String(mark), oraclePx: String(mark), funding: String(funding), openInterest: String(oi), dayNtlVlm: String(vlm), prevDayPx: String(prev),
});
const MAIN = [
  { universe: [{ name: "BTC", maxLeverage: 40 }, { name: "ETH", maxLeverage: 25 }, { name: "SOL", maxLeverage: 20 }] },
  [ctx(100, 98, 0.0000125, 20_000_000), ctx(50, 51, -0.00001, 4_000_000), ctx(10, 10, 0, 1_000_000)],
];
const XYZ = [{ universe: [{ name: "xyz:SP500", maxLeverage: 20 }, { name: "xyz:XYZ100", maxLeverage: 20 }, { name: "xyz:NVDA", maxLeverage: 10 }] }, [ctx(7000, 7050, 0, 1000), ctx(25000, 24900, 0, 100), ctx(180, 175, 0, 1e5)]];
const VNTL = [{ universe: [{ name: "vntl:ANTHROPIC", maxLeverage: 3 }] }, [ctx(420, 400, 0.0001, 2000)]];

const okx = (data: unknown) => Response.json({ code: "0", msg: "", data });
/** n hourly rows ending at the current hour, newest first like OKX. */
const hours = (n: number, row: (t: number, i: number) => unknown[]) => Array.from({ length: n }, (_, i) => row(HOUR - i * H, i));
const days = (n: number, row: (t: number) => unknown[]) => Array.from({ length: n }, (_, i) => row(HOUR - i * 24 * H));

const DAY0 = Math.floor(NOW / (24 * H)) * 24 * H;
const dailyRows = () => Array.from({ length: 420 }, (_, i) => {
  const [o, c] = i % 2 ? [100, 102 + (i % 3)] : [102 + (i % 3), 100];
  return { t: DAY0 - (419 - i) * 24 * H, o: String(o), h: String(Math.max(o, c)), l: String(Math.min(o, c)), c: String(c), v: "1" };
});

type Opts = { okxDown?: boolean; spotTakerUnit?: number };
function fakeFetch(calls: string[] = [], o: Opts = {}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    if (url.startsWith("https://api.hyperliquid.xyz/info")) {
      const b = JSON.parse(String(init?.body ?? "{}"));
      if (b.type === "perpDexs") return Response.json([null, { name: "xyz" }, { name: "vntl" }]);
      if (b.type === "metaAndAssetCtxs") return Response.json(!b.dex ? MAIN : b.dex === "xyz" ? XYZ : VNTL);
      // A coin's own 1d candles: 420 days, alternating 2% to 4% moves, the last one today's open bar.
      if (b.type === "candleSnapshot" && !b.req.coin.includes(":")) return Response.json(dailyRows());
      if (b.type === "candleSnapshot") return Response.json([{ t: 1, h: "110", l: "90" }, { t: 2, h: "120", l: "95" }, { t: 3, h: "105", l: "99" }]);
    }
    if (url.startsWith("https://www.deribit.com/")) return Response.json({ result: { data: Array.from({ length: 421 }, (_, i) => [DAY0 - (420 - i) * 24 * H, 0, 0, 0, 40 + (i % 10)]) } });
    if (url.startsWith("https://www.okx.com")) {
      if (o.okxDown) return new Response("down", { status: 503 });
      const u = new URL(url);
      const p = u.pathname;
      const inst = u.searchParams.get("instId") ?? "";
      const coin = (u.searchParams.get("ccy") ?? inst.split("-")[0])!;
      const px = coin === "BTC" ? 100 : coin === "ETH" ? 50 : 10;
      if (p.endsWith("/public/funding-rate")) return okx([{ fundingRate: "0.0001", fundingTime: String(HOUR), nextFundingTime: String(HOUR + 8 * H) }]);
      // OI: 1000M now, 800M 24h earlier (rising 10M an hour back from 800 at 24h ago).
      if (p.endsWith("/contracts/open-interest-volume")) return okx(hours(30, (t, i) => [String(t), String((i >= 24 ? 800 : 1000 - (i * 200) / 24) * 1e6), "0"]));
      if (p.endsWith("/market/candles")) return okx(hours(170, (t) => [String(t), String(px), String(px), String(px), String(px), "1", "1", "1000000", "1"]));
      if (p.endsWith("/rubik/stat/taker-volume")) {
        // Spot rows in coins: 24h volume should be about 24 x $1M = $24M.
        const unit = o.spotTakerUnit ?? 1;
        const per = (500_000 / px) * unit;
        if (u.searchParams.get("period") === "1H") return okx(hours(48, (t) => [String(t), String(per * 0.9), String(per * 1.1)]));
        return okx(days(30, (t) => [String(t), String(per * 24 * 1.1), String(per * 24 * 0.9)]));
      }
      if (p.endsWith("/taker-volume-contract")) {
        if (u.searchParams.get("period") === "1H") return okx(hours(24, (t) => [String(t), "400000", "600000"]));
        return okx(days(7, (t) => [String(t), "13000000", "11000000"]));
      }
      if (p.endsWith("/public/instruments")) return okx([{ instId: "BTC-USDT-SWAP", ctVal: "0.01" }, { instId: "ETH-USDT-SWAP", ctVal: "0.1" }, { instId: "SOL-USDT-SWAP", ctVal: "1" }]);
      if (p.endsWith("/public/liquidation-orders")) {
        return okx([{ details: [
          { posSide: "long", side: "sell", sz: "1000", bkPx: String(px), ts: String(NOW - 2 * H) },
          { posSide: "short", side: "buy", sz: "500", bkPx: String(px), ts: String(NOW - 3 * H) },
          { posSide: "long", side: "sell", sz: "9999", bkPx: String(px), ts: String(NOW - 30 * H) },
        ] }]);
      }
    }
    if (url.startsWith("https://perps-relay-projects-8bb1.vercel.app/api/desk")) {
      const ccy = new URL(url).searchParams.get("ccy");
      const oi = Array.from({ length: 30 }, (_, i) => [HOUR - (29 - i) * H, i >= 6 ? 2_200e6 : 2_000e6]);
      const taker = Array.from({ length: 24 }, (_, i) => [HOUR - (23 - i) * H, 0.6]);
      return Response.json({ at: NOW - 60_000, ccy, options: null, binance: { fund: 0.0001, oi, taker }, bybit: { fund: -0.00005, oi: 500e6 }, errors: [] });
    }
    if (url.startsWith("https://api.exchange.coinbase.com/products/")) {
      if (url.includes("/SOL-USD/")) return new Response("NotFound", { status: 404 });
      return Response.json({ volume: "20000", last: "100" });
    }
    if (url.startsWith("https://api.alternative.me/fng/")) return Response.json({ data: [{ value: "23", value_classification: "Extreme Fear", timestamp: String(Math.floor(NOW / 1000) - 600) }] });
    return new Response("not here", { status: 404 });
  }) as typeof fetch;
}

describe("desk snapshot", () => {
  test("every field per coin with source and time; units checked; relay only for BTC and ETH", async () => {
    const s = await getDeskSnapshot(["BTC", "SOL"], { fetch: fakeFetch(), now: NOW, rubikGapMs: 0 });
    expect(s.coins).toEqual(["BTC", "SOL"]);
    const btc = s.assets.find((a) => a.sym === "BTC")!;
    expect(btc.price).toEqual({ v: 100, src: "Hyperliquid", at: new Date(NOW).toISOString() });
    expect(btc.chg24h.v).toBeCloseTo(2.041, 3);
    expect(btc.funding8h.hl.v).toBeCloseTo(0.01, 5);
    expect(btc.funding8h.okx.v).toBeCloseTo(0.01, 5);
    expect(btc.funding8h.binance.v).toBeCloseTo(0.01, 5);
    expect(btc.funding8h.bybit.v).toBeCloseTo(-0.005, 5);
    expect(btc.oi.hlUsdM.v).toBe(2000);
    expect(btc.oi.okxUsdM.v).toBe(1000);
    expect(btc.oi.okxChg24hPct.v).toBe(25);
    expect(btc.oi.binanceUsdM.v).toBe(2200);
    expect(btc.oi.binanceChg24hPct.v).toBe(10);
    expect(btc.oi.bybitUsdM.v).toBe(500);
    // 1000 contracts x 0.01 x $100 long, 500 x 0.01 x $100 short; the 30h-old fill is outside 24h.
    expect(btc.liq24h.v).toEqual({ longUsdM: 0, shortUsdM: 0, longPct: 66.67, count: 2, windowMin: 1440 });
    expect(btc.liq24h.src).toContain("OKX");
    expect(btc.volume.spotUsdM.v).toEqual({ h24: 24, d7: 168, d7AvgDaily: 24 });
    expect(btc.volume.perpUsdM.v).toEqual({ h24: 24, d7: 168, d7AvgDaily: 24 });
    expect(btc.volume.coinbaseSpotUsdM24h.v).toBe(2);
    expect(btc.volume.hlPerpUsdM24h.v).toBe(2000);
    // Spot: 0.2 x 5000 coins x $100 = $0.1M an hour x 24 = +$2.4M; daily rows 7 x -0.2 x 120000 coins x $100 = -$16.8M.
    expect(btc.takerNetUsdM.spot.v).toEqual({ h24: 2.4, d7: -16.8 });
    // Perp USD rows: +$0.2M x 24 = +$4.8M; 7 x -$2M = -$14M.
    expect(btc.takerNetUsdM.perp.v).toEqual({ h24: 4.8, d7: -14 });
    expect(btc.takerNetUsdM.binancePerpBuyShare24h.v).toBe(0.6);

    // The shared daily volatility read: closed days only, DVOL for BTC and ETH, and the same line the desk and Today show.
    expect(btc.volatility.range1d).toMatchObject({ v: { days: 365 }, src: "Hyperliquid 1d candles", at: new Date(DAY0).toISOString() });
    expect(btc.volatility.range1d.v!.pct).toBeGreaterThan(1);
    expect(btc.volatility.realized.v!.d30!.rank).not.toBeNull();
    expect(btc.volatility.dvol).toMatchObject({ v: { pct: 40 }, src: "Deribit DVOL" });
    expect(btc.volatility.line).toStartWith("BTC normal 1d range");

    const sol = s.assets.find((a) => a.sym === "SOL")!;
    expect(sol.volatility.range1d.v).not.toBeNull();
    expect(sol.volatility.dvol).toMatchObject({ v: null, note: "Deribit has DVOL for BTC and ETH only" });
    expect(sol.funding8h.binance.v).toBeNull();
    expect(sol.funding8h.binance.note).toContain("BTC and ETH only");
    expect(sol.volume.coinbaseSpotUsdM24h.note).toContain("not listed");
    expect(sol.takerNetUsdM.spot.v).not.toBeNull();

    expect(s.equities.map((e) => e.sym)).toEqual(["SP500", "XYZ100", "NVDA", "ANT"]);
    const sp = s.equities[0]!;
    expect(sp.market).toBe("xyz:SP500");
    expect([sp.hi3m, sp.lo3m, sp.prevHi, sp.prevLo]).toEqual([120, 90, 120, 95]);
    expect(s.equities[3]!.market).toBe("vntl:ANTHROPIC");
    expect(s.fearGreed.v).toEqual({ value: 23, label: "Extreme Fear" });
    expect(s.etf.v).toBeNull();
    expect(s.gaps.some((g) => g.startsWith("etf:"))).toBe(true);
    expect(s.byHand.length).toBeGreaterThan(0);
    expect(s.briefing != null && "headlines" in s.briefing).toBe(true);
  });

  test("taker rows in an unexpected unit are withheld, not guessed", async () => {
    const s = await getDeskSnapshot(["BTC"], { fetch: fakeFetch([], { spotTakerUnit: 100 }), now: NOW, rubikGapMs: 0 });
    const btc = s.assets[0]!;
    expect(btc.takerNetUsdM.spot.v).toBeNull();
    expect(btc.takerNetUsdM.spot.note).toContain("unit check");
    expect(btc.takerNetUsdM.perp.v).not.toBeNull();
  });

  test("OKX down: its fields carry the error, Hyperliquid and the rest still answer", async () => {
    const s = await getDeskSnapshot(["BTC"], { fetch: fakeFetch([], { okxDown: true }), now: NOW, rubikGapMs: 0 });
    const btc = s.assets[0]!;
    expect(btc.price.v).toBe(100);
    expect(btc.funding8h.okx.v).toBeNull();
    expect(btc.funding8h.okx.note).toContain("503");
    expect(btc.liq24h.v).toBeNull();
    expect(btc.funding8h.binance.v).toBeCloseTo(0.01, 5);
    expect(s.gaps.some((g) => g.startsWith("BTC funding.okx"))).toBe(true);
  });

  test("Rubik's per-IP calls are spaced; others are not", async () => {
    const stamps: Array<[string, number]> = [];
    const f = rubikPaced((async (u: string) => {
      stamps.push([u, Date.now()]);
      return new Response("{}");
    }) as unknown as typeof fetch, 40);
    const t0 = Date.now();
    await Promise.all([
      f("https://www.okx.com/api/v5/rubik/stat/taker-volume?ccy=BTC&instType=SPOT"),
      f("https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-volume?ccy=BTC"),
      f("https://www.okx.com/api/v5/rubik/stat/taker-volume?ccy=ETH&instType=SPOT"),
      f("https://www.okx.com/api/v5/market/candles?instId=BTC-USDT"),
    ]);
    const at = (s: string) => stamps.find(([u]) => u.includes(s))![1] - t0;
    expect(at("market/candles")).toBeLessThan(30);
    expect(at("ccy=ETH")).toBeGreaterThanOrEqual(75);
  });

  test("helpers", () => {
    const bars = Array.from({ length: 30 }, (_, i) => ({ t: i * H, o: 1, h: 1, l: 1, c: i + 1, usd: 1e6 }));
    expect(volumePair(bars)).toEqual({ h24: 24, d7: null, d7AvgDaily: null });
    expect(closeAt(bars, 5.5 * H)).toBe(6);
    expect(closeAt(bars, -1)).toBe(1);
    expect(takerNet([{ t: 0, sell: 1, buy: 2 }], [])).toEqual({ h24: null, d7: null });
    expect(structureLevels([{ t: 1, h: 2, l: 1 }])).toEqual({ hi3m: null, lo3m: null, prevHi: null, prevLo: null });
    expect(unitOk(24e6, 24)).toBe(true);
    expect(unitOk(2400e6, 24)).toBe(false);
    expect(unitOk(null, 24)).toBe(true);
  });

  test("GET /api/public/desk-snapshot answers without a session, a minute at the edge; GET only", async () => {
    const app = createApp({ env: { APP_PASSWORD: "pw" }, journal: new Journal(new MemoryKv()), snapshot: { fetch: fakeFetch(), now: NOW, rubikGapMs: 0 } });
    const r = await app(new Request("http://x/api/server?__path=/api/public/desk-snapshot&coins=eth,<x>"));
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("s-maxage=60");
    const b = (await r.json()) as { v: number; coins: string[]; assets: Array<{ sym: string }> };
    expect(b.v).toBe(1);
    expect(b.coins).toEqual(["ETH"]);
    const nb = (await (await app(new Request("http://x/api/public/desk-snapshot?coins=BTC&briefing=0"))).json()) as { briefing: unknown };
    expect(nb.briefing).toBeNull();
    expect((await app(new Request("http://x/api/public/desk-snapshot", { method: "POST" }))).status).toBe(405);
  });
});
