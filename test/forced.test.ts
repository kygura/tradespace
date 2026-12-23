import { describe, expect, test } from "bun:test";
import { DEFAULT_FORCED, breakingEvidence, crowdingOf, forcedOf, type ForcedInput } from "../src/watch/forced.ts";
import { forcedRead, forcedSignature, ForcedWriter, FORCED_KEY } from "../src/watch/forced-store.ts";
import { parseConfig } from "../src/watch/config.ts";
import { crowdOf } from "../src/watch/measure.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { allBacked, isBacked, src } from "../src/provenance.ts";
import type { CalEvent } from "../src/intel/events.ts";
import { H, NOW, crowdedLongTick, dailyWave, snap, sweptHigh, trap } from "./fixtures/forced-tick.ts";

/** A neutral tick on the daily wave: funding flat, no regime lean, every optional source answering with nothing. */
function base(over: Partial<ForcedInput> = {}): ForcedInput {
  return {
    snap: snap({ mark: 102, funding: { hl: 1, binance: 1, bybit: 1, okx: 1, spread: 0 }, crowd: { fundingPctile: 0.5, fundingZ: 0, oiPctile: 0.5, z24h: 0, hours: { funding: 168, oi: 168 } }, trap: trap({ regime: "range", direction: "flat" }), longShort: { binanceAccounts: 1, binanceTop: null, bybitAccounts: null } }),
    bars1h: dailyWave(),
    ring: [{ t: NOW - 24 * H, oi: 100 }, { t: NOW, oi: 100 }],
    liq: { venue: "okx", windowMin: 240, longUsd: 0, shortUsd: 0, count: 0, events: [] },
    fundingHist: Array.from({ length: 168 }, () => 1e-6),
    events: [],
    now: NOW,
    ...over,
  };
}
const kinds = (f: ReturnType<typeof forcedOf>) => f.pressure.map((p) => p.kind);
/** A crowded-long tick (funding 80% APR, crowded long build) with the given overrides, for the breaking paths. */
const longs = (over: Partial<ForcedInput> = {}, snapOver: Parameters<typeof snap>[0] = {}): ForcedInput => ({ ...base(over), snap: snap({ mark: 102, ...snapOver }) });

describe("trapped side and crowding", () => {
  test("the accounts ratio comes from the venue the watch picked (OKX on Ample), with its own source and time", () => {
    const i = base();
    const at = "2026-12-08T16:00:00.000Z";
    i.snap = { ...i.snap, longShort: { accounts: 0.6, accountsVenue: "okx", okxAccounts: 0.6, binanceAccounts: null, binanceTop: null, bybitAccounts: null }, longShortZ: -3, sources: { longShort: { venue: "okx", at } } };
    const c = crowdingOf(i);
    expect(c.parts).toContain("OKX accounts L/S 0.6 (-3 sigma of its week)");
    const s = c.src.find((x) => x.venue === "okx")!;
    expect(s.at).toBe(at);
    expect(c.signed).toBeLessThan(0);
  });

  test("a neutral tick is trapped nowhere and never breaking", () => {
    const f = forcedOf(base());
    expect(f.trappedSide).toBe("none");
    expect(f.crowding).toBeLessThan(DEFAULT_FORCED.crowdedAt);
    expect(f.breaking).toBe(false);
    expect(f.evidence).toEqual([]);
    expect(f.window).toBe("4h");
  });
  test("a week at Hyperliquid's resting funding (0.00125% an hour, 10.95% APR) is no crowd, negative funding leans short", () => {
    const REST = 0.0000125, week = Array.from({ length: 168 }, () => REST);
    const oi = Array.from({ length: 168 }, (_, k) => ({ t: NOW - (167 - k) * H, oi: 100 }));
    const c = crowdOf(REST, week, oi, 0)!;
    expect(c.fundingPctile).toBe(0.5);
    const at = (hourly: number) => {
      const i = base();
      i.snap = { ...i.snap, funding: { ...i.snap.funding, hl: hourly * 24 * 365 * 100 }, crowd: crowdOf(hourly, week, oi, 0) };
      return i;
    };
    expect(forcedOf(at(REST)).trappedSide).toBe("none");
    expect(Math.abs(crowdingOf(at(REST)).signed)).toBeLessThan(0.05);
    expect(crowdingOf(at(-REST)).signed).toBeLessThan(-0.2);
    expect(crowdingOf(at(8 * REST)).signed).toBeGreaterThan(0.2);
  });
  test("shorts crowded: negative funding, a crowded short build", () => {
    const i = base();
    i.snap = { ...i.snap, funding: { ...i.snap.funding, hl: -90 }, crowd: { ...i.snap.crowd!, fundingPctile: 0.02 }, trap: trap({ regime: "crowded_short_build", direction: "down" }), longShort: { binanceAccounts: 0.7, binanceTop: null, bybitAccounts: null } };
    const f = forcedOf(i);
    expect(f.trappedSide).toBe("short");
    expect(f.crowding).toBeGreaterThan(0.6);
    expect(crowdingOf(i).signed).toBeLessThan(0);
  });
});

describe("the same reading on both sides", () => {
  test("mirrored funding, accounts, OI and price give the mirrored crowd, and no cut depends on the side", () => {
    const REST = 10.95;
    const at = (d: 1 | -1) => {
      const i = base({ bars1h: dailyWave() });
      i.snap = { ...i.snap, funding: { ...i.snap.funding, hl: REST + d * 60 }, crowd: { ...i.snap.crowd!, fundingPctile: d > 0 ? 0.95 : 0.05 }, longShortZ: d * 2, trap: trap({ regime: d > 0 ? "crowded_long_build" : "crowded_short_build", direction: d > 0 ? "up" : "down" }) };
      return i;
    };
    expect(crowdingOf(at(1)).signed).toBeCloseTo(-crowdingOf(at(-1)).signed, 3);
    expect([forcedOf(at(1)).trappedSide, forcedOf(at(-1)).trappedSide]).toEqual(["long", "short"]);
  });
  test("funding is read in the coin's own daily range: the same APR is a crowd on a quiet coin and nothing on a wild one", () => {
    const on = (d1: number) => crowdingOf({ ...base(), snap: { ...base().snap, crowd: null, funding: { ...base().snap.funding, hl: 40 }, atrPct: { h1: 1, d1 } } }).signed;
    expect(on(1)).toBeGreaterThan(3 * on(10));
  });
});

describe("pressure kinds", () => {
  test("liq_cluster: both sides of the estimated map, sized, distance in 1h ATR", () => {
    const i = base();
    i.snap = { ...i.snap, clusters: { estimated: { long: { priceLo: 97, priceHi: 97.25, distancePct: -4.8, notionalUsd: 4e6 }, short: { priceLo: 106, priceHi: 106.25, distancePct: 4, notionalUsd: 6e6 }, biggestLong: { priceLo: 97, priceHi: 97.25, distancePct: -4.8, notionalUsd: 4e6 }, biggestShort: { priceLo: 110, priceHi: 110.25, distancePct: 8, notionalUsd: 9e6 } } } };
    const cl = forcedOf(i).pressure.filter((p) => p.kind === "liq_cluster");
    // Nearest first: mark 102, ATR(1h) 1% = 1.02; the short cluster's mid 106.125 is 4.04 ATR away, the long's 4.78.
    expect(cl.map((p) => [p.side, p.sizeUsd])).toEqual([["short", 6e6], ["long", 4e6], ["short", 9e6]]);
    expect(cl[1]!.distanceAtr).toBeCloseTo(4.78, 1);
  });
  test("stop_pool: shorts' stops above the mark, longs' below, nearest first", () => {
    const pools = forcedOf(base()).pressure.filter((p) => p.kind === "stop_pool");
    expect(pools.length).toBeGreaterThan(0);
    for (const p of pools) expect(p.side).toBe(p.level! > 102 ? "short" : "long");
    expect(pools.some((p) => p.side === "short") && pools.some((p) => p.side === "long")).toBe(true);
  });
  test("funding_cost: the side paying, past fundingCrowdApr", () => {
    const f = forcedOf(longs());
    const fc = f.pressure.find((p) => p.kind === "funding_cost");
    expect(fc?.side).toBe("long");
    expect(fc?.note).toContain("+80% APR");
    expect(kinds(forcedOf(base()))).not.toContain("funding_cost");
  });
  test("oi_build_at_level: OI up in coins as price rallied, the mark near the high", () => {
    const f = forcedOf(crowdedLongTick(false));
    const b = f.pressure.find((p) => p.kind === "oi_build_at_level");
    expect(b?.side).toBe("long");
    expect(b?.level).toBeGreaterThanOrEqual(104.4);
    expect(b?.distanceAtr).toBeLessThanOrEqual(DEFAULT_FORCED.oiBuildNearAtr);
  });
  test("unlock and expiry from the calendar, inside the horizon only", () => {
    const ev = (id: string, kind: string, inH: number, coin?: string): CalEvent => ({ id, name: id, kind, t: NOW + inH * H, impact: "medium", source: "events.json", ...(coin ? { coin } : {}) });
    const i = crowdedLongTick(false);
    i.events = [ev("btc-unlock", "unlock", 30, "BTC"), ev("eth-unlock", "unlock", 30, "ETH"), ev("quarterly-expiry", "expiry", 50), ev("late-unlock", "unlock", 24 * 30, "BTC"), ev("fomc", "fomc", 10)];
    const f = forcedOf(i);
    expect(f.pressure.filter((p) => p.kind === "unlock").map((p) => p.note)).toEqual([expect.stringContaining("btc-unlock in 30h")]);
    expect(f.pressure.find((p) => p.kind === "expiry")?.side).toBe("long"); // the trapped side
  });
  test("a source that did not answer gives no item and no path, never a guess", () => {
    const i = base({ bars1h: dailyWave(3), liq: null, fundingHist: null, ring: [] });
    i.snap = { ...i.snap, atrPct: { h1: null, d1: null }, clusters: { estimated: null }, crowd: null, trap: null, funding: { ...i.snap.funding, hl: 80 } };
    const f = forcedOf(i);
    // Without the coin's range there is no saying whether 80% APR is a lot for it.
    expect(kinds(f)).toEqual([]);
    expect(breakingEvidence(i, "long")).toEqual([]);
  });
});

describe("breaking paths (trapped longs)", () => {
  test("a one-sided long flush, OI falling since, price no longer making lows", () => {
    const bars = dailyWave();
    // The window's last four closed bars: the low on the second, the last one higher.
    const n = bars.length;
    bars[n - 4] = { ...bars[n - 4]!, l: 99.5 };
    bars[n - 3] = { ...bars[n - 3]!, l: 98.0 };
    bars[n - 2] = { ...bars[n - 2]!, l: 99.0 };
    bars[n - 1] = { ...bars[n - 1]!, l: 99.6 };
    const at = (minAgo: number, side: "long" | "short", usd: number) => ({ t: NOW - minAgo * 60_000, side, usd });
    const i = longs({ bars1h: bars, ring: [{ t: NOW - 4 * H, oi: 100 }, { t: NOW - 2 * H, oi: 104 }, { t: NOW, oi: 96 }], liq: { venue: "okx", windowMin: 240, longUsd: 3e6, shortUsd: 1e5, count: 3, events: [at(170, "long", 2e6), at(160, "long", 1e6), at(30, "short", 1e5)] } });
    const ev = breakingEvidence(i, "long");
    expect(ev).toEqual([expect.stringContaining("long liquidation flush $3M (97% one-sided)")]);
    // Still extending (the last bar made the low): no flush path.
    bars[n - 1] = { ...bars[n - 1]!, l: 97.5 };
    expect(breakingEvidence({ ...i, bars1h: bars, snap: { ...i.snap, mark: 97.6 } }, "long")).toEqual([]);
    // OI still rising: no flush path either.
    expect(breakingEvidence({ ...i, ring: [{ t: NOW - 4 * H, oi: 100 }, { t: NOW, oi: 103 }] }, "long")).toEqual([]);
  });
  test("funding reset from an extreme, and a flip", () => {
    const hourly = (apr: number) => apr / (24 * 365 * 100);
    const hist = [...Array.from({ length: 40 }, () => hourly(90)), ...Array.from({ length: 4 }, () => hourly(20))];
    expect(breakingEvidence(longs({ fundingHist: hist }, { funding: { hl: 20, binance: 10, bybit: 10, okx: 10, spread: 10 } }), "long")).toEqual([expect.stringContaining("funding reset from +90% APR to +20%")]);
    expect(breakingEvidence(longs({ fundingHist: hist }, { funding: { hl: -4, binance: 0, bybit: 0, okx: 0, spread: 4 } }), "long")).toEqual([expect.stringContaining("funding flipped")]);
    // Still above half its peak: nothing.
    expect(breakingEvidence(longs({ fundingHist: hist }, { funding: { hl: 60, binance: 50, bybit: 50, okx: 50, spread: 10 } }), "long")).toEqual([]);
  });
  test("a stop pool swept and closed back inside: zone state c, or a reclaimed level sweep", () => {
    expect(breakingEvidence(longs({}, { sweeps: [sweptHigh] }), "long")).toEqual([expect.stringContaining("swept to 105.6 and closed back inside")]);
    // A low pocket's sweep traps shorts, not longs.
    expect(breakingEvidence(longs({}, { sweeps: [{ ...sweptHigh, side: "long" }] }), "long")).toEqual([]);
    const level = { px: 104, side: "high" as const, source: "pdh" as const, touches: 1, key: "PDH" };
    const ls = { level, tf: "4h" as const, side: "high" as const, depthAtr: 0.5, reclaimed: true, wickShare: 0.4, t: NOW - 4 * H, spanMs: 4 * H, extreme: 105, atr: 2, liqUsd: 2e6 };
    expect(breakingEvidence(longs({}, { levelSweep: ls }), "long")).toEqual([expect.stringContaining("4h bar swept PDH 104 to 105 and closed back inside ($2M liquidated)")]);
    // A sweep from before the window does not count.
    expect(breakingEvidence(longs({}, { levelSweep: { ...ls, t: NOW - 12 * H } }), "long")).toEqual([]);
  });
  test("a level lost on above-median volume", () => {
    const bars = dailyWave();
    const n = bars.length;
    // The wave's low (~99.9, a stop pool) lost on the last closed bar, on 5x volume.
    bars[n - 1] = { ...bars[n - 1]!, o: 101, h: 101, l: 99, c: 99.2, v: 5 };
    const i = longs({ bars1h: bars }, { mark: 99.3 });
    expect(breakingEvidence(i, "long")).toEqual([expect.stringMatching(/^1h close 99\.2 lost .* on 5x median volume$/)]);
    // Same close on ordinary volume: not a break.
    bars[n - 1] = { ...bars[n - 1]!, v: 1 };
    expect(breakingEvidence({ ...i, bars1h: bars }, "long")).toEqual([]);
  });
  test("breaking only counts on the trapped side", () => {
    const i = longs({}, { sweeps: [{ ...sweptHigh, side: "long" }] }); // a low sweep reclaimed: shorts' break
    expect(forcedOf(i).trappedSide).toBe("long");
    expect(forcedOf(i).breaking).toBe(false);
    expect(breakingEvidence(i, "short").length).toBe(1);
  });
});

describe("acceptance tick", () => {
  test("funding extreme positive, OI built at a high, a high sweep closed back inside: longs trapped and breaking", () => {
    const f = forcedOf(crowdedLongTick(true));
    expect(f.trappedSide).toBe("long");
    expect(f.breaking).toBe(true);
    expect(f.evidence).toEqual([expect.stringContaining("zone btc-pocket-105 swept")]);
    expect(kinds(f)).toEqual(expect.arrayContaining(["funding_cost", "oi_build_at_level", "stop_pool"]));
  });
  test("the same tick without the sweep or a flush: trapped, not breaking", () => {
    const f = forcedOf(crowdedLongTick(false));
    expect(f.trappedSide).toBe("long");
    expect(f.breaking).toBe(false);
  });
});

describe("config and store", () => {
  test("radar/config.json forced: timeframes and bounds, a bad value dropped", () => {
    const { config, dropped } = parseConfig(JSON.stringify({ forced: { window: "1h", volumeTf: "15m", oiBuildWindow: "4h", crowdedAt: 0.4, flushOiShare: 5, eventHorizon: "90 seconds", nope: 1 } }));
    expect(config.forced).toMatchObject({ window: "1h", volumeTf: "15m", oiBuildWindow: "4h", crowdedAt: 0.4, flushOiShare: DEFAULT_FORCED.flushOiShare, eventHorizon: "7d" });
    expect(dropped).toEqual(["forced.flushOiShare", "forced.eventHorizon", "forced.nope"]);
    expect(parseConfig(JSON.stringify({ forced: { volumeTf: "2h" } })).dropped).toEqual(["forced.volumeTf"]);
  });
  test("the window changes what counts: a 15m window misses a sweep from 4h ago", () => {
    const level = { px: 104, side: "high" as const, source: "pdh" as const, touches: 1, key: "PDH" };
    const ls = { level, tf: "4h" as const, side: "high" as const, depthAtr: 0.5, reclaimed: true, wickShare: 0.4, t: NOW - 6 * H, spanMs: 4 * H, extreme: 105, atr: 2, liqUsd: null };
    expect(breakingEvidence(longs({}, { levelSweep: ls }), "long", { ...DEFAULT_FORCED, window: "4h" }).length).toBe(1);
    expect(breakingEvidence(longs({}, { levelSweep: ls }), "long", { ...DEFAULT_FORCED, window: "1h" })).toEqual([]);
  });
  test("the watch writes the map when it moves or hourly, and forced_flow reads one coin", async () => {
    const kv = new MemoryKv();
    const w = new ForcedWriter();
    const s1 = { BTC: snap({ forced: forcedOf(crowdedLongTick(false)) }) };
    expect(await w.write(kv, s1, NOW)).toBe("written: 1 trapped, 0 breaking");
    expect(await w.write(kv, s1, NOW + 5 * 60_000)).toBe("unchanged");
    const s2 = { BTC: snap({ forced: forcedOf(crowdedLongTick(true)) }) };
    expect(forcedSignature({ BTC: s2.BTC.forced! })).not.toBe(forcedSignature({ BTC: s1.BTC.forced! }));
    expect(await w.write(kv, s2, NOW + 10 * 60_000)).toBe("written: 1 trapped, 1 breaking");
    expect(await w.write(kv, s2, NOW + 75 * 60_000)).toBe("refreshed: 1 trapped, 1 breaking");
    expect(((await kv.get(FORCED_KEY)) as { at: string }).at).toBe(new Date(NOW + 75 * 60_000).toISOString());
    const one = (await forcedRead(kv, { coin: "btc" })) as { coin: string; forced: { breaking: boolean } };
    expect(one.coin).toBe("BTC");
    expect(one.forced.breaking).toBe(true);
    expect(await forcedRead(kv, { coin: "DOGE" })).toMatchObject({ forced: null, note: expect.stringContaining("no map for DOGE") });
  });
});

describe("provenance: every reading behind the map carries its source", () => {
  test("crowding, every pressure item and every breaking line name a venue, a source, a time and the raw value", () => {
    const i = crowdedLongTick(true);
    i.events = [{ id: "btc-unlock", name: "btc-unlock", kind: "unlock", t: NOW + 30 * H, impact: "medium", source: "events.json", coin: "BTC" }];
    const f = forcedOf(i);
    expect(f.at).toBe(new Date(NOW).toISOString());
    expect(f.crowdingSrc.length).toBeGreaterThan(0);
    expect(allBacked(f.crowdingSrc)).toBe(true);
    expect(f.pressure.length).toBeGreaterThan(0);
    for (const p of f.pressure) expect([p.kind, allBacked(p.src)]).toEqual([p.kind, true]);
    expect(f.proof.length).toBeGreaterThan(0);
    for (const p of f.proof) expect([p.line, allBacked(p.src)]).toEqual([p.line, true]);
    expect(f.evidence).toEqual(f.proof.map((p) => p.line));
  });
  test("a value from the model is never backed; a missing raw value or time is not either", () => {
    expect(isBacked(src("consensus", "model", NOW, "long"))).toBe(false);
    expect(isBacked(src("funding APR %", "hyperliquid", NOW, null))).toBe(false);
    expect(isBacked({ source: "funding APR %", venue: "hyperliquid", at: "not a time", raw: 1 })).toBe(false);
    expect(isBacked(src("funding APR %", "hyperliquid", NOW, 12.5))).toBe(true);
    expect(allBacked([])).toBe(false);
  });
});
