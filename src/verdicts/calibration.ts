// Calibration of the routine's p_target (docs/timing-spec.md section 4). Pure and read-time, no LLM: every graded
// verdict with a p_target is scored against what happened (outcome 1 when the target was touched first within 72h, 0
// when the kill was; excluded while the touch is open or neither was touched), per setup (the signal kind), per side,
// per setup and side, per coin group, for against_consensus true vs false and for forced triggers vs none, over the
// last 30 and 90 days. A group under CAL_MIN_CLUSTERS UTC days is insufficient. Desk setups with a p_target and a final
// grade (src/desk/grade.ts: first take-profit vs stop) are scored the same way in their own desk_setup groups
// (setup:long, setup:short), apart from the verdict groups and the scales.
//
// calibrationScale shrinks size, never grows it: 1 when the data is insufficient or the setup's Brier is no worse than
// its base rate's, else lower by how much worse, floored at CAL_SCALE_MIN. The desk passes it through the decider's
// risk_scale as min(read.size_mult, calibrationScale), and a routine take's risk the same way.
import type { Fetch } from "../http.ts";
import { MAJORS } from "../journal/firms.ts";
import type { Kv } from "../journal/store.ts";
import { dayBucket, round } from "../stats.ts";
import type { Side } from "../watch/types.ts";
import { src as srcOf, type Src } from "../provenance.ts";
import { gradedVerdicts, type Candles, type VerdictRow } from "./read.ts";
import type { GradeCache, SetupGrade } from "../desk/grade.ts";

export const CAL_WINDOWS = [30, 90] as const;
export type CalWindow = (typeof CAL_WINDOWS)[number];
/** A group needs this many UTC-day clusters before it says anything. */
export const CAL_MIN_CLUSTERS = 30;
export const CAL_BUCKETS = 5;
export const CAL_SCALE_MIN = 0.25;
/** The window calibrationScale reads. */
export const CAL_SCALE_WINDOW: CalWindow = 90;

export type CalRow = {
  atMs: number; setup: string; side: Side; coin: string; p: number; y: 0 | 1; against: boolean | null; forced: boolean;
  /** The verdict scored. */
  id?: string;
  /** Where the row's numbers came from: the mark at ack time and the first touch on Hyperliquid 1h candles. p is the
   * model's own estimate and carries no source; it is what this report grades. */
  src?: Src[];
  /** Who decided `against`: code from the trapped-side map (verdict version 3), or the model's own line (older). */
  againstBy?: "code" | "model" | null;
  /** A desk setup's graded outcome (src/desk/grade.ts) rather than a verdict: it counts in the desk_setup groups only. */
  from?: "setup";
};
export type CalBucket = { lo: number; hi: number; n: number; predicted: number | null; realized: number | null };
export type CalStats = {
  n: number;
  clusters: number;
  insufficient: boolean;
  /** Mean of (p - outcome)^2. */
  brier: number | null;
  /** Share of outcomes that were 1. */
  baseRate: number | null;
  /** Brier of always saying the base rate: the no-skill reference. */
  brierBase: number | null;
  /** 1 - brier / brierBase: above 0 beats the base rate. Null when either is missing or the base Brier is 0. */
  skill: number | null;
  reliability: CalBucket[];
};
export const CAL_BY = ["setup", "side", "setup_side", "coin_group", "against_consensus", "forced", "desk_setup"] as const;
export type CalBy = (typeof CAL_BY)[number];
export type CalGroup = CalStats & { by: CalBy; group: string };
export type CalExcluded = { noP: number; open: number; none: number; ungraded: number };
export type CalibrationReport = {
  at: string;
  minClusters: number;
  windows: Array<{ days: CalWindow; since: string; n: number; groups: CalGroup[] }>;
  /** Why verdicts in the longest window did not count. */
  excluded: CalExcluded;
  /** calibrationScale per setup and side with any data in the scale window. */
  scales: Array<{ setup: string; side: Side; scale: number; why: string }>;
  /** Coins whose candles could not be read: their verdicts are ungraded. */
  failed?: Record<string, string>;
};

const D = 86_400_000;
export const coinGroup = (coin: string) => (MAJORS.includes(coin) ? "majors" : "alts");
export const setupSide = (setup: string, side: Side) => `${setup} ${side}`;

/** Graded verdicts to scored rows: only take and watch verdicts with a p_target and a decided first touch. Pure. */
export function outcomeRows(verdicts: readonly VerdictRow[]): { rows: CalRow[]; excluded: CalExcluded } {
  const rows: CalRow[] = [], excluded: CalExcluded = { noP: 0, open: 0, none: 0, ungraded: 0 };
  for (const v of verdicts) {
    if (v.pTarget == null) { excluded.noP++; continue; }
    const t = v.grade?.touch ?? null;
    if (!t) { excluded.ungraded++; continue; }
    if (t.first === "open") { excluded.open++; continue; }
    if (t.first === "none") { excluded.none++; continue; }
    const src: Src[] = [...(v.markSrc ? [v.markSrc] : []), ...(t.at && t.px != null ? [srcOf(`first ${t.first} touch (1h candles)`, "hyperliquid", t.at, t.px)] : [])];
    const against = v.againstConsensus ?? null;
    rows.push({ atMs: Date.parse(v.at), setup: v.kind, side: v.side, coin: v.coin, p: v.pTarget, y: t.first === "target" ? 1 : 0, against, forced: v.forced?.breaking === true, id: v.id, src, againstBy: against == null ? null : v.gate ? "code" : "model" });
  }
  return { rows, excluded };
}

/** Brier, base rate and five-bucket reliability for one group. Pure. */
export function calStats(rows: readonly CalRow[], minClusters = CAL_MIN_CLUSTERS): CalStats {
  const n = rows.length;
  const clusters = new Set(rows.map((r) => dayBucket(r.atMs))).size;
  const reliability: CalBucket[] = Array.from({ length: CAL_BUCKETS }, (_, i) => {
    const lo = i / CAL_BUCKETS, hi = (i + 1) / CAL_BUCKETS;
    const xs = rows.filter((r) => r.p >= lo && (i === CAL_BUCKETS - 1 ? r.p <= hi : r.p < hi));
    return { lo, hi, n: xs.length, predicted: xs.length ? round(xs.reduce((a, r) => a + r.p, 0) / xs.length) : null, realized: xs.length ? round(xs.reduce((a, r) => a + r.y, 0) / xs.length) : null };
  });
  if (!n) return { n, clusters, insufficient: true, brier: null, baseRate: null, brierBase: null, skill: null, reliability };
  const brier = rows.reduce((a, r) => a + (r.p - r.y) ** 2, 0) / n;
  const baseRate = rows.reduce((a, r) => a + r.y, 0) / n;
  const brierBase = baseRate * (1 - baseRate);
  return { n, clusters, insufficient: clusters < minClusters, brier: round(brier), baseRate: round(baseRate), brierBase: round(brierBase), skill: brierBase > 0 ? round(1 - brier / brierBase) : null, reliability };
}

// The verdict groups read verdict rows only, so the scales (and calibrationScale) stay on verdicts; desk setups have their
// own group per side.
const verdict = (f: (r: CalRow) => string | null) => (r: CalRow) => (r.from === "setup" ? null : f(r));
const keyOf: Record<CalBy, (r: CalRow) => string | null> = {
  setup: verdict((r) => r.setup),
  side: verdict((r) => r.side),
  setup_side: verdict((r) => setupSide(r.setup, r.side)),
  coin_group: verdict((r) => coinGroup(r.coin)),
  against_consensus: verdict((r) => (r.against == null ? null : String(r.against))),
  forced: verdict((r) => (r.forced ? "forced" : "none")),
  desk_setup: (r) => (r.from === "setup" ? `setup:${r.side}` : null),
};

/** Final setup grades with a p_target to scored rows: 1 when the first take-profit was touched first, 0 when the stop
 * was; a horizon exit or no fill is left out (as a verdict's `none`). One row per idea (the first record of it). Pure. */
export function setupCalRows(grades: readonly SetupGrade[]): CalRow[] {
  const seen = new Set<string>();
  return grades.flatMap((g) => {
    if (g.pTarget == null || !g.exit || g.exit.kind === "horizon" || seen.has(g.idea)) return [];
    seen.add(g.idea);
    return [{ atMs: Date.parse(g.at), setup: "setup", side: g.side, coin: g.coin, p: g.pTarget, y: g.exit.kind === "target" ? 1 : 0, against: g.againstConsensus, forced: g.forced, id: g.id, src: g.src, from: "setup" as const }];
  });
}

/** Every group of every kind over the rows given, biggest first within a kind. Pure. */
export function calGroups(rows: readonly CalRow[], minClusters = CAL_MIN_CLUSTERS): CalGroup[] {
  return CAL_BY.flatMap((by) => {
    const m = new Map<string, CalRow[]>();
    for (const r of rows) {
      const k = keyOf[by](r);
      if (k != null) m.set(k, [...(m.get(k) ?? []), r]);
    }
    return [...m.entries()].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1)).map(([group, xs]) => ({ by, group, ...calStats(xs, minClusters) }));
  });
}

/** The size scale for a setup and side from its group in the scale window, in [CAL_SCALE_MIN, 1]. Pure. */
export function scaleOf(g: CalStats | null | undefined): { scale: number; why: string } {
  if (!g || g.insufficient || g.brier == null || g.brierBase == null) return { scale: 1, why: g ? `insufficient: ${g.clusters} day clusters` : "no scored verdicts" };
  if (g.brier <= g.brierBase) return { scale: 1, why: `Brier ${g.brier} no worse than the base rate's ${g.brierBase}` };
  const worse = (g.brier - g.brierBase) / Math.max(g.brierBase, 0.01);
  const scale = round(Math.max(CAL_SCALE_MIN, Math.min(1, 1 - worse)), 2);
  return { scale, why: `Brier ${g.brier} worse than the base rate's ${g.brierBase} by ${Math.round(worse * 100)}%` };
}

/** calibrationScale(setup, side) over a report: the setup-and-side group of the scale window; when that group is
 * missing or insufficient (a manual setup whose tags no verdict carries, or a setup with no tags at all, setup ""),
 * the side group, so every setup is scaled by the data there is. Pure. */
export function calibrationScaleOf(report: Pick<CalibrationReport, "windows">, setup: string, side: Side): { scale: number; why: string; group: string } {
  const w = report.windows.find((x) => x.days === CAL_SCALE_WINDOW);
  const own = setup ? w?.groups.find((g) => g.by === "setup_side" && g.group === setupSide(setup, side)) : undefined;
  if (own && !own.insufficient) return { ...scaleOf(own), group: setupSide(setup, side) };
  const bySide = w?.groups.find((g) => g.by === "side" && g.group === side);
  return { ...scaleOf(bySide), group: `${side} (all setups)` };
}
export const calibrationScale = (report: Pick<CalibrationReport, "windows">, setup: string, side: Side): number => calibrationScaleOf(report, setup, side).scale;

/** The report from scored rows. Pure. */
export function calibrationReport(rows: readonly CalRow[], excluded: CalExcluded, now: number, minClusters = CAL_MIN_CLUSTERS): CalibrationReport {
  const windows = CAL_WINDOWS.map((days) => {
    const since = now - days * D;
    const xs = rows.filter((r) => r.atMs >= since && r.atMs <= now);
    return { days, since: new Date(since).toISOString(), n: xs.filter((r) => r.from !== "setup").length, groups: calGroups(xs, minClusters) };
  });
  const w = windows.find((x) => x.days === CAL_SCALE_WINDOW)!;
  const scales = w.groups.filter((g) => g.by === "setup_side").map((g) => {
    const [setup, side] = g.group.split(" ") as [string, Side];
    return { setup, side, ...scaleOf(g) };
  });
  return { at: new Date(now).toISOString(), minClusters, windows, excluded, scales };
}

/** GET /api/v1/calibration (tool `calibration`): the verdicts of the last 90 days graded on Hyperliquid 1h candles,
 * plus the desk setups' final grades when the process keeps them (`setupGrades`, src/desk/grade-store.ts). */
export async function readCalibration(kv: Kv, opts: { now?: number; fetch?: Fetch; candles?: Candles; setupGrades?: Pick<GradeCache, "finals"> | null } = {}): Promise<CalibrationReport> {
  const now = opts.now ?? Date.now();
  const days = Math.max(...CAL_WINDOWS);
  const view = await gradedVerdicts(kv, { days, graded: true }, { ...opts, now, maxDays: days });
  const { rows, excluded } = outcomeRows(view.verdicts ?? []);
  const setups = opts.setupGrades ? setupCalRows(opts.setupGrades.finals(now - days * D)) : [];
  const r = calibrationReport([...rows, ...setups], excluded, now);
  if (view.failed) r.failed = view.failed;
  return r;
}

export const CAL_CACHE_MS = 15 * 60_000;

/** calibrationScale for the desk, the report read at most every CAL_CACHE_MS. A failed read scales nothing (1) and
 * says why in `note`, so missing evidence is never punished. */
export function calibrationScaler(kv: Kv, opts: { now?: () => number; fetch?: Fetch; candles?: Candles } = {}) {
  let hit: { at: number; report: CalibrationReport } | null = null;
  const now = opts.now ?? Date.now;
  return async (setups: readonly string[], side: Side): Promise<{ scale: number; note: string }> => {
    const t = now();
    try {
      if (!hit || t - hit.at > CAL_CACHE_MS) hit = { at: t, report: await readCalibration(kv, { now: t, fetch: opts.fetch, candles: opts.candles }) };
    } catch (e) {
      return { scale: 1, note: `calibration not read (${String((e as Error).message).slice(0, 120)}); size unchanged` };
    }
    // An untagged setup reads the side group (calibrationScaleOf).
    const each = (setups.length ? setups : [""]).map((s) => calibrationScaleOf(hit!.report, s, side));
    // The lowest scale; on a tie the setup's own group names it, not the side fallback.
    const low = each.reduce((a, b) => (b.scale < a.scale || (b.scale === a.scale && a.group.endsWith("(all setups)")) ? b : a));
    return { scale: low.scale, note: low.scale < 1 ? `calibration scale ${low.scale} for ${low.group}` : "" };
  };
}
