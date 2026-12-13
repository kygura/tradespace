import { describe, expect, test } from "bun:test";
import type { SweepRead } from "../src/levels.ts";
import { StopStore, type LiqSnapshot, type Snapshot } from "../src/stops/store.ts";
import { bucketBounds, bucketIndex, type Cell } from "../src/watch/clusters.ts";
import { attachSweepFuel, bookFromL2, bookWalls, clearedLiquidity, oiChangeOverBar, sigFigsFor, snapBefore, zoneUsd } from "../src/watch/sweep-fuel.ts";
import type { RadarEvent } from "../src/watch/types.ts";

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 10, 8); // the sweep bar's open (a 4h boundary)

const cell = (px: number, longUsd: number, shortUsd: number): Cell => {
  const idx = bucketIndex(px, 25);
  return { idx, ...bucketBounds(idx, 25), longUsd, shortUsd };
};

/** A low sweep of 100 with a wick to 98, closed back over. */
const lowSweep: SweepRead = {
  level: { px: 100, side: "low", source: "pdl", touches: 1, key: "PDL" },
  tf: "4h",
  side: "low",
  depthAtr: 0.5,
  reclaimed: true,
  wickShare: 0.4,
  t: T0,
  spanMs: 4 * H,
  extreme: 98,
  atr: 4,
  liqUsd: null,
};

const liqSnap = (ts: number, cells: Cell[], o: Partial<LiqSnapshot> = {}): LiqSnapshot => ({
  coin: "BTC",
  ts,
  mark: 102,
  oi: 1000, // both sides: 2 × 1000 × 102 = 204,000
  bucketBps: 25,
  cells,
  positions: 10,
  wallets: 8,
  trackedUsd: 51_000, // coverage 0.25
  pollAgeP50Sec: 60,
  pollAgeP90Sec: 300,
  ...o,
});
const stopSnap = (ts: number, cells: Cell[], o: Partial<Snapshot> = {}): Snapshot => ({
  coin: "BTC",
  ts,
  mark: 102,
  oi: 1000,
  bucketBps: 25,
  cells,
  wallets: 5,
  stopWalletsUsd: 10_200, // coverage 0.05
  trackedUsd: 51_000,
  ...o,
});

// Longs at 99 (inside the 98-100 zone), 97 (below the wick) and 101 (above the level); shorts at 105.
const liqCells = [cell(97, 7_000, 0), cell(99, 3_000, 0), cell(101, 5_000, 0), cell(105, 0, 9_000)];
const stopCells = [cell(98.5, 2_000, 0), cell(103, 0, 4_000)];

describe("zoneUsd", () => {
  test("a cell partly inside the zone counts in proportion", () => {
    const c = cell(100, 1_000, 0);
    const mid = (c.priceLo + c.priceHi) / 2;
    expect(zoneUsd([c], "longUsd", c.priceLo, c.priceHi)).toBeCloseTo(1_000, 6);
    expect(zoneUsd([c], "longUsd", mid, c.priceHi + 10)).toBeCloseTo(500, 6);
    expect(zoneUsd([c], "shortUsd", 0, 1e9)).toBe(0);
  });
});

describe("snapBefore", () => {
  test("the newest snapshot at or before the bar's open, within 1h", () => {
    const snaps = [liqSnap(T0 - 2 * H, []), liqSnap(T0 - 30 * 60_000, []), liqSnap(T0 - 15 * 60_000, []), liqSnap(T0 + 60_000, [])];
    expect(snapBefore(snaps, T0)?.ts).toBe(T0 - 15 * 60_000);
    expect(snapBefore([liqSnap(T0 - 2 * H, [])], T0)).toBeNull();
    expect(snapBefore([liqSnap(T0 + 1, [])], T0)).toBeNull();
  });
});

describe("clearedLiquidity", () => {
  test("low sweep: longs and long stops between the wick and the level, with coverage and sources", () => {
    const c = clearedLiquidity({ sweep: lowSweep, liq: liqSnap(T0 - 600_000, liqCells), stops: stopSnap(T0 - 600_000, stopCells) });
    expect(c.zone).toEqual({ lo: 98, hi: 100 });
    expect(c.clearedLiqUsd).toBe(3_000);
    expect(c.shareOfSide).toBe(0.2); // 3,000 of 15,000 tracked longs
    expect(c.stopsUsd).toBe(2_000);
    expect(c.coverage).toEqual({ liq: 0.25, stops: 0.05 });
    expect(c.liqAt).toBe(new Date(T0 - 600_000).toISOString());
    expect(c.src).toHaveLength(2);
    expect(c.src.every((s) => s.venue === "hyperliquid")).toBe(true);
  });

  test("high sweep reads shorts between the level and the wick", () => {
    const high: SweepRead = { ...lowSweep, side: "high", level: { ...lowSweep.level, px: 104, side: "high" }, extreme: 106 };
    const c = clearedLiquidity({ sweep: high, liq: liqSnap(T0 - 600_000, liqCells), stops: stopSnap(T0 - 600_000, stopCells) });
    expect(c.clearedLiqUsd).toBe(9_000);
    expect(c.stopsUsd).toBe(0); // the short stops sit at 103, under the level: a measured zero, coverage known
    expect(c.coverage.stops).toBe(0.05);
  });

  test("no snapshot or no OI is unknown (null), never 0", () => {
    const none = clearedLiquidity({ sweep: lowSweep, liq: null, stops: null });
    expect(none.clearedLiqUsd).toBeNull();
    expect(none.stopsUsd).toBeNull();
    expect(none.coverage).toEqual({ liq: null, stops: null });
    expect(none.notes.length).toBe(2);
    const noOi = clearedLiquidity({ sweep: lowSweep, liq: liqSnap(T0, liqCells, { oi: 0 }), stops: stopSnap(T0, stopCells, { oi: 0 }) });
    expect(noOi.clearedLiqUsd).toBeNull();
    expect(noOi.stopsUsd).toBeNull();
  });
});

describe("oiChangeOverBar", () => {
  test("last sample at or before each edge, within 30m", () => {
    const pts = [
      { t: T0 - 10 * 60_000, oi: 1000 },
      { t: T0 + H, oi: 990 },
      { t: T0 + 4 * H - 5 * 60_000, oi: 950 },
      { t: T0 + 4 * H + 5 * 60_000, oi: 900 }, // after the close: not used
    ];
    expect(oiChangeOverBar(pts, lowSweep)?.pct).toBe(-5);
    expect(oiChangeOverBar(pts.slice(1), lowSweep)).toBeNull(); // nothing within 30m before the open
    expect(oiChangeOverBar([{ t: T0 - H, oi: 1000 }, ...pts.slice(1)], lowSweep)).toBeNull();
  });
});

describe("book walls", () => {
  test("sigFigsFor picks the finest aggregation whose 20 levels span 2 ATR", () => {
    expect(sigFigsFor(100_000, 50)).toBe(5); // nSigFigs 5: step 10 × 20 = 200 ≥ 100
    expect(sigFigsFor(100_000, 200)).toBe(4); // 200 < 400 → step 100 × 20 = 2,000
    expect(sigFigsFor(100_000, 5_000)).toBe(3); // step 1,000 × 20 = 20,000 ≥ 10,000
    expect(sigFigsFor(100, 1e6)).toBe(2);
  });

  test("bookFromL2 parses strings, rejects empty or crossed books", () => {
    const raw = { levels: [[{ px: "99.9", sz: "1" }], [{ px: "100.1", sz: "2" }]] };
    expect(bookFromL2(raw)).toEqual({ bids: [{ px: 99.9, sz: 1 }], asks: [{ px: 100.1, sz: 2 }] });
    expect(bookFromL2({ levels: [[], [{ px: "1", sz: "1" }]] })).toBeNull();
    expect(bookFromL2({ levels: [[{ px: "101", sz: "1" }], [{ px: "100", sz: "1" }]] })).toBeNull();
    expect(bookFromL2(null)).toBeNull();
  });

  test("a level 3x the median near the swept level is a wall; a big one far away is not", () => {
    const bids = [99, 98.5, 98, 97.5, 97].map((px) => ({ px, sz: px === 99.5 ? 0 : 10 }));
    bids[0] = { px: 99.8, sz: 50 }; // ~5x median, 0.05 ATR from 100
    const asks = [100.5, 101, 101.5, 102, 110].map((px) => ({ px, sz: px === 110 ? 100 : 10 }));
    const w = bookWalls({ bids, asks }, 100, 4);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ side: "bid", px: 99.8, distAtr: 0.05 });
    expect(w[0]!.multiple).toBeGreaterThanOrEqual(3);
    expect(bookWalls({ bids, asks }, 100, 0)).toEqual([]);
  });
});

describe("attachSweepFuel", () => {
  const ev = (o: Partial<RadarEvent> = {}): RadarEvent => ({
    id: "x",
    t: new Date(T0 + 4 * H).toISOString(),
    coin: "BTC",
    kind: "level_sweep",
    severity: "medium",
    side: "long",
    text: "BTC 4h bar swept the PDL at 100 by 0.50 ATR and closed back inside",
    facts: { sweep: lowSweep },
    ...o,
  });
  const book = { levels: [[{ px: "99.8", sz: "50" }, ...[99, 98.5, 98, 97.5].map((px) => ({ px: String(px), sz: "10" }))], [100.5, 101, 101.5, 102].map((px) => ({ px: String(px), sz: "10" }))] };
  const oi = () => [
    { t: T0 - 5 * 60_000, oi: 1000 },
    { t: T0 + 4 * H - 5 * 60_000, oi: 960 },
  ];

  test("reads the SQLite snapshots before the bar, OI over it and one l2Book; facts and text carry them", async () => {
    const store = new StopStore(":memory:");
    store.saveLiqSnapshots([liqSnap(T0 - 10 * 60_000, liqCells), liqSnap(T0 + 30 * 60_000, [cell(99, 1e9, 0)])]);
    store.saveSnapshots([stopSnap(T0 - 20 * 60_000, stopCells)]);
    const calls: Array<[string, number]> = [];
    const [out] = await attachSweepFuel([ev()], {
      snapshots: (coin, t) => (coin === "BTC" ? { liq: store.liqSnapshots(coin, 4, t + 1), stops: store.snapshots(coin, 4, t + 1) } : null),
      l2Book: async (coin, n) => {
        calls.push([coin, n]);
        return book;
      },
      oi,
      now: T0 + 4 * H + 60_000,
    });
    store.close();
    const f = out!.facts as Record<string, unknown>;
    expect(f.clearedLiqUsd).toBe(3_000); // the snapshot after the open (1e9) is not read
    expect(f.stopsUsd).toBe(2_000);
    expect(f.coverage).toEqual({ liq: 0.25, stops: 0.05 });
    expect(f.oiChgPct).toBe(-4);
    expect(calls).toEqual([["BTC", sigFigsFor(100, 4)]]);
    expect((f.walls as unknown[]).length).toBe(1);
    expect(f.sweep).toBe(lowSweep);
    expect(typeof f.fuelSource).toBe("string");
    expect((f.fuelSrc as unknown[]).length).toBe(5);
    expect(out!.text).toContain("$3k measured liquidations in the zone (coverage 25%)");
    expect(out!.text).toContain("OI -4.0% over the bar");
    expect(out!.severity).toBe("medium"); // facts only: nothing re-ranked
  });

  test("a coin the stops loop does not crawl, and a failed book: nulls with a note", async () => {
    const [out] = await attachSweepFuel([ev({ coin: "SOL" })], { snapshots: () => null, l2Book: () => Promise.reject(new Error("429")), oi: () => [], now: T0 });
    const f = out!.facts as Record<string, unknown>;
    expect(f.clearedLiqUsd).toBeNull();
    expect(f.stopsUsd).toBeNull();
    expect(f.coverage).toEqual({ liq: null, stops: null });
    expect(f.walls).toBeNull();
    expect(f.oiChgPct).toBeNull();
    expect((f.fuelNotes as string[]).join(" ")).toContain("not crawled");
    expect((f.fuelNotes as string[]).join(" ")).toContain("l2Book failed");
    expect(out!.text).toBe(ev().text);
  });

  test("no level_sweep: events pass through and no book is read", async () => {
    let n = 0;
    const others = [ev({ kind: "oi_drop", facts: {} })];
    const out = await attachSweepFuel(others, { l2Book: async () => (n++, book), oi: () => [], now: T0 });
    expect(out).toBe(others);
    expect(n).toBe(0);
  });

  test("the symbol maps to its Hyperliquid name for the store and the book", async () => {
    const seen: string[] = [];
    await attachSweepFuel([ev({ coin: "XYZ100" })], {
      snapshots: (coin) => (seen.push(coin), null),
      l2Book: async (coin) => (seen.push(coin), book),
      hlName: (c) => (c === "XYZ100" ? "xyz:XYZ100" : c),
      oi: () => [],
      now: T0,
    });
    expect(seen).toEqual(["xyz:XYZ100", "xyz:XYZ100"]);
  });
});
