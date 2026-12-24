// The shared daily volatility read (src/volatility-day.ts): the figures, their ranks, the trend, the one line, what a stop
// is worth in normal days, and the cached reader. No network.
import { describe, expect, test } from "bun:test";
import { missingOf } from "../src/relay/relay.ts";
import { radarText } from "../src/desk/tools.ts";
import { atr } from "../src/stats.ts";
import { closedDays, DAY_VOL, dayVolLine, dayVolRead, readDayVol, stopInDays, stopNote, trendOf, volEveryMs, withDayVol } from "../src/volatility-day.ts";
import type { Bar, Idea } from "../src/types.ts";

const D = 86_400_000;
const NOW = Date.UTC(2026, 11, 20, 12);
const TODAY = Math.floor(NOW / D) * D;

/** Closed daily bars ending yesterday. Each day moves `move(i)` (alternating sign) and ranges a little past it. */
function days(n: number, move: (i: number) => number, start = 100): Bar[] {
  let px = start;
  return Array.from({ length: n }, (_, i) => {
    const o = px;
    px *= Math.exp(move(i) * (i % 2 ? 1 : -1));
    return { t: TODAY - (n - i) * D, o, h: Math.max(o, px) * 1.002, l: Math.min(o, px) * 0.998, c: px, v: 1 };
  });
}
const wobble = (i: number) => 0.03 + 0.005 * Math.sin(i / 9);
const quietEnd = (n: number, tail = 40) => days(n, (i) => (i >= n - tail ? 0.005 : wobble(i)));
const wildEnd = (n: number, tail = 10) => days(n, (i) => (i >= n - tail ? 0.09 : wobble(i)));
const iv = (n: number, f: (i: number) => number) => Array.from({ length: n }, (_, i) => ({ t: TODAY - (n - 1 - i) * D, v: f(i) }));

describe("the read", () => {
  test("ATR 14 as % of price and annualized realized volatility over 7d, 14d and 30d", () => {
    const b = days(420, wobble);
    const r = dayVolRead("SOL", b, null, NOW)!;
    expect(r.range.abs).toBe(atr(b, 14)!);
    expect(r.range.pct).toBeCloseTo((atr(b, 14)! / b.at(-1)!.c) * 100, 2);
    const rets = b.slice(-7).map((x, i) => Math.log(x.c / b[b.length - 8 + i]!.c));
    const m = rets.reduce((a, x) => a + x, 0) / 7;
    expect(r.realized.d7!.pct).toBeCloseTo(Math.sqrt((rets.reduce((a, x) => a + (x - m) ** 2, 0) / 6) * 365) * 100, 2);
    expect(r.at).toBe(TODAY);
    expect(r.dvol).toBeNull();
  });

  test("each figure is ranked against the coin's own past year: the same day is quiet for one coin and wild for another", () => {
    const quiet = dayVolRead("BTC", quietEnd(420), null, NOW)!;
    const wild = dayVolRead("BTC", wildEnd(420), null, NOW)!;
    for (const x of [quiet.range, quiet.realized.d7!, quiet.realized.d14!, quiet.realized.d30!]) {
      expect(x.days).toBe(365);
      expect(x.rank!).toBeLessThanOrEqual(10);
    }
    expect(wild.range.rank!).toBeGreaterThanOrEqual(90);
    expect(wild.realized.d7!.rank!).toBeGreaterThanOrEqual(90);
    // The scale of the coin does not matter, only its own history: the same shape ten times calmer ranks the same.
    const calm = dayVolRead("BTC", days(420, (i) => (i >= 410 ? 0.09 : wobble(i)) / 10), null, NOW)!;
    expect(calm.realized.d7!.rank).toBe(wild.realized.d7!.rank);
  });

  test("a young coin ranks against what it has and says so; under the minimum there is a figure and no rank", () => {
    const young = dayVolRead("LIT", days(200, wobble), null, NOW)!;
    expect(young.range.days).toBe(185);
    expect(young.range.rank).not.toBeNull();
    expect(dayVolLine(young)).toContain("percentile of its 185d");
    const fresh = dayVolRead("NEW", days(40, wobble), null, NOW)!;
    expect([fresh.range.rank, fresh.range.trend]).toEqual([null, null]);
    expect(dayVolLine(fresh)).toContain("of history, not ranked");
    expect(dayVolRead("NEW", days(20, wobble), null, NOW)!.realized.d30).toBeNull();
    expect(dayVolRead("NEW", days(14, wobble), null, NOW)).toBeNull();
  });

  test("old candles are not today's volatility", () => {
    const old = days(420, wobble).map((b) => ({ ...b, t: b.t - 10 * D }));
    expect(dayVolRead("BTC", old, null, NOW)).toBeNull();
    const stale = iv(400, () => 50).map((x) => ({ ...x, t: x.t - 10 * D }));
    expect(dayVolRead("BTC", days(420, wobble), stale, NOW)!.dvol).toBeNull();
  });

  test("rising and falling are measured against the series' own usual change", () => {
    const noisy = (end: number) => [...Array.from({ length: 200 }, (_, i) => 50 + 5 * Math.sin(i / 3)), ...Array.from({ length: 8 }, (_, i) => 50 + (end * i) / 7)];
    expect(trendOf(noisy(20))).toBe("rising");
    expect(trendOf(noisy(-20))).toBe("falling");
    expect(trendOf(noisy(0.2))).toBe("flat");
    expect(trendOf(Array(200).fill(5))).toBe("flat");
    expect(trendOf([1, 2, 3])).toBeNull();
    expect(dayVolRead("BTC", wildEnd(420), null, NOW)!.range.trend).toBe("rising");
  });

  test("DVOL is ranked on its own year, with its trend", () => {
    const r = dayVolRead("BTC", days(420, wobble), iv(421, (i) => (i > 413 ? 50 + (i - 413) * 4 : 50 + 3 * Math.sin(i / 5))), NOW)!;
    expect(r.dvol).toMatchObject({ pct: 78, rank: 100, days: 365, trend: "rising" });
    expect(dayVolLine(r)).toMatch(/^BTC normal 1d range \d+\.\d% \(\d+(st|nd|rd|th) percentile of its 1y, (rising|falling|flat)\); realized, annualized: 7d \d+% \(.+\), 14d \d+% \(.+\), 30d \d+% \(.+\); DVOL 78 \(100th, rising\)$/);
  });
});

describe("a stop in normal days", () => {
  test("distance over a normal day, and the size each 1% of equity buys", () => {
    expect(stopInDays(100, 98, 4)).toEqual({ stopPct: 2, dayPct: 4, days: 0.5, perPct: 0.5, perPctOneDay: 0.25 });
    expect(stopInDays(100, 102, 4)!.days).toBe(0.5);
    expect(stopNote(100, 98, 4)).toBe("stop 2.00% away is 0.50x a normal 1d range (4.0%): each 1% of equity at risk buys 0.50x equity, 0.25x with a stop one normal day wide");
    for (const bad of [null, undefined, 0, NaN]) expect(stopNote(100, 98, bad)).toBeNull();
    expect(stopNote(100, 100, 4)).toBeNull();
  });

  const i = { coin: "SOL", side: "long", setup: "fade_extension", entry: 100, zone: 100, stop: 98, target: 106, rr: 3, score: 5, thesis: "t" } as unknown as Idea;
  test("an idea on any coin gets the line, and nothing but its evidence changes", () => {
    const r = dayVolRead("SOL", days(420, wobble), null, NOW)!;
    const out = withDayVol(i, r);
    expect(out.evidence).toStartWith("evidence: volatility: SOL normal 1d range");
    expect(out.evidence).toContain("x a normal 1d range");
    const { evidence: _, ...rest } = out;
    expect(rest as Idea).toEqual(i);
    expect(withDayVol({ ...i, evidence: "evidence: squeeze x" }, r).evidence).toStartWith("evidence: squeeze x; volatility: SOL");
    expect(withDayVol(i, undefined)).toBe(i);
  });

  test("the desk agent reads one VOL line a coin", () => {
    const r = dayVolRead("SOL", days(420, wobble), null, NOW)!;
    const text = radarText({ at: NOW, universe: ["SOL"], ideas: [], features: {}, signals: [], dayVol: { SOL: r } });
    expect(text.split("\n").filter((l) => l.startsWith("VOL "))).toEqual([`VOL ${dayVolLine(r)}`]);
  });
});

describe("the reader", () => {
  const b = days(420, wobble);
  const open = { t: TODAY, o: b.at(-1)!.c, h: b.at(-1)!.c * 3, l: 1, c: b.at(-1)!.c, v: 1 };
  function source(o: { dvolDown?: boolean; hlDown?: () => boolean } = {}) {
    const calls: string[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("deribit")) {
        const u = new URL(url);
        calls.push(`dvol:${u.searchParams.get("currency")}:${u.searchParams.get("resolution")}`);
        return o.dvolDown ? new Response("no", { status: 400 }) : Response.json({ result: { data: iv(421, () => 60).map((x) => [x.t, x.v, x.v, x.v, x.v]) } });
      }
      const { req } = JSON.parse(String(init?.body)) as { req: { coin: string; interval: string } };
      calls.push(`${req.coin}:${req.interval}`);
      if (o.hlDown?.()) return new Response("no", { status: 400 });
      return Response.json([...b, open].map((x) => ({ t: x.t, o: String(x.o), h: String(x.h), l: String(x.l), c: String(x.c), v: "1" })));
    }) as typeof fetch;
    return { f, calls };
  }

  test("today's open candle is left out, DVOL is asked for BTC and ETH only, and a second read inside VOL_EVERY costs nothing", async () => {
    const { f, calls } = source();
    const r = await readDayVol(["SOL", "BTC"], f, NOW);
    expect(Object.keys(r.reads)).toEqual(["SOL", "BTC"]);
    expect(r.gaps).toEqual({});
    expect(r.reads.BTC!.range.abs).toBe(atr(b, 14)!);
    expect(r.reads.BTC!.dvol!.pct).toBe(60);
    expect(r.reads.SOL!.dvol).toBeNull();
    expect(calls.sort()).toEqual(["BTC:1d", "SOL:1d", "dvol:BTC:1D"]);
    await readDayVol(["BTC"], f, NOW + 59 * 60_000);
    await closedDays("SOL", f, NOW + 60_000);
    expect(calls.length).toBe(3);
    await readDayVol(["BTC"], f, NOW + 61 * 60_000);
    expect(calls.length).toBe(5);
  });

  test("a new UTC day reads again whatever VOL_EVERY says", async () => {
    const { f, calls } = source();
    const late = TODAY + D - 60_000;
    await closedDays("SOL", f, late, { VOL_EVERY: "1d" });
    await closedDays("SOL", f, late + 30_000, { VOL_EVERY: "1d" });
    expect(calls.length).toBe(1);
    await closedDays("SOL", f, late + 2 * 60_000, { VOL_EVERY: "1d" });
    expect(calls.length).toBe(2);
    expect([volEveryMs({}), volEveryMs({ VOL_EVERY: "4h" })]).toEqual([3_600_000, 4 * 3_600_000]);
  });

  test("DVOL down leaves the rest of the read; candles down leaves the coin out with why, and is tried again", async () => {
    const a = await readDayVol(["BTC"], source({ dvolDown: true }).f, NOW);
    expect(a.reads.BTC!.range.pct).toBeGreaterThan(0);
    expect(a.reads.BTC!.dvol).toBeNull();
    expect(a.gaps.BTC).toContain("DVOL");
    let down = true;
    const { f } = source({ hlDown: () => down });
    const x = await readDayVol(["SOL"], f, NOW);
    expect(x.reads).toEqual({});
    expect(x.gaps.SOL).toBeTruthy();
    down = false;
    expect((await readDayVol(["SOL"], f, NOW)).reads.SOL).toBeDefined();
  });
});

test("the relay names a coin's missing volatility with why", () => {
  const m = { snapshot: { assets: [{ sym: "SOL", volatility: { range1d: { v: { pct: 5, rank: 40, days: 365, trend: "flat" }, src: "x", at: null }, dvol: { v: null, src: "Deribit DVOL", at: null, note: "Deribit has DVOL for BTC and ETH only" } } }], equities: [], fearGreed: { v: 1, src: "x" }, etf: { v: [], src: "x" }, byHand: [] }, tape: null, briefing: null } as unknown as Parameters<typeof missingOf>[0];
  expect(missingOf(m)).toEqual([{ field: "snapshot.assets.SOL.volatility.dvol", why: "Deribit has DVOL for BTC and ETH only" }]);
});

test("the parameters hold together: the history covers the ranking year and the longest window", () => {
  expect(DAY_VOL.historyDays).toBeGreaterThanOrEqual(DAY_VOL.lookback + Math.max(...DAY_VOL.windows, DAY_VOL.atr) + 1);
});
