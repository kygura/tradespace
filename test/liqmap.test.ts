// The measured liquidation map (src/stops/liqmap.ts), ported from hypertrade's platform/liqmap.ts and liqmapLoop.ts:
// aggregation, coverage, the store's new table on an old file, the loop's pass, the watch's preference rule.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryKv } from "../src/journal/store.ts";
import { buildServer } from "../src/server/main.ts";
import { aggregateLiq, liqCoverage } from "../src/stops/liqmap.ts";
import { createStops, liqLatestOf, STOPS_KV_KEY, stopsConfig, type LiqLatestCoin, type StopsLatest } from "../src/stops/loop.ts";
import { StopStore } from "../src/stops/store.ts";
import type { Bar, HlCtx } from "../src/types.ts";
import { bucketIndex } from "../src/watch/clusters.ts";
import { parseConfig } from "../src/watch/config.ts";
import { DEFAULT_FORCED, forcedOf, pickClusters } from "../src/watch/forced.ts";
import { tick } from "../src/watch/run.ts";
import { emptyWatchState, type CoinRaw, type Cluster, type MeasuredLiq } from "../src/watch/types.ts";
import { NOW, dailyWave, snap } from "./fixtures/forced-tick.ts";

const A = "0x" + "a".repeat(40);
const B = "0x" + "b".repeat(40);
const C = "0x" + "c".repeat(40);
const T0 = Date.parse("2026-12-13T12:00:00Z");
const MARK = 100_000;
const opts = { mark: MARK, bucketBps: 25, rangePct: 0.15 };
const ctx = (coin: string, mark: number, oi: number): HlCtx => ({ coin, mark, oi, oracle: mark, funding: 0, dayNtlVlm: 0, prevDayPx: mark, maxLeverage: 40 });

describe("aggregation (hypertrade's aggregate)", () => {
  test("longs below mark, shorts above, summed per 25 bp cell; stale, missing and far liquidation prices dropped", () => {
    const cells = aggregateLiq(
      [
        { szi: 2, positionValue: 200_000, liqPx: 95_000 },
        { szi: 1, positionValue: 100_000, liqPx: 95_010 }, // same cell
        { szi: -3, positionValue: 300_000, liqPx: 104_000 },
        { szi: 5, positionValue: 500_000, liqPx: 101_000 }, // a long liquidating above mark: stale, dropped
        { szi: -1, positionValue: 100_000, liqPx: 99_000 }, // a short below mark: stale, dropped
        { szi: 4, positionValue: 400_000, liqPx: null }, // cross margin with room: no liquidation price
        { szi: 1, positionValue: 100_000, liqPx: 80_000 }, // outside ±15%
        { szi: -1, positionValue: 100_000, liqPx: 120_000 }, // outside ±15%
        { szi: 1, positionValue: Number.NaN, liqPx: 96_000 },
      ],
      opts,
    );
    expect(cells.map((c) => [c.idx, c.longUsd, c.shortUsd])).toEqual([
      [bucketIndex(95_000), 300_000, 0],
      [bucketIndex(104_000), 0, 300_000],
    ]);
    expect(cells[0]!.priceLo).toBeLessThanOrEqual(95_000);
    expect(cells[0]!.priceHi).toBeGreaterThan(95_010);
    expect(aggregateLiq([{ szi: 1, positionValue: 1, liqPx: 90_000 }], { ...opts, mark: 0 })).toEqual([]);
  });

  test("coverage: tracked notional over both sides of OI, poll ages as percentiles, null without OI", () => {
    const ps = [
      { address: A, positionValue: 600_000, polledAt: T0 - 60_000 },
      { address: A, positionValue: 200_000, polledAt: T0 - 120_000 },
      { address: B, positionValue: 200_000, polledAt: T0 - 600_000 },
    ];
    const c = liqCoverage(ps, 10, MARK, T0);
    // 1M over 2 × 10 BTC × 100k.
    expect(c).toEqual({ trackedUsd: 1_000_000, ratio: 0.5, positions: 3, wallets: 2, pollAgeP50Sec: 120, pollAgeP90Sec: 600 });
    expect(liqCoverage(ps, 0, MARK, T0).ratio).toBeNull();
    expect(liqCoverage([], 10, MARK, T0)).toMatchObject({ trackedUsd: 0, ratio: 0, pollAgeP50Sec: null });
  });

  test("the nearest material cluster each side, on the clusters.ts rule", () => {
    const [l] = liqLatestOf([
      {
        coin: "BTC",
        ts: T0,
        mark: MARK,
        oi: 100,
        bucketBps: 25,
        cells: aggregateLiq(
          [
            { szi: 1, positionValue: 100_000, liqPx: 99_000 }, // under $250k: not material
            { szi: 5, positionValue: 3_000_000, liqPx: 97_000 },
            { szi: 9, positionValue: 9_000_000, liqPx: 90_000 },
            { szi: -2, positionValue: 2_000_000, liqPx: 106_000 },
          ],
          opts,
        ),
        positions: 4,
        wallets: 4,
        trackedUsd: 14_100_000,
        pollAgeP50Sec: 30,
        pollAgeP90Sec: 90,
      },
    ]);
    expect(l!.source).toBe("measured");
    expect(l!.long!.notionalUsd).toBe(3_000_000);
    expect(l!.biggestLong!.notionalUsd).toBe(9_000_000);
    expect(l!.short!.notionalUsd).toBe(2_000_000);
    expect(l!.coverage).toBe(0.705);
    expect(l!.longLiqUsd).toBe(12_100_000);
  });
});

describe("the store", () => {
  test("a file from before the liquidation table gains it on open, old rows kept; prune covers both tables", () => {
    const dir = mkdtempSync(join(tmpdir(), "liqmap-"));
    const path = join(dir, "stops.db");
    // The schema as PR 104 shipped it: three tables, no liq_snapshots.
    const old = new Database(path, { create: true });
    old.exec(`
      CREATE TABLE addresses (address TEXT PRIMARY KEY, last_seen INTEGER NOT NULL, polled_at INTEGER, notional_usd REAL NOT NULL DEFAULT 0, position_count INTEGER NOT NULL DEFAULT 0, min_liq_dist REAL);
      CREATE TABLE positions (address TEXT NOT NULL, coin TEXT NOT NULL, szi REAL NOT NULL, entry_px REAL NOT NULL, position_value REAL NOT NULL, liq_px REAL, polled_at INTEGER NOT NULL, PRIMARY KEY (address, coin));
      CREATE TABLE snapshots (coin TEXT NOT NULL, ts INTEGER NOT NULL, mark REAL NOT NULL, oi REAL NOT NULL, bucket_bps REAL NOT NULL, cells TEXT NOT NULL, wallets INTEGER NOT NULL, stop_wallets_usd REAL NOT NULL, tracked_usd REAL NOT NULL, PRIMARY KEY (coin, ts));
    `);
    old.prepare("INSERT INTO positions VALUES (?, 'BTC', 2, 100000, 200000, 95000, ?)").run(A, T0);
    old.prepare("INSERT INTO snapshots VALUES ('BTC', ?, 100000, 10, 25, '[[4600,1000,0]]', 1, 200000, 200000)").run(T0 - 86_400_000 * 3);
    old.close();

    const s = new StopStore(path);
    expect(s.snapshots("BTC", 5)).toHaveLength(1);
    expect(s.positions(0)).toEqual([{ address: A, coin: "BTC", szi: 2, positionValue: 200_000, liqPx: 95_000, polledAt: T0 }]);
    const cells = aggregateLiq([{ szi: 2, positionValue: 200_000, liqPx: 95_000 }], opts);
    s.saveLiqSnapshots([{ coin: "BTC", ts: T0, mark: MARK, oi: 10, bucketBps: 25, cells, positions: 1, wallets: 1, trackedUsd: 200_000, pollAgeP50Sec: 10, pollAgeP90Sec: null }]);
    const [got] = s.liqSnapshots("BTC");
    expect(got).toMatchObject({ ts: T0, positions: 1, pollAgeP50Sec: 10, pollAgeP90Sec: null });
    expect(got!.cells[0]!.longUsd).toBe(200_000);
    expect(got!.cells[0]!.priceLo).toBeCloseTo(cells[0]!.priceLo, 6);
    expect(s.counts()).toMatchObject({ snapshots: 1, liqSnapshots: 1 });
    s.close();

    // Reopening is a no-op on the schema; retention drops old rows of both kinds.
    const again = new StopStore(path);
    expect(again.counts().liqSnapshots).toBe(1);
    const p = again.prune(T0 + 86_400_000 * 2, { retentionDays: 1, maxBytes: 1e12 });
    expect(p.snapshots).toBe(2);
    expect(again.counts()).toMatchObject({ snapshots: 0, liqSnapshots: 0 });
    for (let i = 0; i < 20; i++) again.saveLiqSnapshots([{ coin: "BTC", ts: T0 + i, mark: MARK, oi: 10, bucketBps: 25, cells, positions: 1, wallets: 1, trackedUsd: 1, pollAgeP50Sec: null, pollAgeP90Sec: null }]);
    again.prune(T0, { retentionDays: 365, maxBytes: 1 });
    expect(again.counts().liqSnapshots).toBeLessThan(20);
    again.close();
  });
});

describe("the loop's pass", () => {
  const cfg = { ...stopsConfig({}), dbPath: ":memory:", crawlWeightPerMin: 600, ordersWeightPerMin: 600 };
  const pos = (coin: string, szi: number, px: number, liq: number | null) => ({
    position: { coin, szi: String(szi), entryPx: String(px), positionValue: String(Math.abs(szi) * px), liquidationPx: liq == null ? null : String(liq), leverage: { value: 10 } },
  });

  async function run(orders: (user: string) => unknown, extra: string[] = []) {
    const store = new StopStore(":memory:");
    const kv = new MemoryKv();
    let t = T0;
    const handed: LiqLatestCoin[][] = [];
    let positionCalls = 0;
    const info = async (body: Record<string, unknown>) => {
      if (body.type === "clearinghouseState") {
        positionCalls++;
        if (body.user === A) return { assetPositions: [pos("BTC", 5, 100_000, 90_000)] };
        if (body.user === B) return { assetPositions: [pos("BTC", -3, 100_000, 110_000), pos("ETH", 10, 3000, null)] };
        if (extra.includes(String(body.user))) return { assetPositions: [pos("BTC", 1, 100_000, 92_000)] };
        return { assetPositions: [] };
      }
      return orders(String(body.user));
    };
    const s = createStops({ store, cfg, kv, info, contexts: async () => [ctx("BTC", 100_000, 100), ctx("ETH", 3000, 1000)], now: () => t, onLiq: (l) => handed.push(l) });
    s.ingest([{ coin: "BTC", users: [A, B] }, ...extra.map((u) => ({ coin: "BTC", users: [u, u] }))]);
    s.flushSeen(t);
    t += 10_000;
    await s.crawlTick();
    const calls = positionCalls;
    const err = await s.cycle(async () => true).then(() => null, (e: Error) => e.message);
    return { store, kv, handed, err, extraPositionCalls: positionCalls - calls };
  }

  test("each pass stores a measured map per coin, hands it to the watch and folds it into stops:latest, at no extra weight", async () => {
    const { store, kv, handed, err, extraPositionCalls } = await run(() => []);
    expect(err).toBeNull();
    expect(extraPositionCalls).toBe(0);
    const [btc] = store.liqSnapshots("BTC");
    expect(btc!.cells.map((c) => [c.longUsd, c.shortUsd])).toEqual([
      [500_000, 0],
      [0, 300_000],
    ]);
    expect(store.liqSnapshots("ETH")[0]!.cells).toEqual([]);
    expect(handed).toHaveLength(1);
    expect(handed[0]!.map((l) => l.coin)).toEqual(["BTC", "ETH"]);
    const latest = (await kv.get(STOPS_KV_KEY)) as StopsLatest;
    const l = latest.liq!.find((x) => x.coin === "BTC")!;
    // 800k of positions over 2 × 100 BTC × 100k.
    expect(l.coverage).toBe(0.04);
    expect(l.long!.notionalUsd).toBe(500_000);
    expect(l.short!.notionalUsd).toBe(300_000);
    expect(l.positions).toBe(2);
    store.close();
  });

  test("an order pass that fails still leaves the measured map in SQLite and with the watch", async () => {
    const more = ["d", "e", "f"].map((x) => "0x" + x.repeat(40));
    const { store, kv, handed, err } = await run(() => Promise.reject(new Error("boom")), more);
    expect(err).toMatch(/order polls failed/);
    expect(store.liqSnapshots("BTC")[0]!.positions).toBe(5);
    expect(await kv.get(STOPS_KV_KEY)).toBeNull();
    expect(handed).toHaveLength(1);
    store.close();
  });
});

const cl = (lo: number, hi: number, usd: number): Cluster => ({ priceLo: lo, priceHi: hi, distancePct: 0, notionalUsd: usd });
const measured = (over: Partial<MeasuredLiq> = {}): MeasuredLiq => ({
  coin: "BTC",
  at: new Date(NOW - 20 * 60_000).toISOString(),
  coverage: 0.3,
  positions: 400,
  trackedUsd: 1e9,
  long: cl(97_000, 97_242, 3e6),
  biggestLong: cl(95_000, 95_237, 8e6),
  short: cl(103_000, 103_257, 2e6),
  biggestShort: null,
  ...over,
});
const estimated = { long: cl(98_000, 98_245, 1e7), short: cl(101_000, 101_252, 1e7), biggestLong: null, biggestShort: null };

describe("the preference rule (forced.ts pickClusters)", () => {
  test("fresh and covered: the measured clusters, labelled with their coverage, distances re-read at this mark", () => {
    const c = pickClusters(estimated, measured(), 100_000, NOW);
    expect(c.use).toBe("measured");
    expect(c.source).toBe("measured: crawled positions, coverage 30%");
    expect(c.measured!.long!.distancePct).toBe(2.76);
    expect(c.estimated).toBe(estimated);
  });

  test("coverage under the floor, unknown coverage or a stale map: the estimate, with the reason", () => {
    const low = pickClusters(estimated, measured({ coverage: 0.08 }), 100_000, NOW);
    expect([low.use, low.source, low.note]).toEqual(["estimated", "estimated", "measured coverage 8%, under 25%"]);
    expect(low.measured?.coverage).toBe(0.08);
    expect(pickClusters(estimated, measured({ coverage: null }), 100_000, NOW).use).toBe("estimated");
    const stale = pickClusters(estimated, measured({ at: new Date(NOW - 90 * 60_000).toISOString() }), 100_000, NOW);
    expect([stale.use, stale.note]).toEqual(["estimated", "measured map 90m old, over 1h"]);
    // The floor and the age are settings.
    expect(pickClusters(estimated, measured({ coverage: 0.08 }), 100_000, NOW, { ...DEFAULT_FORCED, liqMeasuredMinCoverage: 0.05 }).use).toBe("measured");
    expect(pickClusters(estimated, measured({ at: new Date(NOW - 90 * 60_000).toISOString() }), 100_000, NOW, { ...DEFAULT_FORCED, liqMeasuredMaxAge: "4h" }).use).toBe("measured");
    // Neither: nothing to read.
    expect(pickClusters(null, null, 100_000, NOW)).toEqual({ estimated: null, measured: null, use: null, source: null, note: null });
  });

  test("a measured cluster price has traded through since is dropped", () => {
    const c = pickClusters(estimated, measured(), 96_000, NOW);
    expect(c.measured!.long).toBeNull();
    expect(c.measured!.biggestLong!.distancePct).toBeCloseTo(0.8, 1);
  });

  test("the trapped-side map reads the chosen set and says which, with the measured map's own time", () => {
    const base = { bars1h: dailyWave(), ring: [], liq: null, now: NOW };
    const meas = forcedOf({ ...base, snap: snap({ mark: 100_000, clusters: pickClusters(estimated, measured(), 100_000, NOW) }) });
    const liq = meas.pressure.filter((p) => p.kind === "liq_cluster");
    expect(liq.map((p) => p.sizeUsd).sort()).toEqual([2e6, 3e6, 8e6]);
    expect(liq[0]!.note).toContain("measured");
    expect(liq[0]!.note).toContain("coverage 30%");
    expect(liq[0]!.src[0]!.at).toBe(measured().at);
    expect(liq[0]!.src[0]!.source).toContain("400 crawled positions");

    const est = forcedOf({ ...base, snap: snap({ mark: 100_000, clusters: pickClusters(estimated, measured({ coverage: 0.01 }), 100_000, NOW) }) });
    const eliq = est.pressure.filter((p) => p.kind === "liq_cluster");
    expect(eliq.map((p) => p.sizeUsd)).toEqual([1e7, 1e7]);
    expect(eliq.every((p) => p.note.includes("estimated"))).toBe(true);
  });

  test("radar/config.json sets the floor and the age, in bounds", () => {
    const { config, dropped } = parseConfig(JSON.stringify({ forced: { liqMeasuredMinCoverage: 0.1, liqMeasuredMaxAge: "30m" } }));
    expect(config.forced).toMatchObject({ liqMeasuredMinCoverage: 0.1, liqMeasuredMaxAge: "30m" });
    expect(dropped).toEqual([]);
    const bad = parseConfig(JSON.stringify({ forced: { liqMeasuredMinCoverage: 2, liqMeasuredMaxAge: "5m" } }));
    expect(bad.config.forced).toMatchObject({ liqMeasuredMinCoverage: 0.25, liqMeasuredMaxAge: "1h" });
    expect(bad.dropped.sort()).toEqual(["forced.liqMeasuredMaxAge", "forced.liqMeasuredMinCoverage"]);
  });

  test("the watch tick puts the choice in the snapshot", () => {
    const H = 3_600_000;
    const bars1h: Bar[] = Array.from({ length: 48 }, (_, i) => ({ t: Math.floor(NOW / H) * H - (48 - i) * H, o: 100_000, h: 100_200, l: 99_800, c: 100_000, v: 10 }));
    const raw: CoinRaw = {
      coin: "BTC", mark: 100_000, hlOi: 1_000, hlFundingHourly: 0.0000125, bars15m: [], bars1h,
      funding: { binance: null, bybit: null, okx: null }, cexOi: null, cexOi1h: null,
      longShort: { binanceAccounts: null, binanceTop: null, bybitAccounts: null }, taker: null, liq: null,
    };
    const t = tick([raw], { zones: [], lines: [] }, emptyWatchState(), NOW, { measuredLiq: [measured(), measured({ coin: "ETH" })] });
    expect(t.coins.BTC!.clusters).toMatchObject({ use: "measured", source: "measured: crawled positions, coverage 30%" });
    expect(t.coins.BTC!.forced!.pressure.some((p) => p.kind === "liq_cluster" && p.note.includes("measured"))).toBe(true);
    const none = tick([raw], { zones: [], lines: [] }, emptyWatchState(), NOW);
    expect(none.coins.BTC!.clusters).toMatchObject({ measured: null, use: null });
  });
});

describe("GET /api/stops", () => {
  test("returns the liquidation clusters with the stop map, filtered by coin, and their SQLite history", async () => {
    const dir = mkdtempSync(join(tmpdir(), "liqmap-srv-"));
    const s = buildServer({ SERVER_LOOPS: "stops", STOPS_DB: join(dir, "stops.db"), SERVER_LEASES: "off", JOURNAL_DATA: join(dir, "journal.json") }, { log: () => {}, mirror: false });
    await s.kv.set(STOPS_KV_KEY, { v: 1, at: "x", coins: [{ coin: "BTC" }], liq: [{ coin: "BTC", source: "measured" }, { coin: "ETH", source: "measured" }], note: "" });
    const eth = await (await s.fetch(new Request("http://x/api/stops?coin=eth"))).json();
    expect(eth.latest.coins).toEqual([]);
    expect(eth.latest.liq).toEqual([{ coin: "ETH", source: "measured" }]);
    const all = await (await s.fetch(new Request("http://x/api/stops"))).json();
    expect(all.latest.liq).toHaveLength(2);
    const hist = await (await s.fetch(new Request("http://x/api/stops?coin=BTC&history=10&map=liq"))).json();
    expect(hist).toEqual({ coin: "BTC", map: "liq", snapshots: [] });
    expect((await s.fetch(new Request("http://x/api/stops?coin=BTC&history=10&map=nope"))).status).toBe(400);
    await s.stop();
  });
});
