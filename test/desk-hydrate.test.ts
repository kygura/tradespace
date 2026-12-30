// The data every run holds the research against (src/desk/hydrate.ts): what is measured, what is said when it can't be,
// and that looking at it changes no text.
import { describe, expect, test } from "bun:test";
import { readBoard } from "../src/desk/board.ts";
import { frameCadence } from "../src/desk/frames.ts";
import { dataLine, DATA_KEY, markLooked, place, readData, readLooked, refreshData, trendOf } from "../src/desk/hydrate.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { FORCED_KEY } from "../src/watch/forced-store.ts";

const NOW = Date.UTC(2030, 5, 12, 13);
const H = 3_600_000, DAY = 24 * H;
const MARKETS = { BTC: "BTC", NVDA: "xyz:NVDA" };

/** Hyperliquid, with a price that rises (or falls) by `slope` a bar and ends at 100. */
function venue(o: { slope?: number; oi?: number; now?: number; fail?: (type: string, coin?: string) => boolean; days?: number } = {}) {
  const calls: string[] = [];
  const f = (async (_u: unknown, init?: RequestInit) => {
    const b = JSON.parse(String(init!.body)) as { type: string; dex?: string; req?: { coin: string } };
    calls.push(`${b.type} ${b.req?.coin ?? b.dex ?? ""}`.trim());
    if (o.fail?.(b.type, b.req?.coin)) return new Response("no", { status: 400 });
    const now = o.now ?? NOW, n = (o.days ?? 31) * 6, start = Math.floor(now / (4 * H)) * 4 * H;
    if (b.type === "candleSnapshot") return Response.json(Array.from({ length: n }, (_, i) => {
      const c = 100 - (n - 1 - i) * (o.slope ?? 0.1);
      return { t: start - (n - 1 - i) * 4 * H, o: String(c), h: String(c + 1), l: String(c - 1), c: String(c), v: "1" };
    }));
    const name = b.dex ? `${b.dex}:NVDA` : "BTC";
    return Response.json([{ universe: [{ name, maxLeverage: 10 }] }, [{ markPx: "100", oraclePx: "100", funding: "0.00001", openInterest: String(o.oi ?? 1000), dayNtlVlm: "1", prevDayPx: "99" }]]);
  }) as unknown as typeof fetch;
  return { f, calls };
}
const run = (kv: MemoryKv, o: Parameters<typeof venue>[0] = {}, now = NOW) => refreshData(kv, ["BTC", "NVDA"], MARKETS, venue({ now, ...o }).f, now);

describe("the data block", () => {
  test("price, ranges, trend, funding and open interest, for a coin and a stock alike", async () => {
    const d = await run(new MemoryKv());
    expect(d.at).toBe(new Date(NOW).toISOString());
    for (const c of ["BTC", "NVDA"]) {
      expect(d.coins[c]).toMatchObject({ px: 100, trend: { "4h": "up", "1d": "up" }, oi: 1000, oiDay: null, forced: null });
      expect(d.coins[c]!.funding).toBeCloseTo(8.76);
      expect(d.coins[c]!.range!.week.lo).toBeGreaterThan(d.coins[c]!.range!.month.lo);
      expect(d.coins[c]!.gaps).toEqual(["the day's change in open interest", "forced exits"]);
    }
    expect((await run(new MemoryKv(), { slope: -0.1 })).coins.BTC!.trend).toEqual({ "4h": "down", "1d": "down" });
  });

  test("a source that fails is named and left empty, also when an older block had it", async () => {
    const kv = new MemoryKv();
    await run(kv);
    const d = await run(kv, { fail: (t, c) => t === "metaAndAssetCtxs" || c === "xyz:NVDA" }, NOW + H);
    expect(d.coins.NVDA).toMatchObject({ px: null, range: null, trend: null, funding: null, oi: null });
    expect(dataLine(d.coins.NVDA!)).toBe("not read: price, funding and open interest, ranges, trend, forced exits");
    expect(d.coins.BTC).toMatchObject({ px: null, trend: { "4h": "up" } });
    // A market with a few days of history has no month and no daily trend.
    expect((await run(new MemoryKv(), { days: 10 })).coins.BTC).toMatchObject({ px: 100, range: null, trend: null });
  });

  test("open interest is measured against the reading a day old, and only that", async () => {
    const kv = new MemoryKv();
    await run(kv, { oi: 1000 });
    expect((await run(kv, { oi: 1100 }, NOW + 12 * H)).coins.BTC!.oiDay).toBeNull();
    expect((await run(kv, { oi: 1050 }, NOW + 24 * H)).coins.BTC!.oiDay).toBeCloseTo(5);
    expect((await run(kv, { oi: 1050 }, NOW + 365 * DAY)).coins.BTC!.oiDay).toBeNull();
    expect((await readData(kv))!.oiLog.BTC).toHaveLength(1);
  });

  test("two runs in ten minutes share one block; a new asset or a later run measures again", async () => {
    const kv = new MemoryKv(), v = venue();
    await refreshData(kv, ["BTC"], MARKETS, v.f, NOW);
    expect(v.calls.sort()).toEqual(["candleSnapshot BTC", "metaAndAssetCtxs"]);
    await refreshData(kv, ["BTC"], MARKETS, v.f, NOW + 5 * 60_000);
    expect(v.calls).toHaveLength(2);
    await refreshData(kv, ["BTC", "NVDA"], MARKETS, v.f, NOW + 6 * 60_000);
    expect(v.calls).toHaveLength(6);
    // A block stamped ahead of the clock isn't trusted.
    await refreshData(kv, ["BTC", "NVDA"], MARKETS, v.f, NOW);
    expect(v.calls).toHaveLength(10);
  });

  test("the nearest liquidations of each side, with the watch's own time", async () => {
    const kv = new MemoryKv(), at = new Date(NOW - 2 * H).toISOString();
    const p = (side: string, level: number, kind = "liq_cluster") => ({ kind, side, level, note: "", src: [] });
    await kv.set(FORCED_KEY, { at, coins: { BTC: { pressure: [p("long", 99, "stop_pool"), p("long", 96), p("short", 104), p("long", 90)] } } });
    const d = (await run(kv)).coins.BTC!;
    expect(d.forced).toEqual({ longs: 96, shorts: 104, at });
    expect(dataLine(d)).toContain("forced out: longs 96, shorts 104");
  });

  test("the trend needs 25 closes and an average that moves the same way", () => {
    const up = Array.from({ length: 25 }, (_, i) => i);
    expect([trendOf(up.slice(1)), trendOf(up), trendOf([...up].reverse()), trendOf(up.map(() => 5)), trendOf([...up.slice(0, 24), 0])]).toEqual([null, "up", "down", "sideways", "sideways"]);
    expect([place(5, { lo: 5, hi: 5 }), place(0, { lo: 5, hi: 10 }), place(9, { lo: 5, hi: 10 })]).toEqual([50, 0, 80]);
  });
});

test("the page gets the block and when each asset was last looked at; neither is research", async () => {
  const kv = new MemoryKv();
  await run(kv);
  await markLooked(kv, ["BTC"], NOW);
  await markLooked(kv, ["NVDA"], NOW + H);
  expect(await readLooked(kv)).toEqual({ BTC: new Date(NOW).toISOString(), NVDA: new Date(NOW + H).toISOString() });
  expect((await readBoard(kv, frameCadence({}), NOW)).assets).toEqual([]);
  await kv.set("desk:research", { BTC: {} });
  expect((await readBoard(kv, frameCadence({}), NOW)).assets[0]).toMatchObject({ coin: "BTC", data: { px: 100, at: new Date(NOW).toISOString() }, looked: new Date(NOW).toISOString() });
  await kv.set(DATA_KEY, "broken");
  expect((await readBoard(kv, frameCadence({}), NOW)).assets[0]!.data).toBeNull();
});
