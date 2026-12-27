import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { ideaAlert, ideaLines, replayNote } from "../src/format.ts";
import { clusterInterval, coinDataAt, grade, ideasAt, replay, replayLine, replaySummary, renderReplay, runReplay, summarize, type Graded, type ReplaySummary } from "../src/replay.ts";
import { chartOf } from "../src/charts/settings.ts";
import { bestIdea, rrWeight, scan, selectIdeas, type State } from "../src/scan.ts";
import type { Bar, Idea, Report } from "../src/types.ts";

const H = 3_600_000;
const D = 24 * H;
const T0 = Date.UTC(2026, 0, 1);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A driftless hourly random walk: symmetric steps, so no setup has an edge on it. `jump` adds rare larger steps (still
 * symmetric) so the fixture fires more often. */
function walk(seed: number, days: number, base = 100, jump = 0): Bar[] {
  const r = rng(seed);
  const gauss = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
  const out: Bar[] = [];
  let c = base;
  for (let i = 0; i < days * 24; i++) {
    const o = c;
    const big = jump && r() < 0.02 ? jump : 1;
    c = o * Math.exp(0.006 * big * gauss());
    out.push({ t: T0 + i * H, o, h: Math.max(o, c) * (1 + 0.002 * r()), l: Math.min(o, c) * (1 - 0.002 * r()), c, v: 1 });
  }
  return out;
}

const FIXTURE: Record<string, Bar[]> = { AAA: walk(1, 62, 100, 4), BBB: walk(2, 62, 3, 4), CCC: walk(3, 62, 40_000, 4), DDD: walk(4, 62, 12, 4), EEE: walk(5, 62, 250, 4), FFF: walk(6, 62, 0.8, 4) };
const CFG = { ...DEFAULT_CONFIG, core: Object.keys(FIXTURE), emergingSlots: 0 };

/** A fake exchange that serves the fixture as it stood at `now`: closed bars, then a forming bar at the hour's open. */
function exchangeAt(all: Record<string, Bar[]>, now: number) {
  const open = (c: string) => all[c]!.find((b) => b.t === now)!.o;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const json = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });
    if (!String(input).includes("hyperliquid")) return new Response("blocked", { status: 451 });
    const body = JSON.parse(String(init?.body));
    if (body.type === "metaAndAssetCtxs")
      return json([
        { universe: Object.keys(all).map((name) => ({ name, maxLeverage: 0 })) },
        Object.keys(all).map((c) => ({ markPx: String(open(c)), oraclePx: String(open(c)), funding: "0.0000125", openInterest: "0", dayNtlVlm: "0", prevDayPx: String(open(c)) })),
      ]);
    if (body.type === "candleSnapshot") {
      const o = open(body.req.coin);
      const closed = all[body.req.coin]!.filter((b) => b.t >= body.req.startTime && b.t < now);
      return json([...closed, { t: now, o, h: o, l: o, c: o, v: 0 }].map((x) => ({ t: x.t, o: String(x.o), h: String(x.h), l: String(x.l), c: String(x.c), v: String(x.v) })));
    }
    if (body.type === "fundingHistory") return json(Array.from({ length: 168 }, (_, i) => ({ fundingRate: "0.0000125", time: now - (168 - i) * H })));
    return new Response("blocked", { status: 451 });
  }) as typeof fetch;
}

describe("replay follows the live scan", () => {
  const { runs, graded } = replay(FIXTURE, { config: CFG });

  test("parity: every replayed run lists the ideas scan() builds from the candles cut at that hour", async () => {
    expect(runs.length).toBeGreaterThan(40);
    let sent: State["sent"] = {};
    let ideas = 0;
    let repeats = 0;
    for (const run of runs) {
      const live = await scan({ fetch: exchangeAt(FIXTURE, run.t), now: run.t, config: CFG, state: { hlOi: {}, sent }, regime: false });
      sent = live.state.sent;
      expect(live.report.ideas).toEqual(run.ideas);
      ideas += run.ideas.length;
      repeats += run.ideas.filter((i) => i.repeat).length;
    }
    // The fixture has to exercise the path: ideas, and the 12h repeat rule.
    expect(ideas).toBeGreaterThan(10);
    expect(repeats).toBeGreaterThan(0);
    // A slower chart's idea is graded only when its whole hold is in the candles, so the last weeks' are left out.
    const hourly = runs.flatMap((r) => r.ideas).filter((i) => !i.repeat && chartOf(i) === "1h").length;
    expect(graded.filter((g) => chartOf(g.idea) === "1h")).toHaveLength(hourly);
    expect(graded.length).toBeLessThanOrEqual(ideas - repeats);
  });

  test("no lookahead: bars after t, and the rest of t's own bar, do not change the ideas at t", () => {
    let fired = 0;
    for (const run of runs) {
      const t = run.t;
      const past = Object.fromEntries(Object.entries(FIXTURE).map(([c, b]) => [c, b.filter((x) => x.t <= t).map((x) => (x.t === t ? { ...x, h: x.o, l: x.o, c: x.o } : x))]));
      const future = Object.fromEntries(Object.entries(FIXTURE).map(([c, b]) => [c, b.map((x) => (x.t < t ? x : x.t === t ? { ...x, h: x.o * 3, l: x.o / 3, c: x.o * 2 } : { ...x, o: x.o * 5, h: x.h * 9, l: x.l / 9, c: x.c * 5 }))]));
      const a = ideasAt(past, t, {}, CFG);
      const b = ideasAt(future, t, {}, CFG);
      expect(b.ideas).toEqual(a.ideas);
      fired += a.ideas.length;
    }
    expect(fired).toBeGreaterThan(10);
  });

  test("the view at t holds only closed bars and a flat forming bar at the open", () => {
    const t = T0 + 50 * D + 9 * H;
    const d = coinDataAt("AAA", FIXTURE.AAA!, t)!;
    const last = d.bars1h.at(-1)!;
    const open = FIXTURE.AAA!.find((b) => b.t === t)!.o;
    expect(last).toEqual({ t, o: open, h: open, l: open, c: open, v: 0 });
    expect(d.ctx.mark).toBe(open);
    expect(d.bars1h.slice(0, -1).every((b) => b.t + H <= t && b.t >= t - 45 * D)).toBe(true);
    // Too little history, or no bar at t: not scanned.
    expect(coinDataAt("AAA", FIXTURE.AAA!, T0 + 10 * D)).toBeNull();
    expect(coinDataAt("AAA", FIXTURE.AAA!, t + 1)).toBeNull();
  });
});

describe("grading", () => {
  const bar = (i: number, h: number, l: number, c: number): Bar => ({ t: T0 + i * H, o: 100, h, l, c, v: 1 });
  const long = { side: "long" as const, entry: 100, stop: 98, target: 106 };

  test("the stop wins when stop and target sit inside one bar", () => {
    expect(grade([bar(0, 101, 99, 100), bar(1, 107, 97, 100)], T0, long, 72, 0)).toEqual({ outcome: "stop", hours: 2, grossR: -1, netR: -1 });
  });

  test("first touch decides, in R of the idea's own risk", () => {
    expect(grade([bar(0, 101, 99, 100), bar(1, 106, 99, 105), bar(2, 100, 90, 91)], T0, long, 72, 0)).toMatchObject({ outcome: "target", hours: 2, grossR: 3 });
    expect(grade([bar(0, 105, 101, 104), bar(1, 103, 94, 95)], T0, { side: "short", entry: 100, stop: 106, target: 94 }, 72, 0)).toMatchObject({ outcome: "target", grossR: 1 });
    expect(grade([bar(0, 106, 101, 104)], T0, { side: "short", entry: 100, stop: 106, target: 94 }, 72, 0)).toMatchObject({ outcome: "stop", grossR: -1 });
  });

  test("neither touched: marked to the last close inside the horizon, later bars ignored", () => {
    const bars = [bar(0, 101, 99, 100), bar(1, 102, 99, 101), bar(2, 103, 99, 103), bar(3, 200, 1, 150)];
    expect(grade(bars, T0, long, 3, 0)).toEqual({ outcome: "time", hours: 3, grossR: 1.5, netR: 1.5 });
  });

  test("the fee is a round trip in percent of notional, charged in R on every outcome", () => {
    // 0.15% of 100 = 0.15 against a risk of 2 = 0.075R.
    expect(grade([bar(0, 106, 99, 105)], T0, long, 72, 0.15)!.netR).toBeCloseTo(3 - 0.075, 10);
    expect(grade([bar(0, 101, 97, 98)], T0, long, 72, 0.15)!.netR).toBeCloseTo(-1.075, 10);
    expect(grade([bar(0, 101, 99, 101)], T0, long, 1, 0.15)!.netR).toBeCloseTo(0.5 - 0.075, 10);
  });

  test("no bar at t: not graded", () => {
    expect(grade([bar(1, 101, 99, 100)], T0, long)).toBeNull();
  });
});

describe("statistics", () => {
  const g = (dayIdx: number, netR: number, over: Partial<Idea> = {}): Graded => ({
    t: T0 + dayIdx * D,
    outcome: netR > 0 ? "target" : "stop",
    hours: 1,
    grossR: netR,
    netR,
    idea: { coin: "X", side: "long", setup: "fade_extension", thesis: "", entry: 1, stop: 0.9, target: 1.3, rr: 3, invalidation: "", signals: [], score: 1, ...over },
  });

  test("rows per setup and side: n, day clusters, hit rate, breakeven at the mean quoted R:R, mean net R", () => {
    const rows = summarize([g(0, 3), g(0, -1), g(1, -1), g(2, -1, { side: "short", rr: 5 })]);
    expect(rows.map((r) => `${r.setup} ${r.side}`)).toEqual(["fade_extension all", "fade_extension long", "fade_extension short"]);
    expect(rows[0]).toMatchObject({ n: 4, clusters: 3, hitRate: 0.25, meanRR: 3.5, breakevenHitRate: 1 / 4.5, meanNetR: 0, insufficient: true });
    expect(rows[0]!.ci[0]).toBeLessThanOrEqual(0);
    expect(rows[0]!.ci[1]).toBeGreaterThanOrEqual(0);
    expect(rows[2]).toMatchObject({ n: 1, clusters: 1 });
  });

  test("insufficient is the cluster count against the stated minimum, nothing else", () => {
    const many = Array.from({ length: 30 }, (_, i) => g(i, i % 2 ? 1 : -1));
    expect(summarize(many)[0]!.insufficient).toBe(false);
    expect(summarize(many.slice(1))[0]!.insufficient).toBe(true);
    expect(summarize(many, { minClusters: 31 })[0]!.insufficient).toBe(true);
  });

  test("the interval resamples days, not ideas: ten ideas on one day have no spread", () => {
    const sameDay = clusterInterval(Array.from({ length: 10 }, (_, i) => ({ t: T0 + i * H, x: i % 2 ? 1 : -1 })));
    expect(sameDay).toEqual({ clusters: 1, lo: 0, hi: 0 });
    const spread = clusterInterval(Array.from({ length: 10 }, (_, i) => ({ t: T0 + i * D, x: i % 2 ? 1 : -1 })));
    expect(spread.clusters).toBe(10);
    expect(spread.lo).toBeLessThan(0);
    expect(spread.hi).toBeGreaterThan(0);
  });

  test("zero edge: on driftless random walks no setup's net R interval sits above zero", () => {
    const coins = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`W${i}`, walk(100 + i, 125, 50)]));
    const s = replaySummary(coins, { now: T0 });
    const all = s.rows.filter((r) => r.side === "all");
    expect(all.reduce((a, r) => a + r.n, 0)).toBeGreaterThan(30);
    for (const r of all) expect(r.ci[0]).toBeLessThanOrEqual(0);
    expect(renderReplay(s)).toContain("price-only");
  });
});

describe("evidence line and the injected fetch", () => {
  const summary: ReplaySummary = {
    generatedAt: "2026-11-21T00:00:00.000Z",
    window: { from: "2026-06-17", to: "2026-11-18" },
    coins: ["BTC"],
    scans: 600,
    params: { scanHoursUtc: [9, 13, 17, 21], historyDays: 45, horizonH: 72, feePct: 0.15, minClusters: 30, bootstrap: 2000, seed: 7, minRR: 2 },
    rows: [
      { setup: "fade_extension", side: "all", n: 500, clusters: 120, hitRate: 0.17, meanRR: 3.5, breakevenHitRate: 0.22, meanNetR: -0.17, ci: [-0.41, 0.15], insufficient: false },
      { setup: "sweep_reclaim", side: "all", n: 9, clusters: 7, hitRate: 0.33, meanRR: 3, breakevenHitRate: 0.25, meanNetR: 0.3, ci: [-0.5, 1.1], insufficient: true },
    ],
    limits: [],
  };

  test("numbers from the summary, the cluster count spelled out when short, no verdict", () => {
    expect(replayLine("fade_extension", summary)).toBe("replay: n=500, hit 17% vs 22% breakeven, net -0.17R [-0.41, 0.15], 120 day clusters, price-only, 2026-06-17..2026-11-18");
    expect(replayLine("sweep_reclaim", summary)).toContain("7 day clusters (under 30)");
    expect(replayLine("flush_reversion", summary)).toBe("replay: no evidence (price-only replay, this setup did not fire in it)");
    expect(replayLine("fade_extension", null)).toBe("replay: not run");
    expect(replayLine("fade_extension", { ...summary, generatedAt: null })).toBe("replay: not run");
  });

  test("the push text and the idea lines carry the line for the idea's setup", () => {
    const idea: Idea = { coin: "BTC", side: "long", setup: "flush_reversion", thesis: "t", entry: 100, stop: 98, target: 106, rr: 3, invalidation: "i", signals: [], score: 3 };
    const report = { generatedAt: "", venues: {}, universe: [], ideas: [idea], watch: [], signals: {}, features: {} } as Report;
    expect(replayNote("flush_reversion")).toStartWith("replay: ");
    expect(ideaAlert(report.ideas[0]!)).toContain(replayNote("flush_reversion"));
    expect(ideaLines(idea)).toContain(`  ${replayNote("flush_reversion")}`);
  });

  test("runReplay reads candles only through the fetch it is given; a failed coin is named and left out", async () => {
    const asked: string[] = [];
    const { summary: s, failed } = await runReplay(
      ["AAA", "GONE", "EMPTY"],
      async (coin) => {
        asked.push(coin);
        if (coin === "GONE") throw new Error("404");
        return coin === "EMPTY" ? [] : FIXTURE.AAA!;
      },
      { config: CFG, now: T0 },
    );
    expect(asked).toEqual(["AAA", "GONE", "EMPTY"]);
    expect(failed).toEqual({ GONE: "404", EMPTY: "no candles" });
    expect(s.coins).toEqual(["AAA"]);
    expect(s.generatedAt).toBe(new Date(T0).toISOString());
    expect(s.scans).toBeGreaterThan(0);
  });
});

describe("the coin's idea", () => {
  const idea = (over: Partial<Idea>): Idea => ({ coin: "X", side: "long", setup: "fade_extension", thesis: "", entry: 1, stop: 0.9, target: 1.3, rr: 3, invalidation: "", signals: [], score: 3, ...over });

  test("R:R weighs the pick without a hard line", () => {
    const fade = idea({ rr: 2.1 });
    const sweep = idea({ setup: "sweep_reclaim", rr: 6 });
    // Same score, both at full R:R weight: the first one built stands, whatever the quoted R:R.
    expect(bestIdea([fade, sweep], DEFAULT_CONFIG)).toBe(fade);
    // A thinner R:R ranks lower at the same score, and is still returned when it is all there is.
    expect(bestIdea([idea({ rr: 1.2 }), sweep], DEFAULT_CONFIG)).toBe(sweep);
    expect(bestIdea([idea({ rr: 1.2 })], DEFAULT_CONFIG)?.rr).toBe(1.2);
    expect(bestIdea([fade, idea({ setup: "sweep_reclaim", score: 3.3 })], DEFAULT_CONFIG)?.setup).toBe("sweep_reclaim");
    // A much higher score can beat a full-weight R:R: 1.8 to 1 weighs 0.81, so score 4 x 0.81 > 3 x 1.
    expect(bestIdea([fade, idea({ setup: "flush_reversion", rr: 1.8, score: 4 })], DEFAULT_CONFIG)?.setup).toBe("flush_reversion");
    expect(bestIdea([], DEFAULT_CONFIG)).toBeUndefined();
  });
});

describe("no hard R:R line between ideas and the watchlist", () => {
  const idea = (over: Partial<Idea>): Idea => ({ coin: "X", side: "long", setup: "fade_extension", thesis: "", entry: 1, stop: 0.9, target: 1.3, rr: 3, invalidation: "", signals: [], score: 3, ...over });

  test("the weight is smooth: full from minRR, shrinking below, 0 with no reward", () => {
    expect(rrWeight(2, DEFAULT_CONFIG)).toBe(1);
    expect(rrWeight(5, DEFAULT_CONFIG)).toBe(1);
    expect(rrWeight(1.8, DEFAULT_CONFIG)).toBeCloseTo(0.81, 5);
    expect(rrWeight(1, DEFAULT_CONFIG)).toBeCloseTo(0.25, 5);
    expect(rrWeight(0, DEFAULT_CONFIG)).toBe(0);
    expect(rrWeight(-0.5, DEFAULT_CONFIG)).toBe(0);
  });

  test("an idea under 2:1 is reported, not sent to the watchlist; only no reward sends one there, and nothing limits how many are reported", () => {
    const thin = idea({ coin: "A", rr: 1.6, score: 5 });
    const none = idea({ coin: "B", rr: 0, score: 9 });
    const r = selectIdeas([thin, none], () => 0.01, {}, 0, DEFAULT_CONFIG);
    expect(r.ideas.map((i) => i.coin)).toEqual(["A"]);
    expect(r.watch.map((w) => [w.coin, w.why])).toEqual([["B", "R:R 0.00: no reward after the stop"]]);
    const many = Array.from({ length: 12 }, (_, n) => n + 1).map((n) => idea({ coin: `C${n}`, rr: 1.5, score: n }));
    const all = selectIdeas(many, () => 0.01, {}, 0, DEFAULT_CONFIG);
    expect(all.ideas.map((i) => i.coin)).toEqual(many.map((i) => i.coin).reverse());
    expect(all.watch).toEqual([]);
  });
});
