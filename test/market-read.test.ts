import { clusterArg, ladderIntent } from "../src/core/ladder.ts";
import { parseLadderInput } from "../src/core/risk.ts";
import { newSetup, updateSetup } from "../src/desk/inbox.ts";
import { openIn } from "../src/desk/inbox-run.ts";
import { describe, expect, test } from "bun:test";
import { breakevenStore, planForPosition, runBreakevens } from "../src/desk/breakeven.ts";
import type { AccountState } from "../src/desk/types.ts";
import { clusterCheck } from "../src/engine/checks.ts";
import type { CheckCtx } from "../src/engine/types.ts";
import { protectMoves, type Held } from "../src/guard/protect.ts";
import { guardConfig, guardMemo, guardTick, type GuardState } from "../src/guard/propr-guard.ts";
import type { LivePosition } from "../src/journal/propr-sync.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { clearOf, loadMaps, marketLine, marketRead, onWick, zoneAt, type MarketRead } from "../src/market-read.ts";
import type { Bar } from "../src/types.ts";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const H = 3_600_000;
const iso = (ago = 0) => new Date(NOW - ago).toISOString();
const cl = (lo: number, hi: number, usd = 12e6) => ({ priceLo: lo, priceHi: hi, distancePct: 1, notionalUsd: usd });
const none = { long: null, short: null, biggestLong: null, biggestShort: null };
const liq = (o: object = {}) => ({ coin: "ETH", at: iso(), coverage: 0.4, positions: 10, trackedUsd: 1, ...none, ...o });
const watch = (o: object = {}) => ({ at: iso(), coins: { ETH: { coin: "ETH", trappedSide: "long", crowding: 0.5, breaking: true, evidence: [], window: "4h", at: iso(), crowdingSrc: [], proof: [], pressure: [{ kind: "liq_cluster", side: "long", level: 2_950, sizeUsd: 5e6, note: "nearest estimated long liquidations", src: [] }, { kind: "stop_pool", side: "long", level: 2_900, note: "longs' stops at PDL 2900", src: [] }], ...o } } });
const maps = (forced: unknown, stops: unknown) => ({ forced, stops, failed: [] }) as never;
const read = (long: Array<[number, number]>, short: Array<[number, number]> = []): MarketRead => ({ coin: "ETH", mark: 3_100, crowd: null, events: [], gaps: [], zones: { long: long.map(([lo, hi]) => ({ lo, hi, name: `cluster ${lo}-${hi}` })), short: short.map(([lo, hi]) => ({ lo, hi, name: `cluster ${lo}-${hi}` })) } });

describe("the read", () => {
  test("the measured map when it is fresh and covers enough, else the watch's; what is missing or old is named", () => {
    const fresh = marketRead(maps(watch(), { liq: [liq({ long: cl(2_990, 3_000) })], coins: [] }), "ETH", 3_100, NOW);
    expect(fresh.zones.long.map((z) => z.lo)).toEqual([2_990, 2_900]);
    expect(fresh.crowd).toBe("longs crowded and being forced out");
    expect(fresh.gaps).toEqual(["no resting-stop map"]);
    for (const bad of [{ at: iso(2 * H) }, { coverage: 0.1 }]) {
      const r = marketRead(maps(watch(), { liq: [liq({ long: cl(2_990, 3_000), ...bad })], coins: [] }), "ETH", 3_100, NOW);
      expect(r.zones.long[0]!.name).toContain("estimated");
      expect(r.zones.long[0]!.lo).toBeLessThan(2_950);
      expect(r.zones.long[0]!.hi).toBeGreaterThan(2_950);
    }
    const stale = marketRead(maps(watch({ at: iso(5 * H) }), null), "ETH", 3_100, NOW);
    expect(stale.zones.long).toEqual([]);
    expect(stale.gaps).toEqual(["the watch's map is 300m old (over 120m)", "no measured liquidation map", "no resting-stop map"]);
  });

  test("a cluster price has gone through is dropped; coins match whatever their case", () => {
    const doc = { liq: [liq({ coin: "xyz:NVDA", long: cl(2_990, 3_000), short: cl(3_200, 3_210) })], coins: [] };
    expect(marketRead(maps(null, doc), "XYZ:NVDA", 2_980, NOW).zones.long).toEqual([]);
    expect(marketRead(maps(null, doc), "XYZ:NVDA", 3_100, NOW).zones.short).toHaveLength(1);
  });

  test("a store that fails is a gap, not an error", async () => {
    const m = await loadMaps({ get: async () => { throw new Error("down"); } } as never);
    expect(m.failed).toHaveLength(2);
    expect(marketRead(maps({ coins: { ETH: { at: iso(), pressure: 5 } } }, null), "ETH", 3_100, NOW).gaps).toEqual(["the maps could not be understood"]);
    expect(marketLine(marketRead(m, "ETH", 3_100, NOW), "long")).toContain("not known");
  });

  test("past every zone on the way, long and short", () => {
    const r = read([[2_990, 3_000], [2_975, 2_986]], [[3_200, 3_210]]);
    expect(zoneAt(r, "long", 3_004, 5)!.lo).toBe(2_990); // just in front counts
    expect(zoneAt(r, "long", 3_006, 5)).toBeNull();
    expect(clearOf(r, "long", 2_995, 5)).toMatchObject({ px: 2_970, past: [{ lo: 2_990 }, { lo: 2_975 }] });
    expect(clearOf(r, "short", 3_205, 5).px).toBe(3_215);
  });

  test("a wick entry: price ran through it, closed away and has not come back", () => {
    const b = (i: number, o: number, h: number, l: number, c: number): Bar => ({ t: NOW - (4 - i) * H, o, h, l, c, v: 1 });
    const swept = [b(0, 105, 106, 104, 105), b(1, 105, 107, 95, 106), b(2, 106, 109, 104, 108)];
    const at = NOW - 3 * H + 60_000;
    expect(onWick("long", 97, at, swept)).toBe(true);
    expect(onWick("long", 97, at, [...swept, b(3, 108, 108, 96, 100)])).toBe(false); // came back
    expect(onWick("long", 105.5, at, swept)).toBe(false); // in the body
    expect(onWick("long", 97, NOW - 50 * H, swept)).toBeNull();
    const up = swept.map((x) => ({ ...x, o: 200 - x.o, c: 200 - x.c, h: 200 - x.l, l: 200 - x.h }));
    expect(onWick("short", 103, at, up)).toBe(true);
  });
});

const cfg = guardConfig({}).protect!;
const pos = (o: Partial<LivePosition> = {}): LivePosition => ({ key: "w", coin: "ETH", side: "long", qty: 1, entry: 3_000, mark: 3_100, stop: 2_960, target: null, opened: iso(60 * H), ...o });
const held = (p: LivePosition, o: Partial<Held> = {}): Held => ({ pos: p, stop: p.stop!, risk0: 40, tf: "4h", bars: [], ...o });

describe("day protection against the clusters", () => {
  test("an entry at a cluster: the stop goes past it, long and short", () => {
    const long = protectMoves(10, [held(pos(), { read: read([[2_990, 3_005]]) })], cfg);
    expect(long.moves[0]!.stop).toBeLessThan(2_990);
    expect(long.moves[0]!.stop).toBeGreaterThan(2_960);
    expect(long.moves[0]!.basis).toStartWith("past cluster 2990-3005");
    const short = protectMoves(10, [held(pos({ side: "short", mark: 2_900, stop: 3_040 }), { read: read([], [[2_995, 3_010]]) })], cfg);
    expect(short.moves[0]!.stop).toBeGreaterThan(3_010);
    expect(short.moves[0]!.stop).toBeLessThan(3_040);
  });

  test("past the cluster is no tighter: the next trade is tightened instead", () => {
    const blocked = held(pos({ key: "a", mark: 3_200 }), { read: read([[2_950, 3_005]]) });
    expect(protectMoves(30, [blocked, held(pos({ key: "b" }))], cfg).moves.map((m) => m.pos.key)).toEqual(["b"]);
  });

  test("nothing clear fits the day: the account limit wins and the reason says so", () => {
    const { moves, leftUsd } = protectMoves(35, [held(pos(), { read: read([[2_950, 3_005]]) })], cfg);
    expect([moves[0]!.stop, leftUsd]).toEqual([3_000, 0]);
    expect(moves[0]!.basis).toContain("no clear stop fits the day's limit");
  });

  test("a trade that entered on a wick goes before one further in profit", () => {
    const t = NOW - 60 * H;
    const bars: Bar[] = [{ t: t - 4 * H, o: 3_020, h: 3_030, l: 3_015, c: 3_020, v: 1 }, { t, o: 3_020, h: 3_030, l: 2_990, c: 3_028, v: 1 }, { t: t + 4 * H, o: 3_028, h: 3_090, l: 3_025, c: 3_080, v: 1 }];
    const m = protectMoves(30, [held(pos({ key: "far", mark: 3_300 })), held(pos({ key: "wick" }), { bars })], cfg).moves;
    expect(m.map((x) => x.pos.key)).toEqual(["wick"]);
    expect(m[0]!.basis).toContain("wick");
  });
});

describe("the other actions", () => {
  const why = "the sweep of this pocket is the trade";
  const judge = (r: MarketRead | undefined, mode = "dry", o: object = {}) => clusterCheck({ account: { mode }, intent: { coin: "ETH", side: "long", orderType: "limit", entry: 3_000, stop: 2_945, targets: [], reason: "", market: { atr1h: 20, read: r }, ...o } } as unknown as CheckCtx);

  test("an entry is told where its stop and entry sit; dry and approve accounts are only warned", () => {
    expect(judge(undefined)).toMatchObject({ ok: true });
    expect(judge(read([[2_800, 2_810]])).note).toBeUndefined();
    for (const mode of ["dry", "approve"]) {
      const hit = judge(read([[2_940, 2_950]]), mode);
      expect(hit.ok).toBe(true);
      expect(hit.note).toContain("clear of it is under 2938");
      expect(hit.note).toContain("an account on auto refuses");
    }
    expect(judge({ ...read([]), gaps: ["no resting-stop map"] }).note).toBe("not known: no resting-stop map");
  });

  test("auto refuses a stop at a cluster, names it and the clear price; an entry there or a missing map never refuses", () => {
    const hit = judge(read([[2_940, 2_950]]), "auto");
    expect(hit.ok).toBe(false);
    expect(hit.detail).toContain(read([[2_940, 2_950]]).zones.long[0]!.name);
    expect(hit.detail).toContain("clear of it is under 2938");
    const entry = judge(read([[2_995, 3_005]]), "auto");
    expect([entry.ok, entry.note]).toEqual([true, expect.stringContaining("the entry 3000 sits at")]);
    expect(judge(undefined, "auto").ok).toBe(true);
    expect(judge({ ...read([]), gaps: ["the watch has no map of it"] }, "auto").ok).toBe(true);
    expect(judge(read([[2_940, 2_950]]), "auto", { ownerApproved: true })).toMatchObject({ ok: true, note: expect.stringContaining("clear of it is") });
  });

  test("a stated reason for that cluster lifts the refusal and is recorded; ordinary reason text or another cluster does not", () => {
    const at = (o: object) => judge(read([[2_940, 2_950], [2_800, 2_810]]), "auto", o);
    const kept = at({ stopAtCluster: { at: 2_942, why } });
    expect(kept.ok).toBe(true);
    expect(kept.detail).toContain(why);
    expect(kept.note).toContain(why);
    expect(at({ reason: `stop at the cluster 2940-2950 because ${why}` }).ok).toBe(false);
    const other = at({ stopAtCluster: { at: 2_805, why } });
    expect(other.ok).toBe(false);
    expect(other.detail).toContain("names 2805, which is not in that cluster");
  });

  test("a ladder and a setup carry the reason to the engine; a new stop on a setup drops it", () => {
    const body = { symbol: "ETH", side: "long", range_low: 3_000, range_high: 3_000, orders: 1, risk_pct: 0.5, stop: 2_945, leverage: 2, reason: "r" };
    const market = { mid: 3_010, szDecimals: 3, atr1h: 20, blackout: null };
    const claim = { at: 2_942, why };
    expect(ladderIntent(parseLadderInput(body), market, undefined, clusterArg(claim)).stopAtCluster).toEqual(claim);
    expect(ladderIntent(parseLadderInput(body), market, undefined, clusterArg(undefined)).stopAtCluster).toBeUndefined();
    for (const bad of [{ at: 2_942 }, { at: 2_942, why: "short" }, "yes", true]) expect(() => clusterArg(bad)).toThrow("stop_at_cluster");

    const s = newSetup({ coin: "ETH", side: "long", entries: [3_000], stop: 2_945, targets: [3_200], rationale: "r", stop_at_cluster: claim }, { now: NOW, by: "t", taken: new Set() });
    expect(openIn(s, null, "t", NOW).stopAtCluster).toEqual(claim);
    const edit = (x: object) => updateSetup(s, { id: s.id, ...x }, { now: NOW, by: "t" }).stopAtCluster ?? null;
    expect(edit({ targets: [3_300] })).toEqual(claim);
    expect(edit({ stop: 2_940 })).toBeNull();
    expect(edit({ stop: 2_940, stop_at_cluster: claim })).toEqual(claim);
    expect(edit({ stop_at_cluster: null })).toBeNull();
  });

  test("a breakeven at a cluster goes past it, or waits and is said once", async () => {
    const p = { id: "P1", coin: "ETH", side: "long" as const, entry: 3_000, stop: 2_960, qty: 1 };
    const run = async (r: MarketRead, times = 1) => {
      const store = breakevenStore(null), moves: number[] = [], lines: string[] = [];
      store.add(planForPosition(p, 3_050));
      let t = NOW;
      for (let i = 0; i < times; i++, t += 20 * 60_000) await runBreakevens({ store, now: () => t, journal: (l) => lines.push(l), manage: async (i) => (moves.push(i.stop), "ok"), around: async () => r }, [{ positions: [p], pending: [] }] as unknown as AccountState[], { ETH: 3_100 });
      return { moves, lines, left: Object.keys(store.all()).length };
    };
    expect((await run(read([]))).moves).toEqual([3_000]);
    const past = await run(read([[2_990, 3_005]]));
    expect(past.moves[0]!).toBeLessThan(2_990);
    expect(past.moves[0]!).toBeGreaterThan(2_960);
    const held = await run(read([[2_955, 3_005]]), 3);
    expect([held.moves, held.lines.length, held.left]).toEqual([[], 1, 1]);
  });

  test("the guard records the market with what it does, and still acts when no map can be read", async () => {
    const events = async (docs: Record<string, unknown>) => {
      const kv = new MemoryKv();
      for (const [k, v] of Object.entries(docs)) await kv.set(k, v);
      const client = {
        activeAttempts: async () => [{ accountId: "urn:prp-account:aaaaaaaa", challenge: { initialBalance: "10000" } }],
        account: async () => ({ balance: "10000", totalUnrealizedPnl: "0", initialBalance: "10000" }),
        positions: async () => [{ positionId: "p1", asset: "ETH", base: "ETH", positionSide: "long", quantity: "1", entryPrice: "3000", markPrice: "3000", status: "open", createdAt: iso(5 * H) }],
        orders: async () => [], trades: async () => [], dailyMetrics: async () => null, cancelOrder: async () => true,
      };
      const memo = guardMemo();
      for (const now of [NOW, NOW + 10 * 60_000]) await guardTick({ kv, client: client as never, cfg: guardConfig({ PROPR_GUARD_GRACE: "2m" }), now, memo });
      return ((await kv.get("guard:propr")) as GuardState).events.filter((e) => e.kind === "close");
    };
    expect((await events({ "watch:forced": watch() }))[0]!.market).toContain("long liquidations");
    const blind = await events({});
    expect(blind).toHaveLength(1);
    expect(blind[0]!.market).toContain("the watch has no map of it");
  });
});
