// The novelty detector (src/watch/novelty.ts): features against a market's whole daily history, the admission (cooldown,
// day cap, severity), the funding cache paged forward once a day, the daily job spread over ticks, and how its items
// reach the queue (low never wakes).
import { describe, expect, test } from "bun:test";
import type { Bar, HlCtx } from "../src/types.ts";
import {
  admit,
  closedBar,
  dailyOf,
  detect,
  emptyNovelty,
  featureAt,
  fundingCovers,
  mergeFunding,
  newerNovelty,
  noveltyDue,
  noveltyEvent,
  noveltyStep,
  noveltyUniverse,
  NOVELTY,
  replayNovelty,
  type NoveltyCoin,
  type NoveltyDaily,
  type NoveltyHit,
  type NoveltyIo,
} from "../src/watch/novelty.ts";
import { toQueued } from "../src/watch/queue.ts";
import { queueWake, wakeConfig } from "../src/watch/wake.ts";

const H = 3_600_000;
const D = 24 * H;
const T0 = Date.UTC(2025, 0, 1);

function rng(seed: number) {
  let x = seed >>> 0;
  return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** n quiet daily bars from T0: ±1% moves, volume 1000 ± 10%, funding 1e-5 ± 2e-6 hourly. */
function quiet(n: number, seed = 1): NoveltyDaily {
  const r = rng(seed);
  const d: NoveltyDaily = { t: [], c: [], v: [], f: [] };
  let px = 100;
  for (let i = 0; i < n; i++) {
    px *= 1 + (r() - 0.5) * 0.02;
    d.t.push(T0 + i * D);
    d.c.push(px);
    d.v.push(1000 * (0.9 + r() * 0.2));
    d.f.push(1e-5 + (r() - 0.5) * 4e-6);
  }
  return d;
}

const coin = (c: string, rank = 0, source: NoveltyCoin["source"] = "breadth"): NoveltyCoin => ({ coin: c, label: c, rank, source });
const feat = (id: string) => ({ id, family: "price" as const, value: 1, histMin: 0, histMax: 0.5, bars: 400 });
const hit = (c: string, n: number, rank = 0): NoveltyHit => ({ ...coin(c, rank), features: Array.from({ length: n }, (_, i) => feat(["ret(7)", "vol_x", "rv5to60"][i]!)) });

describe("detect", () => {
  test("a quiet history has nothing beyond it; a volume spike on the last bar is a new extreme", () => {
    expect(detect(quiet(400)).features).toEqual([]);
    const d = quiet(400); // fresh: detect caches a daily's feature series, and dailies are never edited after
    d.v[399] = 5000;
    const r = detect(d);
    expect(r.features.map((f) => f.id)).toEqual(["vol_x"]);
    const f = r.features[0]!;
    expect(f.value).toBeGreaterThan(f.histMax);
    expect(f.bars).toBe(399 - 20);
  });

  test("equal to the historical max is not beyond it", () => {
    const d = quiet(400);
    d.v[300] = 5000;
    const at300 = featureAt(d, "vol_x", 300)!;
    // Give the last bar exactly the same vol_x as bar 300 had.
    const prior = d.v.slice(379, 399).reduce((a, b) => a + b, 0) / 20;
    d.v[399] = at300 * prior;
    expect(Math.abs(featureAt(d, "vol_x", 399)! - at300)).toBeLessThan(1e-9);
    d.v[399] = at300 * prior * (1 - 1e-12);
    expect(detect(d).features.map((f) => f.id)).not.toContain("vol_x");
  });

  test("a crash and a week of funding flipped: ret(7) and funding_apr(7) beyond history, a joint extreme", () => {
    const d = quiet(400);
    for (let i = 393; i < 400; i++) d.c[i] = d.c[392]! * (1 - 0.06 * (i - 392));
    for (let i = 393; i < 400; i++) d.f[i] = -2e-4;
    const ids = detect(d).features.map((f) => f.id);
    // funding_z90 was beyond its history on the flip's first day; a week in, the flipped days sit in its own window.
    expect(ids).toEqual(["ret(7)", "funding_apr(7)"]);
  });

  test("under 365 bars nothing is judged; a feature with under 90 past values is skipped, not faked", () => {
    const young = quiet(300);
    young.v[299] = 1e6;
    expect(detect(young)).toEqual({ features: [], skipped: ["300 closed daily bars, needs 365"] });
    const d = quiet(400);
    for (let i = 0; i < 330; i++) d.f[i] = null; // funding known for the last 70 days only
    d.f[399] = 1e-3;
    const r = detect(d);
    expect(r.features.map((f) => f.id)).toEqual([]);
    expect(r.skipped.some((s) => s.startsWith("funding_apr(7): ") && s.includes("needs 90"))).toBe(true);
    expect(r.skipped).toContain("funding_z90: 9 past values, needs 90");
  });
});

describe("admit", () => {
  test("most features first, then volume rank; at most 3 a day", () => {
    const pushed: Record<string, string> = {};
    const r = admit("2026-11-28", [hit("A", 1, 0), hit("B", 2, 5), hit("C", 1, 1), hit("D", 1, 2), hit("E", 1, 3)], pushed);
    expect(r.out.map((h) => h.coin)).toEqual(["B", "A", "C"]);
    expect(r.held).toEqual([{ coin: "D", why: "day_cap" }, { coin: "E", why: "day_cap" }]);
    expect(pushed).toEqual({ B: "2026-11-28", A: "2026-11-28", C: "2026-11-28" });
  });

  test("a market that went out is held back for 3 days, then goes again", () => {
    const pushed: Record<string, string> = { A: "2026-11-25" };
    expect(admit("2026-11-27", [hit("A", 2)], pushed).held).toEqual([{ coin: "A", why: "cooldown" }]);
    expect(admit("2026-11-28", [hit("A", 2)], pushed).out.map((h) => h.coin)).toEqual(["A"]);
    expect(pushed).toEqual({ A: "2026-11-28" });
  });

  test("a held-back hit does not use the day's budget", () => {
    const pushed: Record<string, string> = { A: "2026-11-27" };
    const r = admit("2026-11-28", [hit("A", 3), hit("B", 1), hit("C", 1), hit("D", 1)], pushed);
    expect(r.out.map((h) => h.coin)).toEqual(["B", "C", "D"]);
  });
});

describe("noveltyEvent", () => {
  test("one feature is low, two or more medium; the time is the bar's close, so a repeat is the same queue id", () => {
    const low = noveltyEvent(hit("xyz:NVDA", 1), "2026-11-28");
    const med = noveltyEvent(hit("ZEC", 2), "2026-11-28");
    expect([low.severity, med.severity]).toEqual(["low", "medium"]);
    expect(low.kind).toBe("novelty");
    expect(low.t).toBe("2026-11-29T00:00:00.000Z");
    expect(toQueued({ event: low, asset: null, snapshot: null, narratives: [], generatedAt: "x" }).id).toBe(toQueued({ event: noveltyEvent(hit("xyz:NVDA", 1), "2026-11-28"), asset: null, snapshot: null, narratives: [], generatedAt: "y" }).id);
    expect(med.text).toContain("ZEC daily bar 2026-11-28 beyond its whole history (400 bars): ret(7) +100.0% (history 0.0% to +50.0%); vol_x 1.00x (history 0.00x to 0.50x)");
    expect(med.facts).toMatchObject({ bar: "2026-11-28", hl: "ZEC", families: ["price"] });
  });

  test("a low item never wakes; a medium one waits for the drain like any other", () => {
    const now = Date.UTC(2026, 10, 29, 12, 0, 20);
    const cfg = wakeConfig({ RADAR_QUIET: "" });
    const q = (e: ReturnType<typeof noveltyEvent>) => toQueued({ event: e, asset: null, snapshot: null, narratives: [], generatedAt: e.t });
    const low = q(noveltyEvent(hit("A", 1), "2026-11-28"));
    const med = q(noveltyEvent(hit("B", 2), "2026-11-28"));
    expect(queueWake([low], now, undefined, cfg).wake).toBe(false);
    expect(queueWake([low], now, undefined, cfg).reason).toBe("only low signals: they ride with the next wake");
    expect(queueWake([med, low], now, undefined, cfg)).toMatchObject({ wake: true, reason: "drain: a signal waited the maximum age" });
    expect(queueWake([med], Date.parse(med.ts) + 10 * 60_000, Date.parse(med.ts), cfg).wake).toBe(false);
  });
});

describe("funding cache", () => {
  const now = Date.UTC(2026, 10, 29, 5);
  const today = Date.UTC(2026, 10, 29);
  const hourly = (from: number, n: number, r = 1e-5) => Array.from({ length: n }, (_, i) => ({ t: from + i * H + 50, r }));

  test("a full page keeps whole days and starts the next page at the cut day; a short page stops before today", () => {
    const start = today - 30 * D;
    const rows = hourly(start, 500);
    let c = mergeFunding(undefined, rows.slice(0, 500), now, true, "2026-11-28");
    const cut = Math.floor(rows[499]!.t / D) * D;
    expect(c.from).toBe(start);
    expect(c.next).toBe(cut);
    expect(c.f.length).toBe((cut - start) / D);
    expect(fundingCovers(c, "2026-11-28")).toBe(false);
    c = mergeFunding(c, [...hourly(cut, (today - cut) / H, 2e-5), ...hourly(today, 5, 9)], now, false, "2026-11-28");
    expect(c.next).toBe(today);
    expect(fundingCovers(c, "2026-11-28")).toBe(true);
    expect(c.f.length).toBe(30);
    expect(c.f.at(-1)).toBe(20_000); // 2e-5 × 1e9; today's 9s left out
    const d = dailyOf([{ t: today - D, o: 1, h: 1, l: 1, c: 1, v: 1 }, { t: today, o: 1, h: 1, l: 1, c: 1, v: 1 }], c, "2026-11-28");
    expect(d.t).toEqual([today - D]);
    expect(d.f).toEqual([2e-5]);
  });

  test("an empty answer means caught up", () => {
    const c = mergeFunding({ from: today - 10 * D, f: [1], next: today - D, seen: "x" }, [], now, false, "2026-11-28");
    expect(c.next).toBe(today);
    expect(c.f).toEqual([1]);
  });
});

describe("noveltyUniverse", () => {
  const ctx = (c: string, vol: number): HlCtx => ({ coin: c, mark: 1, oracle: 1, funding: 0, oi: 1, dayNtlVlm: vol, prevDayPx: 1, maxLeverage: 10 });
  test("the watch list, then the top N others by volume above the $1M floor, ranked by volume over the union", () => {
    const markets = [ctx("BTC", 5e9), ctx("DOGE", 3e8), ctx("xyz:NVDA", 2e8), ctx("PEPE", 9e8), ctx("TINY", 5e5), ctx("WIF", 1e8)];
    const u = noveltyUniverse([{ symbol: "BTC", hl: "BTC" }, { symbol: "NVDA", hl: "xyz:NVDA" }], markets, { top: 2 });
    expect(u).toEqual([
      { coin: "BTC", label: "BTC", source: "watch", rank: 0 },
      { coin: "xyz:NVDA", label: "NVDA", source: "watch", rank: 3 },
      { coin: "PEPE", label: "PEPE", source: "breadth", rank: 1 },
      { coin: "DOGE", label: "DOGE", source: "breadth", rank: 2 },
    ]);
  });
});

describe("the daily job", () => {
  /** A fake Hyperliquid: 400 daily bars to the bar before `now`, the last one a volume spike for SPIKE; hourly funding
   * from the first day, served 500 rows a page. Counts calls. */
  function fakeHl(now: number) {
    const today = Math.floor(now / D) * D;
    const n = 400;
    const first = today - n * D;
    const calls = { candles: 0, funding: 0 };
    const io: NoveltyIo = {
      candles: async (c) => {
        calls.candles++;
        if (c === "YOUNG") return quietBars(first + 200 * D, 200, today);
        const b = quietBars(first, n, today);
        if (c === "SPIKE") b[n - 1]!.v = 1e6;
        return b;
      },
      fundingPage: async (_c, start) => {
        calls.funding++;
        const from = Math.max(start, first);
        const rows: Array<{ t: number; r: number }> = [];
        for (let t = Math.ceil(from / H) * H; t < now && rows.length < 500; t += H) rows.push({ t: t + 30, r: 1e-5 + ((t / H) % 7) * 1e-7 });
        return { rows, full: rows.length === 500 };
      },
    };
    return { io, calls };
  }
  function quietBars(from: number, n: number, today: number): Bar[] {
    const r = rng(7);
    let px = 100;
    const out: Bar[] = [];
    for (let i = 0; i < n; i++) {
      px *= 1 + (r() - 0.5) * 0.02;
      out.push({ t: from + i * D, o: px, h: px, l: px, c: px, v: 1000 * (0.9 + r() * 0.2) });
    }
    out.push({ t: today, o: px, h: px, l: px, c: px, v: 1 }); // today's open bar: never judged
    return out;
  }

  test("a cold cache is paged in over several ticks within the call budget, then the pass ends with the items", async () => {
    const now = Date.UTC(2026, 10, 29, 0, 5, 20);
    const { io, calls } = fakeHl(now);
    const universe = () => [coin("SPIKE", 0, "watch"), coin("CALM", 1), coin("YOUNG", 2)];
    const mem = new Map<string, Bar[]>();
    let s = emptyNovelty();
    expect(noveltyDue(s, now)).toBe("2026-11-28");
    let ticks = 0;
    let last;
    do {
      last = await noveltyStep(s, universe, io, now, mem);
      s = last.state;
      expect(last.calls).toBeLessThanOrEqual(NOVELTY.callsPerTick);
      ticks++;
    } while (!last.finished && ticks < 50);
    expect(last.finished).toBe(true);
    expect(ticks).toBeGreaterThan(2); // 400 days of hourly funding is 20 pages a market
    expect(last.events.map((e) => [e.coin, e.kind, e.severity])).toEqual([["SPIKE", "novelty", "low"]]);
    expect(last.note).toContain("YOUNG: 200 daily bars");
    expect(s.bar).toBe("2026-11-28");
    expect(s.pass).toBeNull();
    expect(s.pushed).toEqual({ SPIKE: "2026-11-28" });
    expect(Object.keys(s.funding).sort()).toEqual(["CALM", "SPIKE"]); // the young market pages no funding
    // Same day again: nothing to do, no calls.
    const again = await noveltyStep(s, universe, io, now + H, mem);
    expect([again.calls, again.events.length, again.finished]).toEqual([0, 0, false]);

    // The next day, warm: one candle call and one funding page per market with history, in one tick.
    const next = now + D;
    const before = { ...calls };
    const r = await noveltyStep(s, universe, fakeHl(next).io, next, mem);
    expect(r.finished).toBe(true);
    expect(r.calls).toBe(3 + 2);
    expect(calls).toEqual(before); // the old fake was not used
    // The spike is history now (and SPIKE cools down): nothing goes out.
    expect(r.events).toEqual([]);
  });

  test("a failed read stops the tick and is retried; after 3 tries the market is judged on price or skipped", async () => {
    const now = Date.UTC(2026, 10, 29, 0, 5, 20);
    const { io } = fakeHl(now);
    const broken: NoveltyIo = { candles: (c) => (c === "GONE" ? Promise.reject(new Error("429")) : io.candles(c)), fundingPage: () => Promise.reject(new Error("429")) };
    const mem = new Map<string, Bar[]>();
    let s = emptyNovelty();
    const steps = [];
    for (let i = 0; i < 6; i++) {
      const r = await noveltyStep(s, () => [coin("SPIKE"), coin("GONE", 1)], broken, now, mem);
      s = r.state;
      steps.push(r);
      if (r.finished) break;
    }
    expect(steps.map((r) => r.calls)).toEqual([2, 1, 2, 1, 1]); // candles and a refused page; a page; the 3rd page (judged on price) and GONE's 1st; GONE twice more
    const last = steps.at(-1)!;
    expect(last.finished).toBe(true);
    expect(last.events.map((e) => e.coin)).toEqual(["SPIKE"]);
    expect(last.note).toContain("SPIKE: funding failed (429), judged on price");
    expect(last.note).toContain("GONE: candles failed (429)");
  });

  test("the store copy wins only with a newer finished bar", () => {
    const local = { ...emptyNovelty(), bar: "2026-11-27" };
    const stored = { ...emptyNovelty(), bar: "2026-11-28" };
    expect(newerNovelty(local, stored)).toBe(stored);
    expect(newerNovelty(stored, local)).toBe(stored);
    expect(newerNovelty(null, null)).toEqual(emptyNovelty());
    expect(closedBar(Date.UTC(2026, 10, 29, 0, 0, 20))).toBe("2026-11-28");
  });
});

describe("replayNovelty", () => {
  test("runs the live admission bar by bar: a spike goes out once, the cooldown holds its echo", () => {
    const a = quiet(420, 3);
    a.v[410] = 1e5;
    a.v[411] = 1e6; // a bigger spike the next day: a new extreme again, but cooling down
    const r = replayNovelty([{ coin: coin("A"), d: a }, { coin: coin("B", 1), d: quiet(420, 4) }], 30);
    const out = r.events.map((e) => [e.coin, e.t.slice(0, 10)]);
    expect(out).toContainEqual(["A", new Date(a.t[410]! + D).toISOString().slice(0, 10)]);
    expect(r.perDay.find((x) => x.bar === new Date(a.t[411]!).toISOString().slice(0, 10))).toMatchObject({ hits: 1, low: 0, held: 1 });
    expect(r.perDay.length).toBe(30);
  });
});
