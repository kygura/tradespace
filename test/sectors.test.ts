// Sector rotation (src/watch/sectors.ts, sector-store.ts, sectors-run.ts): the basket composite, the stage rules on
// synthetic series, unknown under 7 days, the stage commits (two runs, the cooldown, the return rule), the store's round
// trip and pruning, one low sector_stage item that never wakes, and GET /api/sectors.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HlCtx } from "../src/types.ts";
import { SectorStore, sectorStoreConfig } from "../src/watch/sector-store.ts";
import { rowsFrom, sectorPass, sectorsRead, STAGES_META } from "../src/watch/sectors-run.ts";
import { basketSeries, parseSectors, quadrant, sectorFlows, stage, stageTransitions, type SectorHtf, type SectorRow, type SectorsFile, type Stage, type StageStates } from "../src/watch/sectors.ts";
import { queueWake, wakeConfig } from "../src/watch/wake.ts";
import { buildServer } from "../src/server/main.ts";

const H = 3_600_000;
const D = 24 * H;
const NOW = Date.UTC(2026, 11, 10, 12, 0, 20); // a breadth run, 20 s past the hour
const FILE: SectorsFile = { sectors: [{ id: "privacy", label: "Privacy", coins: ["ZEC", "XMR"] }] };

/** Hourly rows for one coin from `days` ago to `end`, price and contracts from functions of the hours before `end`. */
function series(coin: string, days: number, end: number, price: (hAgo: number) => number, oi: (hAgo: number) => number = () => 1000, funding: (hAgo: number) => number = () => 0.0000125): SectorRow[] {
  const out: SectorRow[] = [];
  for (let h = days * 24; h >= 0; h--) out.push({ coin, ts: end - h * H, price: price(h), oi: oi(h), funding: funding(h) });
  return out;
}
const flat = (x = 1) => () => x;
/** A price path through 1.0 at 30d ago, `at7` at 7d ago and `now` at the latest hour, linear between. */
const path = (at7: number, now: number) => (h: number) => (h >= 7 * 24 ? 1 + ((at7 - 1) * (30 * 24 - Math.min(h, 30 * 24))) / (23 * 24) : at7 + ((now - at7) * (7 * 24 - h)) / (7 * 24));
const flowOf = (rows: SectorRow[][], end = NOW) => sectorFlows(FILE, new Map([["BTC", series("BTC", 31, end, flat(50_000))], ...rows.map((r) => [r[0]!.coin, r] as [string, SectorRow[]])]), end)[0]!;

const htf = (o: Partial<SectorHtf>): SectorHtf => ({ pricePct7d: 0, pricePct30d: 0, relBtc7d: 0, relBtc30d: 0, oiPct7d: 0, oiPct30d: 0, funding: null, fundingZ: null, ...o });

describe("stage rules", () => {
  test("each stage from its facts; noise inside the 1 pp and 1% bands never names one", () => {
    expect(stage(htf({ relBtc7d: null }))).toBe("unknown");
    expect(stage(htf({ oiPct7d: null }))).toBe("unknown");
    expect(stage(htf({ relBtc7d: 5, oiPct7d: 5, relBtc30d: 0 }))).toBe("emerging");
    expect(stage(htf({ relBtc7d: 5, oiPct7d: 5, relBtc30d: null }))).toBe("emerging");
    expect(stage(htf({ relBtc7d: 5, oiPct7d: 5, relBtc30d: 8 }))).toBe("expanding");
    expect(stage(htf({ relBtc7d: 5, oiPct7d: 5, relBtc30d: 8, fundingZ: 2.5 }))).toBe("crowded");
    expect(stage(htf({ relBtc7d: -5, oiPct7d: 5, fundingZ: 2 }))).toBe("crowded");
    expect(stage(htf({ relBtc7d: -3, oiPct7d: 0, relBtc30d: 8 }))).toBe("fading");
    expect(stage(htf({ relBtc7d: 2, oiPct7d: -3, relBtc30d: 8 }))).toBe("fading");
    expect(stage(htf({ relBtc7d: 0.9, oiPct7d: 0.9, relBtc30d: 0.9, fundingZ: 1.9 }))).toBe("quiet");
    expect(stage(htf({ relBtc7d: -5, oiPct7d: -5, relBtc30d: -5 }))).toBe("quiet");
  });

  test("quadrants need both z past 1", () => {
    expect(quadrant(1.2, 1.5)).toBe("long_build");
    expect(quadrant(-1.2, 1.5)).toBe("short_build");
    expect(quadrant(1.2, -1.5)).toBe("short_cover");
    expect(quadrant(-1.2, -1.5)).toBe("long_unwind");
    expect(quadrant(0.5, 3)).toBe("quiet");
    expect(quadrant(null, 3)).toBe("unknown");
  });
});

describe("the composite on synthetic series", () => {
  test("a coin entering coverage is not a move; OI is taken at constant price", () => {
    const a: SectorRow[] = [0, 1, 2].map((i) => ({ coin: "A", ts: i * H, price: 100 * (i === 2 ? 2 : 1), oi: 10, funding: 0.0001 }));
    const b: SectorRow[] = [{ coin: "B", ts: 2 * H, price: 5, oi: 1e6, funding: 0.0005 }];
    const s = basketSeries([a, b]);
    expect(s.price.map((p) => p.v)).toEqual([1, 1, 2]);
    // A's price doubled with its contracts flat: positions did not move. B's arrival adds nothing.
    expect(s.oi.map((p) => p.v)).toEqual([1, 1, 1]);
    // Funding is OI-notional weighted at each hour: 1000 at 0.0001 and 5e6 at 0.0005.
    expect(s.funding.at(-1)!.v).toBeCloseTo((200 * 10 * 0.0001 + 5e6 * 0.0005) / (2000 + 5e6), 12);
  });

  test("beating BTC over 7d with OI up but not over 30d is emerging; over both, expanding", () => {
    const oiUp = (h: number) => (h < 7 * 24 ? 1000 * (1 + (0.1 * (7 * 24 - h)) / (7 * 24)) : 1000);
    const em = flowOf([series("ZEC", 31, NOW, path(0.9, 0.99), oiUp), series("XMR", 31, NOW, path(0.9, 0.99), oiUp)]);
    expect(em.htf.relBtc7d).toBeCloseTo(10, 1);
    expect(em.htf.relBtc30d).toBeCloseTo(-1, 1);
    expect(em.htf.oiPct7d).toBeCloseTo(10, 1);
    expect(em.stage).toBe("emerging");
    expect(em.covered).toEqual(["ZEC", "XMR"]);
    const ex = flowOf([series("ZEC", 31, NOW, path(1.05, 1.15), oiUp)]);
    expect(ex.stage).toBe("expanding");
    expect(ex.missing).toEqual(["XMR"]);
  });

  test("funding hot against its month with OI up is crowded; a 30d leader lagging its week is fading; flat is quiet", () => {
    const oiUp = (h: number) => (h < 7 * 24 ? 1000 * (1 + (0.1 * (7 * 24 - h)) / (7 * 24)) : 1000);
    const hot = (h: number) => (h === 0 ? 0.0000125 * 3 : 0.0000125);
    const cr = flowOf([series("ZEC", 31, NOW, path(1.05, 1.15), oiUp, hot)]);
    expect(cr.htf.fundingZ).toBeGreaterThanOrEqual(2);
    expect(cr.stage).toBe("crowded");
    const fa = flowOf([series("ZEC", 31, NOW, path(1.2, 1.14))]);
    expect(fa.htf.relBtc30d).toBeGreaterThan(1);
    expect(fa.htf.relBtc7d).toBeLessThan(-1);
    expect(fa.stage).toBe("fading");
    expect(flowOf([series("ZEC", 31, NOW, flat())]).stage).toBe("quiet");
  });

  test("under 7 days of rows every stage reads unknown", () => {
    const short = flowOf([series("ZEC", 6, NOW, (h) => 1 + (6 * 24 - h) / 1000, (h) => 1000 + (6 * 24 - h))]);
    expect(short.htf.relBtc7d).toBeNull();
    expect(short.stage).toBe("unknown");
    expect(short.historyH).toBe(6 * 24);
  });

  test("a last-hour jump in price and OI over a wiggling month reads long_build on the 1h window, with the 7d move", () => {
    const px = (h: number) => (h === 0 ? 1.03 : 1 + 0.002 * Math.sin(h * 1.3));
    const oi = (h: number) => (h === 0 ? 1030 : 1000 * (1 + 0.002 * Math.cos(h * 0.7)));
    const f = flowOf([series("ZEC", 31, NOW, px, oi)]);
    const w1 = f.ltf.find((w) => w.window === "1h")!;
    expect(w1.priceZ).toBeGreaterThan(1);
    expect(w1.oiZ).toBeGreaterThan(1);
    expect(w1.quadrant).toBe("long_build");
    expect(f.alignment).toBe("with");
    expect(f.flowScore).toBeGreaterThan(5);
  });
});

describe("stage commits", () => {
  const at = (h: number) => new Date(NOW + h * H).toISOString();
  const run = (prev: StageStates, s: Stage, h: number) => stageTransitions(prev, [{ id: "privacy", stage: s }], at(h));

  test("the first known stage is silent; a change needs two runs and 2h; unknown changes nothing", () => {
    let r = run({}, "unknown", 0);
    expect(r.next).toEqual({});
    r = run(r.next, "quiet", 0);
    expect(r.changes).toEqual([]);
    expect(r.next.privacy!.stage).toBe("quiet");
    r = run(r.next, "emerging", 1);
    expect(r.changes).toEqual([]);
    expect(r.next.privacy!.pending).toMatchObject({ stage: "emerging", runs: 1 });
    r = run(r.next, "unknown", 1.5);
    expect(r.next.privacy!.pending).toMatchObject({ stage: "emerging", runs: 1 });
    r = run(r.next, "emerging", 2);
    expect(r.changes).toEqual([]); // two runs, but only 1h since first seen
    r = run(r.next, "emerging", 3);
    expect(r.changes).toEqual([{ id: "privacy", from: "quiet", to: "emerging", since: at(1), alert: true }]);
    expect(r.next.privacy).toMatchObject({ stage: "emerging", since: at(1), alertedAt: at(3), pending: null, left: { stage: "quiet", at: at(3) } });
    // A one-run blip back resets nothing.
    const blip = run(r.next, "quiet", 4);
    expect(run(blip.next, "emerging", 5).next.privacy!.pending).toBeNull();
  });

  test("a change inside the 12h cooldown, or back to the stage left within 24h, is committed silently", () => {
    let r = run({ privacy: { stage: "emerging", since: at(0), alertedAt: at(0), pending: null, left: { stage: "quiet", at: at(0) } } }, "crowded", 1);
    r = run(r.next, "crowded", 3);
    expect(r.changes).toEqual([{ id: "privacy", from: "emerging", to: "crowded", since: at(1), alert: false }]);
    expect(r.next.privacy!.alertedAt).toBe(at(0));
    // Back to emerging at 15h: cooled (15h since the item) but emerging was left 12h ago.
    r = run(r.next, "emerging", 14);
    r = run(r.next, "emerging", 16);
    expect(r.changes[0]).toMatchObject({ from: "crowded", to: "emerging", alert: false });
    // Fading 30h later: cooled, not a return.
    r = run(r.next, "fading", 46);
    r = run(r.next, "fading", 48);
    expect(r.changes[0]).toMatchObject({ from: "emerging", to: "fading", alert: true });
  });

  test("a sector dropped from the taxonomy drops its state", () => {
    const r = stageTransitions({ gone: { stage: "quiet", since: at(0), alertedAt: null, pending: null } }, [], at(1));
    expect(r.next).toEqual({});
  });
});

describe("the store", () => {
  test("rows and meta round-trip through a file and survive a reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "sectors-"));
    const path = join(dir, "nested", "sectors.db");
    const s = new SectorStore(path);
    expect(s.latestTs()).toBeNull();
    expect(s.append([{ coin: "ZEC", ts: NOW, price: 400, oi: 1e5, funding: 0.00002 }, { coin: "XMR", ts: NOW, price: 300, oi: null, funding: null }, { coin: "BAD", ts: NOW, price: 0, oi: 1, funding: 0 }])).toBe(2);
    s.setMeta(STAGES_META, { privacy: { stage: "quiet" } }, NOW);
    s.close();
    const r = new SectorStore(path);
    expect(r.latestTs()).toBe(NOW);
    expect(r.rows(["ZEC", "XMR", "BAD"], NOW - H, NOW)).toEqual(
      new Map([
        ["ZEC", [{ coin: "ZEC", ts: NOW, price: 400, oi: 1e5, funding: 0.00002 }]],
        ["XMR", [{ coin: "XMR", ts: NOW, price: 300, oi: null, funding: null }]],
        ["BAD", []],
      ]),
    );
    expect(r.getMeta(STAGES_META)).toEqual({ privacy: { stage: "quiet" } });
    expect(r.getMeta("nope")).toBeNull();
    r.close();
  });

  test("prune drops rows past the retention, then the oldest while over the size cap", () => {
    const s = new SectorStore(":memory:");
    s.append(series("ZEC", 100, NOW, flat(400)));
    const cfg = sectorStoreConfig({}, "state");
    expect(cfg).toMatchObject({ dbPath: join("state", "sectors.db"), retentionMs: 90 * D, maxBytes: 50 * 1024 * 1024 });
    expect(sectorStoreConfig({ SECTORS_RETENTION: "30d", SECTORS_DB: "/x/s.db", SECTORS_MAX_MB: "5" }, "state")).toEqual({ dbPath: "/x/s.db", retentionMs: 30 * D, maxBytes: 5 * 1024 * 1024 });
    const p = s.prune(NOW, cfg);
    expect(p.rows).toBe(10 * 24);
    expect(s.count()).toBe(90 * 24 + 1);
    const before = s.count();
    s.prune(NOW, { retentionMs: cfg.retentionMs, maxBytes: 1 });
    const left = s.rows(["ZEC"], 0, NOW).get("ZEC")!;
    expect(left.length).toBeLessThan(before);
    expect(left.at(-1)!.ts).toBe(NOW);
    expect(left[0]!.ts).toBeGreaterThan(NOW - 90 * D);
  });
});

const ctx = (coin: string, mark: number, oi: number, funding = 0.0000125): HlCtx => ({ coin, mark, oracle: mark, funding, oi, dayNtlVlm: 1e7, prevDayPx: mark, maxLeverage: 10 });

describe("the pass", () => {
  test("rows come from the contexts for the taxonomy's coins and BTC only", () => {
    const rows = rowsFrom([ctx("BTC", 50_000, 10), ctx("ZEC", 400, 1e5), ctx("DOGE", 0.1, 1e9), ctx("XMR", 0, 1)], FILE, NOW);
    expect(rows.map((r) => r.coin)).toEqual(["BTC", "ZEC"]);
  });

  test("a confirmed change queues one low sector_stage item, once, that never wakes", () => {
    const s = new SectorStore(":memory:");
    const T0 = NOW;
    // 30 days: ZEC fell 10% in the first ten days and has been flat since; BTC flat.
    const zec = series("ZEC", 30, T0 - H, (h) => (h >= 20 * 24 ? 440 : 400), () => 1e5);
    s.append([...series("BTC", 30, T0 - H, flat(50_000), () => 10), ...zec]);
    const retention = { retentionMs: 45 * D, maxBytes: 50 * 1024 * 1024 };
    const pass = (h: number, zecPx: number, zecOi: number) => sectorPass(s, FILE, [ctx("BTC", 50_000, 10), ctx("ZEC", zecPx, zecOi)], T0 + h * H, retention);
    let p = pass(0, 400, 1e5);
    expect(p.flows[0]!.stage).toBe("quiet");
    expect(p.items).toEqual([]);
    p.commit();
    // ZEC +5% with OI +5%: emerging (30d still down), seen at 1h, 2h, committed at 3h.
    for (const h of [1, 2]) {
      p = pass(h, 420, 1.05e5);
      expect(p.flows[0]!.stage).toBe("emerging");
      expect(p.items).toEqual([]);
      p.commit();
    }
    p = pass(3, 420, 1.05e5);
    expect(p.items).toHaveLength(1);
    const item = p.items[0]!;
    expect(item).toMatchObject({ kind: "sector_stage", severity: "low", coin: "", id: `sector|privacy|emerging|${new Date(T0 + H).toISOString()}`, reviewedAt: null });
    expect(item.text).toStartWith("Sector Privacy: quiet → emerging · 7d vs BTC +5.0 pp");
    expect(item.text).toContain("· ZEC");
    expect(queueWake([item], T0 + 3 * H, undefined, wakeConfig({})).wake).toBe(false);
    // Not committed yet (the queue write failed): the next run commits it again under the same id.
    const again = pass(4, 420, 1.05e5);
    expect(again.items.map((x) => x.id)).toEqual([item.id]);
    again.commit();
    expect(pass(5, 420, 1.05e5).items).toEqual([]);
    // The read sees the same as the pass, with the committed stage.
    const view = sectorsRead(s, T0 + 5 * H);
    expect(view.stale).toBe(false);
    expect(view.sectors[0]).toMatchObject({ id: "privacy", stage: "emerging", committed: { stage: "emerging" }, missing: ["XMR"] });
    expect(sectorsRead(s, T0 + 9 * H).stale).toBe(true);
  });

  test("a fresh store reads every stage unknown, with a note", () => {
    const s = new SectorStore(":memory:");
    expect(sectorsRead(s, NOW, FILE)).toMatchObject({ asOf: null, sectors: [], note: expect.stringContaining("no rows yet") });
    sectorPass(s, FILE, [ctx("BTC", 50_000, 10), ctx("ZEC", 400, 1e5), ctx("XMR", 300, 1e4)], NOW, { retentionMs: 45 * D, maxBytes: 1e8 }).commit();
    const v = sectorsRead(s, NOW);
    expect(v.sectors[0]!.stage).toBe("unknown");
    expect(v.sectors[0]!.committed).toBeNull();
    expect(v.note).toContain("unknown");
  });
});

describe("the taxonomy", () => {
  test("radar/sectors.json parses whole; bad entries are dropped by name", () => {
    const { file, dropped } = parseSectors(readFileSync("radar/sectors.json", "utf8"));
    expect(dropped).toEqual([]);
    expect(file.sectors.map((x) => x.id)).toContain("privacy");
    expect(file.sectors.find((x) => x.id === "perp-dex-defi")!.coins).toContain("HYPE");
    const bad = parseSectors(JSON.stringify({ sectors: [{ id: "Bad Id", coins: ["X"] }, { id: "empty", coins: [] }, { id: "ok", coins: ["ZEC", "ZEC", "no spaces!"] }, { id: "ok", coins: ["A"] }] }));
    expect(bad.file.sectors).toEqual([{ id: "ok", label: "ok", coins: ["ZEC"] }]);
    expect(bad.dropped).toEqual(["Bad Id", "empty", "ok"]);
  });
});

describe("GET /api/sectors", () => {
  test("reads the watch's rows on the server that runs it, 404 elsewhere", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sectors-srv-"));
    const db = join(dir, "sectors.db");
    const w = new SectorStore(db);
    w.append([{ coin: "BTC", ts: Date.now(), price: 50_000, oi: 10, funding: 0.00001 }, { coin: "ZEC", ts: Date.now(), price: 400, oi: 1e5, funding: 0.00002 }]);
    w.close();
    const s = buildServer({ SERVER_LOOPS: "watch", SECTORS_DB: db, SERVER_LEASES: "off", JOURNAL_DATA: join(dir, "journal.json") }, { log: () => {}, mirror: false });
    const r = await (await s.fetch(new Request("http://x/api/sectors"))).json();
    expect(r.stale).toBe(false);
    expect(r.sectors.find((x: { id: string }) => x.id === "privacy")).toMatchObject({ stage: "unknown", covered: ["ZEC"], committed: null });
    const off = buildServer({ SERVER_LOOPS: "none", SERVER_LEASES: "off", JOURNAL_DATA: join(dir, "journal2.json") }, { log: () => {}, mirror: false });
    expect((await off.fetch(new Request("http://x/api/sectors"))).status).toBe(404);
  });
});
