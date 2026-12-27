// Graded outcomes for the desk's setups (docs/desk.md "Graded setups"): every entry in the setups log (src/desk/setups.ts)
// that was built or refused, every inbox setup (src/desk/inbox.ts) that fired, was skipped or expired, and every
// conjecture that is over, graded on
// Hyperliquid 1h candles as if it had been placed exactly as written. Read-time: nothing is placed and no LLM is called.
// Ported from hypertrade's platform/outcomes.ts (netReturn, tradeExit, ungraded reasons), desk/paper.ts (fill at the
// limit, stop wins inside one bar, slippage and fee), intel/journal.ts (MAE/MFE) and platform/stats.ts (groupStats,
// evidenceLine), on tradespace's own barTouch (src/verdicts/grade.ts) and clusterStats (src/stats.ts).
//
//   fill     a limit: the first 1h bar opening at or after the setup whose range reaches the entry (a long's low at or
//            under it, a short's high at or over it), before the entry lapses (expiresAt, else ENTRY_WINDOW_H). Filled
//            at the limit. A market entry: the open of the first bar opening at or after the setup. An inbox ladder is
//            graded on its nearest rung (a long's highest, a short's lowest); an inbox trigger is not modelled.
//   exit     from the fill bar, the first touch of the stop or the first take-profit within the setup's own horizon
//            (horizonOf: what it stated, else what its chart gives, else TRADE_HORIZON_H): the stop
//            wins a bar that holds both (`ambiguous`) and fills at the open when the bar gapped through it; in the fill
//            bar itself only the stop counts (the order of the entry and a target inside one bar is unknown). Neither:
//            out at the last 1h close of the horizon.
//   R        direction x (exit - entry) / |entry - stop|, gross; net subtracts the firm's fee per side twice (the
//            account's platform in src/journal/firms.ts FEE, the higher of the two when the record has no account) and
//            SLIPPAGE_BPS once for a market entry and once for a stop or horizon exit (limit fills and targets fill at
//            their price). Funding is not included (no funding history is read here).
//   MAE/MFE  the worst and best move from the entry, in R (>= 0), over the bars from the fill to the exit, the exit bar
//            counted only up to the exit price. The fill bar's range is read whole (it can hold prices before the fill).
//
// A final grade (filled and out, or never filled once the entry lapsed) does not change, so a cache (src/desk/grade-store.ts,
// SQLite on the server's volume) keeps it by setup id and later reads skip its candles. No Upstash key is written.
import { pool, type Fetch } from "../http.ts";
import { FEE } from "../journal/firms.ts";
import type { Kv } from "../journal/store.ts";
import { src, type Src } from "../provenance.ts";
import { clusterStats, dayBucket, round, type ClusterStats } from "../stats.ts";
import { TF_HOURS, type Timeframe } from "../timeframe.ts";
import type { Bar } from "../types.ts";
import { barTouch, pxAt } from "../verdicts/grade.ts";
import { hlHourly, type Candles } from "../verdicts/read.ts";
import { readInbox, typeOfInbox, type ManualSetup, type SetupState } from "./inbox.ts";
import { SETUPS_KEY, SETUPS_MAX, type SetupEntry, type SetupSource, type SetupStatus } from "./setups.ts";
import { cameFirst, firstClose, type Waits } from "./plan.ts";
import type { Side } from "./types.ts";

const H = 3_600_000;
const D = 24 * H;
/** Bumped when the grading rules change, so cached grades from older rules are graded again. */
export const GRADE_VERSION = 3;
/** How long a limit waits for its fill when the setup gives no expiry. */
export const ENTRY_WINDOW_H = 72;
/** How long a filled setup runs before it is closed at the last close, when nothing on it says how long it needs. */
export const TRADE_HORIZON_H = 72;
/** A setup that names its chart and no horizon runs this many bars of that chart, and never under TRADE_HORIZON_H. */
export const HORIZON_BARS_DEFAULT = 10;
/** Hours a filled setup is given: the horizon it was written with, else its chart's, else TRADE_HORIZON_H. Pure. */
export const horizonOf = (timeframe: Timeframe | null | undefined, statedH?: number | null): number =>
  statedH != null && statedH > 0 ? statedH : Math.max(TRADE_HORIZON_H, timeframe ? HORIZON_BARS_DEFAULT * TF_HOURS[timeframe] : 0);
export const GRADE_DAYS = { default: 30, max: 60 } as const;
/** Slippage per market fill in bps (a market entry, a stop, a horizon exit): the same assumption as the flip backtest
 * (src/backtest/flip-cli.ts), 10 bps for every other coin. An assumption, not a measurement. */
export const SLIPPAGE_BPS: Record<string, number> = { BTC: 2, ETH: 3, SOL: 5, HYPE: 10 };
const SLIPPAGE_OTHER_BPS = 10;
/** Setups-log statuses and inbox states that are graded. failed (the broker could not send it), and inbox setups still
 * live or reported as real trades, are not. */
export const GRADED_STATUSES: readonly SetupStatus[] = ["ready", "dry", "refused", "skipped"];
export const GRADED_INBOX_STATES: readonly SetupState[] = ["fired", "skipped", "expired"];
/** An inbox setup that is graded. A conjecture ends closed or cancelled, and is graded then too; one a newer version
 * replaced is the same idea twice, so only the newer one counts. Pure. */
export const gradedInbox = (s: ManualSetup): boolean =>
  !(s.conjecture && s.replacedBy) && (GRADED_INBOX_STATES.includes(s.state) || (!!s.conjecture && (s.state === "closed" || s.state === "cancelled")));

export type GradeSource = SetupSource | "inbox";
export type Ungraded = "not_filled" | "not_yet_due" | "open" | "no_candles" | "bad_levels";

/** One setup as graded: the fields it was written with, then what the candles say. */
export type GradeSubject = {
  id: string;
  /** Same idea on several accounts (one setups-log record per account) shares one key; the summary counts it once. */
  idea: string;
  source: GradeSource;
  /** A setups-log status, or an inbox state. */
  status: string;
  accountId: string | null;
  platform: string | null;
  coin: string;
  side: Side;
  orderType: "limit" | "market";
  atMs: number;
  entry: number | null;
  stop: number;
  tp1: number | null;
  expiresAtMs: number | null;
  /** A plan that waits for a close: its limit rests from the first one on. */
  after?: Pick<Waits, "op" | "level" | "tf"> | null;
  /** The routine's p_target on an inbox setup's read, when it gave one. */
  pTarget: number | null;
  againstConsensus: boolean | null;
  forced: boolean;
  /** What kind of setup it is (SetupEntry.type), and the hours it runs after its fill. */
  type: string;
  horizonH: number;
};

export type Costs = { feeBpsPerSide: number; slippageBps: number; fundingBps: null; note: string };

export type SetupGrade = {
  id: string;
  idea: string;
  source: GradeSource;
  status: string;
  accountId: string | null;
  platform: string | null;
  coin: string;
  side: Side;
  orderType: "limit" | "market";
  at: string;
  entry: number | null;
  stop: number;
  tp1: number | null;
  pTarget: number | null;
  againstConsensus: boolean | null;
  forced: boolean;
  type: string;
  horizonH: number;
  /** Filled and out, or never filled once the entry lapsed: it will not change. */
  final: boolean;
  /** Why there is no R yet (open: filled and still running; MAE/MFE so far are given). Null when graded. */
  ungraded: Ungraded | null;
  fill: { at: string; px: number } | null;
  exit: { kind: "stop" | "target" | "horizon"; at: string; px: number; ambiguous: boolean } | null;
  grossR: number | null;
  netR: number | null;
  /** Net return as a fraction of the entry (0.01 = 1%). */
  netReturn: number | null;
  maeR: number | null;
  mfeR: number | null;
  costs: Costs;
  src: Src[];
};

const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x : null);

/** The kind of a setups-log record: as stored, else from what it answers. Pure. */
export function typeOfEntry(e: Pick<SetupEntry, "type" | "setup" | "source">, inbox?: ManualSetup): string {
  if (e.type) return e.type;
  if (inbox) return typeOfInbox(inbox);
  if (e.setup?.startsWith("inbox_")) return "owner";
  return e.setup?.replace(/^routine_/, "") || e.source;
}
/** Records of one idea on several accounts share this. */
export const ideaOf = (e: Pick<SetupEntry, "at" | "coin" | "side" | "entry" | "stop">) => `${e.at}|${e.coin}|${e.side}|${e.entry}|${e.stop}`;

/** A setups-log record to a subject. Pure. `inbox`: the inbox setups by id, for the p_target of a manual setup's read. */
export function subjectOfEntry(e: SetupEntry, inbox: ReadonlyMap<string, ManualSetup> = new Map()): GradeSubject {
  const m = e.setup?.startsWith("inbox_") ? inbox.get(e.setup.slice(6)) : undefined;
  return {
    id: e.id,
    // A conjecture's order is logged again each time it moves: still one idea.
    idea: m?.conjecture ? `inbox:${m.id}` : ideaOf(e),
    source: e.source,
    status: e.status,
    accountId: e.accountId,
    platform: e.platform,
    coin: e.coin,
    side: e.side,
    orderType: e.orderType,
    atMs: Date.parse(e.at),
    entry: num(e.entry),
    stop: e.stop,
    tp1: num(e.targets?.[0]),
    // A Propr account's record carries no expiry: the setup's own stands.
    expiresAtMs: e.expiresAt ? Date.parse(e.expiresAt) : m?.conjecture && m.expiresAt ? Date.parse(m.expiresAt) : null,
    pTarget: m?.read?.pTarget ?? null,
    againstConsensus: m?.read?.againstConsensus ?? null,
    forced: m?.timing?.forced === true,
    type: typeOfEntry(e, m),
    horizonH: horizonOf(e.timeframe ?? m?.timeframe, e.horizonH ?? m?.conjecture?.horizonH),
  };
}

/** An inbox setup to a subject. Pure. A ladder is graded on its nearest rung. */
export function subjectOfInbox(s: ManualSetup): GradeSubject {
  const rung = s.entries.length ? (s.side === "long" ? Math.max(...s.entries) : Math.min(...s.entries)) : null;
  return {
    id: `inbox:${s.id}`,
    idea: `inbox:${s.id}`,
    source: "inbox",
    status: s.state,
    accountId: null,
    platform: null,
    coin: s.coin,
    side: s.side,
    orderType: s.orderType,
    atMs: Date.parse(s.createdAt),
    // A conjecture's resting order follows its zone: it is graded at the price it was written at.
    entry: s.conjecture?.entry0 ?? rung,
    stop: s.stop,
    tp1: num(s.targets[0]),
    expiresAtMs: s.plan?.over && s.expiresAt ? Math.min(Date.parse(s.expiresAt), Date.parse(s.plan.over.at)) : s.expiresAt ? Date.parse(s.expiresAt) : null,
    ...(s.plan?.waits && !cameFirst(s) ? { after: s.plan.waits } : {}),
    pTarget: s.read?.pTarget ?? null,
    againstConsensus: s.read?.againstConsensus ?? null,
    forced: s.timing?.forced === true,
    type: typeOfInbox(s),
    horizonH: horizonOf(s.timeframe, s.conjecture?.horizonH),
  };
}

/** The costs a subject is graded with. Pure. */
export function costsOf(s: Pick<GradeSubject, "coin" | "platform">): Costs {
  const firm = s.platform === "breakout" || s.platform === "propr" ? s.platform : null;
  const feePct = firm ? FEE[firm] : Math.max(FEE.breakout, FEE.propr);
  const slip = SLIPPAGE_BPS[s.coin] ?? SLIPPAGE_OTHER_BPS;
  return {
    feeBpsPerSide: round(feePct * 100, 2),
    slippageBps: slip,
    fundingBps: null,
    note: `fee ${feePct}% a side (${firm ? `${firm}'s` : "the higher firm's, no account"} figure in src/journal/firms.ts); slippage ${slip} bps per market fill (assumed); funding not included`,
  };
}

/** hypertrade's platform/outcomes.ts netReturn: direction x (exit/entry - 1) minus the costs, as a fraction. */
export function netReturn(side: Side, entry: number, exit: number, costBps: number): number {
  if (!(entry > 0) || !(exit > 0)) throw new Error("prices must be finite and positive");
  return (side === "long" ? 1 : -1) * (exit / entry - 1) - costBps / 1e4;
}

/** hypertrade's intel/journal.ts excursions, in R: the worst and best move from the entry over the given lows and highs. */
export function excursionsR(side: Side, entry: number, risk: number, hi: number, lo: number): { maeR: number; mfeR: number } {
  const up = (hi - entry) / risk, down = (entry - lo) / risk;
  const [adverse, favourable] = side === "long" ? [down, up] : [up, down];
  return { maeR: round(Math.max(0, adverse), 3), mfeR: round(Math.max(0, favourable), 3) };
}

/** One subject on its coin's 1h bars (sorted by open time), as of `now`. Pure. */
export function gradeSetup(s: GradeSubject, bars: readonly Bar[] | null, now: number): SetupGrade {
  const costs = costsOf(s);
  const base = {
    id: s.id, idea: s.idea, source: s.source, status: s.status, accountId: s.accountId, platform: s.platform, coin: s.coin, side: s.side, orderType: s.orderType,
    at: new Date(s.atMs).toISOString(), entry: s.entry, stop: s.stop, tp1: s.tp1, type: s.type, horizonH: s.horizonH, pTarget: s.pTarget, againstConsensus: s.againstConsensus, forced: s.forced, costs,
  };
  const none = (ungraded: Ungraded, final: boolean, extra: Partial<SetupGrade> = {}): SetupGrade =>
    ({ ...base, final, ungraded, fill: null, exit: null, grossR: null, netR: null, netReturn: null, maeR: null, mfeR: null, src: [], ...extra });
  const dir = s.side === "long" ? 1 : -1;
  if (!Number.isFinite(s.atMs) || !(s.stop > 0)) return none("bad_levels", true);
  if (s.orderType === "limit" && s.entry == null) return none("bad_levels", true);
  // A stop at or past the entry has no risk to measure R in; a target on the wrong side is dropped.
  if (s.entry != null && !(dir * (s.entry - s.stop) > 0)) return none("bad_levels", true);
  if (!bars) return none("no_candles", false);

  // Fill.
  const limitFill = s.orderType === "limit";
  const entryEnd = s.expiresAtMs ?? s.atMs + ENTRY_WINDOW_H * H;
  const from = s.after ? firstClose(s.after, bars, s.atMs, now) : s.atMs;
  let fillIdx = -1, fillPx = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]!;
    if (from == null || b.t < from) continue;
    if (b.t >= entryEnd || b.t + H > now) break;
    if (!limitFill) { fillIdx = i; fillPx = b.o; break; }
    if (dir > 0 ? b.l <= s.entry! : b.h >= s.entry!) { fillIdx = i; fillPx = s.entry!; break; }
  }
  if (fillIdx < 0) return entryEnd <= now ? none("not_filled", true) : none("not_yet_due", false);
  if (!(dir * (fillPx - s.stop) > 0)) return none("bad_levels", true);
  const fillBar = bars[fillIdx]!;
  const risk = Math.abs(fillPx - s.stop);
  // A take-profit on the wrong side of the fill is no target.
  const target = s.tp1 != null && dir * (s.tp1 - fillPx) > 0 ? s.tp1 : null;

  // Exit: in a limit's fill bar only the stop counts, then the first touch. MAE/MFE run from the fill price over every
  // bar before the exit and, in the exit bar, up to the exit price only (the order of its wicks is unknown).
  const tradeEnd = fillBar.t + s.horizonH * H;
  let exit: SetupGrade["exit"] = null;
  let hi = fillPx, lo = fillPx;
  for (let i = fillIdx; i < bars.length; i++) {
    const b = bars[i]!;
    if (b.t >= tradeEnd || b.t + H > now) break;
    const stopHit = dir > 0 ? b.l <= s.stop : b.h >= s.stop;
    const hit = limitFill && i === fillIdx
      ? stopHit ? { exit: "stop" as const, px: s.stop, ambiguous: target != null && (dir > 0 ? b.h >= target : b.l <= target) } : null
      : barTouch(dir, s.stop, target, b);
    if (hit) {
      exit = { kind: hit.exit, at: new Date(b.t + H).toISOString(), px: hit.px, ambiguous: hit.ambiguous };
      hi = Math.max(hi, hit.px);
      lo = Math.min(lo, hit.px);
      break;
    }
    hi = Math.max(hi, b.h);
    lo = Math.min(lo, b.l);
  }
  const fill = { at: new Date(fillBar.t).toISOString(), px: fillPx };
  const fillSrc = src(limitFill ? `limit fill at the entry (1h bar ${fill.at})` : "market fill at the 1h open", "hyperliquid", fillBar.t, fillPx);
  if (!exit) {
    if (tradeEnd > now) return none("open", false, { fill, ...excursionsR(s.side, fillPx, risk, hi, lo), src: [fillSrc] });
    const px = pxAt(bars as Bar[], tradeEnd);
    if (px == null) return none("no_candles", false, { fill });
    exit = { kind: "horizon", at: new Date(tradeEnd).toISOString(), px, ambiguous: false };
  }
  const slips = (s.orderType === "market" ? 1 : 0) + (exit.kind === "target" ? 0 : 1);
  const costBps = 2 * costs.feeBpsPerSide + slips * costs.slippageBps;
  const ret = netReturn(s.side, fillPx, exit.px, costBps);
  const grossR = (dir * (exit.px - fillPx)) / risk;
  return {
    ...base, final: true, ungraded: null, fill, exit,
    grossR: round(grossR, 3), netR: round((ret * fillPx) / risk, 3), netReturn: round(ret, 5), ...excursionsR(s.side, fillPx, risk, hi, lo),
    src: [fillSrc, src(`${exit.kind} exit (1h candles)`, "hyperliquid", exit.at, exit.px)],
  };
}

// ---------- summary (hypertrade's groupStats and evidenceLine) ----------

export type GradeGroup = {
  by: "source" | "side" | "status" | "type" | "horizon" | "type_horizon";
  group: string;
  /** The shortest and longest horizon in it, hours. */
  horizonH: [number, number];
  /** Distinct ideas (one setups-log record per account counts once). */
  n: number;
  graded: number;
  notFilled: number;
  open: number;
  /** Not yet due, no candles, bad levels. */
  ungraded: number;
  /** Net R per graded idea, UTC-day clusters (src/stats.ts clusterStats). */
  r: ClusterStats;
  stops: number;
  targets: number;
  timeouts: number;
  ambiguous: number;
  maeR: number | null;
  mfeR: number | null;
  evidence: string;
};

const signedR = (x: number, d: number) => `${x < 0 ? "−" : "+"}${Math.abs(x).toFixed(d)}`;
const avg = (xs: number[]) => (xs.length ? round(xs.reduce((a, b) => a + b, 0) / xs.length, 3) : null);

/** hypertrade's evidenceLine for one group: facts only, the interval left out under 5 clusters. Pure. */
export function evidenceLine(g: Omit<GradeGroup, "evidence">): string {
  const parts = [`n ${g.r.n}`, `${g.r.clusters} clusters`];
  if (g.r.mean != null) parts.push(`${signedR(g.r.mean, 2)}R net${g.r.ci95 ? ` (${signedR(g.r.ci95[0], 1)}…${signedR(g.r.ci95[1], 1)})` : ""}`);
  parts.push(`${g.stops} stop / ${g.targets} target / ${g.timeouts} time`);
  if (g.notFilled) parts.push(`${g.notFilled} not filled`);
  if (g.open) parts.push(`${g.open} open`);
  if (g.ungraded) parts.push(`${g.ungraded} ungraded`);
  return `setups ${g.by} ${g.group}, stop/TP1 (each to its own horizon, funding not included): ${parts.join(" · ")}`;
}

/** The horizon a grade counts under. */
export const horizonGroup = (h: number): string => (h <= 24 ? "up to 1d" : h <= 72 ? "1-3d" : h <= 168 ? "3-7d" : h <= 336 ? "1-2w" : "over 2w");

/** One row per source, side, status, type, horizon, and type with horizon, over the distinct ideas (the first record of each). Pure. */
export function summarizeGrades(grades: readonly SetupGrade[]): GradeGroup[] {
  const seen = new Set<string>();
  const ideas = grades.filter((g) => (seen.has(g.idea) ? false : (seen.add(g.idea), true)));
  const kinds = [["source", (g: SetupGrade) => g.source], ["side", (g: SetupGrade) => g.side], ["status", (g: SetupGrade) => g.status], ["type", (g: SetupGrade) => g.type], ["horizon", (g: SetupGrade) => horizonGroup(g.horizonH)], ["type_horizon", (g: SetupGrade) => `${g.type}, ${horizonGroup(g.horizonH)}`]] as const;
  return kinds.flatMap(([by, key]) => {
    const groups = new Map<string, SetupGrade[]>();
    for (const g of ideas) groups.set(key(g), [...(groups.get(key(g)) ?? []), g]);
    return [...groups.entries()].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1)).map(([group, xs]) => {
      const done = xs.filter((g) => g.netR != null);
      const row = {
        by, group, horizonH: [Math.min(...xs.map((g) => g.horizonH)), Math.max(...xs.map((g) => g.horizonH))] as [number, number], n: xs.length, graded: done.length,
        notFilled: xs.filter((g) => g.ungraded === "not_filled").length,
        open: xs.filter((g) => g.ungraded === "open").length,
        ungraded: xs.filter((g) => g.ungraded && g.ungraded !== "not_filled" && g.ungraded !== "open").length,
        r: clusterStats(done.map((g) => ({ x: g.netR!, bucket: dayBucket(Date.parse(g.at)) }))),
        stops: done.filter((g) => g.exit?.kind === "stop").length,
        targets: done.filter((g) => g.exit?.kind === "target").length,
        timeouts: done.filter((g) => g.exit?.kind === "horizon").length,
        ambiguous: done.filter((g) => g.exit?.ambiguous).length,
        maeR: avg(done.map((g) => g.maeR!)), mfeR: avg(done.map((g) => g.mfeR!)),
      };
      return { ...row, evidence: evidenceLine(row) };
    });
  });
}

// ---------- read ----------

/** Where final grades are kept (src/desk/grade-store.ts). */
export interface GradeCache {
  get(id: string): SetupGrade | null;
  put(g: SetupGrade): void;
  /** Final grades of setups at or after `sinceMs`, newest first. */
  finals(sinceMs: number): SetupGrade[];
}

export type GradedSetups = {
  since: string;
  days: number;
  counts: { setups: number; inbox: number; cached: number };
  summary: GradeGroup[];
  items?: SetupGrade[];
  /** Coins whose candles could not be read: their setups are ungraded (no_candles). */
  failed?: Record<string, string>;
};

const flag = (v: unknown) => v === true || v === "1" || v === "true";
const isEntry = (x: unknown): x is SetupEntry => !!x && typeof x === "object" && typeof (x as SetupEntry).id === "string" && typeof (x as SetupEntry).coin === "string";

/** The subjects of the last `days`: setups-log records with a graded status, and graded inbox setups (gradedInbox) that
 * left no setups-log record. Pure. */
export function subjects(log: readonly SetupEntry[], inbox: readonly ManualSetup[], sinceMs: number): GradeSubject[] {
  const byId = new Map(inbox.map((s) => [s.id, s]));
  const logged = new Set(log.flatMap((e) => (e.setup?.startsWith("inbox_") ? [e.setup.slice(6)] : [])));
  return [
    ...log.filter((e) => GRADED_STATUSES.includes(e.status) && Date.parse(e.at) >= sinceMs).map((e) => subjectOfEntry(e, byId)),
    ...inbox.filter((s) => gradedInbox(s) && !logged.has(s.id) && Date.parse(s.createdAt) >= sinceMs).map(subjectOfInbox),
  ];
}

/** GET /api/setups?graded=1 (tool setups_list with graded): two store reads (the setups log and the inbox), one
 * candleSnapshot per coin with a grade not yet final (kept in this process for a few minutes, src/verdicts/read.ts). */
export async function gradedSetups(kv: Kv, args: Record<string, unknown>, opts: { now?: number; fetch?: Fetch; candles?: Candles; cache?: GradeCache | null } = {}): Promise<GradedSetups> {
  const now = opts.now ?? Date.now();
  const days = Math.min(GRADE_DAYS.max, Math.max(1, Math.floor(Number(args.days ?? GRADE_DAYS.default)) || GRADE_DAYS.default));
  const since = now - days * D;
  const [log, doc] = await Promise.all([kv.list(SETUPS_KEY, SETUPS_MAX), readInbox(kv)]);
  const subs = subjects(log.filter(isEntry), doc.items, since);
  const cache = opts.cache ?? null;
  const out = new Map<string, SetupGrade>();
  let cached = 0;
  for (const s of subs) {
    const hit = cache?.get(s.id);
    if (hit) { out.set(s.id, hit); cached++; }
  }
  const todo = subs.filter((s) => !out.has(s.id));
  const failed: Record<string, string> = {};
  if (todo.length) {
    const candles = opts.candles ?? hlHourly(opts.fetch);
    const from = Math.min(...todo.map((s) => s.atMs)) - 2 * H;
    const bars = new Map<string, Bar[]>();
    await pool([...new Set(todo.map((s) => s.coin))], 4, async (coin) => {
      try {
        bars.set(coin, [...(await candles(coin, from, now))].sort((a, b) => a.t - b.t));
      } catch (e) {
        failed[coin] = e instanceof Error ? e.message : String(e);
      }
    });
    for (const s of todo) {
      const g = gradeSetup(s, bars.get(s.coin) ?? null, now);
      out.set(s.id, g);
      if (g.final && cache) cache.put(g);
    }
  }
  const items = subs.map((s) => out.get(s.id)!).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const r: GradedSetups = {
    since: new Date(since).toISOString(), days,
    counts: { setups: subs.filter((s) => s.source !== "inbox").length, inbox: subs.filter((s) => s.source === "inbox").length, cached },
    summary: summarizeGrades(items),
  };
  if (!flag(args.brief)) r.items = items;
  if (Object.keys(failed).length) r.failed = failed;
  return r;
}
