import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryKv } from "../src/journal/store.ts";
import { buildServer } from "../src/server/main.ts";
import { bucketStops, coverage, parseClearinghouse, parseStopOrders, rankCandidates, walletsToPoll, type Candidate } from "../src/stops/crawl.ts";
import { createStops, STOPS_KV_KEY, stopsConfig, type StopsLatest } from "../src/stops/loop.ts";
import { StopStore } from "../src/stops/store.ts";
import type { HlCtx } from "../src/types.ts";

const A = "0x" + "a".repeat(40);
const B = "0x" + "b".repeat(40);
const C = "0x" + "c".repeat(40);
const T0 = Date.parse("2026-12-13T12:00:00Z");

const ctx = (coin: string, mark: number, oi: number): HlCtx => ({ coin, mark, oi, oracle: mark, funding: 0, dayNtlVlm: 0, prevDayPx: mark, maxLeverage: 40 });
const pos = (coin: string, szi: number, px: number, liq: number | null = null) => ({
  position: { coin, szi: String(szi), entryPx: String(px), positionValue: String(Math.abs(szi) * px), liquidationPx: liq == null ? null : String(liq), leverage: { value: 10 } },
});
const order = (o: Partial<{ coin: string; side: "A" | "B"; sz: string; triggerPx: string; isTrigger: boolean; orderType: string; reduceOnly: boolean; isPositionTpsl: boolean }>) => ({
  coin: "BTC",
  side: "A",
  sz: "1",
  triggerPx: "95000",
  isTrigger: true,
  orderType: "Stop Market",
  reduceOnly: true,
  ...o,
});

describe("parsing (ported from hypertrade)", () => {
  test("clearinghouseState: good rows kept, flat and duplicate rows counted bad", () => {
    const r = parseClearinghouse({ assetPositions: [pos("BTC", 2, 100_000, 90_000), pos("ETH", 0, 3000), pos("BTC", 1, 1), { junk: true }] });
    expect(r?.positions).toEqual([{ coin: "BTC", szi: 2, entryPx: 100_000, positionValue: 200_000, liquidationPx: 90_000, leverage: 10 }]);
    expect(r?.bad).toBe(3);
    expect(parseClearinghouse({ nope: 1 })).toBeNull();
  });

  test("frontendOpenOrders: only reduce-only stops; side says which position it closes", () => {
    const r = parseStopOrders([
      order({}),
      order({ side: "B", triggerPx: "105000" }),
      order({ orderType: "Take Profit Market" }),
      order({ reduceOnly: false }),
      order({ reduceOnly: false, isPositionTpsl: true, sz: "0" }),
      order({ isTrigger: false }),
      { bad: 1 },
    ]);
    expect(r?.stops.map((s) => [s.closes, s.triggerPx, s.sz])).toEqual([
      ["long", 95000, 1],
      ["short", 105000, 1],
      ["long", 95000, 0],
    ]);
    expect(r?.bad).toBe(1);
    expect(parseStopOrders({})).toBeNull();
  });
});

describe("ranking, bucketing, coverage", () => {
  test("never polled first, then overdue holders, idle wallets only when due", () => {
    const now = T0;
    const c = (address: string, o: Partial<Candidate>): Candidate => ({ address, lastSeen: now - 60_000, polledAt: null, notionalUsd: 0, positionCount: 0, minLiqDist: null, ...o });
    const out = rankCandidates(
      [
        c("fresh-holder", { polledAt: now - 5 * 60_000, positionCount: 1, notionalUsd: 1e9, lastSeen: now - 10 * 60_000 }),
        c("overdue", { polledAt: now - 40 * 60_000, positionCount: 1, notionalUsd: 1, lastSeen: now - 50 * 60_000 }),
        c("new-small", { notionalUsd: 0 }),
        c("idle-not-due", { polledAt: now - 10 * 60_000, lastSeen: now - 20 * 60_000 }),
        c("idle-due", { polledAt: now - 2 * 3_600_000, lastSeen: now - 3 * 3_600_000 }),
      ],
      now,
      { maxAgeMin: 30 },
    );
    expect(out.map((x) => x.address)).toEqual(["new-small", "overdue", "fresh-holder", "idle-due"]);
  });

  test("stops on the 25 bp grid: wrong side and out of range dropped, whole-position stops use the position size", () => {
    const cells = bucketStops(
      [
        { coin: "BTC", closes: "long", triggerPx: 95_000, sz: 1 },
        { coin: "BTC", closes: "long", triggerPx: 95_010, sz: 0, positionSz: -2 },
        { coin: "BTC", closes: "long", triggerPx: 101_000, sz: 1 }, // above mark: about to fire
        { coin: "BTC", closes: "short", triggerPx: 104_000, sz: 0.5 },
        { coin: "BTC", closes: "short", triggerPx: 200_000, sz: 9 }, // out of range
      ],
      { mark: 100_000, bucketBps: 25, rangePct: 0.15 },
    );
    expect(cells).toHaveLength(2);
    expect(Math.round(cells[0]!.longUsd)).toBe(95_000 + 2 * 95_010);
    expect(cells[0]!.priceLo).toBeLessThanOrEqual(95_000);
    expect(cells[1]!.shortUsd).toBe(52_000);
  });

  test("wallets by notional in the tracked coins; coverage over both sides of OI", () => {
    const w = walletsToPoll(
      [
        { address: A, coin: "BTC", positionValue: 10 },
        { address: B, coin: "ETH", positionValue: 30 },
        { address: C, coin: "SOL", positionValue: 99 },
        { address: A, coin: "ETH", positionValue: 25 },
      ],
      new Set(["BTC", "ETH"]),
      5,
    );
    expect(w).toEqual([A, B]);
    expect(coverage(1_000_000, 10, 100_000)).toBe(0.5);
    expect(coverage(1, 0, 100_000)).toBeNull();
  });
});

describe("the SQLite store", () => {
  test("snapshots are kept a year, under a cap a year fits in", () => {
    expect(stopsConfig({})).toMatchObject({ retentionDays: 365, maxBytes: 500 * 1024 * 1024 });
    expect(stopsConfig({ STOPS_RETENTION_DAYS: "90", STOPS_MAX_MB: "200" })).toMatchObject({ retentionDays: 90, maxBytes: 200 * 1024 * 1024 });
  });

  test("seen, polled, snapshot round trip, prune by age and by size", () => {
    const s = new StopStore(":memory:");
    s.seen([A, B, C], T0);
    expect(s.candidates(T0).length).toBe(3);
    s.savePoll(A, T0, parseClearinghouse({ assetPositions: [pos("BTC", 2, 100_000, 95_000), pos("SOL", 100, 200)] })!.positions, new Set(["BTC", "ETH"]), new Map([["BTC", 100_000]]));
    s.savePoll(B, T0, [], new Set(["BTC", "ETH"]), new Map());
    const a = s.candidates(T0 + 1000).find((x) => x.address === A)!;
    expect(a).toMatchObject({ positionCount: 1, notionalUsd: 200_000, minLiqDist: 0.05 });
    // B polled flat and not seen since: idle, not a candidate until its hour is up.
    expect(s.candidates(T0 + 1000).some((x) => x.address === B)).toBe(false);
    expect(s.positions(T0 - 1)).toEqual([{ address: A, coin: "BTC", szi: 2, positionValue: 200_000, liqPx: 95_000, polledAt: T0 }]);

    const cells = bucketStops([{ coin: "BTC", closes: "long", triggerPx: 95_000, sz: 1 }], { mark: 100_000, bucketBps: 25, rangePct: 0.15 });
    for (let i = 0; i < 50; i++) s.saveSnapshots([{ coin: "BTC", ts: T0 + i * 900_000, mark: 100_000, oi: 10, bucketBps: 25, cells, wallets: 1, stopWalletsUsd: 200_000, trackedUsd: 200_000 }]);
    const [last] = s.snapshots("BTC", 1);
    expect(last!.ts).toBe(T0 + 49 * 900_000);
    expect(last!.cells[0]!.longUsd).toBe(95_000);
    expect(last!.cells[0]!.priceLo).toBeCloseTo(cells[0]!.priceLo, 6);

    // Age: a day of retention at snapshot 39 + 1 day keeps 39..49 and drops the 39 before it.
    const p = s.prune(T0 + 39 * 900_000 + 86_400_000, { retentionDays: 1, maxBytes: 1e12 });
    expect(p.snapshots).toBe(39);
    expect(s.counts().snapshots).toBe(11);
    // Size: a cap below the file drops the oldest snapshots until it fits or none are left.
    s.prune(T0, { retentionDays: 365, maxBytes: 1 });
    expect(s.counts().snapshots).toBe(0);
    s.close();
  });

  test("snapshots over 30 days old keep the last of each hour per coin, both kinds; newer ones all stay", () => {
    const s = new StopStore(":memory:");
    const H = 3_600_000, Q = 900_000;
    const start = Math.floor(T0 / H) * H;
    for (let i = 0; i < 12; i++)
      for (const coin of ["BTC", "ETH"]) {
        s.saveSnapshots([{ coin, ts: start + i * Q + 1000, mark: 1, oi: 1, bucketBps: 25, cells: [], wallets: 1, stopWalletsUsd: 1, trackedUsd: 1 }]);
        s.saveLiqSnapshots([{ coin, ts: start + i * Q + 1000, mark: 1, oi: 1, bucketBps: 25, cells: [], positions: 1, wallets: 1, trackedUsd: 1, pollAgeP50Sec: null, pollAgeP90Sec: null }]);
      }
    // Two of the three hours are past 30 days; the third is only partly, so it waits whole.
    const now = start + 2 * H + 30 * 60_000 + 30 * 86_400_000;
    const keep = { retentionDays: 365, maxBytes: 1e12 };
    expect(s.prune(now, keep).snapshots).toBe(24);
    const left = [3, 7, 8, 9, 10, 11].map((i) => start + i * Q + 1000);
    for (const coin of ["BTC", "ETH"]) {
      expect(s.snapshots(coin, 50).map((x) => x.ts).reverse()).toEqual(left);
      expect(s.liqSnapshots(coin, 50).map((x) => x.ts).reverse()).toEqual(left);
    }
    expect(s.prune(now, keep).snapshots).toBe(0);
    s.close();
  });

  test("a file on disk is created with its folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "stops-"));
    const s = new StopStore(join(dir, "nested", "stops.db"));
    s.seen([A], T0);
    expect(s.sizeBytes()).toBeGreaterThan(0);
    s.close();
  });
});

describe("the loop", () => {
  const cfg = { ...stopsConfig({}), dbPath: ":memory:", crawlWeightPerMin: 600, ordersWeightPerMin: 600 };

  test("trades feed addresses; the crawler polls them; the order pass writes snapshots and stops:latest", async () => {
    const store = new StopStore(":memory:");
    const kv = new MemoryKv();
    let t = T0;
    const calls: string[] = [];
    const info = async (body: Record<string, unknown>) => {
      calls.push(`${body.type}:${String(body.user ?? "").slice(0, 3)}`);
      if (body.type === "clearinghouseState") {
        if (body.user === A) return { assetPositions: [pos("BTC", 5, 100_000, 80_000)] };
        if (body.user === B) return { assetPositions: [pos("BTC", -3, 100_000, 120_000), pos("ETH", 10, 3000)] };
        return { assetPositions: [] };
      }
      if (body.type === "frontendOpenOrders") {
        if (body.user === A) return [order({ triggerPx: "97000", sz: "5" })];
        if (body.user === B) return [order({ side: "B", triggerPx: "103000", sz: "3" }), order({ coin: "ETH", sz: "10", triggerPx: "2900" })];
      }
      return [];
    };
    const s = createStops({ store, cfg, kv, info, contexts: async () => [ctx("BTC", 100_000, 100), ctx("ETH", 3000, 1000), ctx("SOL", 200, 1)], now: () => t });

    s.ingest([
      { coin: "BTC", users: [A, B] },
      { coin: "SOL", users: [C, C] }, // untracked coin
      { coin: "ETH", users: ["not-an-address", B.toUpperCase().replace("0X", "0x")] },
    ]);
    expect(s.flushSeen(t)).toBe(2);
    t += 10_000;
    expect(await s.crawlTick()).toBe(2);

    const snaps = await s.cycle(async () => true);
    expect(snaps.map((x) => [x.coin, x.wallets, x.cells.length])).toEqual([
      ["BTC", 2, 2],
      ["ETH", 1, 1],
    ]);
    expect(calls.filter((c) => c.startsWith("frontendOpenOrders"))).toHaveLength(2);
    expect(store.snapshots("BTC", 5)).toHaveLength(1);

    const latest = (await kv.get(STOPS_KV_KEY)) as StopsLatest;
    const btc = latest.coins.find((c) => c.coin === "BTC")!;
    expect(btc.longStopsUsd).toBe(485_000);
    expect(btc.shortStopsUsd).toBe(309_000);
    // 800k of positions over 2 × 100 BTC × 100k.
    expect(btc.coverage).toBe(0.04);
    expect(btc.long?.distancePct).toBeGreaterThan(2.5);
    store.close();
  });

  test("a 429 pauses the crawler for a minute", async () => {
    const store = new StopStore(":memory:");
    let t = T0;
    let n = 0;
    const s = createStops({ store, cfg, info: async () => (n++, Promise.reject(new Error("api.hyperliquid.xyz 429"))), contexts: async () => [], now: () => t });
    s.ingest([{ coin: "BTC", users: [A, B] }]);
    s.flushSeen(t);
    t += 10_000;
    await s.crawlTick();
    const first = n;
    expect(first).toBeGreaterThan(0);
    t += 10_000;
    await s.crawlTick();
    expect(n).toBe(first);
    t += 61_000;
    await s.crawlTick();
    expect(n).toBeGreaterThan(first);
    store.close();
  });
});

describe("in the server", () => {
  test("SERVER_LOOPS=stops adds the loop; /api/stops reads the store and the SQLite history", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stops-srv-"));
    const s = buildServer({ SERVER_LOOPS: "stops", STOPS_DB: join(dir, "stops.db"), SERVER_LEASES: "off", JOURNAL_DATA: join(dir, "journal.json") }, { log: () => {}, mirror: false });
    expect(s.loops.has("stops")).toBe(true);
    expect(s.supervisor.health().loops).toHaveProperty("stops");

    const empty = await (await s.fetch(new Request("http://x/api/stops"))).json();
    expect(empty.latest).toBeNull();
    await s.kv.set(STOPS_KV_KEY, { v: 1, at: "x", coins: [{ coin: "BTC" }, { coin: "ETH" }], note: "" });
    const eth = await (await s.fetch(new Request("http://x/api/stops?coin=eth"))).json();
    expect(eth.latest.coins).toEqual([{ coin: "ETH" }]);
    const hist = await (await s.fetch(new Request("http://x/api/stops?coin=BTC&history=10"))).json();
    expect(hist).toEqual({ coin: "BTC", map: "stops", snapshots: [] });
    await s.stop();

    const off = buildServer({ SERVER_LOOPS: "none", SERVER_LEASES: "off", JOURNAL_DATA: join(dir, "journal.json") }, { log: () => {}, mirror: false });
    expect((await off.fetch(new Request("http://x/api/stops?coin=BTC&history=10"))).status).toBe(404);
  });
});
