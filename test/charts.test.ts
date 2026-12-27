// Ideas by chart: the settings file, each chart's own read, ranking kept apart, and the readers' packets.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { chartIdeas, readChart, weeks } from "../src/charts/read.ts";
import { barOpen, BUILT_CHARTS, chartOf, chartsOn, ideaKey, nextBar, parseCharts } from "../src/charts/settings.ts";
import { loadCharts } from "../src/charts/load.ts";
import { chartPacket, itemChart, LATEST_KEY, readCharts, writeLatest, writeRead } from "../src/charts/store.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { scanItems } from "../src/routine.ts";
import { bestPerChart, selectIdeas } from "../src/scan.ts";
import type { Bar, Idea, Report } from "../src/types.ts";
import { appendItems, deskItem } from "../src/watch/queue.ts";

const H = 3_600_000;
const D = 24 * H;
const root = new URL("../", import.meta.url);
/** Monday 2026-11-16, 10:30 UTC. */
const NOW = Date.UTC(2026, 10, 16, 10, 30);
const file = () => JSON.parse(readFileSync(new URL("radar/timeframes.json", root), "utf8")) as { charts: Record<string, Record<string, unknown>> };
const idea = (over: Partial<Idea> = {}): Idea => ({ coin: "BTC", side: "long", setup: "fade_extension", tf: "1h", thesis: "", entry: 100, stop: 95, target: 115, rr: 3, invalidation: "", signals: [], score: 3, ...over });

describe("settings", () => {
  test("the file reads clean, and every chart in it has its instructions", () => {
    const { charts, dropped } = parseCharts(file());
    expect(dropped).toEqual([]);
    expect(chartsOn(charts)).toEqual(["1w", "1d", "4h", "1h"]);
    for (const tf of [...Object.keys(charts), "reader"]) expect([tf, existsSync(new URL(`prompts/timeframes/${tf}.md`, root))]).toEqual([tf, true]);
  });

  test("a chart is switched off, changed or added in the file alone", () => {
    const f = file();
    f.charts["1h"]!.on = false;
    f.charts["15m"] = { on: true, read_on: ["event"], setups: ["fade_extension"], move_bars: [4, 24], range_bars: 72, hold_bars: 72, exit: "target" };
    expect(chartsOn(parseCharts(f).charts)).toEqual(["1w", "1d", "4h", "15m"]);
  });

  test("a typo leaves out that chart or setup and names it; nothing usable throws", () => {
    const f = file();
    f.charts["4h"]!.range_bars = "72";
    (f.charts["1w"]!.setups as string[]).push("flush_reversion");
    f.charts["2h"] = f.charts["1d"]!;
    const r = parseCharts(f);
    expect(Object.keys(r.charts)).toEqual(["1h", "1d", "1w"]);
    expect(r.dropped.join("; ")).toContain("4h (range_bars)");
    expect(r.dropped.join("; ")).toContain("1w.flush_reversion");
    expect(r.dropped.join("; ")).toContain("2h (not a chart");
    expect(() => parseCharts({})).toThrow("no usable chart");
  });

  test("the server reads the committed file, and its own copy when it can't", async () => {
    const f = file();
    f.charts["1w"]!.on = false;
    const env = { RADAR_GITHUB_TOKEN: "t", RADAR_GITHUB_REPO: "o/r" };
    const net = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;
    const got = await loadCharts(env, net(JSON.stringify(f)));
    expect([chartsOn(got.charts), got.note]).toEqual([["1d", "4h", "1h"], "from radar/timeframes.json"]);
    expect((await loadCharts(env, net("no", 500))).charts).toBe(BUILT_CHARTS);
    expect((await loadCharts({}, net("no", 500))).note).toBe("the deployed copy");
  });

  test("weeks open on Monday, days and 4h bars on UTC", () => {
    expect(new Date(barOpen("1w", NOW)).toISOString()).toBe("2026-11-16T00:00:00.000Z");
    expect(new Date(barOpen("1w", NOW - 11 * H)).toISOString()).toBe("2026-11-09T00:00:00.000Z");
    expect(new Date(nextBar("4h", NOW)).toISOString()).toBe("2026-11-16T12:00:00.000Z");
  });

  test("an idea's chart is read from how its setup names it", () => {
    expect(["1D", "4h", "1D trend, 4h entry", "1h trigger, 72h hold", undefined, "1W"].map((tf) => chartOf({ tf }))).toEqual(["1d", "4h", "1d", "1h", "1h", "1w"]);
    expect(ideaKey(idea())).toBe("BTC:long:fade_extension");
    expect(ideaKey(idea({ tf: "1D" }))).toBe("BTC:long:fade_extension:1d");
  });
});

/** Daily bars chopping around 100, then a run up over `run` weeks that closes off its high. */
function days(n: number, run: number): Bar[] {
  const start = barOpen("1w", NOW) - n * D;
  let c = 100;
  return Array.from({ length: n }, (_, i) => {
    const o = c;
    const left = n - i;
    c = left <= run * 7 && left > 4 ? o * 1.015 : left <= 4 ? o * 0.975 : 100 + Math.sin(i / 5) * 3 + Math.sin(i / 2.3) * 2;
    return { t: start + i * D, o, h: Math.max(o, c) * 1.004, l: Math.min(o, c) * 0.996, c, v: 1000 };
  });
}
const flat = (n: number, px: number): Bar[] => Array.from({ length: n }, (_, i) => ({ t: barOpen("1h", NOW) - (n - i) * H, o: px, h: px * 1.001, l: px * 0.999, c: px, v: 1 }));

describe("one chart read on its own", () => {
  const set = DEFAULT_CONFIG.charts["1w"]!;
  const src = { bars1h: flat(400, 100), days: days(420, 6) };

  test("a stretched week gives a weekly idea, with its stop and first level on weekly bars", () => {
    const r = readChart("1w", set, src, NOW)!;
    expect(r.closedAt).toBe("2026-11-16T00:00:00.000Z");
    const i = chartIdeas("BTC", r, r.close, set, DEFAULT_CONFIG).find((x) => x.setup === "fade_extension")!;
    expect(i).toMatchObject({ side: "short", tf: "1w" });
    expect(i.stop - i.entry).toBeGreaterThanOrEqual(r.atr * 0.999);
    expect(i.target).toBeCloseTo(r.range!.mid, 5);
    expect(i.signals.every((s) => s.text.includes("1w chart"))).toBe(true);
  });

  test("the hour's noise and the bar still open change nothing on it", () => {
    const calm = readChart("1w", set, src, NOW);
    const wild = src.bars1h.map((b, k) => (k > 390 ? { ...b, h: b.h * 1.4, l: b.l * 0.6, c: b.c * 1.3 } : b));
    const today: Bar = { t: barOpen("1d", NOW), o: 1, h: 900, l: 1, c: 900, v: 1 };
    expect(readChart("1w", set, { bars1h: wild, days: [...src.days, today] }, NOW)).toEqual(calm);
  });

  test("a week with a day missing is left out, a coin with few weeks has no range and no idea, an old market is not read", () => {
    const d = days(70, 2);
    expect(weeks(d)).toHaveLength(10);
    expect(weeks(d.filter((_, k) => k !== 10))).toHaveLength(9);
    const young = readChart("1w", set, { bars1h: [], days: days(140, 2) }, NOW)!;
    expect(young.range).toBeNull();
    expect(chartIdeas("NEW", young, young.close, set, DEFAULT_CONFIG).filter((i) => i.setup === "fade_extension")).toEqual([]);
    expect(readChart("1w", set, src, NOW + 60 * D)).toBeNull();
  });
});

describe("ranking stays inside a chart", () => {
  const all = [idea({ tf: "1h", score: 9 }), idea({ tf: "1h", score: 8, coin: "ETH" }), idea({ tf: "1h", score: 7, coin: "SOL" }), idea({ tf: "4h", score: 2 }), idea({ tf: "1D", score: 1.5, side: "short" }), idea({ tf: "1W", score: 1.2 })];

  test("one coin keeps its best idea on every chart, and a chart that is off proposes none", () => {
    expect(bestPerChart([idea({ score: 5 }), idea({ score: 6, side: "short" }), idea({ tf: "1W", score: 1 })], DEFAULT_CONFIG).map((i) => [chartOf(i), i.score])).toEqual([["1w", 1], ["1h", 6]]);
    const off = { ...DEFAULT_CONFIG, charts: { ...DEFAULT_CONFIG.charts, "1w": { ...DEFAULT_CONFIG.charts["1w"]!, on: false } } };
    expect(bestPerChart([idea({ tf: "1W" })], off)).toEqual([]);
  });

  test("loud hourly ideas never push a weekly one down: every chart's first comes before any chart's second", () => {
    const r = selectIdeas(all, () => 1, {}, NOW, DEFAULT_CONFIG).ideas;
    expect(r.map((i) => [chartOf(i), i.rank, i.coin])).toEqual([["1w", 1, "BTC"], ["1d", 1, "BTC"], ["4h", 1, "BTC"], ["1h", 1, "BTC"], ["1h", 2, "ETH"], ["1h", 3, "SOL"]]);
  });

  test("a weekly idea is told once a week, an hourly one again after 12h", () => {
    const first = selectIdeas(all, () => 1, {}, NOW, DEFAULT_CONFIG);
    const later = (h: number) => selectIdeas(all, () => 1, first.sent, NOW + h * H, DEFAULT_CONFIG).ideas.filter((i) => !i.repeat).map(chartOf);
    expect(later(4)).toEqual([]);
    expect(later(13)).toEqual(["4h", "1h", "1h", "1h"]);
    expect(later(25)).toEqual(["1d", "4h", "1h", "1h", "1h"]);
    expect(later(7 * 24)).toContain("1w");
  });

  test("two charts' ideas on one coin and side are two queue items", () => {
    const items = scanItems({ generatedAt: new Date(NOW).toISOString(), ideas: [idea({ tf: "1h" }), idea({ tf: "1W" })], features: {} });
    expect(new Set(items.map((x) => x.id)).size).toBe(2);
    expect(items.map((x) => itemChart(x, ["1w", "1d", "4h", "1h"]))).toEqual(["1h", "1w"]);
  });
});

describe("the readers", () => {
  const report = (ideas: Idea[]): Report => ({ generatedAt: new Date(NOW).toISOString(), venues: {}, universe: ["BTC"], ideas, watch: [], signals: {}, features: {}, charts: { settings: BUILT_CHARTS, reads: {} } });
  const body = { note: "a range", ideas: [{ coin: "BTC", side: "long", setup: "range low", state: "waiting", condition: "a close back inside", entry: 100, stop: 95, target: null, kills: "a close under it", why: "swept and held" }] };
  const signal = (kind: "order_failed" | "idea", at: number, id: string) => deskItem({ kind, severity: "high", coin: "BTC", text: "x", at: new Date(at).toISOString(), detail: null, id });

  test("a chart is due when never read, when its bar closed, or on a signal of its own; the rest stay quiet", async () => {
    const kv = new MemoryKv();
    await writeLatest(kv, report([idea({ tf: "1W", rank: 1 })]));
    const due = async (now: number) => (await readCharts(kv, now)).timeframes.filter((t) => t.due).map((t) => t.tf);
    expect(await due(NOW)).toEqual(["1w", "1d", "4h", "1h"]);
    for (const tf of ["1w", "1d", "4h", "1h"]) await writeRead(kv, tf, body, "agent", NOW);
    expect(await due(NOW + 30 * 60_000)).toEqual([]);
    // 13:00: the 4h bar closed. The 1h chart reads on a signal only, so its closed bars wake nothing.
    expect(await due(NOW + 2.5 * H)).toEqual(["4h"]);
    expect(await due(NOW + 14 * H)).toEqual(["1d", "4h"]);
    expect(await due(NOW + 7 * D)).toEqual(["1w", "1d", "4h"]);
    // An order that failed is the main run's; an hourly idea makes the 1h chart due and no other.
    await appendItems(kv, [signal("order_failed", NOW + H, "a"), signal("idea", NOW + H, "20261116T113000-BTC-idea-long-1h")], new Date(NOW + H).toISOString());
    const v = (await readCharts(kv, NOW + H)).timeframes;
    expect(v.filter((t) => t.due).map((t) => [t.tf, t.why, t.items])).toEqual([["1h", ["a signal on this chart"], ["20261116T113000-BTC-idea-long-1h"]]]);
    // Read since, still unacked: not new again.
    await writeRead(kv, "1h", body, "agent", NOW + H + 1);
    expect(await due(NOW + H + 60_000)).toEqual([]);
  });

  test("a packet holds its own chart and nothing of the others", async () => {
    const kv = new MemoryKv();
    await writeLatest(kv, report([idea({ tf: "1W", rank: 1, coin: "WEEKCOIN", exit: "owner" }), idea({ rank: 1, coin: "HOURCOIN" })]));
    const p = await chartPacket(kv, "1w", NOW);
    expect(p.ideas.map((i) => [i.coin, i.rank, i.exit])).toEqual([["WEEKCOIN", 1, "owner"]]);
    expect(JSON.stringify(p)).not.toContain("HOURCOIN");
    await expect(chartPacket(kv, "15m", NOW)).rejects.toThrow("must be one that is on");
  });

  test("a read is checked and stored; none is an answer; many are too", async () => {
    const kv = new MemoryKv();
    expect((await writeRead(kv, "1d", { note: "nothing", ideas: [] }, "agent", NOW)).ideas).toEqual([]);
    expect((await writeRead(kv, "1d", { ...body, ideas: Array.from({ length: 25 }, () => body.ideas[0]!) }, "agent", NOW)).ideas).toHaveLength(25);
    const bad = (over: object) => writeRead(kv, "1d", { ...body, ideas: [{ ...body.ideas[0]!, ...over }] }, "agent", NOW);
    await expect(bad({ stop: 105 })).rejects.toThrow("ideas.0.stop");
    await expect(bad({ target: 90 })).rejects.toThrow("ideas.0.target");
    await expect(bad({ size: 1 })).rejects.toThrow("ideas.0");
    await expect(writeRead(kv, "2h", body, "agent", NOW)).rejects.toThrow("timeframe must be one that is on");
    expect(await kv.get(LATEST_KEY)).toBeNull();
  });

  test("over the API with the routine's key, and the prompt's example answer is one it accepts", async () => {
    const { createApp } = await import("../src/journal/app.ts");
    const { Journal } = await import("../src/journal/store.ts");
    const key = "k".repeat(32);
    const app = createApp({ env: { AGENT_KEY: key }, journal: new Journal(new MemoryKv()), readRegimeFn: async (_e, now) => ({ at: now, m: null, error: null }), agent: { editor: null, now: () => NOW } });
    const call = async (path: string, json?: unknown) => {
      const r = await app(new Request(`https://desk.example/api/v1/timeframes${path}`, { method: json ? "PUT" : "GET", headers: { authorization: `Bearer ${key}` }, ...(json ? { body: JSON.stringify(json) } : {}) }));
      return [r.status, await r.json()] as [number, { timeframes: Array<{ tf: string; due: boolean; read: { note: string } | null }> }];
    };
    const prompt = readFileSync(new URL("prompts/timeframes/reader.md", root), "utf8");
    const example = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(prompt)![1]!) as { ideas: Array<Record<string, unknown>> };
    Object.assign(example.ideas[0]!, { entry: 100, stop: 95, trigger: { close: "below", level: 98 } });
    expect((await call("/1d", example))[0]).toBe(200);
    expect((await call("/1d"))[0]).toBe(200);
    expect((await call("/2h"))[0]).toBe(400);
    const [status, list] = await call("");
    expect([status, list.timeframes.map((t) => [t.tf, t.due])]).toEqual([200, [["1w", true], ["1d", false], ["4h", true], ["1h", true]]]);
    expect(list.timeframes[1]!.read!.note).toContain("what this chart shows");
  });
});
