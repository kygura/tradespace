// Calibration of p_target (src/verdicts/calibration.ts, docs/timing-spec.md section 4): a hand-computed Brier and
// reliability fixture, the exclusions, the 30-cluster floor and the store read on fake candles. The report is a record: nothing on the desk reads it.
import { describe, expect, test } from "bun:test";
import { MemoryKv } from "../src/journal/store.ts";
import { calStats, calibrationReport, outcomeRows, readCalibration, type CalRow } from "../src/verdicts/calibration.ts";
import { recordVerdicts, type VerdictRecord } from "../src/verdicts/record.ts";
import type { VerdictRow } from "../src/verdicts/read.ts";
import type { Bar } from "../src/types.ts";

const H = 3_600_000, D = 24 * H;
const NOW = Date.parse("2026-12-08T12:00:00Z");
const day = (i: number) => NOW - (i + 4) * D; // every row well past the 72h touch window

const row = (i: number, p: number, y: 0 | 1, over: Partial<CalRow> = {}): CalRow => ({ atMs: day(i), setup: "level_sweep", side: "long", coin: "BTC", p, y, against: null, forced: false, ...over });

// 30 rows on 30 UTC days: 10 at p 0.9 that hit, 10 at p 0.9 that missed, 10 at p 0.1 that missed.
// Brier = (10 x 0.01 + 10 x 0.81 + 10 x 0.01) / 30 = 8.3 / 30 = 0.276667. Base rate 1/3, its Brier 1/3 x 2/3 = 0.222222.
// Reliability: bucket 0-0.2 n 10, predicted 0.1, realized 0; bucket 0.8-1 n 20, predicted 0.9, realized 0.5.
const OVERCONFIDENT = [
  ...Array.from({ length: 10 }, (_, i) => row(i, 0.9, 1)),
  ...Array.from({ length: 10 }, (_, i) => row(10 + i, 0.9, 0)),
  ...Array.from({ length: 10 }, (_, i) => row(20 + i, 0.1, 0)),
];

describe("Brier and reliability", () => {
  test("hand-computed fixture", () => {
    const s = calStats(OVERCONFIDENT);
    expect(s).toMatchObject({ n: 30, clusters: 30, insufficient: false, brier: 0.2767, baseRate: 0.3333, brierBase: 0.2222 });
    expect(s.skill).toBeCloseTo(1 - 0.276667 / 0.222222, 3);
    expect(s.reliability).toEqual([
      { lo: 0, hi: 0.2, n: 10, predicted: 0.1, realized: 0 },
      { lo: 0.2, hi: 0.4, n: 0, predicted: null, realized: null },
      { lo: 0.4, hi: 0.6, n: 0, predicted: null, realized: null },
      { lo: 0.6, hi: 0.8, n: 0, predicted: null, realized: null },
      { lo: 0.8, hi: 1, n: 20, predicted: 0.9, realized: 0.5 },
    ]);
  });
  test("several verdicts on one UTC day are one cluster; under 30 is insufficient", () => {
    const xs = OVERCONFIDENT.map((r, i) => ({ ...r, atMs: day(i % 29) }));
    expect(calStats(xs)).toMatchObject({ n: 30, clusters: 29, insufficient: true });
  });
  test("outcomes: target first 1, kill first 0, open, none and no p_target excluded", () => {
    const v = (id: string, first: "kill" | "target" | "none" | "open" | null, pTarget: number | null = 0.6) =>
      ({ id, coin: "ETH", kind: "zone", side: "short", at: new Date(day(1)).toISOString(), pTarget, againstConsensus: true, forced: { trappedSide: "long", breaking: true }, grade: first ? { entry: 100, horizons: [], touch: { first, px: null, at: null, ambiguous: false } } : null }) as unknown as VerdictRow;
    const { rows, excluded } = outcomeRows([v("a", "target"), v("b", "kill"), v("c", "open"), v("d", "none"), v("e", "target", null), v("f", null)]);
    expect(rows.map((r) => [r.y, r.setup, r.side, r.against, r.forced])).toEqual([[1, "zone", "short", true, true], [0, "zone", "short", true, true]]);
    expect(excluded).toEqual({ noP: 1, open: 1, none: 1, ungraded: 1 });
  });
  test("each row says where it came from: the verdict, the mark at ack time, the first touch on the candles; who decided against", () => {
    const at = new Date(day(1)).toISOString();
    const markSrc = { source: "mark (allMids)", venue: "hyperliquid", at, raw: 100 };
    const base = { coin: "ETH", kind: "zone", side: "short", at, pTarget: 0.6, againstConsensus: true, forced: null, grade: { entry: 100, horizons: [], touch: { first: "target", px: 90, at: new Date(day(2)).toISOString(), ambiguous: false } } };
    const { rows } = outcomeRows([{ ...base, id: "v3", markSrc, gate: { ok: true, reason: "x" } }, { ...base, id: "v2" }] as unknown as VerdictRow[]);
    expect(rows[0]).toMatchObject({ id: "v3", againstBy: "code", src: [markSrc, { source: "first target touch (1h candles)", venue: "hyperliquid", at: new Date(day(2)).toISOString(), raw: 90 }] });
    expect(rows[1]).toMatchObject({ id: "v2", againstBy: "model", src: [{ venue: "hyperliquid", raw: 90 }] });
  });
  test("the report groups by setup, side, coin group, against_consensus and forced, over 30 and 90 days", () => {
    const xs = OVERCONFIDENT.map((r, i) => ({ ...r, coin: i % 2 ? "HYPE" : "ETH", against: i % 3 === 0 ? true : i % 3 === 1 ? false : null, forced: i < 5 }));
    const r = calibrationReport(xs, { noP: 0, open: 0, none: 0, ungraded: 0 }, NOW);
    expect(r.windows.map((w) => [w.days, w.n])).toEqual([[30, 27], [90, 30]]);
    const g90 = r.windows[1]!.groups;
    const groups = (by: string) => g90.filter((g) => g.by === by).map((g) => [g.group, g.n]);
    expect(groups("setup_side")).toEqual([["level_sweep long", 30]]);
    expect(groups("coin_group")).toEqual([["alts", 15], ["majors", 15]]);
    expect(groups("against_consensus")).toEqual([["false", 10], ["true", 10]]);
    expect(groups("forced")).toEqual([["none", 25], ["forced", 5]]);
    expect(r.windows[0]!.groups.every((g) => g.insufficient)).toBe(true);
  });
});

// One BTC long per day for 30 days, mark 100, kill 90, target 110; the bar after each verdict touches one of them.
async function store(wins: (i: number) => boolean) {
  const kv = new MemoryKv();
  const recs: VerdictRecord[] = Array.from({ length: 30 }, (_, i) => ({
    id: `sig-${i}`, coin: "BTC", kind: "level_sweep", severity: "high", ts: new Date(day(i)).toISOString(), px: 100, signalSide: "long",
    verdict: "take", side: "long", kill: 90, target: 110, reason: "test", at: new Date(day(i)).toISOString(), mark: 100, v: 2, consensus: null, againstConsensus: null, pTarget: 0.9, forced: null,
  }));
  await recordVerdicts(kv, recs, new Date(NOW).toISOString());
  const bars: Bar[] = [];
  for (let t = Math.floor((NOW - 100 * D) / H) * H; t + H <= NOW; t += H) {
    const i = Array.from({ length: 30 }, (_, k) => k).find((k) => t === day(k) + H);
    const b = i == null ? { o: 100, h: 100.5, l: 99.5 } : wins(i) ? { o: 100, h: 111, l: 99.5 } : { o: 100, h: 100.5, l: 89 };
    bars.push({ t, ...b, c: 100, v: 1 });
  }
  let reads = 0;
  return { kv, candles: async () => (reads++, bars), reads: () => reads };
}

describe("the store read and the desk", () => {
  test("readCalibration grades 90 days of verdicts on the candles", async () => {
    const { kv, candles } = await store((i) => i % 2 === 0);
    const r = await readCalibration(kv, { now: NOW, candles });
    expect(r.windows[1]!.n).toBe(30);
  });
});
