import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { candleWindow, clearHlCache, fundingAprPct, hlCandles, hlFunding, hlInfo, hlMids, hlOiCapped, parseMarkets, parsePredicted, predictedAprPct, hlMarkets } from "./hl";

const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });

beforeEach(() => clearHlCache());

describe("parseMarkets", () => {
  const raw = JSON.parse(readFileSync(join(import.meta.dir, "../../../test/fixtures/hl-meta-and-ctxs.json"), "utf8"));
  test("one row per live perp, with open interest in dollars and the 24 h change", () => {
    const m = parseMarkets(raw);
    expect(m.length).toBeGreaterThan(0);
    const btc = m.find((x) => x.coin === "BTC")!;
    const i = raw[0].universe.findIndex((u: { name: string }) => u.name === "BTC");
    const c = raw[1][i];
    expect(btc.mark).toBe(Number(c.markPx));
    expect(btc.oiUsd).toBeCloseTo(Number(c.openInterest) * Number(c.markPx), 6);
    expect(btc.px).toBe(Number(c.midPx));
    expect(btc.changePct).toBeCloseTo((Number(c.midPx) / Number(c.prevDayPx) - 1) * 100, 9);
    expect(btc.volumeUsd).toBe(Number(c.dayNtlVlm));
    expect(btc.premium).toBe(Number(c.premium));
  });
  test("drops delisted coins and ones with no mark", () => {
    const m = parseMarkets([
      { universe: [{ name: "A", maxLeverage: 5 }, { name: "B", maxLeverage: 5, isDelisted: true }, { name: "C", maxLeverage: 5 }] },
      [0, 1, 2].map((k) => ({ markPx: k === 2 ? "0" : "10", oraclePx: "10", funding: "0.0000125", openInterest: "100", dayNtlVlm: "5000", prevDayPx: "8" })),
    ]);
    expect(m.map((x) => x.coin)).toEqual(["A"]);
    expect(m[0]!.changePct).toBeCloseTo(25, 9);
    expect(m[0]!.oiUsd).toBe(1000);
  });
  test("hourly funding to a yearly percent", () => {
    expect(fundingAprPct(0.0000125)).toBeCloseTo(10.95, 6);
  });
});

describe("hlInfo", () => {
  test("posts the body to the info endpoint and caches the answer for the type's TTL", async () => {
    let calls = 0;
    let t = 1_000_000;
    const seen: Array<{ url: string; body: string }> = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      calls++;
      seen.push({ url, body: String(init?.body) });
      return json({ BTC: "100.5", ETH: "0", JUNK: "x" });
    };
    const a = await hlMids({ fetchFn });
    expect(a).toEqual({ BTC: 100.5 });
    expect(seen[0]).toEqual({ url: "https://api.hyperliquid.xyz/info", body: '{"type":"allMids"}' });
    await hlInfo({ type: "allMids" }, { fetchFn, now: () => t + 5_000 });
    expect(calls).toBe(1);
    await hlInfo({ type: "allMids" }, { fetchFn, now: () => Date.now() + 11_000 });
    expect(calls).toBe(2);
  });
  test("identical requests in flight share one call", async () => {
    let calls = 0;
    const fetchFn = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return json({ BTC: "1" });
    };
    await Promise.all([hlMids({ fetchFn }), hlMids({ fetchFn }), hlMids({ fetchFn })]);
    expect(calls).toBe(1);
  });
  test("retries once on 429, and gives up on a 4xx at once", async () => {
    let calls = 0;
    const flaky = async () => (++calls === 1 ? json({}, 429) : json({ BTC: "2" }));
    expect(await hlMids({ fetchFn: flaky })).toEqual({ BTC: 2 });
    expect(calls).toBe(2);
    clearHlCache();
    let bad = 0;
    const refuse = async () => (bad++, json({}, 422));
    await expect(hlMids({ fetchFn: refuse })).rejects.toThrow("Hyperliquid answered 422");
    expect(bad).toBe(1);
  });
});

describe("candles", () => {
  test("the window is snapped to the interval, so repeat requests share a cache key", () => {
    const h = 3_600_000;
    const a = candleWindow("1h", 500, null, 10 * h + 5);
    const b = candleWindow("1h", 500, null, 10 * h + 59 * 60_000);
    expect(a).toEqual(b);
    expect(a.endTime).toBe(11 * h);
    expect(a.startTime).toBe(11 * h - 499 * h);
  });
  test("an older page ends just before the oldest bar held", () => {
    const h = 3_600_000;
    const w = candleWindow("1h", 3, 100 * h, 0);
    expect(w.endTime).toBe(100 * h - 1);
    expect(w.startTime).toBe(97 * h);
  });
  test("candleSnapshot rows become numbers, oldest first", async () => {
    let body = "";
    const fetchFn = async (_u: string, init?: RequestInit) => {
      body = String(init?.body);
      return json([{ t: 2, o: "3", h: "4", l: "2", c: "3.5", v: "10" }, { t: 1, o: "1", h: "3", l: "1", c: "3", v: "7" }]);
    };
    const bars = await hlCandles("BTC", "4h", 10, null, { fetchFn, now: () => 0 });
    expect(bars).toEqual([{ t: 1, o: 1, h: 3, l: 1, c: 3, v: 7 }, { t: 2, o: 3, h: 4, l: 2, c: 3.5, v: 10 }]);
    expect(JSON.parse(body)).toMatchObject({ type: "candleSnapshot", req: { coin: "BTC", interval: "4h" } });
  });
});

describe("premium and predicted funding", () => {
  const h = 3_600_000;
  test("fundingHistory's premium is kept; a missing premium is null, never 0", async () => {
    const fetchFn = async () => json([{ coin: "BTC", fundingRate: "0.00001", premium: "0.0004", time: h + 5 }, { coin: "BTC", fundingRate: "0.00002", time: 2 * h + 5 }, { coin: "BTC", fundingRate: "0.00003", premium: "0.0002", time: 3 * h + 5 }]);
    const pts = await hlFunding("BTC", 0, 1, { fetchFn });
    expect(pts.map((p) => p.premium)).toEqual([0.0004, null, 0.0002]);
  });
  test("predictedFundings: one coin's venues with their interval, the APR scaled by it, null venues dropped", async () => {
    const raw = [
      ["BTC", [["BinPerp", { fundingRate: "0.0001", nextFundingTime: 1700000000000, fundingIntervalHours: 8 }], ["HlPerp", { fundingRate: "0.0000125", nextFundingTime: 1700000000000 }], ["BybitPerp", null]]],
      ["ETH", [["HlPerp", { fundingRate: "0.00002", nextFundingTime: 1 }]]],
    ] as never;
    const btc = parsePredicted(raw, "BTC");
    expect(btc.map((p) => [p.venue, p.intervalHours])).toEqual([["BinPerp", 8], ["HlPerp", 1]]);
    expect(predictedAprPct(btc[0]!)).toBeCloseTo(10.95, 6);
    expect(predictedAprPct(btc[1]!)).toBeCloseTo(10.95, 6);
    expect(parsePredicted(raw, "SOL")).toEqual([]);
  });
  test("the OI-cap list keeps strings only", async () => {
    expect(await hlOiCapped(undefined, { fetchFn: async () => json(["BTC", 3, "kPEPE"]) })).toEqual(["BTC", "kPEPE"]);
  });
});

describe("trade.xyz's markets beside Hyperliquid's own", () => {
  const rows = (name: string, px: number) => [{ universe: [{ name, maxLeverage: 20 }] }, [{ markPx: String(px), oraclePx: String(px), funding: "0", openInterest: "1", dayNtlVlm: "1", prevDayPx: String(px) }]];
  const answer = (own: boolean, xyz: boolean) => async (_: unknown, init?: RequestInit) => {
    const dex = (JSON.parse(String(init?.body)) as { dex?: string }).dex;
    if (dex ? !xyz : !own) return new Response("no", { status: 500 });
    return json(dex ? rows("xyz:SP500", 7000) : rows("BTC", 60000));
  };
  const read = async (own: boolean, xyz: boolean) => (await hlMarkets({ fetchFn: answer(own, xyz) as never, fresh: true })).map((m) => m.coin);
  test("both are read; a failed read of theirs keeps the last one, a failed read of its own is an error", async () => {
    expect(await read(true, true)).toEqual(["BTC", "xyz:SP500"]);
    clearHlCache();
    expect(await read(true, false)).toEqual(["BTC", "xyz:SP500"]);
    clearHlCache();
    await expect(read(false, true)).rejects.toThrow();
  });
});
