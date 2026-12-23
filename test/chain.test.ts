// The on-chain collector (src/chain): Bitview answers map to the right times, each level carries its second source and
// how far apart the two are, the signals follow their fixed rules, bitcoin-data is read once a UTC day, a fresh document
// is left alone, a pass where every source failed never overwrites a good one, and the snapshot sets Glassnode's levels
// beside ours. The fixtures' latest values are the live answers of Dec 8, 2026.
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { MemoryKv } from "../src/journal/store.ts";
import { parseReport, REPORTS_DIR } from "../src/desk/reports.ts";
import { CEX_FEED_1H_KEY } from "../src/watch/cexfeed.ts";
import { parseBgLast, parseBitview, parseCoinMetrics } from "../src/chain/sources.ts";
import { chainSignals, glassnodeCheck, realizedVol, RULES } from "../src/chain/signals.ts";
import { CHAIN_KEY, chainOn, chainText, chainTick, collectChain, OLD_AGES, readChain, SMALL_BANDS, type ChainDoc } from "../src/chain/index.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 8, 23);
/** Bitview's day1 index of Dec 8, 2026 (live: start 6550 for that date). */
const DEC8 = 6550;

/** A Bitview series ending on Dec 8 (day1) or at the Dec 8 20:00 bar (hour4), with `last` as its newest value. */
function series(index: "day1" | "hour4", n: number, at: (k: number) => number) {
  const end = index === "day1" ? DEC8 + 1 : 39306;
  return { version: 1, index, type: "Dollars", start: end - n, end, data: Array.from({ length: n }, (_, k) => at(k)) };
}

const DAY_LEVELS: Record<string, (k: number, n: number) => number> = {
  price_close: (k, n) => (k === n - 1 ? 47355.75 : 50000 - k * 200),
  // Dec 7 and Dec 8 are the live values; Dec 1 (k = 4 of 12) sits beside bitcoin-data's delayed row.
  realized_price: (k, n) => (k === n - 1 ? 51530.78 : k === n - 2 ? 51712.83 : 51800),
  lth_realized_price: (k, n) => (k === n - 1 ? 47550.27 : k === 4 ? 47900 : 47800),
  sth_realized_price: (k, n) => (k === n - 1 ? 64154.2 : k === 4 ? 70500 : 66000),
  balanced_price: (k, n) => (k === n - 1 ? 36495.14 : 36400),
  realized_cap: () => 1036939912433.31,
  realized_loss_sum_1w: () => 33421891296.51,
  lth_supply: (k, n) => 15_330_000 - (k - (n - 6)) * 6_000 * Number(k >= n - 6),
  exposed_address_supply: (k, n) => 6_852_741 + (n - 1 - k) * 50_000,
  true_market_mean: () => 68_000,
  active_price: () => 75_000,
  cost_basis_by_coin_median: () => 58_000,
  sth_cost_basis_by_coin_p25: () => 49_000,
};

/** Farside's table: a day per row, the total last. */
const farside = (usdM: number) => `<table>${["01", "02", "03", "04", "07"].map((d) => `<tr><td>${d} Dec 2026</td><td>1.0</td><td>${usdM < 0 ? `(${-usdM}.0)` : `${usdM}.0`}</td></tr>`).join("")}</table>`;

function fakeFetch(calls: string[] = []) {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (url.startsWith("https://bitview.space/api/series/bulk")) {
      const u = new URL(url);
      const ids = u.searchParams.get("series")!.split(",");
      const index = u.searchParams.get("index") as "day1" | "hour4";
      const n = -Number(u.searchParams.get("start"));
      return ok(
        ids.map((id) => {
          if (index === "hour4") return series("hour4", n, (k) => (k === n - 1 ? 47355.75 : 50000 + (k % 2 ? 1500 : -1500)));
          if (DAY_LEVELS[id]) return series("day1", n, (k) => DAY_LEVELS[id]!(k, n));
          if (SMALL_BANDS.includes(id)) return series("day1", n, () => 120);
          if (OLD_AGES.includes(id)) return series("day1", n, (k) => (k === n - 1 ? 60_000 : 20_000));
          throw new Error(`unexpected series ${id}`);
        }),
      );
    }
    if (url.startsWith("https://farside.co.uk/")) return new Response(farside(url.includes("eth") ? -10 : 100), { status: 200 });
    if (url.startsWith("https://community-api.coinmetrics.io/") && url.includes("assets=eth"))
      return ok({ data: [5, 6, 7].map((d) => ({ asset: "eth", time: `2026-12-0${d}T00:00:00.000000000Z`, CapMVRVCur: "0.8", FlowInExNtv: "100000", FlowOutExNtv: "130000", PriceUSD: "1600" })) });
    if (url.startsWith("https://community-api.coinmetrics.io/")) {
      // The live answer for Dec 5, 6 and 7.
      return ok({
        data: [
          { asset: "btc", time: "2026-12-05T00:00:00.000000000Z", CapMVRVCur: "0.826955170907094325", FlowInExNtv: "80005.68299547", FlowOutExNtv: "81688.29065017", PriceUSD: "42835.4427263764" },
          { asset: "btc", time: "2026-12-06T00:00:00.000000000Z", CapMVRVCur: "0.895177306015332612", FlowInExNtv: "24172.96988439", FlowOutExNtv: "28850.39830163", PriceUSD: "46334.5799772297" },
          { asset: "btc", time: "2026-12-07T00:00:00.000000000Z", CapMVRVCur: "0.923135326722314214", FlowInExNtv: "41441.23737282", FlowOutExNtv: "51796.6616371", PriceUSD: "47682.1211546406" },
        ],
      });
    }
    if (url === "https://bitcoin-data.com/v1/lth-realized-price/last") return ok({ d: "2026-12-01", unixTs: "1796083200", lthRealizedPrice: "48031.82", delayed: true, message: "Real-time data (last 7 days) requires an active subscription." });
    if (url === "https://bitcoin-data.com/v1/sth-realized-price/last") return ok({ d: "2026-12-01", unixTs: "1796083200", sthRealizedPrice: "66000", delayed: true });
    return new Response("no", { status: 404 });
  }) as unknown as typeof fetch;
}

/** The CEX feed's hourly BTC OI: 9% more coins now than 96 hours ago. */
async function withFeed(kv = new MemoryKv()) {
  const end = Date.UTC(2026, 11, 8, 22);
  const points = Array.from({ length: 168 }, (_, i) => ({ t: end - (167 - i) * 3_600_000, oi: i >= 167 - 96 ? 109_000 : 100_000 }));
  points[167 - 96]!.oi = 100_000;
  await kv.set(CEX_FEED_1H_KEY, { at: new Date(end).toISOString(), coins: { BTC: { venue: "binance", points, at: new Date(end).toISOString() } } });
  return kv;
}

describe("sources", () => {
  test("a Bitview answer maps each value to its bar: index counts from 2009-01-01 UTC, end is exclusive", () => {
    const h = parseBitview({ version: 3093641486, index: "hour4", type: "Dollars", start: 39303, end: 39306, data: [51630.74, 51615.92, 51530.78] }, "hour4");
    expect(new Date(h.at(-1)!.t).toISOString()).toBe("2026-12-08T20:00:00.000Z");
    const d = parseBitview({ version: 1, index: "day1", type: "Date", start: 6550, end: 6551, data: [47355.75] }, "day1");
    expect(new Date(d[0]!.t).toISOString()).toBe("2026-12-08T00:00:00.000Z");
    expect(() => parseBitview({ index: "day1", start: 1, data: [] }, "hour4")).toThrow(/unexpected/);
  });
  test("CoinMetrics rows and bitcoin-data's delayed row", () => {
    expect(parseCoinMetrics({ data: [{ time: "2026-12-07T00:00:00Z", PriceUSD: "47682.12", CapMVRVCur: "0.9231" }] })[0]).toMatchObject({ price: 47682.12, mvrv: 0.9231, flowIn: null });
    expect(parseBgLast({ d: "2026-12-01", unixTs: "1796083200", lthRealizedPrice: "48031.82", delayed: true, message: "x" })).toEqual({ t: Date.UTC(2026, 11, 1), v: 48031.82 });
  });
});

describe("collect", () => {
  test("levels carry a second source at its own date, flows carry where they came from", async () => {
    const doc = await collectChain({ now: NOW, by: "test", kv: await withFeed(), f: fakeFetch() });
    expect(doc.errors).toEqual([]);
    expect(doc.price).toMatchObject({ value: 47355.75, asOf: "2026-12-08T20:00:00.000Z", src: { venue: "bitview" } });
    const lv = Object.fromEntries(doc.levels.map((l) => [l.id, l]));
    expect(lv.realized!.primary!.value).toBe(51530.78);
    // CoinMetrics' Dec 7 realized price (price / MVRV) beside Bitview's Dec 7 value.
    expect(lv.realized!.second).toMatchObject({ asOf: "2026-12-07T00:00:00.000Z", src: { venue: "coinmetrics" } });
    expect(Math.round(lv.realized!.second!.value)).toBe(51652);
    expect(lv.realized!.diffPct).toBeCloseTo(0.12, 1);
    expect(lv.lth!.second).toMatchObject({ value: 48031.82, asOf: "2026-12-01T00:00:00.000Z", src: { venue: "bitcoin-data" } });
    expect(lv.lth!.diffPct).toBeCloseTo(-0.27, 1);
    expect(lv.balanced!.second).toBeNull();
    expect(doc.flows.exIn3d!.value).toBeCloseTo(145619.9, 0);
    expect(doc.flows.exNet3d!.value).toBeCloseTo(-16715.5, 0);
    expect(doc.flows.oiBtc4dPct!.value).toBeCloseTo(9, 5);
    expect(doc.flows.small1w!.value).toBe(960);
    expect(doc.flows.old5y1w!.value).toBe(420_000);
    expect(doc.flows.old5yMedian4w!.value).toBe(140_000);
    for (const r of Object.values(doc.flows)) expect(r!.src.raw).toBe(r!.value);
    // What a conjecture can cite beyond the signals: more cost-basis levels, ETH, and the week's ETF flow.
    expect(doc.more).toMatchObject({ true_mean: { value: 68_000 }, active: { value: 75_000 }, median: { value: 58_000 }, sth_p25: { value: 49_000 } });
    expect(doc.eth).toMatchObject({ realized: { value: 2_000, src: { venue: "coinmetrics" } }, exNet3d: { value: -90_000 } });
    expect(doc.etf).toMatchObject({ BTC: { value: 500, asOf: "2026-12-07T00:00:00.000Z" }, ETH: { value: -50 } });
    const st = Object.fromEntries(doc.signals.map((s) => [s.id, s.state]));
    expect(st).toMatchObject({
      price_vs_realized: "below",
      price_vs_lth: "at",
      price_vs_balanced: "above",
      zone: "between balanced and lth",
      realized_loss: "capitulation",
      lth_supply: "falling",
      exchange_netflow: "net outflow",
      leverage: "rebuilt into the drop",
      exposed_supply: "falling",
      small_wallets: "accumulating",
      old_coins: "spike",
    });
  });

  test("a source that fails leaves its values out and says so", async () => {
    const f = fakeFetch();
    const noCm = (async (u: string | URL | Request) => (String(u).includes("coinmetrics") ? new Response("down", { status: 503 }) : f(u))) as unknown as typeof fetch;
    const doc = await collectChain({ now: NOW, by: "test", kv: null, f: noCm });
    expect(doc.levels.find((l) => l.id === "realized")!.second).toBeNull();
    expect(doc.flows.exNet3d).toBeUndefined();
    expect(doc.errors.some((e) => e.startsWith("coinmetrics:"))).toBe(true);
    expect(doc.signals.find((s) => s.id === "exchange_netflow")).toBeUndefined();
  });
});

describe("store and cadence", () => {
  test("a fresh document is left alone; a stale one is collected again; bitcoin-data once a UTC day", async () => {
    const kv = await withFeed();
    const calls: string[] = [];
    const f = fakeFetch(calls);
    const a = await chainTick(kv, { now: NOW, by: "server:ample", afterMin: 235, f });
    expect(a.wrote).toBe(true);
    const b = await chainTick(kv, { now: NOW + 60 * 60_000, by: "action", afterMin: 300, f });
    expect(b).toMatchObject({ wrote: false, note: "fresh: 60m old, by server:ample" });
    const bg = () => calls.filter((u) => u.includes("bitcoin-data")).length;
    expect(bg()).toBe(2);
    // Same UTC day, stale: collected again without asking bitcoin-data.
    const c = await chainTick(kv, { now: NOW + 59 * 60_000, by: "action", afterMin: 30, f });
    expect(c.wrote).toBe(true);
    expect(bg()).toBe(2);
    expect((await readChain(kv))!.by).toBe("action");
  });

  test("a pass where every source failed throws and keeps the good document", async () => {
    const kv = await withFeed();
    await chainTick(kv, { now: NOW, by: "server:ample", afterMin: 235, f: fakeFetch() });
    const down = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
    await expect(chainTick(kv, { now: NOW + 6 * 3_600_000, by: "action", afterMin: 300, f: down })).rejects.toThrow(/every source failed/);
    expect(((await kv.get(CHAIN_KEY)) as ChainDoc).by).toBe("server:ample");
  });

  test("the chain loop rides with the desk loop unless CHAIN=off", () => {
    const loops = (...x: string[]) => new Set(x);
    expect(chainOn({}, loops("desk", "watch"))).toBe(true);
    expect(chainOn({ CHAIN: "off" }, loops("desk", "watch"))).toBe(false);
    expect(chainOn({}, loops("watch"))).toBe(false);
    expect(chainOn({}, loops("chain"))).toBe(true);
  });
});

describe("signals and the snapshot", () => {
  test("the rules: OI rebuilt only when price fell, flushed below the band", () => {
    const r = (value: number) => ({ value, asOf: "2026-12-08T00:00:00Z", src: { source: "t", venue: "t", at: "2026-12-08T00:00:00Z", raw: value } });
    const lev = (oi: number, px: number) => chainSignals(null, [], { oiBtc4dPct: r(oi), price4dPct: r(px) })[0]!.state;
    expect(lev(9, -12)).toBe("rebuilt into the drop");
    expect(lev(9, 4)).toBe("building with price");
    expect(lev(-RULES.leveragePct - 1, -5)).toBe("flushed");
    expect(lev(2, -5)).toBe("steady");
    expect(realizedVol([100, 110, 100, 110, 100], 4)).toBeGreaterThan(RULES.volExtremePct);
  });

  test("Glassnode's Week 49 levels beside ours, and a stale or disagreeing reading is called out", async () => {
    const report = parseReport(await readFile(join(REPORTS_DIR, "2026-w49.md"), "utf8"), NOW);
    const doc = await collectChain({ now: NOW, by: "server:ample", kv: await withFeed(), f: fakeFetch() });
    const g = Object.fromEntries(glassnodeCheck(doc.levels, report).map((x) => [x.id, x]));
    expect(Object.keys(g).sort()).toEqual(["balanced", "lth", "realized"]);
    expect(g.realized).toMatchObject({ theirs: 51700, agree: true });
    expect(g.lth).toMatchObject({ theirs: 47700, agree: true });
    const t = chainText(doc, NOW, 240, report);
    expect(t).toContain("glassnode Week 49, 2026 beside ours: realized price 51,700 vs 51,531 agrees (-0.3%)");
    expect(t).toContain("realized price 51,531, coinmetrics 51,652 on 12-07 agrees");
    expect(t).toContain("futures OI in BTC, 4 days: rebuilt into the drop (+9.0%)");
    expect(t).not.toContain("STALE");
    expect(chainText(doc, NOW + 9 * 3_600_000, 240, report)).toContain("STALE");
    const off = { ...doc, levels: doc.levels.map((l) => (l.id === "lth" ? { ...l, diffPct: 3.1 } : l)) };
    expect(chainText(off, NOW, 240)).toContain("DISAGREES (+3.1%)");
    expect(chainText(null, NOW, 240)).toBe("on-chain (desk:chain): not collected yet");
  });
});
