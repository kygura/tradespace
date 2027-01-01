// A plan that runs for weeks (docs/plans.md): a goal whose action nodes the desk carries out. This file is what a plan and a
// step are, the parsers every writer goes through, and the levels they name. No price is ever stored: a step says how to
// find its level, and it is read from the market when it is used. Pure, and no package may be imported here (the watch's
// image has none).
import { barOpen } from "../charts/settings.ts";
import type { StopSpec } from "../say/intent.ts";
import { cmp, type Tape } from "../thesis/checks.ts";
import { CMP_OPS, METRICS, type CmpOp } from "../thesis/contract.ts";
import { TIMEFRAMES, type Timeframe } from "../timeframe.ts";
import type { Bar } from "../types.ts";
import { GoalInputError, type GoalDoc, type GoalNode } from "./contract.ts";

const H = 3_600_000;
const DAY = 24 * H;
export const PLAN_LIMITS = { steps: 12, days: 366, riskPct: 10, waitDays: 90 } as const;

export type Side = "long" | "short";
/** day_low, week_high, 20d_low: of the last whole day, the last whole week, the last N whole days (2 to 30), in UTC. */
export type LiveRef = string;
export type LiveCheck =
  /** `close`: the last closed bar of that chart, against the level as it was when that bar opened. Left out: the price now. */
  | { kind: "price_vs_live"; asset: string; op: CmpOp; ref: LiveRef; close?: "1h" | "4h" | "1d" | "1w" }
  /** How far the plan's trade is from its average entry, in % of price, in its own favour. */
  | { kind: "since_entry"; op: CmpOp; pct: number };
export const LIVE_CHECK_KINDS = ["price_vs_live", "since_entry"] as const;
const CLOSES = ["1h", "4h", "1d", "1w"] as const;

export type StepStop = { ref: LiveRef; room_atr: number } | { atr: number } | { cluster: "biggest" | "nearest" } | { at: "entry" };
export type StepDo =
  | { act: "open"; risk_pct: number; stop: StepStop; /** Only on a chart under 1d, where it is needed: times the way to the stop. */ target_r?: number }
  | { act: "stop"; stop: StepStop }
  | { act: "trail"; percent: number }
  | { act: "reduce"; percent: number }
  | { act: "close" };
export type Step = {
  do: StepDo;
  /** Whole days that must pass after the step before it, or after the start. */
  wait_days: number;
  metAt?: string;
  actingAt?: string;
  ran?: { at: string; words: string; note: string };
};
export type PlanHead = {
  account: string;
  coin: string;
  side: Side;
  timeframe: Timeframe;
  /** The last day it may run, YYYY-MM-DD. */
  until: string;
  on_end: "keep" | "close";
  state: "running" | "paused" | "ending" | "ended";
  startedAt: string;
  /** Total risk of the steps, % of the account, as the owner last asked for it. Claude alone can't go over it. */
  riskPct: number;
  /** The node whose checks end the plan. */
  thesisNode: string;
  /** The open ledger thesis it leans on, by id. */
  thesisId: string | null;
  positionId: string | null;
  entry: number | null;
  lastStepAt: string | null;
  pausedBy?: "owner" | "claude" | "desk";
  why?: string;
  endedAt?: string;
  /** The open narratives on its coin that it comes from, by slug. They say why it exists. They never open, change or end it. */
  narratives?: string[];
  /** The trade that had its coin when a step to open came up, so that is logged once and not every few minutes. */
  heldBack?: string;
  /** The agent key that wrote it or last changed it: it opens nothing once that key is over. Gone when the owner lets a paused plan go on. */
  key?: string;
  /** The view that suggested it, and when. Absent on a plan the owner asked for in words. */
  view?: { frame: "htf" | "ltf"; at: string };
};

/** Daily and weekly trades get no fixed take profit: the exit is the owner's. */
export const ownerExits = (tf: Timeframe) => tf === "1d" || tf === "1w";
export const stepsOf = (d: Pick<GoalDoc, "nodes">): Array<GoalNode & { step: Step }> => d.nodes.filter((n): n is GoalNode & { step: Step } => !!n.step);
export const nextStep = (d: Pick<GoalDoc, "nodes">) => stepsOf(d).find((n) => n.status === "active" || n.status === "blocked");
export const riskOf = (d: Pick<GoalDoc, "nodes">) => Math.round(stepsOf(d).reduce((t, n) => t + (n.status !== "dropped" && n.step.do.act === "open" ? n.step.do.risk_pct : 0), 0) * 1e6) / 1e6;

// ---------------------------------------------------------------------------------------------------------- parsing

type Obj = Record<string, unknown>;
const fail = (field: string, want: string): never => {
  throw new GoalInputError(`${field}: ${want}`);
};
function strict(x: unknown, field: string, keys: readonly string[]): Obj {
  if (!x || typeof x !== "object" || Array.isArray(x)) return fail(field, "an object");
  for (const k of Object.keys(x)) if (!keys.includes(k)) fail(`${field}.${k}`, `unknown field (allowed: ${keys.join(", ")})`);
  return x as Obj;
}
function num(o: Obj, field: string, key: string, min: number, max: number): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) return fail(`${field}.${key}`, `a number from ${min} to ${max}`);
  return v;
}
const refOf = (v: unknown, field: string): LiveRef => {
  const m = typeof v === "string" ? /^(?:day|week|(\d{1,2})d)_(?:high|low)$/.exec(v) : null;
  if (!m || (m[1] && !(Number(m[1]) >= 2 && Number(m[1]) <= 30))) return fail(field, "a level read live: day_low, day_high, week_low, week_high, or the last 2 to 30 days as 20d_low or 20d_high. Never a price.");
  return v as string;
};

export const isLiveCheck = (c: { kind: string }): c is LiveCheck => (LIVE_CHECK_KINDS as readonly string[]).includes(c.kind);
export function parseLiveCheck(x: unknown, field: string): LiveCheck {
  const kind = (x as Obj).kind;
  const o = strict(x, field, kind === "since_entry" ? ["kind", "op", "pct"] : ["kind", "asset", "op", "ref", "close"]);
  const op = CMP_OPS.includes(o.op as CmpOp) ? (o.op as CmpOp) : fail(`${field}.op`, `one of ${CMP_OPS.join(", ")}`);
  if (kind === "since_entry") return { kind, op, pct: num(o, field, "pct", -90, 1000) };
  if (typeof o.asset !== "string" || !/^[A-Za-z0-9]{1,20}$/.test(o.asset)) fail(`${field}.asset`, "a coin like BTC");
  if (o.close !== undefined && !CLOSES.includes(o.close as "1d")) fail(`${field}.close`, `one of ${CLOSES.join(", ")}, or left out for the price now`);
  return { kind: "price_vs_live", asset: (o.asset as string).toUpperCase(), op, ref: refOf(o.ref, `${field}.ref`), ...(o.close ? { close: o.close as "1d" } : {}) };
}

function parseStop(x: unknown, field: string): StepStop {
  const o = strict(x, field, ["ref", "room_atr", "atr", "cluster", "at"]);
  const which = ["ref", "atr", "cluster", "at"].filter((k) => o[k] !== undefined);
  if (which.length !== 1 || (o.room_atr !== undefined && o.ref === undefined)) fail(field, "one of {ref, room_atr?}, {atr}, {cluster}, {at: \"entry\"}");
  if (o.ref !== undefined) return { ref: refOf(o.ref, `${field}.ref`), room_atr: o.room_atr === undefined ? 0 : num(o, field, "room_atr", 0, 10) };
  if (o.atr !== undefined) return { atr: num(o, field, "atr", 0.1, 20) };
  if (o.cluster !== undefined) return o.cluster === "biggest" || o.cluster === "nearest" ? { cluster: o.cluster } : fail(`${field}.cluster`, "biggest or nearest");
  return o.at === "entry" ? { at: "entry" } : fail(`${field}.at`, "only \"entry\": a price is never typed into a plan");
}
/** {do, wait_days?}, without what the desk writes. Whether it fits the plan's chart is checked when it goes in (fits). */
export function parseStep(x: unknown, field: string): Step {
  const o = strict(x, field, ["do", "wait_days"]);
  const f = `${field}.do`;
  const act = (o.do as Obj | undefined)?.act;
  const wait_days = o.wait_days === undefined ? 0 : num(o, field, "wait_days", 0, PLAN_LIMITS.waitDays);
  const of = (keys: string[]) => strict(o.do, f, ["act", ...keys]);
  switch (act) {
    case "open": {
      const d = of(["risk_pct", "stop", "target_r"]);
      const stop = parseStop(d.stop, `${f}.stop`);
      if ("at" in stop) fail(`${f}.stop`, "a trade that isn't open yet has no entry to put its stop at");
      return { do: { act, risk_pct: num(d, f, "risk_pct", 0.01, PLAN_LIMITS.riskPct), stop, ...(d.target_r === undefined ? {} : { target_r: num(d, f, "target_r", 0.1, 50) }) }, wait_days };
    }
    case "stop": return { do: { act, stop: parseStop(of(["stop"]).stop, `${f}.stop`) }, wait_days };
    case "trail": return { do: { act, percent: num(of(["percent"]), f, "percent", 0.1, 50) }, wait_days };
    case "reduce": return { do: { act, percent: num(of(["percent"]), f, "percent", 1, 99) }, wait_days };
    case "close": return of([]), { do: { act }, wait_days };
    default: return fail(`${f}.act`, "open, stop, trail, reduce or close");
  }
}
export function fits(s: Step, tf: Timeframe, field: string): void {
  if (s.do.act !== "open") return;
  if (ownerExits(tf) && s.do.target_r !== undefined) fail(field, `a ${tf} trade gets no fixed take profit: leave target_r out`);
  if (!ownerExits(tf) && s.do.target_r === undefined) fail(field, `a ${tf} trade needs target_r, the target as a multiple of the way to the stop`);
}
/** Text Claude writes in a plan: no price and no odds. The owner's own words are never put through this. */
export function plainText(s: string, field: string): void {
  if (/\$\s?\d|\b\d{1,3}(?:,\d{3})+\b|\b(?!20\d\d\b)\d{4,}(?:\.\d+)?\b|\b\d+(?:\.\d+)?k\b/i.test(s)) fail(field, "no price in a plan's text: name the level instead");
  if (/\b(probabilit|conviction|confiden(t|ce)|likelihood|odds)|\d\s?% (chance|likely)/i.test(s)) fail(field, "no probability, odds or conviction in a plan");
}

/** The narratives something comes from, as slugs. Whether each is open on the coin is checked by whoever can read them
 * (src/desk/stories.ts). */
export function parseNarrativeSlugs(x: unknown): string[] {
  if (x === undefined) return [];
  if (!Array.isArray(x) || x.some((s) => typeof s !== "string" || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(s))) return fail("narratives", "a list of narrative slugs, or left out");
  return [...new Set(x as string[])];
}

export type PlanInput = {
  title: string; said: string; coin: string; side: Side; timeframe: Timeframe; until: string; on_end: "keep" | "close"; review: unknown; why: string; thesis_ref: unknown; narratives: string[]; ends: unknown;
  steps: Array<{ title: unknown; why: unknown; do: unknown; wait_days: unknown; waits: unknown }>;
};
export function parsePlan(raw: unknown, now: number): PlanInput {
  const o = strict(raw, "plan", ["account", "title", "said", "coin", "side", "timeframe", "until", "on_end", "review", "why", "thesis_ref", "narratives", "ends", "steps"]);
  const text = (k: string, max: number) => (typeof o[k] === "string" && o[k].trim() && o[k].trim().length <= max ? o[k].trim() : fail(k, `text up to ${max} characters`));
  if (typeof o.coin !== "string" || !/^[A-Za-z0-9]{1,20}$/.test(o.coin.trim())) fail("coin", "a coin like BTC");
  if (o.side !== "long" && o.side !== "short") fail("side", "long or short");
  if (!TIMEFRAMES.includes(o.timeframe as Timeframe)) fail("timeframe", `one of ${TIMEFRAMES.join(", ")}`);
  if (!Array.isArray(o.ends) || !o.ends.length) fail("ends", "at least one check that would end the plan");
  if (!Array.isArray(o.steps) || !o.steps.length || o.steps.length > PLAN_LIMITS.steps) fail("steps", `1 to ${PLAN_LIMITS.steps} steps`);
  if (o.on_end !== undefined && o.on_end !== "keep" && o.on_end !== "close") fail("on_end", "keep or close");
  return {
    title: text("title", 160), said: text("said", 1500), coin: (o.coin as string).trim().toUpperCase(), side: o.side as Side, timeframe: o.timeframe as Timeframe, until: untilOf(o.until, now),
    on_end: (o.on_end as "keep" | undefined) ?? "keep", review: o.review, why: text("why", 2000), thesis_ref: o.thesis_ref, narratives: parseNarrativeSlugs(o.narratives), ends: o.ends,
    steps: (o.steps as unknown[]).map((s, i) => strict(s, `steps[${i}]`, ["title", "why", "do", "wait_days", "waits"]) as PlanInput["steps"][number]),
  };
}
export function untilOf(v: unknown, now: number): string {
  const t = typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(v) : NaN;
  if (!(t + DAY > now && t <= now + PLAN_LIMITS.days * DAY)) return fail("until", `the last day it may run, YYYY-MM-DD, from today to ${PLAN_LIMITS.days} days out`);
  return v as string;
}
export const isOver = (p: Pick<PlanHead, "until">, now: number) => now >= Date.parse(p.until) + DAY;

// ----------------------------------------------------------------------------------------------------------- levels

/** The level a name stands for at `at`, from 1h bars; null when its days aren't all there. */
export function liveLevel(ref: LiveRef, bars: readonly Pick<Bar, "t" | "h" | "l">[], at: number, step = H): number | null {
  const [span, which] = ref.split("_") as [string, "high" | "low"];
  const to = barOpen(span === "week" ? "1w" : "1d", at);
  const from = to - (span === "week" ? 7 : span === "day" ? 1 : parseInt(span, 10)) * DAY;
  const mine = bars.filter((b) => b.t >= from && b.t + step <= to);
  if (mine.length < (to - from) / step) return null;
  return which === "high" ? Math.max(...mine.map((b) => b.h)) : Math.min(...mine.map((b) => b.l));
}

type Read = { state: "true" | "false" | "unknown"; value: number | string | null; source: string | null };
const UNKNOWN: Read = { state: "unknown", value: null, source: null };
const short = (x: number) => Number(x.toPrecision(7));
export function evaluateLive(c: LiveCheck, tape: Tape, plan?: Pick<PlanHead, "coin" | "side" | "entry" | "positionId"> | null): Read {
  if (c.kind === "since_entry") {
    const mark = plan ? tape.coins[plan.coin]?.snapshot.mark : null;
    if (!plan?.entry || !plan.positionId || !mark) return UNKNOWN;
    const pct = Math.round((mark / plan.entry - 1) * (plan.side === "long" ? 1 : -1) * 1e4) / 100;
    return { state: cmp(pct, c.op, c.pct) ? "true" : "false", value: `${pct > 0 ? "+" : ""}${pct}%`, source: "hyperliquid mark against the average entry" };
  }
  const t = tape.coins[c.asset];
  if (!t) return UNKNOWN;
  let [price, at]: [number | undefined, number] = [t.snapshot.mark, tape.now];
  if (c.close) {
    const end = barOpen(c.close, tape.now);
    price = t.bars1h.find((b) => b.t + H === end)?.c;
    at = barOpen(c.close, end - 1);
  }
  const level = liveLevel(c.ref, t.bars1h, at);
  if (!price || level == null) return UNKNOWN;
  return { state: cmp(price, c.op, level) ? "true" : "false", value: `${short(price)} against ${short(level)}`, source: `hyperliquid ${c.close ? `${c.close} close` : "mark"} ${c.asset}` };
}

/** What the order code calls this stop (src/say/resolve.ts). */
export const stopSpec = (s: StepStop, tf: Timeframe): StopSpec => ("at" in s ? { entry: true } : "cluster" in s ? { cluster: s.cluster } : "ref" in s ? { live: s.ref, room: s.room_atr, tf } : { atrs: s.atr, tf });

// ------------------------------------------------------------------------------------------------------------ words

export function refWords(ref: LiveRef): string {
  const [span, which] = ref.split("_") as [string, string];
  return span === "day" ? `yesterday's ${which}` : span === "week" ? `last week's ${which}` : `the ${parseInt(span, 10)}-day ${which}`;
}
export function liveCheckWords(c: LiveCheck): string {
  const way = c.op.startsWith(">") ? "over" : "under";
  if (c.kind === "since_entry") return c.pct >= 0 === c.op.startsWith(">") || c.pct === 0 ? `the trade is ${way} ${Math.abs(c.pct)}% ${c.pct < 0 ? "down" : "up"}` : `the trade is ${way} ${c.pct}% from its entry`;
  return `${c.asset} ${c.close ? `closes a ${{ "1h": "1h bar", "4h": "4h bar", "1d": "day", "1w": "week" }[c.close]}` : "trades"} ${way} ${refWords(c.ref)}`;
}
const stopWords = (s: StepStop, side: Side) => {
  const past = side === "long" ? "under" : "over";
  return "at" in s ? "at the entry" : "cluster" in s ? `past the ${s.cluster} liquidation cluster` : "ref" in s ? (s.room_atr ? `${s.room_atr} ATR ${past} ${refWords(s.ref)}` : `at ${refWords(s.ref)}`) : `${s.atr} ATR ${side === "long" ? "below" : "above"} the price`;
};
export function stepWords(d: StepDo, p: Pick<PlanHead, "coin" | "side">): string {
  switch (d.act) {
    case "open": return `${p.side === "long" ? "Buy" : "Sell"} ${p.coin}, risking ${d.risk_pct}% of the account, stop ${stopWords(d.stop, p.side)}${d.target_r ? `, target ${d.target_r} times the way to the stop` : ", no take profit"}`;
    case "stop": return `Move the stop ${"at" in d.stop ? "to the entry" : stopWords(d.stop, p.side)}`;
    case "trail": return `Trail the stop ${d.percent}% behind the best price`;
    case "reduce": return `Close ${d.percent}% of the trade`;
    case "close": return "Close the trade";
  }
}

/** The steps still to come make sense from where the trade is now. The desk keeps one trade a coin and never adds to it
 * (the engine's same_coin check), so a second open that would only be refused weeks later is refused here. */
export function inOrder(d: Pick<GoalDoc, "nodes">, held: boolean): void {
  for (const n of stepsOf(d)) {
    if (n.status !== "active" && n.status !== "blocked") continue;
    const act = n.step.do.act;
    if (act === "open" && held) fail(n.title, "a trade is open by then, and the desk keeps one trade a coin and never adds to it. Close it in a step before, or leave this out");
    if (act !== "open" && !held) fail(n.title, `no trade is open by then, so there is nothing to ${act}. A step before it has to open one`);
    held = act !== "close";
  }
}

/** How a step and its conditions are written, for every prompt that may write one. */
export const PLAN_SHAPE = `Levels are named, never typed: <ref> is day_low, day_high, week_low, week_high (the last whole day or week, UTC), or 2d_low to 30d_high (the last N whole days). The desk reads them when it acts. A price anywhere in a plan is refused. do is one of: {act: "open", risk_pct, stop, target_r?} (at market; the desk keeps one trade a coin and never adds to it, so another open needs a close before it), {act: "stop", stop}, {act: "trail", percent}, {act: "reduce", percent}, {act: "close"}. stop is one of {ref, room_atr?}, {atr: how many ATRs away}, {cluster: "biggest"|"nearest"}, {at: "entry"} (not on open). On a 1d or 1w plan a trade gets no take profit, so target_r is refused; on a faster chart it is needed. A check is TRUE when its text holds. Two are for plans: {kind: "price_vs_live", asset, op, ref, close?: "1h"|"4h"|"1d"|"1w"} (the last close of that chart; without close, the price now) and {kind: "since_entry", op, pct} (how far the trade is in its own favour). The rest are a goal's: funding_sign {kind, asset, sign: positive|negative}, oi_change {kind, asset, window_h, op, pct}, vs_btc {kind, asset, window_h, op, pct}, liquidations {kind, asset, side, window_h, op, usd}, metric_threshold {kind, series: "<metric>:<COIN>", op, value} with metric one of ${METRICS.join(", ")}, and gate_open {kind, op, count}, gate_phase {kind, phase}, gate_condition {kind, key, state: open|closed}. Steps go in order, each once, when all its waits hold; wait_days counts from the step before. All the desk's checks apply when a step runs: one that is refused, for a stop too far from the price for instance, pauses the plan, so read how far a level is before you use it. After a breakout last week's low or high is often too far away; a stop in ATRs keeps its distance. No probability, odds or conviction in any text.`;
