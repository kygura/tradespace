import { describe, expect, test } from "bun:test";
import type { Bar, OiPoint } from "../src/types.ts";
import { bucketBounds, bucketIndex, clustersOf, estimateMap, liqPx } from "../src/watch/clusters.ts";
import { crowdOf, movesOf, nyOffset, pctChange, priorSessionClose, pushRing, sessionOf, zoneRead } from "../src/watch/measure.ts";
import { rollEvents, signalPath, writeSignal } from "../src/watch/publish.ts";
import { tick } from "../src/watch/run.ts";
import { addLine, LINES_KEY, readLines, removeLine } from "../src/watch/lines.ts";
import { setupZones, type ZoneSetup } from "../src/watch/zones.ts";
import { stepSweep, SWEEP } from "../src/watch/sweep.ts";
import { coinCandidates, dedupe, lastClosed, lineCandidates, TRIGGERS } from "../src/watch/triggers.ts";
import { emptyWatchState, type CoinRaw, type CoinSnapshot, type RadarEvent, type Zone } from "../src/watch/types.ts";
import { DEFAULT_ROUTINE_URL, isQuiet, queueWake, routineTarget, wake, wakeConfig, wakeText, withDeskPicture } from "../src/watch/wake.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { createApp } from "../src/journal/app.ts";
import { KeyStore } from "../src/core/auth.ts";
import { appendItems, deskItem, readQueue, toQueued } from "../src/watch/queue.ts";
import { marketsOf, sessionCoins } from "../src/watch/assets.ts";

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
  /** A week of hourly OI wobbling about 1%: a 4h drop near 5% is far outside it. */
  const oiWeek: OiPoint[] = Array.from({ length: 168 }, (_, k) => ({ t: T0 - (168 - k) * H, oi: 100 + Math.sin(k * 1.7) }));
  test("a → b → c on a short pocket: squeeze through the far edge, OI reset with flat funding, close back under", () => {
    let m = stepSweep(undefined, shortZone, { now: T0, bars15m: flat15(T0 - 4 * H, 16, 61_500), bars1h: [], ring: [], oi1h: oiWeek, fundingLean: 0 }).machine;
    // The squeeze bar: opens under 63,400, wicks to 63,900.
    const sq = bar(T0 + 15 * M, 62_900, 63_900, 62_800, 63_500);
    const r1 = ring([[T0 - 2 * H, 100], [T0, 104], [T0 + 15 * M, 103]]);
    let s = stepSweep(m, shortZone, { now: T0 + 20 * M, bars15m: [...flat15(T0 - 4 * H, 16, 61_500), bar(T0, 62_000, 62_900, 61_900, 62_900), sq], bars1h: [], ring: r1, oi1h: oiWeek, fundingLean: 0 });
    expect(s.done).toEqual(["a"]);
    expect(s.flags).toMatchObject({ a: true, b: false, c: false, extreme: 63_900 });
    expect(s.flags.overshootPct).toBeCloseTo(0.79, 1);
    // OI falls 4.8% from the 104 peak, funding flat: b.
    s = stepSweep(s.machine, shortZone, { now: T0 + 50 * M, bars15m: [sq, bar(T0 + 30 * M, 63_500, 63_600, 62_600, 62_700)], bars1h: [], ring: [...r1, { t: T0 + 45 * M, oi: 99 }], oi1h: oiWeek, fundingLean: 0 });
    expect(s.done).toEqual(["b"]);
    // A 15m close under 62,200: c, and the pattern is complete.
    s = stepSweep(s.machine, shortZone, { now: T0 + 65 * M, bars15m: [sq, bar(T0 + 30 * M, 63_500, 63_600, 62_600, 62_700), bar(T0 + 45 * M, 62_700, 62_750, 61_900, 62_000)], bars1h: [], ring: [...r1, { t: T0 + 45 * M, oi: 99 }], oi1h: oiWeek, fundingLean: 0 });
    expect(s.done).toEqual(["c", "abc"]);
    expect(s.flags).toMatchObject({ a: true, b: true, c: true });
    m = s.machine;
    // Nothing repeats on the next tick.
    expect(stepSweep(m, shortZone, { now: T0 + 70 * M, bars15m: [bar(T0 + 60 * M, 62_000, 62_100, 61_800, 61_900)], bars1h: [], ring: [], oi1h: oiWeek, fundingLean: 0 }).done).toEqual([]);
  });
  test("no b while funding is hot", () => {
    const m = stepSweep(undefined, longZone, { now: T0, bars15m: [], bars1h: [], ring: [], oi1h: oiWeek, fundingLean: 0 }).machine;
    const fl = bar(T0 + 15 * M, 57_100, 57_200, 56_500, 56_800);
    const s = stepSweep(m, longZone, { now: T0 + 20 * M, bars15m: [fl], bars1h: [], ring: [{ t: T0, oi: 100 }, { t: T0 + 20 * M, oi: 90 }], oi1h: oiWeek, fundingLean: 0.03 });
    expect(s.done).toEqual(["a"]);
    expect(s.flags.b).toBe(false);
    expect(s.flags.oiResetPct).toBe(10);
  });
  test("no b when the drop is ordinary for the coin, or its OI history is missing", () => {
    const m = stepSweep(undefined, longZone, { now: T0, bars15m: [], bars1h: [], ring: [], oi1h: null, fundingLean: 0 }).machine;
    const i = { now: T0 + 20 * M, bars15m: [bar(T0 + 15 * M, 57_100, 57_200, 56_500, 56_800)], bars1h: [], ring: [{ t: T0, oi: 100 }, { t: T0 + 20 * M, oi: 95 }], fundingLean: 0 };
    const wild: OiPoint[] = Array.from({ length: 168 }, (_, k) => ({ t: T0 - (168 - k) * H, oi: 100 + 12 * Math.sin(k * 1.7) }));
    expect(stepSweep(m, longZone, { ...i, oi1h: oiWeek }).flags.b).toBe(true);
    expect(stepSweep(m, longZone, { ...i, oi1h: wild }).flags.b).toBe(false);
    expect(stepSweep(m, longZone, { ...i, oi1h: null }).flags.b).toBe(false);
  });
  test("a zone drawn with price already beyond the far edge does not arm until a fresh cross", () => {
    const m = stepSweep(undefined, shortZone, { now: T0, bars15m: [], bars1h: [], ring: [], oi1h: oiWeek, fundingLean: 0 }).machine;
    const s = stepSweep(m, shortZone, { now: T0 + 20 * M, bars15m: [bar(T0 + 15 * M, 63_800, 64_000, 63_700, 63_900)], bars1h: [], ring: [], oi1h: oiWeek, fundingLean: 0 });
    expect(s.done).toEqual([]);
  });
  test("an incomplete sweep expires", () => {
    const m = stepSweep(undefined, longZone, { now: T0, bars15m: [], bars1h: [], ring: [], oi1h: oiWeek, fundingLean: 0 }).machine;
    const a = stepSweep(m, longZone, { now: T0 + 20 * M, bars15m: [bar(T0 + 15 * M, 57_100, 57_200, 56_500, 56_600)], bars1h: [], ring: [], oi1h: oiWeek, fundingLean: 0 });
    const later = stepSweep(a.machine, longZone, { now: T0 + 15 * M + SWEEP.expireMs + M, bars15m: [], bars1h: [], ring: [], oi1h: oiWeek, fundingLean: 0 });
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
  clusters: { estimated: null },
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
  test("OI drop: medium at 3σ of the coin's own, high at 5σ, cooled down for 2h; no history, no event", () => {
    const st = emptyWatchState();
    const z = [zoneRead(shortZone, 50_000)];
    const e1 = dedupe(coinCandidates(snap({ zones: z, oi: { ...snap().oi, h1: -4.5 }, oiZ: { h1: -3.5, h4: null, h24: null } }), {}, st), st, T0);
    expect(e1.map((e) => [e.kind, e.severity])).toEqual([["oi_drop", "medium"]]);
    expect(dedupe(coinCandidates(snap({ zones: z, oi: { ...snap().oi, h1: -5 }, oiZ: { h1: -4, h4: null, h24: null } }), {}, st), st, T0 + H)).toEqual([]);
    expect(coinCandidates(snap({ zones: z, oi: { ...snap().oi, h1: -30 } }), {}, emptyWatchState())).toEqual([]);
    const e3 = dedupe(coinCandidates(snap({ zones: z, oi: { ...snap().oi, h4: -11 }, oiZ: { h1: null, h4: -6, h24: null } }), {}, st), st, T0 + H);
    expect(e3.map((e) => e.severity)).toEqual(["high"]);
    expect(dedupe(coinCandidates(snap({ zones: z, oi: { ...snap().oi, h1: -5 }, oiZ: { h1: -4, h4: null, h24: null } }), {}, st), st, T0 + 2 * H + M).length).toBe(1);
  });
  test("funding, an outsized move and a one-sided liquidation burst", () => {
    const st = emptyWatchState();
    const s = snap({
      zones: [],
      funding: { ...snap().funding, hl: -120 },
      z: { m15: -5.2, h1: 1 },
      liq: { venue: "okx", long1h: 2_500_000, short1h: 100_000, long4h: 0, short4h: 0, windowMin: 60 },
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
});

// ---------- moves vs BTC and crowded_asymmetry ----------

/** Deterministic normal draws (mulberry32 + Box-Muller), so the synthetic tape is the same every run. */
const normals = (seed: number) => {
  let a = seed >>> 0;
  const u = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) + 1) / 4294967297;
  };
  return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
};
const NOW = Date.UTC(2026, 10, 27, 15, 0, 20); // a tick 20 s after the 15:00 close, as the watch runs
const N15 = 45 * 96;
/** 45 days of 15m log returns: BTC's (0.2% a bar), and each coin's as beta × BTC's plus its own noise (0.25%). The last
 * bar has no noise of its own, so it is exactly the market's plus `shock` (BTC's shock reaches every coin by its beta). */
function tape(betas: Record<string, number>, shock: Record<string, number> = {}): Record<string, number[]> {
  const g = normals(7);
  const btc = Array.from({ length: N15 }, () => 0.002 * g());
  const out: Record<string, number[]> = { BTC: btc };
  const last = N15 - 1;
  for (const [coin, beta] of Object.entries(betas)) {
    const own = normals([...coin].reduce((h, ch) => Math.imul(h ^ ch.charCodeAt(0), 16777619), 2166136261));
    out[coin] = btc.map((r, i) => beta * r + (i === last ? 0 : 0.0025 * own()));
  }
  for (const [coin, r] of Object.entries(shock)) {
    if (coin !== "BTC") out[coin]![last]! += r;
  }
  if (shock.BTC) for (const [coin, rets] of Object.entries(out)) rets[last]! += (coin === "BTC" ? 1 : betas[coin]!) * shock.BTC;
  return out;
}
/** A coin's raw from its 15m returns: 15m bars (last 72h) and the 1h bars built from them (45 days), all closed by NOW. */
function rawFrom(coin: string, rets: number[], px0: number, over: Partial<CoinRaw> = {}): CoinRaw {
  const start = Math.floor(NOW / H) * H - N15 * 15 * M;
  let px = px0;
  const b15 = rets.map((r, i) => {
    const o = px;
    px = o * Math.exp(r);
    return bar(start + i * 15 * M, o, Math.max(o, px), Math.min(o, px), px);
  });
  const b1h: Bar[] = [];
  for (let i = 0; i < b15.length; i += 4) {
    const q = b15.slice(i, i + 4);
    b1h.push(bar(q[0]!.t, q[0]!.o, Math.max(...q.map((b) => b.h)), Math.min(...q.map((b) => b.l)), q[3]!.c));
  }
  return {
    coin, mark: px, hlOi: 1_000, hlFundingHourly: 0.0000125, bars15m: b15.slice(-72 * 4), bars1h: b1h,
    funding: { binance: null, bybit: null, okx: null }, cexOi: null, cexOi1h: null,
    longShort: { binanceAccounts: null, binanceTop: null, bybitAccounts: null }, taker: null, liq: null, ...over,
  };
}
const BETAS = { ETH: 1.3, SOL: 1.5, HYPE: 1.2 };
const PX: Record<string, number> = { BTC: 90_000, ETH: 3_000, SOL: 140, HYPE: 30 };
const raws = (t: Record<string, number[]>) => Object.entries(t).map(([c, r]) => rawFrom(c, r, PX[c]!));
const highs = (events: RadarEvent[]) => events.filter((e) => e.severity === "high").map((e) => `${e.coin}:${e.kind}`).sort();

describe("moves vs BTC (hypertrade's price_dislocation residual)", () => {
  test("beta, residual % and residual z land in the snapshot; BTC has none", () => {
    const t = tick(raws(tape(BETAS)), [], emptyWatchState(), NOW);
    for (const [coin, beta] of Object.entries(BETAS)) {
      const m = t.coins[coin]!.moves!;
      expect(m.beta!).toBeGreaterThan(beta - 0.25);
      expect(m.beta!).toBeLessThan(beta + 0.25);
      expect(m.residualZ.h4).not.toBeNull();
      expect(m.residualPct.h72).not.toBeNull();
      expect(m.barResidualZ.h1).not.toBeNull();
    }
    expect(t.coins.BTC!.moves).toMatchObject({ vs: null, beta: null, residualZ: { h4: null }, barResidualZ: { m15: null, h1: null } });
    expect(t.coins.BTC!.moves!.z.h24).not.toBeNull();
  });

  test("a market-wide move across BTC/ETH/SOL/HYPE fires high on BTC only; the alts drop to low", () => {
    const t = tick(raws(tape(BETAS, { BTC: -0.03 })), [], emptyWatchState(), NOW);
    expect(highs(t.events)).toEqual(["BTC:move_2sigma", "BTC:move_2sigma"]);
    const alts = t.events.filter((e) => e.coin !== "BTC" && e.kind === "move_2sigma");
    expect(alts.length).toBeGreaterThanOrEqual(3); // each alt's own z still cleared moveZ
    // The 15m bar is the market's alone: every alt is low there. The 1h bar also holds 45 min of each coin's own noise.
    expect(alts.filter((e) => e.facts.window === "15m").map((e) => e.severity)).toEqual(["low", "low", "low"]);
    expect(alts.some((e) => e.severity === "high")).toBe(false);
    expect(alts[0]!.text).toContain("vs BTC (beta");
    // Before the gate every one of those was high on its own z.
    expect(alts.filter((e) => Math.abs(Number(e.facts.z)) >= TRIGGERS.moveHighZ).length).toBe(alts.length);
  });

  test("an idiosyncratic alt move still fires high, with BTC quiet", () => {
    const t = tick(raws(tape(BETAS, { SOL: -0.04 })), [], emptyWatchState(), NOW);
    expect(highs(t.events)).toEqual(["SOL:move_2sigma", "SOL:move_2sigma"]);
    const e = t.events.find((x) => x.coin === "SOL")!;
    expect(Number(e.facts.zResid)).toBeLessThanOrEqual(-TRIGGERS.moveResidHighZ);
    expect(e.pastCut!).toBeGreaterThan(1);
  });

  test("an alt that moves with the market but harder than its beta says is still its own event", () => {
    const t = tick(raws(tape(BETAS, { BTC: -0.03, HYPE: -0.05 })), [], emptyWatchState(), NOW);
    expect(highs(t.events)).toEqual(["BTC:move_2sigma", "BTC:move_2sigma", "HYPE:move_2sigma", "HYPE:move_2sigma"]);
  });

  test("equities are read net of the equity index: a basket move fires the index, not every name", () => {
    const t = tape(BETAS, { BTC: -0.03 });
    const eq = [rawFrom("XYZ100", t.BTC!, 25_000), rawFrom("NVDA", t.ETH!, 180), rawFrom("META", t.SOL!, 600)];
    expect(marketsOf([...["BTC", "ETH"].map((symbol) => ({ symbol, class: "crypto" as const, venues: [], hl: symbol, cex: true })), ...["XYZ100", "SP500", "NVDA"].map((symbol) => ({ symbol, class: "equity" as const, venues: [], hl: `xyz:${symbol}`, cex: false }))])).toEqual({ BTC: null, ETH: "BTC", XYZ100: null, SP500: "XYZ100", NVDA: "XYZ100" });
    const r = tick(eq, [], emptyWatchState(), NOW, { factors: { XYZ100: null, NVDA: "XYZ100", META: "XYZ100" } });
    expect(highs(r.events)).toEqual(["XYZ100:move_2sigma", "XYZ100:move_2sigma"]);
    expect(r.coins.NVDA!.moves!.vs).toBe("XYZ100");
    expect(r.events.find((e) => e.coin === "NVDA" && e.kind === "move_2sigma")!.text).toContain("vs XYZ100");
  });

  test("without BTC's bars an alt's move is medium at most; a low move does not hold back a later high one", () => {
    const alone = raws(tape(BETAS, { SOL: -0.04 })).filter((r) => r.coin === "SOL");
    expect(tick(alone, [], emptyWatchState(), NOW).events.filter((e) => e.kind !== "range_break").map((e) => e.severity)).toEqual(["medium", "medium"]);
    const st = emptyWatchState();
    const s = (zr: number) => snap({ coin: "ETH", zones: [], z: { m15: null, h1: -5.5 }, moves: { ...movesOf({ bars1h: [], bars15m: [] }, null, NOW, "BTC"), beta: 1.3, barResidualZ: { m15: null, h1: zr } } });
    expect(dedupe(coinCandidates(s(-0.5), {}, st), st, NOW).map((e) => e.severity)).toEqual(["low"]);
    expect(dedupe(coinCandidates(s(-4.5), {}, st), st, NOW + 15 * M).map((e) => e.severity)).toEqual(["high"]);
  });

  test("events of one severity are ranked by how far past their cut they are", () => {
    const st = emptyWatchState();
    const s = snap({ zones: [], funding: { ...snap().funding, hl: 300 }, oi: { ...snap().oi, h1: -10.5 }, oiZ: { h1: -5.25, h4: null, h24: null } });
    const ev = dedupe(coinCandidates(s, {}, st), st, T0);
    expect(ev.map((e) => [e.kind, e.pastCut])).toEqual([["funding_extreme", 2.93], ["oi_drop", 1.05]]);
  });
});

// ---------- equities read by US session ----------

/** Monday 23 Nov 2026, 9:45:20 New York (EST, 14:45:20 UTC): the 9:30 opening 15m bar has just closed. */
const MON_OPEN = Date.UTC(2026, 10, 23, 14, 45, 20);
/** 45 days of 15m log returns for an equity perp that trades around the clock: 0.3% a bar in regular hours, 0.4% in
 * the first half hour, 0.1% on weekday nights and near flat (0.01%, thin volume) at weekends, each a shared index
 * part times `beta` plus the coin's own. The last bar (the opening one) is the index's plus `shock`. */
function sessionTape(beta: number, seed: number, shock: number, index?: number[]): { rets: number[]; vol: number[]; start: number } {
  const start = Math.floor((MON_OPEN - 45 * 24 * H) / H) * H;
  const n = Math.round((MON_OPEN - 20_000 - start) / (15 * M));
  const g = normals(seed);
  const sig = (t: number) => {
    const s = sessionOf(t, 15 * M);
    const local = new Date(t + nyOffset(t)).getUTCDay();
    return local === 0 || local === 6 ? 0.0001 : s === "rth" ? 0.003 : s === "open" ? 0.004 : 0.001;
  };
  const rets = Array.from({ length: n }, (_, i) => {
    const t = start + i * 15 * M;
    const own = i === n - 1 ? shock : sig(t) * g();
    return (index ? beta * index[i]! : 0) + own;
  });
  const vol = Array.from({ length: n }, (_, i) => (sig(start + i * 15 * M) === 0.0001 ? 0.1 : 10));
  return { rets, vol, start };
}
function sessionRaw(coin: string, tape: { rets: number[]; vol: number[]; start: number }, px0: number): CoinRaw {
  let px = px0;
  const b15 = tape.rets.map((r, i) => {
    const o = px;
    px = o * Math.exp(r);
    return { t: tape.start + i * 15 * M, o, h: Math.max(o, px) * 1.0001, l: Math.min(o, px) * 0.9999, c: px, v: tape.vol[i]! };
  });
  const b1h: Bar[] = [];
  for (let i = 0; i + 3 < b15.length; i += 4) {
    const q = b15.slice(i, i + 4);
    if (q[3]!.t + 15 * M <= MON_OPEN) b1h.push({ t: q[0]!.t, o: q[0]!.o, h: Math.max(...q.map((b) => b.h)), l: Math.min(...q.map((b) => b.l)), c: q[3]!.c, v: q.reduce((a, b) => a + b.v, 0) });
  }
  return {
    coin, mark: px, hlOi: 1_000, hlFundingHourly: 0.0000125, bars15m: b15.filter((b) => b.t > MON_OPEN - 72 * H - 15 * M), bars1h: b1h,
    funding: { binance: null, bybit: null, okx: null }, cexOi: null, cexOi1h: null,
    longShort: { binanceAccounts: null, binanceTop: null, bybitAccounts: null }, taker: null, liq: null,
  };
}
/** The index tape: a normal opening (+0.4%, one opening sigma) unless told otherwise. */
const indexTape = (shock = 0.004) => sessionTape(0, 21, shock);

describe("equities read by US session (measure.ts sessionBarZ)", () => {
  test("the clock: New York hours across DST, the opening bars, the prior session close", () => {
    expect(nyOffset(Date.UTC(2026, 6, 1))).toBe(-4 * H);
    expect(nyOffset(Date.UTC(2026, 10, 23))).toBe(-5 * H);
    expect(sessionOf(Date.UTC(2026, 10, 23, 14, 30), 15 * M)).toBe("open"); // 9:30 EST
    expect(sessionOf(Date.UTC(2026, 10, 23, 14, 45), 15 * M)).toBe("open");
    expect(sessionOf(Date.UTC(2026, 10, 23, 14, 15), 15 * M)).toBe("off"); // 9:15, pre-market
    expect(sessionOf(Date.UTC(2026, 10, 23, 14), H)).toBe("open"); // the 9:00 1h bar holds the open
    expect(sessionOf(Date.UTC(2026, 6, 1, 13), H)).toBe("open"); // 9:00 EDT
    expect(sessionOf(Date.UTC(2026, 10, 23, 20, 45), 15 * M)).toBe("rth"); // 15:45
    expect(sessionOf(Date.UTC(2026, 10, 23, 21), 15 * M)).toBe("off"); // 16:00
    expect(sessionOf(Date.UTC(2026, 10, 22, 17), 15 * M)).toBe("off"); // Sunday
    expect(priorSessionClose(Date.UTC(2026, 10, 23, 14, 30))).toBe(Date.UTC(2026, 10, 20, 21)); // Monday's open: Friday 16:00
    expect(priorSessionClose(Date.UTC(2026, 10, 24, 22))).toBe(Date.UTC(2026, 10, 24, 21));
  });

  test("flat weekend bars and a normal open: high on the old read, quiet by session", () => {
    const raw = sessionRaw("XYZ100", indexTape(), 25_000);
    const opts = { factors: { XYZ100: null } };
    // Read against every bar of the last 72h (mostly the flat weekend), the ordinary opening bar is a high.
    const old = tick([raw], [], emptyWatchState(), MON_OPEN, opts);
    expect(Math.abs(old.coins.XYZ100!.z.m15!)).toBeGreaterThan(TRIGGERS.moveHighZ);
    expect(highs(old.events)).toContain("XYZ100:move_2sigma");
    const t = tick([raw], [], emptyWatchState(), MON_OPEN, { ...opts, session: ["XYZ100"] });
    expect(Math.abs(t.coins.XYZ100!.z.m15!)).toBeLessThan(TRIGGERS.moveZ);
    expect(t.coins.XYZ100!.gapPct!.m15).not.toBeNull();
    expect(t.events.filter((e) => e.kind === "move_2sigma")).toEqual([]);
  });

  test("an outsized opening gap fires high, read against earlier openings' gaps", () => {
    const t = tick([sessionRaw("XYZ100", indexTape(0.08), 25_000)], [], emptyWatchState(), MON_OPEN, { factors: { XYZ100: null }, session: ["XYZ100"] });
    const e = t.events.find((x) => x.kind === "move_2sigma" && x.facts.window === "15m")!;
    expect(e.severity).toBe("high");
    expect(Number(e.facts.gapPct)).toBeGreaterThan(8);
    expect(e.text).toContain("opening 15m bar +");
    expect(e.text).toContain("σ of opening gaps");
  });

  test("a name's own opening gap fires high net of its index; the index's gap is the index's high, not the name's", () => {
    const idx = indexTape();
    const index = sessionRaw("XYZ100", idx, 25_000);
    const opts = { factors: { XYZ100: null, NVDA: "XYZ100" }, session: ["XYZ100", "NVDA"] };
    const own = tick([index, sessionRaw("NVDA", sessionTape(1.2, 33, 0.09, idx.rets), 180)], [], emptyWatchState(), MON_OPEN, opts);
    expect(highs(own.events)).toEqual(["NVDA:move_2sigma"]);
    expect(Number(own.events[0]!.facts.zResid)).toBeGreaterThan(TRIGGERS.moveResidHighZ);
    const big = sessionTape(0, 21, 0.08);
    const carried = tick([sessionRaw("XYZ100", big, 25_000), sessionRaw("NVDA", sessionTape(1.2, 34, 0, big.rets), 180)], [], emptyWatchState(), MON_OPEN, opts);
    expect(highs(carried.events)).toEqual(["XYZ100:move_2sigma"]);
    expect(carried.events.find((e) => e.coin === "NVDA" && e.facts.window === "15m")?.severity).not.toBe("high");
  });

  test("crypto is read as before: listing equities by session changes nothing for it", () => {
    const r = raws(tape(BETAS, { SOL: -0.04 }));
    const a = tick(r, [], emptyWatchState(), NOW);
    const b = tick(r, [], emptyWatchState(), NOW, { session: ["NVDA", "XYZ100"] });
    expect(b.events).toEqual(a.events);
    expect(b.coins).toEqual(a.coins);
    expect(a.coins.SOL!.gapPct).toBeUndefined();
    expect(sessionCoins([{ symbol: "BTC", class: "crypto", venues: [], hl: "BTC", cex: true }, { symbol: "NVDA", class: "equity", venues: [], hl: "xyz:NVDA", cex: false }])).toEqual(["NVDA"]);
  });
});

describe("crowded_asymmetry", () => {
  const week = (v: number, n = 168) => Array.from({ length: n }, (_, i) => v * (1 + 0.05 * Math.sin(i)));
  const oiUp = Array.from({ length: 168 }, (_, i) => ({ t: NOW - (168 - i) * H, oi: 1_000 + i }));
  const crowded = (z24h: number, funding = 0.0001) => snap({ zones: [], funding: { ...snap().funding, hl: funding * 24 * 365 * 100 }, crowd: crowdOf(funding, week(0.0000125), oiUp, z24h) });

  test("funding at the top of its week, OI at its high, price flat: fires once against the crowd", () => {
    const st = emptyWatchState();
    const ev = dedupe(coinCandidates(crowded(0.2), {}, st), st, NOW).filter((e) => e.kind === "crowded_asymmetry");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ side: "short", severity: "medium" });
    expect(ev[0]!.text).toContain("100th pctile 7d");
    expect(dedupe(coinCandidates(crowded(0.2), {}, st), st, NOW + 6 * H).filter((e) => e.kind === "crowded_asymmetry")).toEqual([]);
  });
  test("not when price ran with the crowd, nor below the APR bar, nor when OI is off its high", () => {
    const fire = (s: CoinSnapshot) => coinCandidates(s, {}, emptyWatchState()).some((e) => e.kind === "crowded_asymmetry");
    expect(fire(crowded(2))).toBe(false);
    expect(fire(crowded(0, 0.00005))).toBe(false); // 44% APR
    const oiOff = [...oiUp, { t: NOW, oi: 900 }];
    expect(fire(snap({ zones: [], funding: { ...snap().funding, hl: 87.6 }, crowd: crowdOf(0.0001, week(0.0000125), oiOff, 0) }))).toBe(false);
    // Shorts crowded the other way round.
    expect(fire(snap({ zones: [], funding: { ...snap().funding, hl: -87.6 }, crowd: crowdOf(-0.0001, week(0.0000125), oiUp, -0.2) }))).toBe(true);
  });
  test("no reading under 40 hours of funding or OI history", () => {
    expect(crowdOf(0.0001, week(0.0000125, 30), oiUp, 0)).toBeNull();
    expect(crowdOf(0.0001, week(0.0000125), oiUp.slice(-30), 0)).toBeNull();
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
  test("a desk wake carries the desk's snapshot, read back from the store; over the cap it goes first", async () => {
    const kv = new MemoryKv();
    const at = new Date(T0).toISOString();
    const item = deskItem({ id: "dw", kind: "desk_wake", severity: "high", coin: "", at, text: "desk wake (high): Propr 10K: opened short 0.05 BTC", detail: { triggers: [], snapshot: `HELD AT PROPR short 0.05 BTC\n${"x".repeat(4_000)}` } });
    await appendItems(kv, [item], at);
    const stored = (await readQueue(kv)).queue.items;
    expect(wakeText({ batch: stored, quiet: false, idle: false, reason: "desk wake" }, "now")).not.toContain("HELD AT PROPR");
    const batch = await withDeskPicture(kv, stored);
    const text = wakeText({ batch, quiet: false, idle: false, reason: "desk wake" }, "now");
    expect(text).toContain("Desk snapshot of dw:\nHELD AT PROPR short 0.05 BTC");
    expect(JSON.parse(text.split("\n").at(-1)!).ids).toEqual(["dw"]);
    const huge = { ...item, payload: { generatedAt: at, detail: { snapshot: "x".repeat(70_000) } } };
    const cut = wakeText({ batch: [huge], quiet: false, idle: false, reason: "desk wake" }, "now");
    expect(cut).toContain("opened short 0.05 BTC");
    expect(cut).not.toContain("Desk snapshot");
  });
  test("it targets the tradespace events routine with the scan's token unless told otherwise", async () => {
    expect(routineTarget({})).toEqual({ url: DEFAULT_ROUTINE_URL, token: null });
    expect(DEFAULT_ROUTINE_URL).toContain("trig_01J6McQ4byakKC4gqy8p5QmP");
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
    const r = await wake(call, "now", { CLAUDE_ROUTINE_TOKEN: "tok" }, f);
    expect(r.routine).toBe("sent");
    expect(sent[0]!.url).toBe(DEFAULT_ROUTINE_URL);
    expect(sent[0]!.headers.authorization).toBe("Bearer tok");
    expect(sent[0]!.body.text).toContain("2026-11-22T120000-BTC-sweep_abc");
    // The routine's summary is the one push: nothing else is called.
    expect(pushes.length).toBe(0);
    expect((await wake(call, "now", {}, f)).routine).toContain("skipped");
  });
  test("one channel: a wake that did not go calls nothing else, in or out of quiet hours", async () => {
    const other: string[] = [];
    const down = (async (url: string) => {
      if (url.includes("anthropic")) return new Response("no", { status: 500 });
      other.push(url);
      return new Response("{}");
    }) as unknown as typeof fetch;
    const call = queueWake([q("high")], T0, undefined, cfg);
    expect((await wake(call, "now", { CLAUDE_ROUTINE_TOKEN: "tok" }, down)).routine).toStartWith("failed");
    expect((await wake(call, "now", {}, down)).routine).toContain("skipped");
    expect((await wake({ ...call, quiet: true }, "now", { CLAUDE_ROUTINE_TOKEN: "tok" }, down)).routine).toStartWith("failed");
    expect(other).toEqual([]);
  });
});

describe("zones file and publishing", () => {
  describe("price lines", () => {
    const assets = [{ symbol: "BTC", hl: "BTC" }, { symbol: "NVDA", hl: "xyz:NVDA" }];
    const add = { coin: "btc", price: 66_000, when: "close_above", timeframe: "1d", label: "my marker" };

    test("a line fires once per closed bar beyond it, and not for a bar that closed before it was set", () => {
      const st = emptyWatchState();
      const end = Date.UTC(2026, 10, 23);
      const bars = Array.from({ length: 24 }, (_, i) => bar(end - 24 * H + i * H, 65_000, 66_500, 64_800, i === 23 ? 66_300 : 65_500));
      const closed = lastClosed(bars, end + 5 * M);
      expect(closed["1d"]!.c).toBe(66_300);
      const line = (setAt: number) => [{ id: "L1", coin: "BTC", label: "my marker", px: 66_000, when: "close_above" as const, tf: "1d" as const, setAt: new Date(setAt).toISOString(), validUntil: new Date(end + 9 * 24 * H).toISOString() }];
      expect(dedupe(lineCandidates(line(end - H), "BTC", closed), st, end + 5 * M)).toMatchObject([{ kind: "line_close", severity: "high" }]);
      expect(dedupe(lineCandidates(line(end - H), "BTC", lastClosed(bars, end + 10 * M)), st, end + 10 * M)).toEqual([]);
      expect(lineCandidates(line(end + M), "BTC", closed)).toEqual([]);
      expect(lastClosed(bars, end + 45 * M)["1d"]).toBeNull();
    });

    test("the store starts with none; one is added, renewed, removed and ends on its date", async () => {
      const kv = new MemoryKv();
      expect(await readLines(kv, T0)).toEqual([]);
      const l = await addLine(kv, add, assets, T0);
      expect(l).toMatchObject({ coin: "BTC", px: 66_000, tf: "1d", setAt: new Date(T0).toISOString(), validUntil: new Date(T0 + 30 * 24 * H).toISOString() });
      expect((await addLine(kv, { ...add, expires_in_days: 2 }, assets, T0 + H)).id).toBe(l.id);
      expect(await readLines(kv, T0 + H)).toHaveLength(1);
      expect(await readLines(kv, T0 + H + 48 * H)).toEqual([]);
      const n = await addLine(kv, { ...add, coin: "xyz:NVDA" }, assets, T0 + H);
      expect(n.coin).toBe("NVDA");
      expect((await removeLine(kv, l.id, T0 + H))!.id).toBe(l.id);
      expect(await removeLine(kv, l.id, T0 + H)).toBeNull();
      expect(((await kv.getVersioned(LINES_KEY)).value as { lines: unknown[] }).lines).toHaveLength(1);
    });

    test("a coin the watch doesn't follow, a bad price, side, timeframe or end is refused", async () => {
      for (const bad of [{ coin: "NOPE" }, { price: 0 }, { price: "1" }, { when: "touch" }, { timeframe: "1w" }, { expires_in_days: 0 }]) await expect(addLine(new MemoryKv(), { ...add, ...bad }, assets, T0)).rejects.toThrow(Object.keys(bad)[0]!);
    });

    test("over the API: add, list, remove; the routine's key can't", async () => {
      const kv = new MemoryKv();
      const KEY = "k".repeat(40);
      const token = (await new KeyStore(kv).create("t", ["journal:read", "journal:write"])).key;
      const app = createApp({ env: { AGENT_KEY: KEY }, journal: new Journal(kv), agent: { editor: null, now: () => T0 } });
      const call = (method: string, path: string, json?: unknown, key = token) => app(new Request(`http://x/api/v1/lines${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(json ? { body: JSON.stringify(json) } : {}) }));
      const made = await call("POST", "", add);
      expect(made.status).toBe(201);
      const { line } = (await made.json()) as { line: { id: string } };
      expect(((await (await call("GET", "")).json()) as { lines: unknown[] }).lines).toEqual([line]);
      expect((await call("POST", "", add, KEY)).status).toBe(403);
      expect((await call("DELETE", `/${line.id}`)).status).toBe(200);
      expect((await call("DELETE", `/${line.id}`)).status).toBe(404);
    });
  });

  test("zones are the entries of the setups live in the inbox now: an ended, finished or undated one gives none", () => {
    const at = new Date(T0).toISOString();
    const s = (id: string, over: Partial<ZoneSetup> = {}): ZoneSetup => ({ id, state: "armed", coin: "BTC", side: "short", entries: [103, 101], trigger: null, timeframe: "4h", createdAt: at, expiresAt: new Date(T0 + H).toISOString(), ...over });
    const assets = [{ symbol: "BTC", hl: "BTC" }, { symbol: "NVDA", hl: "xyz:NVDA" }];
    expect(setupZones([s("A")], assets, T0)).toEqual([{ id: "A", coin: "BTC", label: "setup A", lo: 101, hi: 103, side: "short", timeframe: "4h", setAt: at, validUntil: new Date(T0 + H).toISOString() }]);
    expect(setupZones([s("A")], assets, T0 + H)).toEqual([]);
    expect(setupZones([s("B", { state: "cancelled" }), s("C", { state: "open" }), s("D", { expiresAt: null }), s("E", { entries: [] })], assets, T0)).toEqual([]);
    expect(setupZones([s("F", { entries: [], trigger: { op: "above", level: 105 }, coin: "XYZ:NVDA" })], assets, T0)).toMatchObject([{ coin: "NVDA", lo: 105, hi: 105 }]);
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
      cexOi1h: Array.from({ length: 168 }, (_, k) => ({ t: T0 - (167 - k) * H, oi: 100 + Math.sin(k * 1.7) })),
      longShort: { binanceAccounts: 1.2, binanceTop: null, bybitAccounts: null },
      taker: [{ t: now - 10 * M, buy: 3, sell: 1 }],
      liq: null,
    };
    const t = tick([raw], [shortZone], emptyWatchState(), now);
    const s = t.coins.BTC!;
    expect(s.funding.hl).toBeCloseTo(4.99, 1);
    expect(s.oi.h1).toBe(-5); // no HL history yet, so the CEX reading
    expect(s.takerBuyPct.h1).toBe(75);
    expect(s.sweeps[0]).toMatchObject({ zoneId: "inner-top", a: false });
    expect(t.events.map((e) => e.kind).sort()).toEqual(["edge", "oi_drop"]);
    expect(t.state.hlOi.BTC).toEqual([{ t: now, oi: 30_000 }]);
    expect(t.state.sweeps["BTC|inner-top"]).toBeDefined();
    // Removing the zone drops its machine.
    expect(tick([raw], [], t.state, now + 5 * M).state.sweeps["BTC|inner-top"]).toBeUndefined();
  });
  test("a coin cooling down after a stop-out keeps its events but never wakes", () => {
    const now = T0 + 20 * M;
    const raw: CoinRaw = {
      coin: "BTC", mark: 61_700, hlOi: 30_000, hlFundingHourly: 0, bars15m: flat15(T0 - 24 * H, 97, 61_700), bars1h: [],
      funding: { binance: null, bybit: null, okx: null }, cexOi: null, cexOi1h: null,
      longShort: { binanceAccounts: null, binanceTop: null, bybitAccounts: null }, taker: null, liq: null,
    };
    const cd = { coins: [{ pair: "BTC", until: new Date(now + 2 * H).toISOString(), tradeId: "t1" }], day: null };
    const t = tick([raw], [shortZone], emptyWatchState(), now, { cooldown: cd });
    expect(t.events[0]!.blockedBy![0]).toContain("cooling down");
    const high = toQueued({ event: { ...t.events[0]!, severity: "high" as const }, asset: null, snapshot: null, narratives: [], generatedAt: "" });
    expect(high.blocked).toBe(true);
    expect(queueWake([high], now, now - H, wakeConfig({})).reason).toBe("only signals on coins cooling down after a stop-out");
    expect(tick([raw], [shortZone], emptyWatchState(), now).events[0]!.blockedBy).toBeUndefined();
  });
  test("events carry the open narratives on their asset, and crowding against one fires", () => {
    const now = T0 + 20 * M;
    const raw: CoinRaw = {
      coin: "BTC", mark: 61_700, hlOi: 30_000, hlFundingHourly: -0.00006, bars15m: flat15(T0 - 24 * H, 97, 61_700), bars1h: Array.from({ length: 30 * 24 }, (_, i) => bar(T0 - (30 * 24 - i) * H, 61_700, 62_600, 60_800, 61_700)),
      funding: { binance: null, bybit: null, okx: null }, cexOi: null, cexOi1h: null,
      longShort: { binanceAccounts: 0.7, binanceTop: null, bybitAccounts: null }, taker: null, liq: null,
    };
    const n = { slug: "cut", title: "Fed cut", status: "open" as const, outcome: "cut", odds: 0.9, assets: [{ symbol: "BTC", ifYes: "up" as const }], expectedBy: new Date(now + 24 * H).toISOString(), tells: [], history: [] };
    // A week of this coin's own account ratio near 1.2: 0.7 is far short of it.
    const st = { ...emptyWatchState(), accounts1h: { BTC: { venue: "binance", points: Array.from({ length: 100 }, (_, k) => ({ t: T0 - (100 - k) * H, oi: 1.2 + 0.05 * Math.sin(k) })) } } };
    const t = tick([raw], [shortZone], st, now, { narratives: [n] });
    expect(t.coins.BTC!.longShortZ!).toBeLessThan(-3);
    expect(t.state.accounts1h!.BTC!.points.at(-1)).toEqual({ t: T0, oi: 0.7 });
    // The same ratio on another venue starts its own history: no reading until it has one.
    const moved = tick([{ ...raw, longShort: { ...raw.longShort, accounts: 0.7, accountsVenue: "okx" } }], [shortZone], st, now);
    expect(moved.coins.BTC!.longShortZ).toBeNull();
    expect(moved.state.accounts1h!.BTC!.points).toHaveLength(1);
    const edge = t.events.find((e) => e.kind === "edge")!;
    expect(edge).toMatchObject({ alignment: "against", narratives: [{ slug: "cut", expected: "up", alignment: "against" }] });
    expect(t.events.find((e) => e.kind === "narrative_crowded")).toMatchObject({ side: "long", severity: "high", alignment: "with" });
  });
  test("thresholds stay where the plan set them", () => {
    expect([TRIGGERS.edgeAtr, TRIGGERS.oiDropZ, TRIGGERS.oiDropHighZ, SWEEP.resetZ]).toEqual([2, 3, 5, 2]);
    // Move cuts from the 30-day replay (docs/radar-watch.md); the residual cuts at hypertrade's ~0.8 residual/own ratio;
    // crowded as hypertrade's DEFAULT_EXTREME_THRESHOLDS.
    expect([TRIGGERS.moveZ, TRIGGERS.moveHighZ]).toEqual([3, 5]);
    expect([TRIGGERS.moveResidZ, TRIGGERS.moveResidHighZ, TRIGGERS.crowdFundingZ, TRIGGERS.crowdFundingPctile, TRIGGERS.crowdMinLean, TRIGGERS.crowdOiPctile, TRIGGERS.crowdMaxFollowZ]).toEqual([2.4, 4, 5, 0.99, 0.06, 0.95, 0.5]);
  });
});

describe("config without a deploy", () => {
  const { parseConfig, configView } = require("../src/watch/config.ts") as typeof import("../src/watch/config.ts");
  test("radar/config.json overrides thresholds, cooldowns, the sweep and the wake; bad values are named and dropped", () => {
    const { config, dropped } = parseConfig(
      JSON.stringify({
        triggers: { edgePct: 0.6, edgeAtr: 1.5, oiDropZ: 2, oiDropPct: 3, moveZ: 0.01, moveResidHighZ: 3, crowdMinLean: 0.1, cooldownMin: { oi_drop: 60, crowded_asymmetry: 720, nope: 5 } },
        sweep: { resetZ: 3, expireHours: 6, bogus: 1 },
        wake: { minSeverity: "medium", quiet: null, minGapMin: 10 },
      }),
    );
    expect(config.triggers).toMatchObject({ edgePct: 0.6, edgeAtr: 1.5, oiDropZ: 2, moveZ: 3, moveResidHighZ: 3, crowdMinLean: 0.1 });
    expect(config.triggers.cooldownMs.oi_drop).toBe(60 * M);
    expect(config.triggers.cooldownMs.crowded_asymmetry).toBe(12 * H);
    expect(config.sweep).toMatchObject({ resetZ: 3, expireMs: 6 * H });
    expect(config.wake).toEqual({ minSeverity: "medium", quiet: null, minGapMin: 10 });
    expect(dropped).toEqual(["triggers.oiDropPct", "triggers.moveZ", "triggers.cooldownMin.nope", "sweep.bogus"]);
    expect(configView(config).triggers.cooldownMin.oi_drop).toBe(60);
    // The defaults themselves are untouched.
    expect(TRIGGERS.oiDropZ).toBe(3);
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
  test("profiles come from the one account list: active accounts only, with the file on each firm's role", async () => {
    const { profilesFromFile } = await import("../src/desk/roster.ts");
    const text = await Bun.file(new URL("../test/fixtures/desk-accounts.json", import.meta.url)).text();
    const both = profilesFromFile(text, "2026-12-21T00:00:00Z");
    expect(both.roles).toBe("docs/account-plan.md");
    expect(both).not.toHaveProperty("plan");
    expect(both.accounts.map((a) => a.id)).toEqual(["breakout-10k-pro", "breakout-25k-pro"]);
    expect(both.accounts[0]).toMatchObject({ platform: "breakout", status: "active", size: 10000, floor: 9500, riskPctPerTrade: 0.5, riskUsdPerTrade: 50, maxOpenTrades: 2, minRR: 2 });
    const j = JSON.parse(text);
    j.accounts[1].status = "breached";
    expect(profilesFromFile(JSON.stringify(j), "2026-12-21T00:00:00Z").accounts.map((a) => a.id)).toEqual(["breakout-10k-pro"]);
  });
  test("the repo's account list sizes for no breached account", async () => {
    const { profilesFromFile } = await import("../src/desk/roster.ts");
    const text = await Bun.file(new URL("../radar/desk-accounts.json", import.meta.url)).text();
    const ids = profilesFromFile(text, "2026-12-21T00:00:00Z").accounts.map((a) => a.id);
    expect(ids).not.toContain("breakout-10k-pro");
    expect(ids).not.toContain("breakout-25k-pro");
  });
  test("the desk's roster in the store wins while fresh, then the file", async () => {
    const { writeRoster, readRoster, ROSTER_MAX_AGE_MS } = await import("../src/desk/roster.ts");
    const { loadAccounts } = await import("../src/desk/rules.ts");
    const kv = new MemoryKv();
    const t = Date.parse("2026-12-21T12:00:00Z");
    const accts = loadAccounts("test/fixtures/desk-accounts.json");
    await writeRoster(kv, [{ ...accts[0]!, status: "breached", enabled: false }, accts[1]!], t);
    expect((await readRoster(kv, t + 60_000))!.accounts.map((a) => a.id)).toEqual(["breakout-25k-pro"]);
    expect(await readRoster(kv, t + ROSTER_MAX_AGE_MS + 1)).toBeNull();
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
