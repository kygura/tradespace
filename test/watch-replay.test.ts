import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { defaultConfig } from "../src/watch/config.ts";
import { eventDirection, forwards, rawAt, renderReplay, replayWatch, summarize, tickTimes, type CoinSeries } from "../src/watch/replay.ts";
import { tick } from "../src/watch/run.ts";
import { emptyWatchState, type CoinRaw } from "../src/watch/types.ts";
import type { Bar } from "../src/types.ts";

const M = 60_000;
const H = 60 * M;
const D = 24 * H;
/** A tick time: 12:00:20 UTC, as the watch's first tick after the 12:00 bars close. */
const T = Date.UTC(2026, 10, 20, 12, 0, 20);
const DEPS = { spike: 6 };

function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 15m bars from `start` to `end` (a random walk off a shared market factor), the last closed bar before T jumping by
 * `jump` %. After T the price drifts up 0.01% a bar so forward returns are known. */
function walk(seed: number, beta: number, market: number[], start: number, end: number, jump: number): Bar[] {
  const r = rng(seed);
  const out: Bar[] = [];
  let px = 100;
  let i = 0;
  for (let t = start; t < end; t += 15 * M, i++) {
    const o = px;
    const lastBeforeT = t + 15 * M === Math.floor(T / H) * H;
    const ret = t >= Math.floor(T / H) * H ? 0.0001 : lastBeforeT ? jump / 100 : beta * (market[i] ?? 0) + (r() - 0.5) * 0.002;
    px = o * (1 + ret);
    out.push({ t, o, h: Math.max(o, px) * 1.0003, l: Math.min(o, px) * 0.9997, c: px, v: 1 });
  }
  return out;
}

function hourly(b15: Bar[]): Bar[] {
  const out: Bar[] = [];
  for (let i = 0; i + 3 < b15.length; i += 4) {
    const g = b15.slice(i, i + 4);
    if (g[0]!.t % H) continue;
    out.push({ t: g[0]!.t, o: g[0]!.o, h: Math.max(...g.map((b) => b.h)), l: Math.min(...g.map((b) => b.l)), c: g[3]!.c, v: 4 });
  }
  return out;
}

function fixture(): CoinSeries[] {
  const start = Math.floor((T - 41 * D) / H) * H;
  const end = Math.floor(T / H) * H + 80 * H;
  const n = Math.ceil((end - start) / (15 * M));
  const r = rng(5);
  const market = Array.from({ length: n }, () => (r() - 0.5) * 0.004);
  const coins: Array<[string, number, number]> = [["BTC", 1, 0], ["ALT", 1.2, DEPS.spike]];
  return coins.map(([coin, beta, jump], k) => {
    const all = walk(11 + k, beta, market, start, end, coin === "BTC" ? 0 : jump);
    // 15m history only for the last 10 days (as HL serves a limited number); funding hourly, ALT's last 6 hours extreme.
    const funding = [];
    for (let t = start; t <= end; t += H) funding.push({ t: t + 20, r: coin === "ALT" && t > Math.floor(T / H) * H - 6 * H && t <= Math.floor(T / H) * H ? 0.0002 : 0.0000125 + (t / H % 3) * 1e-7 });
    return { coin, bars1h: hourly(all), bars15m: all.filter((b) => b.t >= T - 10 * D), funding };
  });
}

/** What the live collect hands the tick at T, built by hand from the bars: closed ones only, the live windows. */
function liveRaw(s: CoinSeries, now: number): CoinRaw {
  const b15 = s.bars15m.filter((b) => b.t + 15 * M <= now && b.t > now - 72 * H - 15 * M);
  const b1h = s.bars1h.filter((b) => b.t + H <= now && b.t > now - 45 * D - H);
  const f = s.funding.filter((x) => x.t <= now);
  return {
    coin: s.coin, mark: b15.at(-1)!.c, hlOi: 0, hlFundingHourly: f.at(-1)!.r, bars15m: b15, bars1h: b1h,
    funding: { binance: null, bybit: null, okx: null }, cexOi: null, cexOi1h: null,
    fundingHist: f.filter((x) => x.t > now - 7 * D).map((x) => x.r),
    longShort: { binanceAccounts: null, binanceTop: null, bybitAccounts: null }, taker: null, liq: null,
  };
}

describe("watch replay", () => {
  const series = fixture();
  const cfg = defaultConfig();
  const factors = { BTC: null, ALT: "BTC" };

  test("parity: the replay's tick at T gives exactly the events the live tick gives on the same bars", () => {
    const live = tick(series.map((s) => liveRaw(s, T)), { zones: [], lines: [] }, emptyWatchState(), T, { config: cfg, factors });
    // The fixture must fire something real (a 6% own-move bar and a 175% APR funding), or parity would be vacuous.
    const kinds = live.events.map((e) => `${e.coin}:${e.kind}:${e.severity}`);
    expect(kinds).toContain("ALT:move_2sigma:high");
    expect(kinds).toContain("ALT:funding_extreme:high");
    // from T-30m: the only tick in range is T, with fresh state, as the live call above.
    const run = replayWatch(series, { config: cfg, factors, from: T - 30 * M, to: T });
    expect(run.ticks).toBe(1);
    expect(run.events.every((e) => e.at === T && e.mark === live.coins[e.coin]!.mark)).toBe(true);
    expect(run.events.map(({ at: _a, mark: _m, ...e }) => e)).toEqual(live.events);
    // The same with ALT read by US session (as an equity is): the replay hands the tick the same session list.
    const opts = { config: cfg, factors, session: ["ALT"] };
    const liveS = tick(series.map((s) => liveRaw(s, T)), { zones: [], lines: [] }, emptyWatchState(), T, opts);
    expect(liveS.coins.ALT!.gapPct).toBeDefined();
    expect(replayWatch(series, { ...opts, from: T - 30 * M, to: T }).events.map(({ at: _a, mark: _m, ...e }) => e)).toEqual(liveS.events);
  });

  test("no look-ahead: bars after T do not change the events at T", () => {
    const cut = series.map((s) => ({ ...s, bars1h: s.bars1h.filter((b) => b.t + H <= T), bars15m: s.bars15m.filter((b) => b.t + 15 * M <= T), funding: s.funding.filter((f) => f.t <= T) }));
    const a = replayWatch(series, { config: cfg, factors, from: T - 3 * H, to: T }).events.map(({ mark: _m, ...e }) => e);
    const b = replayWatch(cut, { config: cfg, factors, from: T - 3 * H, to: T }).events.map(({ mark: _m, ...e }) => e);
    expect(b).toEqual(a);
    const raw = rawAt(series[1]!, T)!;
    expect(raw.bars1h.at(-1)!.t + H).toBeLessThanOrEqual(T);
    expect(raw.bars15m.at(-1)!.t + 15 * M).toBeLessThanOrEqual(T);
  });

  test("live cooldowns: a funding reading that stays extreme fires once inside its 4h cooldown", () => {
    const run = replayWatch(series, { config: cfg, factors, from: T - 3 * H, to: T });
    expect(run.ticks).toBe(9); // 10:00 to 12:00 every 15 minutes
    expect(run.events.filter((e) => e.coin === "ALT" && e.kind === "funding_extreme")).toHaveLength(1);
    // With the cooldown cut to nothing the same readings fire on every tick: the replay uses the config's cooldowns.
    const loose = defaultConfig();
    loose.triggers.cooldownMs.funding_extreme = 1;
    expect(replayWatch(series, { config: loose, factors, from: T - 3 * H, to: T }).events.filter((e) => e.coin === "ALT" && e.kind === "funding_extreme").length).toBeGreaterThan(1);
  });

  test("forward returns grade from the mark at the event, ride with the event and fade against it", () => {
    const run = replayWatch(series, { config: cfg, factors, from: T - 30 * M, to: T });
    const ev = run.events.find((e) => e.coin === "ALT" && e.kind === "move_2sigma")!;
    expect(eventDirection(ev)).toBe(1);
    const alt = series[1]!;
    const fw = forwards([ev], series)[0]!;
    const px = (h: number) => alt.bars15m.find((b) => b.t + 15 * M === Math.floor(T / H) * H + h * H)!.c;
    for (const [i, h] of [4, 24, 72].entries()) expect(fw.ride[i]!).toBeCloseTo((px(h) / ev.mark - 1) * 100, 9);
    expect(fw.ride[0]!).toBeCloseTo(0.16, 1); // 16 bars of the 0.01% drift after the spiked close
    const s = summarize(run, series);
    const g = s.groups.find((x) => x.kind === "move_2sigma" && x.severity === "high")!;
    expect(g.fade[0]!.mean).toBeCloseTo(-g.ride[0]!.mean!, 12);
    expect(g.ride[0]!.ci95).toBeNull(); // one day: under five clusters, no interval
    const text = renderReplay(s);
    expect(text).toContain("Not replayed: oi_drop");
    expect(text).toContain("move_2sigma");
  });

  test("tick times: 15 minutes where 15m bars exist, hourly before, 20s after the close", () => {
    const first15 = T - 10 * D;
    const t = tickTimes(T - 11 * D, T - 10 * D + 2 * H, Math.ceil(first15 / H) * H);
    expect(t.every((x) => x % M === 20_000)).toBe(true);
    expect(t.filter((x) => x < first15).every((x) => (x - 20_000) % H === 0)).toBe(true);
    expect(t.filter((x) => x >= first15 + H).every((x, i, a) => i === 0 || x - a[i - 1]! === 15 * M)).toBe(true);
  });
});

describe("the replay keeps the watch image install-free", () => {
  test("src/watch/replay-cli.ts imports no package", () => {
    const seen = new Set<string>();
    const pkgs = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const m of readFileSync(file, "utf8").matchAll(/(?:^|\n)\s*(?:import|export)(\s+type\b)?[^;]*?from\s*["']([^"']+)["']/g)) {
        if (m[1]) continue;
        if (m[2]!.startsWith(".")) walk(resolve(dirname(file), m[2]!));
        else if (!m[2]!.startsWith("node:") && !m[2]!.startsWith("bun:")) pkgs.add(m[2]!);
      }
    };
    walk(resolve("src/watch/replay-cli.ts"));
    expect([...pkgs]).toEqual([]);
  });
});
