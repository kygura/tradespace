import { describe, expect, test } from "bun:test";
import type { Bar, OiPoint } from "../src/types.ts";
import { bucketBounds, bucketIndex, clustersOf, estimateMap, liqPx } from "../src/watch/clusters.ts";
import { pctChange, pushRing, zoneRead } from "../src/watch/measure.ts";
import { parseZones, rollEvents, signalPath, writeSignal } from "../src/watch/publish.ts";
import { tick } from "../src/watch/run.ts";
import { stepSweep, SWEEP } from "../src/watch/sweep.ts";
import { coinCandidates, dedupe, lastClosed, lineCandidates, TRIGGERS } from "../src/watch/triggers.ts";
import { emptyWatchState, type CoinRaw, type CoinSnapshot, type RadarEvent, type Zone } from "../src/watch/types.ts";
import { DEFAULT_ROUTINE_URL, isQuiet, queueWake, routineTarget, wake, wakeConfig, wakeText } from "../src/watch/wake.ts";
import { toQueued } from "../src/watch/queue.ts";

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
  const q = (severity: RadarEvent["severity"]) => toQueued({ event: ev(severity), asset: null, snapshot: snap(), narratives: [], generatedAt: "now" });
  test("wake text: a header line, one line per signal with its id, then the flags and ids as JSON", () => {
    const lines = wakeText({ batch: [q("high")], quiet: true, idle: false, reason: "high signal" }, "now").split("\n");
    expect(lines[0]).toBe("radar now: 1 unreviewed signal(s), quiet hours (high signal)");
    expect(lines[1]).toBe("2026-11-22T120000-BTC-sweep_abc · high sweep_abc BTC · t");
    expect(JSON.parse(lines.at(-1)!)).toEqual({ generatedAt: "now", quiet: true, idle: false, reason: "high signal", ids: ["2026-11-22T120000-BTC-sweep_abc"] });
  });
  test("it targets the tradespace events routine with the scan's token unless told otherwise", async () => {
    expect(routineTarget({})).toEqual({ url: DEFAULT_ROUTINE_URL, token: null });
    expect(DEFAULT_ROUTINE_URL).toContain("trig_01XYmgZ4MZWToa4JgpNrBtFn");
    expect(routineTarget({ CLAUDE_ROUTINE_TOKEN: "c" }).token).toBe("c");
    expect(routineTarget({ CLAUDE_ROUTINE_TOKEN: "c", RADAR_ROUTINE_TOKEN: "r" }).token).toBe("c");
    expect(routineTarget({ RADAR_ROUTINE_TOKEN: "r" }).token).toBe("r");
    const sent: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const pushes: string[] = [];
    const f = (async (url: string, init: RequestInit) => {
      if (url.includes("anthropic")) sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      else pushes.push(url);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const call = queueWake([q("high")], T0, undefined, cfg);
    const r = await wake(call, "now", { CLAUDE_ROUTINE_TOKEN: "tok", NTFY_TOPIC: "t" }, f);
    expect(r.routine).toBe("sent");
    expect(sent[0]!.url).toBe(DEFAULT_ROUTINE_URL);
    expect(sent[0]!.headers.authorization).toBe("Bearer tok");
    expect(sent[0]!.body.text).toContain("2026-11-22T120000-BTC-sweep_abc");
    expect(pushes.length).toBe(1);
    // Quiet hours: the routine is woken (flagged), the watch's own push is held.
    expect((await wake({ ...call, quiet: true }, "now", { CLAUDE_ROUTINE_TOKEN: "tok", NTFY_TOPIC: "t" }, f)).ntfy).toContain("skipped");
    expect(pushes.length).toBe(1);
    expect((await wake(call, "now", {}, f)).routine).toContain("skipped");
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
  test("a signal is one timestamped file under signals/, never overwritten", async () => {
    const e = { t: "2026-11-23T15:12:07.000Z", coin: "BTC", kind: "edge" as const };
    expect(signalPath(e)).toBe("signals/2026-11-23/151207-BTC-edge.json");
    const calls: Array<{ url: string; method: string; body: any }> = [];
    let status = 201;
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? "GET", body: JSON.parse(String(init.body)) });
      return new Response("{}", { status });
    }) as unknown as typeof fetch;
    const cfg = { repo: "kygura/tradespace", token: "t", branch: "main", dir: "signals" };
    expect(await writeSignal(cfg, signalPath(e), '{"a":1}', "signal: high edge BTC", f)).toBe("written");
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.url).toBe("https://api.github.com/repos/kygura/tradespace/contents/signals/2026-11-23/151207-BTC-edge.json");
    expect(calls[0]!.body.branch).toBe("main");
    expect(calls[0]!.body.sha).toBeUndefined();
    expect(Buffer.from(calls[0]!.body.content, "base64").toString()).toBe('{"a":1}');
    status = 422;
    expect(await writeSignal(cfg, signalPath(e), "{}", "again", f)).toBe("exists");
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
    const high = toQueued({ event: { ...t.events[0]!, severity: "high" as const }, asset: null, snapshot: null, narratives: [], generatedAt: "" });
    expect(high.blocked).toBe(true);
    expect(queueWake([high], now, now - H, wakeConfig({})).reason).toBe("only signals on coins cooling down after a stop-out");
    expect(tick([raw], { zones: [shortZone], lines: [] }, emptyWatchState(), now).events[0]!.blockedBy).toBeUndefined();
  });
  test("events carry the open narratives on their asset, and crowding against one fires", () => {
    const now = T0 + 20 * M;
    const raw: CoinRaw = {
      coin: "BTC", mark: 61_700, hlOi: 30_000, hlFundingHourly: -0.00002, bars15m: flat15(T0 - 24 * H, 97, 61_700), bars1h: [],
      funding: { binance: null, bybit: null, okx: null }, cexOi: null, cexOi1h: null,
      longShort: { binanceAccounts: 0.7, binanceTop: null, bybitAccounts: null }, taker: null, liq: null, tracked: null,
    };
    const n = { slug: "cut", title: "Fed cut", status: "open" as const, outcome: "cut", odds: 0.9, assets: [{ symbol: "BTC", ifYes: "up" as const }], expectedBy: new Date(now + 24 * H).toISOString(), tells: [], history: [] };
    const t = tick([raw], { zones: [shortZone], lines: [] }, emptyWatchState(), now, { narratives: [n] });
    const edge = t.events.find((e) => e.kind === "edge")!;
    expect(edge).toMatchObject({ alignment: "against", narratives: [{ slug: "cut", expected: "up", alignment: "against" }] });
    expect(t.events.find((e) => e.kind === "narrative_crowded")).toMatchObject({ side: "long", severity: "high", alignment: "with" });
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
  test("the repo's own profiles parse whole, with the plan path", async () => {
    const text = await Bun.file(new URL("../radar/profiles.json", import.meta.url)).text();
    const { profiles, dropped } = parseProfiles(text);
    expect(dropped).toEqual([]);
    expect(profiles.plan).toBe("docs/account-plan.md");
    expect(profiles.accounts.map((a) => a.platform).sort()).toEqual(["breakout", "propr"]);
  });
});

describe("smoke", () => {
  test("writes one SMOKE file and fires the routine with a test text", async () => {
    const { smoke } = await import("../src/watch/smoke.ts");
    const calls: { url: string; body: string }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? "") });
      return new Response("{}", { status: String(url).includes("/contents/") ? 201 : 200 });
    }) as unknown as typeof fetch;
    const r = await smoke({ RADAR_GITHUB_TOKEN: "gh", CLAUDE_ROUTINE_TOKEN: "rt", RADAR_PUBLISH_GIT: "1" }, f, Date.parse("2026-11-23T16:05:09Z"));
    expect(r.ok).toBe(true);
    expect(r.file).toBe("written signals/2026-11-23/160509-SMOKE-smoke.json");
    expect(calls[0]!.url).toContain("/repos/kygura/tradespace/contents/signals/2026-11-23/160509-SMOKE-smoke.json");
    expect(calls[1]!.url).toBe(DEFAULT_ROUTINE_URL);
    expect(JSON.parse(calls[1]!.body).text).toContain("SMOKE TEST");
  });

  test("without RADAR_PUBLISH_GIT=1 it writes no file and only fires the routine", async () => {
    const { smoke } = await import("../src/watch/smoke.ts");
    const urls: string[] = [];
    const f = (async (url: string) => (urls.push(String(url)), new Response("{}"))) as unknown as typeof fetch;
    const r = await smoke({ RADAR_GITHUB_TOKEN: "gh", CLAUDE_ROUTINE_TOKEN: "rt" }, f);
    expect([r.ok, r.file, urls]).toEqual([true, "skipped (RADAR_PUBLISH_GIT is not 1)", [DEFAULT_ROUTINE_URL]]);
  });

  test("fails without tokens", async () => {
    const { smoke } = await import("../src/watch/smoke.ts");
    const r = await smoke({}, (async () => new Response("{}")) as unknown as typeof fetch);
    expect(r.ok).toBe(false);
    expect(r.routine).toContain("skipped");
  });
});
