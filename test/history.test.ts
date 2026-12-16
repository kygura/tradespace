// The year of history in Turso (src/history/turso.ts) and its first fill (src/history/backfill.ts).
import { afterEach, describe, expect, test } from "bun:test";
import { backfillHistory } from "../src/history/backfill.ts";
import { CONFLICT_TRIES, OffHistory, TursoHistory, httpUrl, historyFromEnv, historyKeepMs, resetHistory } from "../src/history/turso.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { mergeHistory } from "../src/verdicts/read.ts";
import { signalRow } from "../src/watch/queue.ts";
import { fakeTurso } from "./fixtures/turso.ts";

const D = 86_400_000;
afterEach(() => resetHistory());

describe("historyFromEnv", () => {
  test("off without both settings, or with an address that isn't a database's", () => {
    expect(historyFromEnv({}).on).toBe(false);
    expect(historyFromEnv({ TURSO_DATABASE_URL: "libsql://x-y.turso.io" }).on).toBe(false);
    expect(historyFromEnv({ TURSO_DATABASE_URL: "javascript:alert(1)", TURSO_AUTH_TOKEN: "t" }, { log: () => {} }).on).toBe(false);
    const h = historyFromEnv({ TURSO_DATABASE_URL: "libsql://tradespace-history-me.turso.io", TURSO_AUTH_TOKEN: "t" }) as TursoHistory;
    expect(h.on).toBe(true);
    expect(h.writeMode).toBe("concurrent");
    expect(httpUrl("turso://tradespace-history-me.aws-eu-west-1.turso.io/")).toBe("https://tradespace-history-me.aws-eu-west-1.turso.io");
  });

  test("HISTORY_KEEP is a timeframe: a year by default, 30d to 3y", () => {
    expect(historyKeepMs({})).toBe(365 * D);
    expect(historyKeepMs({ HISTORY_KEEP: "180d" })).toBe(180 * D);
    expect(historyKeepMs({ HISTORY_KEEP: "1d" })).toBe(30 * D);
  });

});

describe("TursoHistory", () => {
  const make = (fail = false, logs: string[] = [], o: Parameters<typeof fakeTurso>[0] = {}) => {
    const t = fakeTurso({ fail, ...o });
    return { t, h: new TursoHistory("libsql://db-org.turso.io", "tok", 365 * D, t.client, (m) => logs.push(m)) };
  };
  const rec = (id: string, at: string) => ({ id, at, coin: "BTC", kind: "funding_extreme", verdict: "watch", side: "long", pTarget: 0.4, reason: "r" });

  test("verdicts are written once and read back newest first within the window", async () => {
    const { t, h } = make();
    await h.verdicts([rec("a", "2026-12-01T00:00:00Z"), rec("b", "2026-12-10T00:00:00Z")].map((r) => ({ in: r, rec: r })));
    await h.verdicts([{ in: rec("a", "2026-12-01T00:00:00Z"), rec: { ...rec("a", "2026-12-01T00:00:00Z"), reason: "changed" } }]);
    expect(t.db.query("SELECT COUNT(*) AS n FROM verdicts").get()).toEqual({ n: 2 });
    const back = (await h.verdictsSince(Date.parse("2026-11-30T00:00:00Z"))) as Array<{ id: string; reason: string }>;
    expect(back.map((x) => x.id)).toEqual(["b", "a"]);
    expect(back[1]!.reason).toBe("r");
    expect((await h.verdictsSince(Date.parse("2026-12-05T00:00:00Z"))).length).toBe(1);
    // Writes are concurrent transactions; the schema and reads commit statement by statement.
    expect(t.modes.filter((m) => m !== "none").every((m) => m === "concurrent")).toBe(true);
    expect(t.modes).toContain("none");
  });

  test("a concurrent clash is rolled back and retried; only too many in a row lose the chunk", async () => {
    const logs: string[] = [];
    const { t, h } = make(false, logs, { clashes: 2 });
    await h.verdicts([{ in: rec("a", "2026-12-01T00:00:00Z"), rec: rec("a", "2026-12-01T00:00:00Z") }]);
    expect(t.db.query("SELECT COUNT(*) AS n FROM verdicts").get()).toEqual({ n: 1 });
    expect(h.stats.conflicts).toBe(2);
    expect(h.stats.failures).toBe(0);
    const worse = make(false, logs, { clashes: CONFLICT_TRIES });
    await worse.h.verdicts([{ in: rec("b", "2026-12-01T00:00:00Z"), rec: rec("b", "2026-12-01T00:00:00Z") }]);
    expect(worse.t.db.query("SELECT COUNT(*) AS n FROM verdicts").get()).toEqual({ n: 0 });
    expect(worse.h.stats.failures).toBe(1);
  });

  test("a database that refuses concurrent transactions drops to one writer at a time, and says so once", async () => {
    const logs: string[] = [];
    const { t, h } = make(false, logs, { noConcurrent: true });
    await h.verdicts([{ in: rec("a", "2026-12-01T00:00:00Z"), rec: rec("a", "2026-12-01T00:00:00Z") }]);
    await h.verdicts([{ in: rec("b", "2026-12-02T00:00:00Z"), rec: rec("b", "2026-12-02T00:00:00Z") }]);
    expect(t.db.query("SELECT COUNT(*) AS n FROM verdicts").get()).toEqual({ n: 2 });
    expect(h.writeMode).toBe("immediate");
    expect(t.modes.filter((m) => m === "concurrent").length).toBe(1);
    expect(logs.filter((l) => l.includes("refuses concurrent")).length).toBe(1);
    expect(logs.filter((l) => l.startsWith("history: first write landed")).length).toBe(1);
    expect(logs.find((l) => l.startsWith("history: first write landed"))).toContain("into verdicts as immediate");
    expect(h.stats.failures).toBe(0);
  });

  test("a once-only job whose writes fail leaves no marker, so the next run tries again", async () => {
    const logs: string[] = [];
    const { t, h } = make(false, logs);
    let calls = 0;
    const r = rec("x", "2026-12-01T00:00:00Z");
    const bad = async () => {
      calls++;
      await h.verdicts([{ in: r, rec: r }]);
    };
    let refuse = true;
    const orig = t.client.batch;
    t.client.batch = async (stmts, mode) => {
      if (refuse && stmts.some((x) => x.sql.startsWith("INSERT OR IGNORE INTO verdicts"))) throw new Error("HTTP error! status: 400");
      return orig(stmts, mode);
    };
    expect(await h.once("job", bad)).toBe(false);
    expect(logs.some((l) => l.includes("job failed"))).toBe(true);
    refuse = false;
    expect(await h.once("job", bad)).toBe(true);
    expect(await h.once("job", bad)).toBe(false);
    expect(calls).toBe(2);
  });

  test("signals, stop maps and sector rows land in their tables, repeats ignored", async () => {
    const { t, h } = make();
    const sig = { id: "s1", ts: "2026-12-10T00:00:00Z", coin: "ETH", kind: "oi_drop", severity: "high", side: "short", px: 1350.5, text: "ETH OI -8%", facts: { oiPct: -8 } };
    await h.signals([sig, sig]);
    await h.stopMaps([{ coin: "BTC", map: "liq", ts: 1, mark: 44_000, oi: 1e9, bucketBps: 25, cells: [[1, 2]], extra: { positions: 3 } }]);
    await h.sectorRows([{ coin: "ZEC", ts: 2, price: 400, oi: 1e5, funding: 0.00001 }]);
    expect(t.db.query("SELECT coin, kind, side, px, facts FROM signals").get()).toEqual({ coin: "ETH", kind: "oi_drop", side: "short", px: 1350.5, facts: '{"oiPct":-8}' });
    expect(t.db.query("SELECT coin, map, cells, extra FROM stop_maps").get()).toEqual({ coin: "BTC", map: "liq", cells: "[[1,2]]", extra: '{"positions":3}' });
    expect(t.db.query("SELECT COUNT(*) AS n FROM sector_rows").get()).toEqual({ n: 1 });
    expect(h.stats.failures).toBe(0);
  });

  test("a failed write is logged once and never throws; a failed read gives nothing", async () => {
    const logs: string[] = [];
    const { h } = make(true, logs);
    await h.signals([{ id: "s", ts: "2026-12-10T00:00:00Z", coin: "E", kind: "k", severity: "low", side: null, px: null, text: "", facts: null }]);
    await h.sectorRows([{ coin: "Z", ts: 1, price: 1, oi: null, funding: null }]);
    expect(h.stats.failures).toBe(2);
    expect(logs.filter((l) => l.startsWith("history write failed")).length).toBe(1);
    expect(await h.verdictsSince(0)).toEqual([]);
  });

  test("the prune drops rows past the window, at most once a day", async () => {
    const { t, h } = make();
    const now = Date.parse("2026-12-16T00:00:00Z");
    await h.sectorRows([
      { coin: "Z", ts: now - 400 * D, price: 1, oi: null, funding: null },
      { coin: "Z", ts: now - 10 * D, price: 1, oi: null, funding: null },
    ]);
    await h.verdicts([{ in: rec("old", new Date(now - 366 * D).toISOString()), rec: {} }]);
    expect(await h.maybePrune(now)).toBe(2);
    expect(t.db.query("SELECT COUNT(*) AS n FROM sector_rows").get()).toEqual({ n: 1 });
    expect(t.db.query("SELECT COUNT(*) AS n FROM verdicts").get()).toEqual({ n: 0 });
    await h.sectorRows([{ coin: "Z", ts: now - 500 * D, price: 1, oi: null, funding: null }]);
    expect(await h.maybePrune(now + 1000)).toBe(0);
    expect(await h.maybePrune(now + D)).toBe(1);
  });

  test("the first fill copies the live verdicts, stop maps and sector rows once", async () => {
    const { t, h } = make();
    const kv = new MemoryKv();
    await kv.set("signals:verdicts", { items: [rec("v1", "2026-12-15T00:00:00Z")], updatedAt: null });
    const snap = (coin: string, ts: number) => ({ coin, ts, mark: 1, oi: 1, bucketBps: 25, cells: [], wallets: 1, stopWalletsUsd: 1, trackedUsd: 1 });
    const stops = { snapshots: (coin: string, _n: number, before?: number) => (before ? [] : [snap(coin, 2), snap(coin, 1)]), liqSnapshots: () => [] } as never;
    const sectors = { rows: () => new Map([["ZEC", [{ coin: "ZEC", ts: 5, price: 1, oi: 1, funding: 0 }]]]) } as never;
    const first = await backfillHistory(h, { kv, stops: { store: stops, coins: ["BTC"] }, sectors: { store: sectors, coins: ["ZEC"] } });
    expect(first).toEqual({ verdicts: 1, stopMaps: 2, sectorRows: 1 });
    expect(await backfillHistory(h, { kv })).toBeNull();
    expect(t.db.query("SELECT COUNT(*) AS n FROM stop_maps").get()).toEqual({ n: 2 });
  });
});

test("OffHistory does nothing", async () => {
  const h = new OffHistory();
  await h.verdicts([]);
  expect(await h.verdictsSince(0)).toEqual([]);
  expect(await h.maybePrune(0)).toBe(0);
});

test("mergeHistory keeps the live record per id and adds older records, newest first", () => {
  const v = (id: string, at: string, reason = "live") => ({ id, at, reason }) as never;
  const live = { items: [v("b", "2026-12-15T00:00:00Z")] };
  const merged = mergeHistory(live, [v("b", "2026-12-15T00:00:00Z", "old"), v("a", "2026-11-01T00:00:00Z", "old")]);
  expect(merged.items.map((x: { id: string; reason: string }) => `${x.id}:${x.reason}`)).toEqual(["b:live", "a:old"]);
  expect(mergeHistory(live, [])).toBe(live);
});

test("signalRow keeps the event's facts and the mark, not the payload", () => {
  const row = signalRow({ id: "x", ts: "2026-12-16T00:00:00Z", severity: "high", coin: "META", kind: "oi_drop", text: "META OI -10%", blocked: false, reviewedAt: null, payload: { event: { kind: "oi_drop", facts: { oiPct: -10 } } as never, asset: { big: true }, snapshot: { mark: 600, rows: [1, 2, 3] }, narratives: null, generatedAt: "2026-12-16T00:00:00Z" } });
  expect(row).toMatchObject({ id: "x", coin: "META", kind: "oi_drop", px: 600, facts: { oiPct: -10 } });
});
