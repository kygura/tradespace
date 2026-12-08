// Calibration of p_target (src/verdicts/calibration.ts, docs/timing-spec.md section 4): a hand-computed Brier and
// reliability fixture, the exclusions, the 30-cluster floor, calibrationScale's bounds, the store read on fake candles
// and the desk passing the scale through risk_scale.
import { describe, expect, test } from "bun:test";
import { MemoryKv } from "../src/journal/store.ts";
import { CAL_SCALE_MIN, calStats, calibrationReport, calibrationScale, calibrationScaleOf, calibrationScaler, outcomeRows, readCalibration, scaleOf, type CalRow } from "../src/verdicts/calibration.ts";
import { recordVerdicts, type VerdictRecord } from "../src/verdicts/record.ts";
import type { VerdictRow } from "../src/verdicts/read.ts";
import type { Bar } from "../src/types.ts";
import { addSetup, changeSetup, newSetup } from "../src/desk/inbox.ts";
import { inboxCfg, runInbox, type InboxDeps } from "../src/desk/inbox-run.ts";
import type { Decider } from "../src/desk/decider.ts";
import { DEFAULT_GUARDS, type DeskCtx } from "../src/desk/tools.ts";
import { flowAt } from "./fixtures/flow.ts";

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
    expect(r.scales).toEqual([{ setup: "level_sweep", side: "long", scale: 0.75, why: expect.stringContaining("worse than the base rate") }]);
  });
});

describe("calibrationScale", () => {
  test("1 without enough data, 1 when no worse than the base rate", () => {
    expect(scaleOf(null).scale).toBe(1);
    expect(scaleOf(calStats(OVERCONFIDENT.slice(0, 29))).scale).toBe(1);
    const sharp = Array.from({ length: 30 }, (_, i) => row(i, i < 15 ? 0.9 : 0.1, i < 15 ? 1 : 0));
    expect(scaleOf(calStats(sharp)).scale).toBe(1);
  });
  test("below 1 by how much worse, never under 0.25, never above 1", () => {
    // (0.276667 - 0.222222) / 0.222222 = 0.245 worse: 0.755, rounded 0.75
    expect(scaleOf(calStats(OVERCONFIDENT)).scale).toBe(0.75);
    const awful = Array.from({ length: 30 }, (_, i) => row(i, 0.99, i < 3 ? 1 : 0));
    expect(scaleOf(calStats(awful)).scale).toBe(CAL_SCALE_MIN);
    for (let k = 0; k < 200; k++) {
      const xs = Array.from({ length: 30 }, (_, i) => row(i, 0.01 + ((k * 37 + i * 13) % 99) / 100, ((k + i * 7) % 5 < 2 ? 1 : 0) as 0 | 1));
      const s = scaleOf(calStats(xs)).scale;
      expect(s).toBeGreaterThanOrEqual(CAL_SCALE_MIN);
      expect(s).toBeLessThanOrEqual(1);
    }
  });
  test("per setup and side; a setup with no data of its own (or no tags) reads its side's group; a side with none stays at 1", () => {
    const r = calibrationReport(OVERCONFIDENT, { noP: 0, open: 0, none: 0, ungraded: 0 }, NOW);
    expect(calibrationScale(r, "level_sweep", "long")).toBe(0.75);
    expect(calibrationScale(r, "level_sweep", "short")).toBe(1);
    expect(calibrationScaleOf(r, "zone", "long")).toMatchObject({ scale: 0.75, group: "long (all setups)" });
    expect(calibrationScaleOf(r, "", "long")).toMatchObject({ scale: 0.75, group: "long (all setups)" });
    expect(calibrationScale(r, "zone", "short")).toBe(1);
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
    expect(r.scales).toEqual([{ setup: "level_sweep", side: "long", scale: 0.36, why: "Brier 0.41 worse than the base rate's 0.25 by 64%" }]);
  });
  test("calibrationScaler caches the report and takes the lowest tag", async () => {
    const { kv, candles, reads } = await store((i) => i % 2 === 0);
    const f = calibrationScaler(kv, { now: () => NOW, candles });
    expect(await f(["other", "level_sweep"], "long")).toEqual({ scale: 0.36, note: "calibration scale 0.36 for level_sweep long" });
    // A tag no verdict carries, and a manual setup with no tags, read the side's group: the calibration gap closed.
    expect(await f(["other"], "long")).toEqual({ scale: 0.36, note: "calibration scale 0.36 for long (all setups)" });
    expect(await f([], "long")).toEqual({ scale: 0.36, note: "calibration scale 0.36 for long (all setups)" });
    expect(await f([], "short")).toEqual({ scale: 1, note: "" });
    expect(reads()).toBe(1); // one report, one candle read (BTC is both the coin and the reference)
  });
  test("a failed read scales nothing", async () => {
    const f = calibrationScaler(new MemoryKv(), { now: () => NOW, candles: async () => { throw new Error("down"); } });
    expect((await f(["level_sweep"], "long")).scale).toBe(1);
  });
  test("the desk passes the scale through risk_scale on a take", async () => {
    const kv = new MemoryKv();
    const s = await addSetup(kv, NOW, (taken) => newSetup({ coin: "BTC", side: "short", entries: [104.8], stop: 106.5, targets: [101], rationale: "test", accounts: [], tags: ["level_sweep"] }, { now: NOW, by: "you", taken }));
    await changeSetup(kv, s.id, NOW, (x) => ({ ...x, needsPreview: false }));
    const decider: Decider = { name: "spy", decide: async () => ({ decision: "take", reason: "spy", risk_scale: 0.8 }) };
    const ctx = {
      accounts: [], book: { states: () => [], has: () => false, record: () => {} }, broker: () => ({ kind: "manual", send: async () => ({ status: "sent", detail: "" }) }),
      market: { mids: async () => ({ BTC: 104.9 }), candles: async () => [], radar: async () => null },
      guards: DEFAULT_GUARDS, entries: { today: () => 0, reserve: () => true, release: () => {} }, journal: () => {}, thesisFile: "/tmp/cal-test/THESIS.md", now: () => NOW,
    } as unknown as DeskCtx;
    const asked: Array<[readonly string[], string]> = [];
    const d: InboxDeps = {
      kv, ctx, cfg: inboxCfg({}), decider, brokerFor: () => ({ kind: "manual", send: async () => ({ status: "sent", detail: "" }) }) as never, wake: async () => true, forced: async (c) => flowAt(c, NOW),
      calibration: async (tags, side) => (asked.push([tags, side]), { scale: 0.5, note: "calibration scale 0.5 for level_sweep short" }),
    };
    const out = (await runInbox(d, { BTC: 104.9 })).join("\n");
    expect(asked).toEqual([[["level_sweep"], "short"]]);
    expect(out).toContain(`setup ${s.id} fired: calibration scale 0.5 for level_sweep short`);
  });
});
