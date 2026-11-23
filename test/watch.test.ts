import { describe, expect, test } from "bun:test";
import type { Bar, OiPoint } from "../src/types.ts";
import { bucketBounds, bucketIndex, clustersOf, estimateMap, liqPx } from "../src/watch/clusters.ts";
import { pctChange, pushRing, zoneRead } from "../src/watch/measure.ts";
import { ensureBranch, parseZones, publishFiles, rollEvents } from "../src/watch/publish.ts";
import { tick } from "../src/watch/run.ts";
import { stepSweep, SWEEP } from "../src/watch/sweep.ts";
import { coinCandidates, dedupe, lastClosed, lineCandidates, TRIGGERS } from "../src/watch/triggers.ts";
import { emptyWatchState, type CoinRaw, type CoinSnapshot, type RadarEvent, type Zone } from "../src/watch/types.ts";
import { isQuiet, wakeConfig, wakeDecision, wakeText } from "../src/watch/wake.ts";

const M = 60_000;
const H = 60 * M;
const T0 = Date.UTC(2026, 10, 22, 12, 0); // 12:00 UTC = 12:00 Canary in winter
const bar = (t: number, o: number, h: number, l: number, c: number): Bar => ({ t, o, h, l, c, v: 1 });
/** Flat 15m bars at `px` from `from` for `n` bars. */
const flat15 = (from: number, n: number, px: number) => Array.from({ length: n }, (_, i) => bar(from + i * 15 * M, px, px * 1.0005, px * 0.9995, px));

const shortZone: Zone = { id: "inner-top", coin: "BTC", label: "inner top", lo: 62_200, hi: 63_400, side: "short" };
const longZone: Zone = { id: "long-57k", coin: "BTC", label: "57K longs", lo: 57_000, hi: 57_800, side: "long" };

describe("OI ring and % change", () => {
  test("pctChange finds the sample nearest the window start within tolerance", () => {
    const pts: OiPoint[] = [
      { t: T0 - 60 * M, oi: 100 },
      { t: T0 - 30 * M, oi: 105 },
      { t: T0, oi: 96 },
    ];
    expect(pctChange(pts, H, 10 * M)).toBe(-4);
    expect(pctChange(pts, 4 * H, 20 * M)).toBeNull();
  });
  test("pushRing drops samples older than 25h and keeps order", () => {
    const ring = pushRing([{ t: T0 - 26 * H, oi: 1 }, { t: T0 - H, oi: 2 }], T0, 3);
    expect(ring).toEqual([{ t: T0 - H, oi: 2 }, { t: T0, oi: 3 }]);
  });
  test("zoneRead: distance to the nearest edge, 0 inside", () => {
    expect(zoneRead(shortZone, 61_578).distPct).toBeCloseTo(1.01, 1);
    expect(zoneRead(shortZone, 62_500)).toMatchObject({ inside: true, distPct: 0 });
  });
});

describe("estimated liquidation map", () => {
  const bars = [bar(T0 - 2 * H, 60_000, 60_100, 59_900, 60_000), bar(T0 - H, 60_000, 60_100, 59_900, 60_000)];
  test("OI added at a price lands at each leverage's liquidation price, half long half short", () => {
    const oi = [{ t: T0 - 2 * H, oi: 1_000 }, { t: T0 - H, oi: 1_100 }];
    const cells = estimateMap(bars, oi, 60_000, 0.2);
    const total = cells.reduce((a, c) => a + c.longUsd + c.shortUsd, 0);
    expect(total).toBeCloseTo(100 * 60_000, -2);
    const at10x = cells.find((c) => c.idx === bucketIndex(liqPx(60_000, 10, "long")))!;
    expect(at10x.longUsd).toBeCloseTo(50 * 60_000 * 0.3, -2);
    expect(liqPx(60_000, 10, "long")).toBeCloseTo(54_300, 0);
  });
  test("a later bar that trades through a cell clears it", () => {
    const oi = [{ t: T0 - 3 * H, oi: 1_000 }, { t: T0 - 2 * H, oi: 1_100 }, { t: T0 - H, oi: 1_100 }];
    const b3 = [bar(T0 - 3 * H, 60_000, 60_100, 59_900, 60_000), bar(T0 - 2 * H, 60_000, 60_100, 59_900, 60_000), bar(T0 - H, 60_000, 60_100, 50_000, 60_000)];
    const cells = estimateMap(b3, oi, 60_000, 0.2);
    expect(cells.some((c) => c.longUsd > 0 && c.priceLo >= 50_000)).toBe(false);
    expect(cells.some((c) => c.shortUsd > 0)).toBe(true);
  });
  test("OI that leaves shrinks every cell pro rata", () => {
    const oi = [{ t: T0 - 3 * H, oi: 1_000 }, { t: T0 - 2 * H, oi: 1_100 }, { t: T0 - H, oi: 1_045 }];
    const b3 = [bar(T0 - 3 * H, 60_000, 60_100, 59_900, 60_000), ...bars];
    const total = estimateMap(b3, oi, 60_000, 0.2).reduce((a, c) => a + c.longUsd + c.shortUsd, 0);
    expect(total).toBeCloseTo(100 * 60_000 * 0.95, -2);
  });
  test("clustersOf: nearest cell with ≥1% of its side and ≥$250k, and the biggest", () => {
    const mk = (idx: number, longUsd: number, shortUsd: number) => ({ idx, ...bucketBounds(idx), longUsd, shortUsd });
    const mark = 60_000;
    const i = bucketIndex(mark);
    const cells = [mk(i - 40, 5e6, 0), mk(i - 10, 100_000, 0), mk(i - 4, 1e6, 0), mk(i + 3, 0, 2e6), mk(i + 30, 0, 9e6)];
    const c = clustersOf(cells, mark);
    expect(c.long!.priceHi).toBeCloseTo(bucketBounds(i - 3).priceLo, 0);
    expect(c.biggestLong!.notionalUsd).toBe(5e6);
    expect(c.short!.notionalUsd).toBe(2e6);
    expect(c.biggestShort!.notionalUsd).toBe(9e6);
  });
});

describe("sweep state machine", () => {
  const ring = (vals: Array<[number, number]>): OiPoint[] => vals.map(([t, oi]) => ({ t, oi }));
  test("a → b → c on a short pocket: squeeze through the far edge, OI reset with flat funding, close back under", () => {
    let m = stepSweep(undefined, shortZone, { now: T0, bars15m: flat15(T0 - 4 * H, 16, 61_500), bars1h: [], ring: [], fundingApr: 5 }).machine;
    // The squeeze bar: opens under 63,400, wicks to 63,900.
    const sq = bar(T0 + 15 * M, 62_900, 63_900, 62_800, 63_500);
    const r1 = ring([[T0 - 2 * H, 100], [T0, 104], [T0 + 15 * M, 103]]);
    let s = stepSweep(m, shortZone, { now: T0 + 20 * M, bars15m: [...flat15(T0 - 4 * H, 16, 61_500), bar(T0, 62_000, 62_900, 61_900, 62_900), sq], bars1h: [], ring: r1, fundingApr: 5 });
    expect(s.done).toEqual(["a"]);
    expect(s.flags).toMatchObject({ a: true, b: false, c: false, extreme: 63_900 });
    expect(s.flags.overshootPct).toBeCloseTo(0.79, 1);
    // OI falls 4.8% from the 104 peak, funding flat: b.
    s = stepSweep(s.machine, shortZone, { now: T0 + 50 * M, bars15m: [sq, bar(T0 + 30 * M, 63_500, 63_600, 62_600, 62_700)], bars1h: [], ring: [...r1, { t: T0 + 45 * M, oi: 99 }], fundingApr: 3 });
    expect(s.done).toEqual(["b"]);
    // A 15m close under 62,200: c, and the pattern is complete.
    s = stepSweep(s.machine, shortZone, { now: T0 + 65 * M, bars15m: [sq, bar(T0 + 30 * M, 63_500, 63_600, 62_600, 62_700), bar(T0 + 45 * M, 62_700, 62_750, 61_900, 62_000)], bars1h: [], ring: [...r1, { t: T0 + 45 * M, oi: 99 }], fundingApr: 3 });
    expect(s.done).toEqual(["c", "abc"]);
    expect(s.flags).toMatchObject({ a: true, b: true, c: true });
    m = s.machine;
    // Nothing repeats on the next tick.
    expect(stepSweep(m, shortZone, { now: T0 + 70 * M, bars15m: [bar(T0 + 60 * M, 62_000, 62_100, 61_800, 61_900)], bars1h: [], ring: [], fundingApr: 3 }).done).toEqual([]);
  });
  test("no b while funding is hot", () => {
    const m = stepSweep(undefined, longZone, { now: T0, bars15m: [], bars1h: [], ring: [], fundingApr: 0 }).machine;
    const fl = bar(T0 + 15 * M, 57_100, 57_200, 56_500, 56_800);
    const s = stepSweep(m, longZone, { now: T0 + 20 * M, bars15m: [fl], bars1h: [], ring: [{ t: T0, oi: 100 }, { t: T0 + 20 * M, oi: 90 }], fundingApr: 25 });
    expect(s.done).toEqual(["a"]);
    expect(s.flags.b).toBe(false);
    expect(s.flags.oiResetPct).toBe(10);
  });
  test("a zone drawn with price already beyond the far edge does not arm until a fresh cross", () => {
    const m = stepSweep(undefined, shortZone, { now: T0, bars15m: [], bars1h: [], ring: [], fundingApr: 0 }).machine;
    const s = stepSweep(m, shortZone, { now: T0 + 20 * M, bars15m: [bar(T0 + 15 * M, 63_800, 64_000, 63_700, 63_900)], bars1h: [], ring: [], fundingApr: 0 });
    expect(s.done).toEqual([]);
  });
  test("an incomplete sweep expires", () => {
    const m = stepSweep(undefined, longZone, { now: T0, bars15m: [], bars1h: [], ring: [], fundingApr: 0 }).machine;
    const a = stepSweep(m, longZone, { now: T0 + 20 * M, bars15m: [bar(T0 + 15 * M, 57_100, 57_200, 56_500, 56_600)], bars1h: [], ring: [], fundingApr: 0 });
    const later = stepSweep(a.machine, longZone, { now: T0 + 15 * M + SWEEP.expireMs + M, bars15m: [], bars1h: [], ring: [], fundingApr: 0 });
    expect(later.flags.a).toBe(false);
  });
});

const snap = (over: Partial<CoinSnapshot> = {}): CoinSnapshot => ({
  coin: "BTC",
  t: new Date(T0).toISOString(),
  mark: 61_600,
  chg: { m15: 0.1, h1: 0.5, h4: 1, h24: 2 },
  atrPct: { h1: 0.6, d1: 3 },
  z: { m15: 0.3, h1: 0.4 },
  funding: { hl: 5, binance: 4, bybit: 6, okx: 5, spread: 2 },
  oi: { hlCoins: 30_000, hlUsd: 1.8e9, hl: { h1: null, h4: null, h24: null }, cex: null, h1: 0.5, h4: 1, h24: 2 },
  longShort: { binanceAccounts: 1.2, binanceTop: 1.1, bybitAccounts: 1.3 },
  takerBuyPct: { h1: 50, h4: 50 },
  liq: null,
  clusters: { tracked: null, estimated: null },
  zones: [zoneRead(shortZone, 61_600)],
  sweeps: [],
  levelSweep: null,
  ...over,
});

describe("triggers", () => {
  test("edge fires once per approach and re-arms after price leaves 2%", () => {
    const st = emptyWatchState();
    const near = dedupe(coinCandidates(snap(), {}, st), st, T0);
    expect(near.map((e) => e.kind)).toEqual(["edge"]);
    expect(dedupe(coinCandidates(snap(), {}, st), st, T0 + 5 * M)).toEqual([]);
    const away = snap({ mark: 60_500, zones: [zoneRead(shortZone, 60_500)] });
    dedupe(coinCandidates(away, {}, st), st, T0 + 40 * M);
    expect(dedupe(coinCandidates(snap(), {}, st), st, T0 + 45 * M).map((e) => e.kind)).toEqual(["edge"]);
  });
  test("OI drop: medium at 4%, high at 10%, cooled down for 2h", () => {
    const st = emptyWatchState();
    const z = [zoneRead(shortZone, 50_000)];
    const e1 = dedupe(coinCandidates(snap({ zones: z, oi: { ...snap().oi, h1: -4.5 } }), {}, st), st, T0);
    expect(e1.map((e) => [e.kind, e.severity])).toEqual([["oi_drop", "medium"]]);
    expect(dedupe(coinCandidates(snap({ zones: z, oi: { ...snap().oi, h1: -5 } }), {}, st), st, T0 + H)).toEqual([]);
    const e3 = dedupe(coinCandidates(snap({ zones: z, oi: { ...snap().oi, h4: -11 } }), {}, st), st, T0 + H);
    expect(e3.map((e) => e.severity)).toEqual(["high"]);
    expect(dedupe(coinCandidates(snap({ zones: z, oi: { ...snap().oi, h1: -5 } }), {}, st), st, T0 + 2 * H + M).length).toBe(1);
  });
  test("funding, 2σ move and a one-sided liquidation burst", () => {
    const st = emptyWatchState();
    const s = snap({
      zones: [],
      funding: { ...snap().funding, hl: -120 },
      z: { m15: -3.2, h1: 1 },
      liq: { venue: "okx", long1h: 1_500_000, short1h: 100_000, long4h: 0, short4h: 0, windowMin: 60 },
    });
    const ev = dedupe(coinCandidates(s, {}, st), st, T0);
    expect(ev.map((e) => `${e.kind}:${e.severity}`).sort()).toEqual(["funding_extreme:high", "liq_burst:medium", "move_2sigma:high"]);
    expect(ev[0]!.severity).toBe("high");
  });
  test("sweep steps become events, abc is high", () => {
    const st = emptyWatchState();
    const flags = { zoneId: "inner-top", side: "short" as const, a: true, b: true, c: true, armedAt: T0, extreme: 63_900, overshootPct: 0.8, oiResetPct: 4.8 };
    const ev = dedupe(coinCandidates(snap({ zones: [], sweeps: [flags] }), { "inner-top": ["c", "abc"] }, st), st, T0);
    expect(ev.map((e) => `${e.kind}:${e.severity}`)).toEqual(["sweep_c:high", "sweep_abc:high"]);
  });
  test("a line fires once per closed bar beyond it", () => {
    const st = emptyWatchState();
    const end = Date.UTC(2026, 10, 23);
    const bars = Array.from({ length: 24 }, (_, i) => bar(end - 24 * H + i * H, 65_000, 66_500, 64_800, i === 23 ? 66_300 : 65_500));
    const closed = lastClosed(bars, end + 5 * M);
    expect(closed["1d"]!.c).toBe(66_300);
    const lines = [{ id: "bull-66k", coin: "BTC", label: "66K bull marker", px: 66_000, when: "close_above" as const, tf: "1d" as const }];
    expect(dedupe(lineCandidates(lines, "BTC", closed), st, end + 5 * M).map((e) => e.kind)).toEqual(["line_close"]);
    expect(dedupe(lineCandidates(lines, "BTC", lastClosed(bars, end + 10 * M)), st, end + 10 * M)).toEqual([]);
    expect(lastClosed(bars, end + 45 * M)["1d"]).toBeNull();
  });
});

describe("wake", () => {
  const cfg = wakeConfig({});
  const ev = (severity: RadarEvent["severity"]): RadarEvent => ({ id: "x", t: new Date(T0).toISOString(), coin: "BTC", kind: "sweep_abc", severity, text: "t", facts: {} });
  test("quiet 23:00–09:00 Atlantic/Canary", () => {
    expect(isQuiet(Date.UTC(2026, 10, 22, 23, 30), cfg)).toBe(true);
    expect(isQuiet(Date.UTC(2026, 10, 22, 8, 59), cfg)).toBe(true);
    expect(isQuiet(Date.UTC(2026, 10, 22, 9, 0), cfg)).toBe(false);
    // Summer time: 08:30 UTC is 09:30 in the Canaries.
    expect(isQuiet(Date.UTC(2026, 6, 1, 8, 30), cfg)).toBe(false);
  });
  test("only at or above the severity, outside quiet hours, not twice inside the gap", () => {
    expect(wakeDecision([ev("medium")], T0, undefined, cfg).wake).toEqual([]);
    expect(wakeDecision([ev("high")], T0, undefined, cfg).wake.length).toBe(1);
    expect(wakeDecision([ev("high")], T0, T0 - 10 * M, cfg).reason).toContain("gap");
    expect(wakeDecision([ev("high")], Date.UTC(2026, 10, 22, 2), undefined, cfg).reason).toBe("quiet hours");
  });
  test("wake text: a header line, then JSON", () => {
    const [head, , json] = wakeText([ev("high")], { BTC: snap() }, "now").split("\n");
    expect(head).toBe("radar now: high sweep_abc BTC");
    expect(JSON.parse(json!).coins.BTC.mark).toBe(61_600);
  });
});

describe("zones file and publishing", () => {
  test("parseZones keeps good entries and names the dropped ones", () => {
    const { file, dropped } = parseZones(
      JSON.stringify({
        updatedAt: "2026-11-22T16:30:00Z",
        zones: [shortZone, { ...longZone, order: { entry: 55_300, stop: 54_500, target: 57_700, size: 0.025 } }, { id: "bad", coin: "BTC", label: "x", lo: 2, hi: 1, side: "long" }],
        lines: [{ id: "bear", coin: "BTC", label: "range floor", px: 53_700, when: "close_below", tf: "1d" }, { id: "nope", coin: "BTC", label: "x", px: 1, when: "touch", tf: "1d" }],
      }),
    );
    expect(file.zones.map((z) => z.id)).toEqual(["inner-top", "long-57k"]);
    expect(file.zones[1]!.order).toEqual({ entry: 55_300, stop: 54_500, target: 57_700, size: 0.025 });
    expect(file.lines!.map((l) => l.id)).toEqual(["bear"]);
    expect(dropped).toEqual(["zone bad", "line nope"]);
  });
  test("rollEvents keeps 7 days, newest first", () => {
    const old: RadarEvent = { id: "o", t: new Date(T0 - 8 * 24 * H).toISOString(), coin: "BTC", kind: "edge", severity: "low", text: "", facts: {} };
    const keep: RadarEvent = { ...old, id: "k", t: new Date(T0 - H).toISOString() };
    const fresh: RadarEvent = { ...old, id: "f", t: new Date(T0).toISOString() };
    expect(rollEvents([keep, old], [fresh], T0).map((e) => e.id)).toEqual(["f", "k"]);
  });
  test("publishFiles makes one parentless commit and force-moves the data branch", async () => {
    const calls: Array<{ url: string; method: string; body: any }> = [];
    const f = (async (url: string, init: RequestInit) => {
      const body = init.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, method: init.method ?? "GET", body });
      const ok = (status: number, j: unknown) => new Response(JSON.stringify(j), { status });
      if (url.endsWith("/git/trees")) return ok(201, { sha: "tree1" });
      if (url.endsWith("/git/commits")) return ok(201, { sha: "c1" });
      if (url.includes("/git/refs/heads/radar-data")) return ok(422, { message: "Reference does not exist" });
      if (url.endsWith("/git/refs")) return ok(201, {});
      return ok(404, {});
    }) as unknown as typeof fetch;
    const sha = await publishFiles({ repo: "kygura/tradespace", token: "t", dataBranch: "radar-data", controlBranch: "radar-control" }, { "radar/latest.json": "{}" }, "radar test", f);
    expect(sha).toBe("c1");
    expect(calls[1]!.body.parents).toEqual([]);
    expect(calls[2]!.body).toEqual({ sha: "c1", force: true });
    expect(calls[3]!.body).toEqual({ ref: "refs/heads/radar-data", sha: "c1" });
  });
});

describe("control branch", () => {
  const cfg = { repo: "kygura/tradespace", token: "t", dataBranch: "radar-data", controlBranch: "radar-control" };
  test("creates radar-control from the default branch when missing", async () => {
    const calls: Array<{ url: string; method: string; body: any }> = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : null });
      const ok = (status: number, j: unknown) => new Response(JSON.stringify(j), { status });
      if (url.endsWith("/git/ref/heads/radar-control")) return ok(404, {});
      if (url.endsWith("/repos/kygura/tradespace")) return ok(200, { default_branch: "main" });
      if (url.endsWith("/git/ref/heads/main")) return ok(200, { object: { sha: "m1" } });
      if (url.endsWith("/git/refs")) return ok(201, {});
      return ok(500, {});
    }) as unknown as typeof fetch;
    expect(await ensureBranch(cfg, "radar-control", f)).toBe("created");
    expect(calls.at(-1)!.body).toEqual({ ref: "refs/heads/radar-control", sha: "m1" });
  });
  test("leaves an existing branch alone", async () => {
    let n = 0;
    const f = (async () => (n++, new Response(JSON.stringify({ object: { sha: "x" } }), { status: 200 }))) as unknown as typeof fetch;
    expect(await ensureBranch(cfg, "radar-control", f)).toBe("exists");
    expect(n).toBe(1);
  });
});

describe("tick", () => {
  test("from raw data to snapshot, events and next state", () => {
    const now = T0 + 20 * M;
    const raw: CoinRaw = {
      coin: "BTC",
      mark: 61_700,
      hlOi: 30_000,
      hlFundingHourly: 0.0000057,
      bars15m: flat15(T0 - 24 * H, 97, 61_700),
      bars1h: Array.from({ length: 48 }, (_, i) => bar(T0 - 48 * H + i * H, 61_000, 61_200, 60_900, 61_100)),
      funding: { binance: 4, bybit: 5, okx: null },
      cexOi: { venue: "binance", points: [{ t: now - H, oi: 100 }, { t: now, oi: 95 }] },
      cexOi1h: null,
      longShort: { binanceAccounts: 1.2, binanceTop: null, bybitAccounts: null },
      taker: [{ t: now - 10 * M, buy: 3, sell: 1 }],
      liq: null,
      tracked: null,
    };
    const t = tick([raw], { zones: [shortZone], lines: [] }, emptyWatchState(), now);
    const s = t.coins.BTC!;
    expect(s.funding.hl).toBeCloseTo(4.99, 1);
    expect(s.oi.h1).toBe(-5); // no HL history yet, so the CEX reading
    expect(s.takerBuyPct.h1).toBe(75);
    expect(s.sweeps[0]).toMatchObject({ zoneId: "inner-top", a: false });
    expect(t.events.map((e) => e.kind).sort()).toEqual(["edge", "oi_drop"]);
    expect(t.state.hlOi.BTC).toEqual([{ t: now, oi: 30_000 }]);
    expect(t.state.sweeps["BTC|inner-top"]).toBeDefined();
    // Removing the zone drops its machine.
    expect(tick([raw], { zones: [], lines: [] }, t.state, now + 5 * M).state.sweeps["BTC|inner-top"]).toBeUndefined();
  });
  test("a coin cooling down after a stop-out keeps its events but never wakes", () => {
    const now = T0 + 20 * M;
    const raw: CoinRaw = {
      coin: "BTC", mark: 61_700, hlOi: 30_000, hlFundingHourly: 0, bars15m: flat15(T0 - 24 * H, 97, 61_700), bars1h: [],
      funding: { binance: null, bybit: null, okx: null }, cexOi: null, cexOi1h: null,
      longShort: { binanceAccounts: null, binanceTop: null, bybitAccounts: null }, taker: null, liq: null, tracked: null,
    };
    const cd = { coins: [{ pair: "BTC", until: new Date(now + 2 * H).toISOString(), tradeId: "t1" }], day: null };
    const t = tick([raw], { zones: [shortZone], lines: [] }, emptyWatchState(), now, { cooldown: cd });
    expect(t.events[0]!.blockedBy![0]).toContain("cooling down");
    const high = { ...t.events[0]!, severity: "high" as const };
    expect(wakeDecision([high], now, undefined, wakeConfig({})).reason).toBe("coin cooling down after a stop-out");
    expect(tick([raw], { zones: [shortZone], lines: [] }, emptyWatchState(), now).events[0]!.blockedBy).toBeUndefined();
  });
  test("thresholds stay where the plan set them", () => {
    expect([TRIGGERS.edgePct, TRIGGERS.oiDropPct, TRIGGERS.oiDropHighPct, SWEEP.resetPct]).toEqual([1, 4, 10, 4]);
  });
});

describe("calm push", () => {
  test("the watch's ntfy push is default priority with no tags; the scan's is unchanged", async () => {
    const { notify } = await import("../src/notify.ts");
    const seen: Array<Record<string, string>> = [];
    const f = (async (_u: string, init: RequestInit) => {
      seen.push(init.headers as Record<string, string>);
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch;
    await notify("t", "b", { NTFY_TOPIC: "x" }, f, { priority: "3", tags: "" });
    await notify("t", "b", { NTFY_TOPIC: "x" }, f);
    expect(seen[0]).toMatchObject({ Priority: "3" });
    expect(seen[0]!.Tags).toBeUndefined();
    expect(seen[1]).toMatchObject({ Priority: "4", Tags: "chart_with_upwards_trend" });
  });
});

describe("config without a deploy", () => {
  const { parseConfig, parseProfiles, configView } = require("../src/watch/config.ts") as typeof import("../src/watch/config.ts");
  test("radar/config.json overrides thresholds, cooldowns, the sweep and the wake; bad values are named and dropped", () => {
    const { config, dropped } = parseConfig(
      JSON.stringify({
        triggers: { edgePct: 0.6, edgeAtr: 1.5, oiDropPct: 3, moveZ: 0.01, cooldownMin: { oi_drop: 60, nope: 5 } },
        sweep: { resetPct: 3, expireHours: 6, bogus: 1 },
        wake: { minSeverity: "medium", quiet: null, minGapMin: 10 },
      }),
    );
    expect(config.triggers).toMatchObject({ edgePct: 0.6, edgeAtr: 1.5, oiDropPct: 3, moveZ: 2 });
    expect(config.triggers.cooldownMs.oi_drop).toBe(60 * M);
    expect(config.sweep).toMatchObject({ resetPct: 3, expireMs: 6 * H });
    expect(config.wake).toEqual({ minSeverity: "medium", quiet: null, minGapMin: 10 });
    expect(dropped).toEqual(["triggers.moveZ", "triggers.cooldownMin.nope", "sweep.bogus"]);
    expect(configView(config).triggers.cooldownMin.oi_drop).toBe(60);
    // The defaults themselves are untouched.
    expect(TRIGGERS.oiDropPct).toBe(4);
  });
  test("the wake from config.json wins over env, and null quiet means none", () => {
    const { config } = parseConfig(JSON.stringify({ wake: { minSeverity: "medium", quiet: null } }));
    const cfg = wakeConfig({ RADAR_WAKE_SEVERITY: "high", RADAR_QUIET: "23:00-09:00" }, config.wake);
    expect(cfg.minSeverity).toBe("medium");
    expect(isQuiet(Date.UTC(2026, 10, 22, 2), cfg)).toBe(false);
  });
  test("edge distance in ATRs follows volatility", () => {
    const { config } = parseConfig(JSON.stringify({ triggers: { edgeAtr: 2 } }));
    const st = emptyWatchState();
    // 1.01% away; 2 × 0.6% ATR = 1.2% band: fires. With 0.4% ATR (0.8% band) it would not.
    expect(coinCandidates(snap(), {}, st, config.triggers).map((e) => e.kind)).toEqual(["edge"]);
    expect(coinCandidates(snap({ atrPct: { h1: 0.4, d1: 3 } }), {}, emptyWatchState(), config.triggers)).toEqual([]);
  });
  test("profiles keep any account with an id and a platform, as written", () => {
    const { profiles, dropped } = parseProfiles(
      JSON.stringify({ accounts: [{ id: "breakout-10k", platform: "breakout", size: 10000, riskPctPerTrade: 0.2 }, { platform: "propr" }] }),
    );
    expect(profiles.accounts).toEqual([{ id: "breakout-10k", platform: "breakout", size: 10000, riskPctPerTrade: 0.2 }]);
    expect(dropped).toEqual(["account undefined"]);
  });
});

describe("read API", () => {
  const { createApi } = require("../src/watch/api.ts") as typeof import("../src/watch/api.ts");
  const { historyRows, rollHistory } = require("../src/watch/history.ts") as typeof import("../src/watch/history.ts");
  const now = T0 + 10 * M;
  const ev = (id: string, coin: string, severity: RadarEvent["severity"], at: number): RadarEvent => ({ id, t: new Date(at).toISOString(), coin, kind: "edge", severity, text: "", facts: {} });
  const hist = rollHistory([], historyRows({ BTC: snap(), ETH: { ...snap(), coin: "ETH" } }), T0);
  const api = (token?: string) =>
    createApi(
      { latest: () => ({ generatedAt: new Date(T0).toISOString(), coins: {} }), events: () => [ev("b", "ETH", "high", T0), ev("a", "BTC", "low", T0 - H)], history: () => hist, control: () => ({ zones: [] }) },
      { token, intervalMs: 5 * M, now: () => now },
    );
  const get = (path: string, auth?: string) => api("s3cret")(new Request(`http://x${path}`, auth ? { headers: { authorization: auth } } : {}));
  test("health is open; everything else wants the bearer token, and is off without one", async () => {
    expect(get("/healthz").status).toBe(200);
    expect(api("s3cret")(new Request("http://x/healthz")).status).toBe(200);
    expect(createApi({ latest: () => ({ generatedAt: new Date(T0 - H).toISOString() }), events: () => [], history: () => [], control: () => ({}) }, { token: "t", intervalMs: 5 * M, now: () => now })(new Request("http://x/healthz")).status).toBe(503);
    expect(get("/v1/snapshot").status).toBe(401);
    expect(get("/v1/snapshot", "Bearer wrong").status).toBe(401);
    expect(get("/v1/snapshot", "Bearer s3cret").status).toBe(200);
    expect(api(undefined)(new Request("http://x/v1/snapshot", { headers: { authorization: "Bearer x" } })).status).toBe(503);
    expect(api("s3cret")(new Request("http://x/v1/snapshot", { method: "POST" })).status).toBe(405);
  });
  test("events filter by time, coin and severity; history by coin", async () => {
    const r = await get(`/v1/events?min=medium`, "Bearer s3cret").json();
    expect(r.events.map((e: RadarEvent) => e.id)).toEqual(["b"]);
    const r2 = await get(`/v1/events?coin=btc&since=${new Date(T0 - 2 * H).toISOString()}`, "Bearer s3cret").json();
    expect(r2.events.map((e: RadarEvent) => e.id)).toEqual(["a"]);
    const h = await get("/v1/history?coin=ETH&hours=1", "Bearer s3cret").json();
    expect(h.rows.map((x: { coin: string }) => x.coin)).toEqual(["ETH"]);
  });
});
