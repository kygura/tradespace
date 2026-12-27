// The trade record (docs/desk.md "The trade record"): one case per trade idea, kept after the setups log and the inbox
// have dropped it, with what happened, which of its parts held and why. Before a new trade the closest few come back
// (recall). It informs and nothing else: no function here is read by the engine, the judge or the sizing, and a case
// store that cannot be read leaves every trade as it was.
//
//   ideas      every conjecture that is over (or refused with levels to grade it on), every other inbox setup that is
//              over, every setups-log record. The same idea on several accounts is one case; the desk raising the same
//              idea again within REPEAT_H is counted on the first one.
//   result     what really happened when it was placed (the firm's own closed trade from the journal, or his typed close),
//              else the desk's paper trade, else the grade as written (grade.ts). `basis` says which. The grade as written
//              is kept next to it either way.
//   parts      for a conjecture, code checks each of its four parts: held, broke, never came, or not known.
//   after      a trade that came off before its horizon was over: how far price then went its way, in R. A right idea
//              stopped out early reads differently from a wrong one.
//   review     why, in the model's words, saved as a trade_review in the agent journal and linked here.
//
// Similarity compares inputs and nothing else: side, chart, the kind of place it trades, the evidence, the stance to the
// crowd. No price levels (they go stale), no list of good or bad setups, no view of the market.
//
// One document, desk:cases, compare-and-set. The desk loop writes it every DESK_CASES_EVERY (runCases).
import type { AgentJournal } from "../core/journal.ts";
import { pool } from "../http.ts";
import type { Trade } from "../journal/engine.ts";
import type { Kv } from "../journal/store.ts";
import { round } from "../stats.ts";
import { TF_HOURS, type Timeframe } from "../timeframe.ts";
import type { Bar } from "../types.ts";
import type { Candles } from "../verdicts/read.ts";
import type { Conjecture, Ended } from "./conjecture.ts";
import { GRADED_STATUSES, gradeSetup, ideaOf, subjectOfEntry, subjectOfInbox, type GradeSubject, type SetupGrade } from "./grade.ts";
import { LIVE_STATES, readInbox, SetupError } from "./inbox-store.ts";
import type { ManualSetup } from "./inbox.ts";
import { checkerScore, SCORE_AFTER, type Call, type CheckerScore } from "./plan.ts";
import { SETUPS_KEY, SETUPS_MAX, type SetupEntry } from "./setups.ts";
import type { Side } from "./types.ts";

const H = 3_600_000;
export const CASES_KEY = "desk:cases";
/** Past this the oldest ideas nobody traded go first, then the oldest trades. */
export const CASES_MAX = 2000;
/** The same source raising the same idea again within this long is the same idea, not another one. */
export const REPEAT_H = TF_HOURS["1d"];
/** Of the five inputs, how many must be the same for a past idea to count as like this one. */
export const MIN_SAME = 3;
/** Shown per outcome (made money, lost, no result), so neither side crowds the other out. */
export const SHOWN_EACH = 3;
/** A trade that went this many R its way after it came off is worth a second look at the reason. */
const AFTER_R = 1;
/** A firm's fill this close to the order's own price is that order. */
const SAME_FILL = 0.005;

// ------------------------------------------------------------------------------------------------------- the shapes

/** What two ideas are compared on. Null: the idea did not say. */
export interface Inputs { side: Side; timeframe: Timeframe | null; setup: string | null; evidence: string | null; crowd: "with" | "against" | "none" | null }
export const INPUTS = ["side", "timeframe", "setup", "evidence", "crowd"] as const;

export type PartState = "held" | "broke" | "never came" | "not known";
export interface Part { state: PartState; note: string }
export interface Parts { pricedIn: Part; notPricedIn: Part; confirmation: Part; kill: Part }

export type Outcome = "made_money" | "lost" | "not_filled" | "running" | "unknown";
export type Basis = "real" | "paper" | "as_written";
/** stop: its first stop; trailed_stop: a stop that had moved up; target; time: out at the horizon; by_hand: closed by the owner or on request. */
export type How = "stop" | "trailed_stop" | "target" | "time" | "by_hand";
export interface Result { outcome: Outcome; basis: Basis | null; r: number | null; how: How | null; note: string }

/** One firm's own record of the trade. */
export interface RealTrade { tradeId: string; accountId: string; opened: string | null; closed: string | null; entry: number | null; exit: number | null; r: number | null; pctOfAccount: number | null }

export interface Case {
  id: string;
  at: string;
  /** Who raised it: conjecture, routine, rules, agent, or manual (a plan in the inbox). */
  source: string;
  coin: string;
  inputs: Inputs;
  horizonH: number;
  entry: number | null;
  stop: number;
  target: number | null;
  /** The idea in the words it was written with. */
  idea: string;
  /** real: on a firm's account; paper: followed by the desk with no order; passed: skipped, refused, withdrawn or never sent. */
  taken: "real" | "paper" | "passed";
  /** Why it was passed on, when it was. */
  passedWhy: string | null;
  /** Records folded into it, by idea key; how often it was raised is their count. */
  ideas: string[];
  written: Pick<SetupGrade, "final" | "ungraded" | "fill" | "exit" | "netR" | "maeR" | "mfeR"> | null;
  real: RealTrade[];
  paper: { r: number | null; exit: number | null; at: string } | null;
  result: Result;
  parts: Parts | null;
  after: { r: number; untilAt: string } | null;
  /** What the model said was different this time, before the trade, and which cases it was shown. */
  past: { ids: string[]; different: string | null } | null;
  review: { at: string; by: string; text: string; entryId: string | null; /** `after` when it was written */ afterR: number | null } | null;
  /** The checker's call on it, when it was a plan of the model's (src/desk/plan.ts). */
  check?: { call: Call; objection: string } | null;
  /** What it waited for and how long it could fill, kept for when the inbox has dropped it. */
  waits?: GradeSubject["after"];
  until?: string | null;
  /** The result is known. */
  done: boolean;
  /** Nothing on it can change any more: later passes skip it. */
  settled: boolean;
}
export interface CasesDoc { v: 1; at: string | null; items: Case[] }

// --------------------------------------------------------------------------------------------------------- the store

const isDoc = (v: unknown): v is CasesDoc => !!v && typeof v === "object" && Array.isArray((v as CasesDoc).items);
export async function readCases(kv: Kv): Promise<CasesDoc> {
  const { value } = await kv.getVersioned(CASES_KEY);
  return isDoc(value) ? value : { v: 1, at: null, items: [] };
}
const byAt = (a: Case, b: Case) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0);
/** Newest first, at most CASES_MAX. Pure. */
export function capCases(items: Case[], max = CASES_MAX): Case[] {
  const all = [...items].sort(byAt);
  if (all.length <= max) return all;
  const worth = (c: Case) => (!c.done ? 0 : c.taken === "passed" ? 2 : 1);
  const keep = new Set([...all].sort((a, b) => worth(a) - worth(b) || byAt(a, b)).slice(0, max).map((c) => c.id));
  return all.filter((c) => keep.has(c.id));
}
export async function changeCases<T>(kv: Kv, now: number, fn: (items: Case[]) => { items: Case[] | null; out: T }): Promise<T> {
  for (let i = 0; i < 8; i++) {
    const { value, version } = await kv.getVersioned(CASES_KEY);
    const r = fn(isDoc(value) ? value.items : []);
    if (!r.items) return r.out;
    if (await kv.setIfVersion(CASES_KEY, version, { v: 1, at: new Date(now).toISOString(), items: capCases(r.items) } satisfies CasesDoc)) return r.out;
  }
  throw new SetupError("the trade record kept changing; retry", "conflict");
}

// -------------------------------------------------------------------------------------------------------- the inputs

/** The kind of place a level is, without its price: `round:63000` and `round:71000` are both a round number. */
export function placeOf(levelId: string): string {
  if (levelId.startsWith("round:")) return "round number";
  const range = /^range.*(high|low)$/.exec(levelId);
  return range ? `range ${range[1]}` : levelId.replace(/:-?\d+(\.\d+)?$/, "");
}
/** What the evidence is, without its value. A story is only the same evidence under the same thesis. */
export function evidenceOf(f: Conjecture["fact"], thesisId: string | null | undefined): string {
  return f.kind === "series" ? `${f.id} ${f.reading}` : f.kind === "event" ? `event ${f.id.replace(/-\d{4}-\d{2}-\d{2}$/, "")}` : `story on ${thesisId ?? "no thesis"}`;
}
export function inputsOfSetup(s: ManualSetup): Inputs {
  const c = s.conjecture;
  if (c) return { side: s.side, timeframe: c.timeframe, setup: placeOf(c.zone.id), evidence: evidenceOf(c.fact, s.thesisId), crowd: c.pricedIn.stance };
  return { side: s.side, timeframe: s.timeframe ?? null, setup: s.tags.length ? s.tags.slice().sort().join("+") : "plan", evidence: s.thesisId ? `thesis ${s.thesisId}` : null, crowd: s.crowdClaim?.stance ?? null };
}
const inputsOfEntry = (e: SetupEntry): Inputs => ({ side: e.side, timeframe: e.timeframe ?? null, setup: e.setup, evidence: null, crowd: null });

/** Which inputs are the same and which are not. One that either side did not state is in neither. Pure. */
export function compare(a: Inputs, b: Inputs): { same: string[]; different: string[] } {
  const said = INPUTS.filter((k) => a[k] != null && b[k] != null);
  return { same: said.filter((k) => a[k] === b[k]), different: said.filter((k) => a[k] !== b[k]).map((k) => `${k}: ${b[k]} then, ${a[k]} now`) };
}

// ---------------------------------------------------------------------------------------------------- one idea's case

/** What a pass knows about one idea before it looks at prices. */
export interface Raw { key: string; id: string; subject: GradeSubject; source: string; inputs: Inputs; idea: string; setup: ManualSetup | null; entries: SetupEntry[]; refused: string | null }

const hash = (s: string) => { let h = 0xcbf29ce484222325n; for (const c of s) h = ((h ^ BigInt(c.codePointAt(0)!)) * 0x100000001b3n) & 0xffffffffffffffffn; return h.toString(36).toUpperCase(); };
const isEntry = (x: unknown): x is SetupEntry => !!x && typeof x === "object" && typeof (x as SetupEntry).id === "string" && typeof (x as SetupEntry).coin === "string";
/** Over for the desk: nothing waits, rests or runs on it. A setup that is still waiting is no case yet. One a newer version
 * replaced is the same idea twice, except a plan the checker answered: its call was on those levels, for as long as they stood. A
 * reader's plan withdrawn before anyone answered it is not one either. */
const isCase = (s: ManualSetup) => !(s.plan?.from === "reader" && !s.check && s.state === "cancelled") && (!s.replacedBy || (!!s.check && !s.conjecture)) && !(LIVE_STATES as readonly string[]).includes(s.state);
const running = (s: ManualSetup | null) => !!s && (s.conjecture ? !!s.conjecture.live && s.conjecture.live.phase !== "done" : s.state === "open");

/** Every idea in the inbox and the setups log, oldest first. Pure. */
export function rawIdeas(inbox: readonly ManualSetup[], log: readonly SetupEntry[]): Raw[] {
  const out: Raw[] = [];
  const mine = new Map(inbox.map((s) => [s.id, s]));
  const linked = new Map<string, SetupEntry[]>(), ideas = new Map<string, SetupEntry[]>();
  for (const e of log) {
    const of = e.setup?.startsWith("inbox_") ? e.setup.slice(6) : null;
    const [m, k] = of ? [linked, of] : [ideas, ideaOf(e)];
    if (of || GRADED_STATUSES.includes(e.status)) m.set(k, [...(m.get(k) ?? []), e]);
  }
  for (const s of inbox) if (isCase(s)) out.push({ key: s.id, id: s.id, subject: subjectOfInbox(s), source: s.conjecture ? "conjecture" : "manual", inputs: inputsOfSetup(s), idea: s.rationale, setup: s, entries: linked.get(s.id) ?? [], refused: null });
  // A record whose inbox setup is gone is only known by its case, if it has one.
  for (const [k, es] of ideas) {
    const lead = es.find((e) => e.status === "ready") ?? es.find((e) => e.status === "dry") ?? es[0]!;
    out.push({ key: k, id: `L${hash(k)}`, subject: subjectOfEntry(lead, mine), source: lead.source, inputs: inputsOfEntry(lead), idea: `${lead.reason} ${lead.trigger}`.slice(0, 600), setup: null, entries: es, refused: null });
  }
  return out.filter((r) => Number.isFinite(r.subject.atMs)).sort((a, b) => a.subject.atMs - b.subject.atMs);
}

const sign = (s: Side) => (s === "long" ? 1 : -1);
const inR = (side: Side, entry: number, stop: number, px: number) => (entry === stop ? null : round((sign(side) * (px - entry)) / Math.abs(entry - stop), 2));

/** The firm's own trades that are this idea: same coin and side, on an account it went to, opened while its order could
 * fill, at the order's price. Pure. */
export function realTrades(raw: Raw, trades: readonly Trade[], accounts: ReadonlyArray<{ id: string; proprAccountId?: string }>, now: number): RealTrade[] {
  const s = raw.setup, live = s?.conjecture?.live, { coin, side, stop } = raw.subject;
  const went = live ? live.accounts.filter((a) => a.note !== "paper" && a.status !== "paper").map((a) => ({ id: a.accountId, riskUsd: a.riskUsd }))
    : raw.entries.filter((e) => e.status === "ready" && e.accountId).map((e) => ({ id: e.accountId!, riskUsd: e.riskUsd ?? 0 }));
  const entry = live?.entry ?? raw.subject.entry;
  if (!went.length || entry == null) return [];
  // The sync can see a fill a little late, never early.
  const until = Math.min(now, s?.fill ? Date.parse(s.fill.at) + REPEAT_H * H : raw.subject.expiresAtMs ?? raw.subject.atMs + raw.subject.horizonH * H);
  return went.flatMap(({ id, riskUsd }) => {
    const full = accounts.find((a) => a.id === id)?.proprAccountId;
    const t = full ? trades.find((x) => x.account === "propr" && x.propr_account === full && x.pair === coin && x.side === side && (x.status === "open" || x.status === "closed") && x.entry != null && Math.abs(x.entry / entry - 1) < SAME_FILL && Date.parse(x.opened ?? "") >= raw.subject.atMs - H && Date.parse(x.opened ?? "") <= until) : undefined;
    if (!t) return [];
    const usd = t.result_pct != null && t.propr_size ? (t.result_pct / 100) * t.propr_size : null;
    const r = t.status !== "closed" ? null : usd != null && riskUsd > 0 ? round(usd / riskUsd, 2) : t.exit != null ? inR(side, t.entry!, stop, t.exit) : null;
    return [{ tradeId: t.id, accountId: id, opened: t.opened, closed: t.status === "closed" ? t.closed ?? new Date(now).toISOString() : null, entry: t.entry, exit: t.exit, r, pctOfAccount: t.result_pct }];
  });
}

/** Which of a conjecture's parts held, from what the desk recorded while it watched it. Pure. */
export function partsOf(s: ManualSetup, killTraded: boolean | null): Parts {
  const c = s.conjecture!, live = c.live, e = c.ended as Ended | null | undefined;
  const watched = !!live || !!e;
  const part = (key: "crowd" | "fact", held: string): Part =>
    e?.part === key ? { state: "broke", note: e.why }
      : live?.pings.includes(key) ? { state: "broke", note: key === "crowd" ? "the crowd changed sides while the trade was open" : "the reading went back to ordinary while the trade was open" }
      : watched ? { state: "held", note: held } : { state: "not known", note: "nothing was read after it was written" };
  const came = live?.confirmedAt ?? (!c.rest && live ? live.since : null);
  return {
    pricedIn: part("crowd", "the crowd stayed where the idea said for as long as the desk watched"),
    notPricedIn: part("fact", "the reading stood for as long as the desk watched"),
    confirmation: came ? { state: "held", note: `came by ${came.slice(0, 16)}Z` } : !watched ? { state: "not known", note: "never watched" } : live && !live.filledAt ? { state: "not known", note: "the order never filled, so it was not followed" } : { state: "never came", note: `${c.confirm.levelId} and the flow were never both true while the desk watched` },
    kill: killTraded == null ? { state: "not known", note: "it never filled" } : killTraded ? { state: "broke", note: `${c.kill.id} traded` } : { state: "held", note: `${c.kill.id} did not trade while the trade was on` },
  };
}

/** One idea with its prices, as of `now`. Pure. `bars`: 1h, or null when they could not be read. */
export function buildCase(raw: Raw, prev: Case | null, o: { now: number; bars: Bar[] | null; trades: readonly Trade[]; accounts: ReadonlyArray<{ id: string; proprAccountId?: string }> }): Case {
  const { now, bars } = o, s = raw.setup, c = s?.conjecture ?? null, live = c?.live ?? null, x = raw.subject, { side, stop } = x;
  // Prices that start after the idea cannot say whether it filled: what was graded before stands.
  const covers = !!bars?.length && bars[0]!.t <= x.atMs + H;
  const g = prev?.written?.final ? null : covers ? gradeSetup(x, bars, now) : null;
  const written = g ? { final: g.final, ungraded: g.ungraded, fill: g.fill, exit: g.exit, netR: g.netR, maeR: g.maeR, mfeR: g.mfeR } : prev?.written ?? null;
  const found = realTrades(raw, o.trades, o.accounts, now);
  // A trade the owner logged himself is on a firm's account too; his typed close is its record.
  const typed: RealTrade[] = !c && s?.fill ? [{ tradeId: s.id, accountId: s.fill.accountId ?? "his own", opened: s.fill.at, closed: s.close?.at ?? null, entry: s.fill.price, exit: s.close?.price ?? null, r: s.close ? inR(side, s.fill.price, stop, s.close.price) : null, pctOfAccount: s.close?.resultPct ?? null }] : [];
  const real = found.length ? found : typed.length ? typed : prev?.real ?? [];
  const filledReal = !!live?.filledAt && live.accounts.some((a) => a.status === "open" || (a.status === "done" && a.note === "position closed"));
  const paper = c && live?.filledAt && !filledReal && !real.length && s?.close ? { r: live.resultR ?? null, exit: s.close.price, at: s.close.at } : null;
  const sent = raw.entries.some((e) => e.status === "dry" || e.status === "ready");
  const taken: Case["taken"] = real.length || filledReal ? "real" : live?.filledAt || (!c && (s?.state === "fired" || (!s && sent))) ? "paper" : "passed";
  const passedWhy = taken !== "passed" ? null : raw.refused ?? c?.ended?.why ?? (s?.retired ? `price traded its ${s.retired.why} (${s.retired.level}) before it was placed` : null) ?? (s?.state === "expired" ? "expired before it filled" : s?.decision?.decision === "skip" ? s.decision.reason : null) ?? raw.entries.find((e) => e.refusal)?.refusal ?? s?.events.at(-1)?.what ?? null;

  // The result: the firm's record, else the paper trade, else as written.
  const say = (outcome: Outcome, basis: Basis | null, r: number | null, how: How | null, note: string): Result => ({ outcome, basis, r, how, note });
  const money = (r: number): Outcome => (r > 0 ? "made_money" : "lost");
  const nearStop = (px: number | null, at: number) => px != null && sign(side) * (px - at) <= at * SAME_FILL;
  const endHow = (exit: number | null): How => (nearStop(exit, stop) ? "stop" : live && live.stop !== s!.stop && nearStop(exit, live.stop) ? "trailed_stop" : x.tp1 != null && exit != null && sign(side) * (exit - x.tp1) >= -x.tp1 * SAME_FILL ? "target" : "by_hand");
  const closed = real.filter((t) => t.closed);
  const rs = closed.flatMap((t) => (t.r == null ? [] : [t.r]));
  const asWritten = (): Result => {
    const w = written;
    if (!w) return say("unknown", null, null, null, "no candles for it");
    if (w.exit && w.netR != null) return say(money(w.netR), "as_written", round(w.netR, 2), w.exit.kind === "horizon" ? "time" : w.exit.kind, c && !c.rest && !live ? "graded as if its order had rested without the confirmation" : "graded as if placed as written");
    if (w.ungraded === "not_filled") return say("not_filled", "as_written", null, null, "price never reached its entry in time");
    return say(w.final ? "unknown" : "running", null, null, null, w.ungraded === "open" ? "filled as written and still inside its horizon" : w.ungraded === "bad_levels" ? "its levels cannot be graded" : w.ungraded === "no_candles" ? "no candles for it" : "still inside its horizon");
  };
  let result: Result;
  if (running(s) || (real.length && closed.length < real.length)) result = say("running", null, null, null, live?.filledAt || real.length ? "the trade is open" : "the order is resting");
  else if (closed.length && rs.length) {
    const r = round(rs.reduce((a, b) => a + b, 0) / rs.length, 2);
    result = say(money(r), "real", r, endHow(closed[0]!.exit), closed.length > 1 ? `the average of ${closed.length} accounts` : "the firm's own record");
  } else if (paper?.r != null) result = say(money(paper.r), "paper", paper.r, c!.ended?.part === "kill" ? "stop" : c!.ended?.part === "trailed_stop" ? "trailed_stop" : c!.ended?.part === "target" ? "target" : "by_hand", "followed with no order, after fees");
  else {
    result = asWritten();
    if (taken === "real") result = { ...result, note: `${result.note}; the firm's own record of the trade was not found` };
  }

  // What price did between the exit and the end of the horizon.
  const fillAt = real[0]?.opened ?? live?.filledAt ?? written?.fill?.at ?? null;
  const outAt = result.basis === "real" ? closed[0]!.closed : result.basis === "paper" ? paper!.at : written?.exit?.at ?? null;
  const from = result.basis === "as_written" ? written!.fill?.px ?? null : real[0]?.entry ?? live?.entry ?? null;
  const horizonEnd = fillAt ? Date.parse(fillAt) + x.horizonH * H : null;
  let after = prev?.after ?? null;
  if (covers && result.r != null && result.how !== "time" && outAt && from != null && horizonEnd && horizonEnd > Date.parse(outAt)) {
    const rest = bars!.filter((b) => b.t >= Date.parse(outAt) && b.t + H <= Math.min(now, horizonEnd));
    if (rest.length) {
      const best = side === "long" ? Math.max(...rest.map((b) => b.h)) : Math.min(...rest.map((b) => b.l));
      after = { r: inR(side, from, stop, best) ?? 0, untilAt: new Date(rest.at(-1)!.t + H).toISOString() };
    }
  }
  const killTraded = result.outcome === "running" ? null : result.how ? result.how === "stop" : fillAt && covers ? bars!.some((b) => b.t >= Date.parse(fillAt) && (side === "long" ? b.l <= stop : b.h >= stop)) : null;
  const done = result.outcome !== "running" && !(result.outcome === "unknown" && !written);
  // Bars that no longer reach back to the idea will not come back: it is left as it stands.
  const lost = !!bars?.length && !covers;
  return {
    id: prev?.id ?? raw.id, at: prev?.at ?? new Date(x.atMs).toISOString(), source: raw.source, coin: x.coin, inputs: raw.inputs, horizonH: x.horizonH, entry: x.entry, stop, target: x.tp1, idea: raw.idea,
    taken, passedWhy, ideas: prev?.ideas ?? [raw.key], written, real, paper, result, parts: c ? partsOf(s!, killTraded) : null, after,
    past: c?.past ?? prev?.past ?? null, review: prev?.review ?? null,
    ...(s?.check ? { check: { call: s.check.call, objection: s.check.objection } } : prev?.check ? { check: prev.check } : {}),
    ...(s?.plan ? { waits: x.after ?? null, until: x.expiresAtMs ? new Date(x.expiresAtMs).toISOString() : null } : prev?.until !== undefined ? { waits: prev.waits, until: prev.until } : {}),
    done,
    settled: !running(s) && (lost || (done && !!written?.final && (horizonEnd == null || result.how === "time" || now >= horizonEnd))),
  };
}

// ----------------------------------------------------------------------------------------------------------- the pass

const repeatKey = (c: Pick<Case, "source" | "coin" | "inputs">) => [c.source, c.coin, c.inputs.side, c.inputs.timeframe, c.inputs.setup].join("|");

export interface CasesDeps { kv: Kv; now: number; candles: Candles; accounts: ReadonlyArray<{ id: string; proprAccountId?: string }> }
/** One pass: new ideas in, unsettled ones graded again. Reads and writes the record only. */
export async function runCases(d: CasesDeps): Promise<{ added: number; closed: Case[]; failed: Record<string, string>; /** The score, on the pass that brings another SCORE_AFTER finished plans. */ due?: CheckerScore }> {
  const { now } = d;
  const [doc, inbox, log, journal] = await Promise.all([readCases(d.kv), readInbox(d.kv), d.kv.list(SETUPS_KEY, SETUPS_MAX), d.kv.get("journal").catch(() => null)]);
  const trades = Array.isArray((journal as { trades?: unknown } | null)?.trades) ? (journal as { trades: Trade[] }).trades : [];
  const had = new Map(doc.items.map((c) => [c.id, c]));
  const keyed = new Map(doc.items.flatMap((c) => c.ideas.map((k) => [k, c.id] as const)));
  const raws: Raw[] = [], repeats: Array<[string, string]> = [];
  const firsts = new Map<string, Array<{ id: string; at: number }>>();
  for (const c of doc.items) if (c.source !== "manual" && c.source !== "conjecture") firsts.set(repeatKey(c), [...(firsts.get(repeatKey(c)) ?? []), { id: c.id, at: Date.parse(c.at) }]);
  for (const r of rawIdeas(inbox.items, log.filter(isEntry))) {
    const id = keyed.get(r.key);
    if (id) {
      if (!had.get(id)!.settled && had.get(id)!.ideas[0] === r.key) raws.push(r);
      continue;
    }
    if (!r.setup) {
      const k = repeatKey({ source: r.source, coin: r.subject.coin, inputs: r.inputs });
      const first = (firsts.get(k) ?? []).find((f) => r.subject.atMs >= f.at && r.subject.atMs - f.at < REPEAT_H * H);
      if (first) { repeats.push([first.id, r.key]); continue; }
      firsts.set(k, [...(firsts.get(k) ?? []), { id: r.id, at: r.subject.atMs }]);
    }
    raws.push(r);
  }
  // A refused conjecture, and an idea whose record the logs have dropped, live on their case alone.
  const seen = new Set(raws.map((r) => keyed.get(r.key) ?? r.id));
  for (const c of doc.items) if (!c.settled && !seen.has(c.id)) raws.push(rawOfCase(c));

  const failed: Record<string, string> = {};
  const bars = new Map<string, Bar[]>();
  await pool([...new Set(raws.map((r) => r.subject.coin))], 4, async (coin) => {
    const from = Math.min(...raws.filter((r) => r.subject.coin === coin).map((r) => r.subject.atMs)) - 2 * H;
    try { bars.set(coin, [...(await d.candles(coin, from, now))].sort((a, b) => a.t - b.t)); } catch (e) { failed[coin] = (e as Error).message; }
  });
  const build = (r: Raw, prev: Case | null) => {
    const next = buildCase(r, prev, { now, bars: bars.get(r.subject.coin) ?? null, trades, accounts: d.accounts });
    // An idea the logs have dropped keeps what they last said about it; only its prices move on.
    return prev && !r.setup && !r.entries.length ? { ...next, taken: prev.taken, passedWhy: prev.passedWhy, parts: prev.parts, past: prev.past } : next;
  };
  if (!raws.length && !repeats.length) return { added: 0, closed: [], failed };
  const ran = await changeCases(d.kv, now, (items) => {
    const m = new Map(items.map((c) => [c.id, c]));
    let added = 0;
    const closed: Case[] = [];
    for (const r of raws) {
      const id = keyed.get(r.key) ?? r.id, prev = m.get(id) ?? null;
      const next = build(r, prev);
      if (!prev) added++;
      if (next.done && !prev?.done) closed.push(next);
      m.set(id, next);
    }
    for (const [id, key] of repeats) { const c = m.get(id); if (c && !c.ideas.includes(key)) m.set(id, { ...c, ideas: [...c.ideas, key] }); }
    const all = [...m.values()];
    return { items: all, out: { added, closed, failed, was: checkerScore(items), score: checkerScore(all) } };
  });
  const { was, score, ...out } = ran;
  // Kept apart, so a page or a run reads a few numbers and not the whole record.
  if (JSON.stringify(was) !== JSON.stringify(score)) await d.kv.set(CHECKER_KEY, score);
  return { ...out, ...(Math.floor(score.finished / SCORE_AFTER) > Math.floor(was.finished / SCORE_AFTER) ? { due: score } : {}) };
}

/** The checker's calls against what happened, as the last pass over the record left them. */
export const CHECKER_KEY = "desk:checker";
export const readChecker = async (kv: Kv): Promise<CheckerScore> => ((await kv.get(CHECKER_KEY)) as CheckerScore | null) ?? checkerScore([]);

function rawOfCase(c: Case): Raw {
  const at = Date.parse(c.at);
  return {
    key: c.ideas[0]!, id: c.id, source: c.source, inputs: c.inputs, idea: c.idea, setup: null, entries: [], refused: c.passedWhy,
    subject: { id: c.id, idea: c.id, source: "inbox", type: c.source === "conjecture" ? "conjecture" : "owner", status: "", accountId: null, platform: null, coin: c.coin, side: c.inputs.side, orderType: c.entry == null ? "market" : "limit", atMs: at, entry: c.entry, stop: c.stop, tp1: c.target, ...(c.waits ? { after: c.waits } : {}), expiresAtMs: c.until ? Date.parse(c.until) : c.source === "conjecture" ? at + c.horizonH * H : null, horizonH: c.horizonH, pTarget: null, againstConsensus: null, forced: false },
  };
}

/** A conjecture code refused, when its levels are real: kept so it can be graded like the ones that went out. */
export async function recordRefused(kv: Kv, now: number, x: { coin: string; side: Side; inputs: Inputs; horizonH: number; entry: number; stop: number; target: number | null; idea: string; refusals: string[]; different: string | null }): Promise<void> {
  if (!(sign(x.side) * (x.entry - x.stop) > 0)) return;
  const key = `refused|${now}|${x.coin}|${x.side}|${x.entry}|${x.stop}`;
  await changeCases(kv, now, (items) => {
    const same = items.find((c) => c.id.startsWith("R") && c.coin === x.coin && now - Date.parse(c.at) < REPEAT_H * H && INPUTS.every((k) => c.inputs[k] === x.inputs[k]));
    if (same) return { items: items.map((c) => (c === same ? { ...c, ideas: [...c.ideas, key] } : c)), out: undefined };
    const c: Case = {
      id: `R${hash(key)}`, at: new Date(now).toISOString(), source: "conjecture", coin: x.coin, inputs: x.inputs, horizonH: x.horizonH, entry: x.entry, stop: x.stop, target: x.target, idea: x.idea.slice(0, 600),
      taken: "passed", passedWhy: `refused: ${x.refusals.join("; ")}`.slice(0, 600), ideas: [key], written: null, real: [], paper: null,
      result: { outcome: "running", basis: null, r: null, how: null, note: "still inside its horizon" }, parts: null, after: null, past: x.different ? { ids: [], different: x.different } : null, review: null, done: false, settled: false,
    };
    return { items: [c, ...items], out: undefined };
  });
}

// ------------------------------------------------------------------------------------------------------- the recall

const HOW: Record<How, string> = { stop: "stopped out", trailed_stop: "out at the trailed stop", target: "target reached", time: "out at the end of its horizon", by_hand: "closed by hand or on request" };
const BASIS: Record<Basis, string> = { real: "real trade", paper: "paper", as_written: "as written, not traded" };
const signed = (x: number) => `${x < 0 ? "-" : "+"}${Math.abs(x)}R`;
/** One line on how it went. Pure. */
export function resultLine(c: Case): string {
  const r = c.result;
  if (r.r == null) return r.outcome === "not_filled" ? "never filled" : r.note;
  const late = c.after && c.after.r >= AFTER_R && r.how !== "target" ? `; price then went ${signed(c.after.r)} its way before the horizon was over` : "";
  return `${signed(r.r)}, ${HOW[r.how!]} (${r.basis === "as_written" && c.taken !== "passed" ? "as written" : BASIS[r.basis!]})${late}`;
}

export interface PastCase { id: string; at: string; coin: string; same: string[]; different: string[]; outcome: Outcome; result: string; passed: string | null; parts: Record<string, string> | null; why: string | null; said_different: string | null }
export interface Recall {
  /** Past ideas like this one with a known end. Counts, not odds: a handful of trades is mostly luck. */
  alike: number;
  made_money: number;
  lost: number;
  not_filled: number;
  cases: PastCase[];
  note: string;
}
export const RECALL_NOTE = "Information only: nothing here blocks, sizes or ranks a trade. The counts are too few to be odds. Read why each one ended as it did, then say what is different this time.";

/** The past ideas closest to this one, the ones that made money next to the ones that lost. Pure. */
export function recall(items: readonly Case[], x: Inputs, o: { exclude?: string; each?: number } = {}): Recall {
  const each = o.each ?? SHOWN_EACH;
  const like = items.filter((c) => c.done && c.id !== o.exclude && c.result.outcome !== "unknown").map((c) => ({ c, ...compare(x, c.inputs) })).filter((m) => m.same.length >= MIN_SAME)
    .sort((a, b) => b.same.length - a.same.length || a.different.length - b.different.length || byAt(a.c, b.c));
  const of = (k: Outcome) => like.filter((m) => m.c.result.outcome === k);
  const cases = [...of("made_money").slice(0, each), ...of("lost").slice(0, each), ...of("not_filled").slice(0, 1)].map(({ c, same, different }): PastCase => ({
    id: c.id, at: c.at, coin: c.coin, same, different, outcome: c.result.outcome, result: resultLine(c), passed: c.passedWhy,
    parts: c.parts ? { priced_in: `${c.parts.pricedIn.state}: ${c.parts.pricedIn.note}`, not_priced_in: `${c.parts.notPricedIn.state}: ${c.parts.notPricedIn.note}`, confirmation: `${c.parts.confirmation.state}: ${c.parts.confirmation.note}`, kill: `${c.parts.kill.state}: ${c.parts.kill.note}` } : null,
    why: c.review?.text ?? null, said_different: c.past?.different ?? null,
  }));
  return { alike: like.length, made_money: of("made_money").length, lost: of("lost").length, not_filled: of("not_filled").length, cases, note: like.length ? RECALL_NOTE : "No past idea like this one yet." };
}
/** recall() from the store. Null when the record cannot be read: a trade never waits on it. */
export const recallFor = (kv: Kv, x: Inputs, o: { exclude?: string } = {}): Promise<Recall | null> => readCases(kv).then((d) => recall(d.items, x, o), () => null);

// ------------------------------------------------------------------------------------------------- the list, the review

/** Cases the routine should explain: conjectures and real trades that ended, and those where price went its way after
 * the reason was written. Pure. */
export const reviewDue = (c: Case): boolean =>
  c.done && c.result.outcome !== "not_filled" && c.result.outcome !== "unknown" && (c.source === "conjecture" || c.taken === "real") && (!c.review || ((c.after?.r ?? 0) >= AFTER_R && (c.review.afterR ?? 0) < AFTER_R));

export interface CaseTally { ideas: number; made_money: number; lost: number; stopped_out: number; not_filled: number; running: number }
export const tally = (xs: readonly Case[]): CaseTally => ({
  ideas: xs.length, made_money: xs.filter((c) => c.result.outcome === "made_money").length, lost: xs.filter((c) => c.result.outcome === "lost").length, stopped_out: xs.filter((c) => c.result.how === "stop").length,
  not_filled: xs.filter((c) => c.result.outcome === "not_filled").length, running: xs.filter((c) => c.result.outcome === "running").length,
});
export type CaseView = Case & { line: string; review_due: boolean };
export interface CasesView { at: string | null; total: number; counts: { real: CaseTally; paper: CaseTally; passed: CaseTally }; items: CaseView[] }
export function listCases(doc: CasesDoc, a: { coin?: string; taken?: string; outcome?: string; review_due?: boolean; limit?: number } = {}): CasesView {
  const of = (t: Case["taken"]) => tally(doc.items.filter((c) => c.taken === t));
  const xs = doc.items.filter((c) => (!a.coin || c.coin === a.coin.toUpperCase()) && (!a.taken || c.taken === a.taken) && (!a.outcome || c.result.outcome === a.outcome) && (!a.review_due || reviewDue(c)));
  const items = xs.slice(0, Math.min(200, Math.max(1, Math.floor(a.limit ?? 50) || 50))).map((c) => ({ ...c, line: resultLine(c), review_due: reviewDue(c) }));
  return { at: doc.at, total: xs.length, counts: { real: of("real"), paper: of("paper"), passed: of("passed") }, items };
}

/** The reason a trade worked or failed, in the model's words: a trade_review in the agent journal, linked to the case and
 * the firm's trades, and kept on the case so recall shows it next to what code checked. */
export async function reviewCase(kv: Kv, journal: AgentJournal, id: string, text: string, o: { now: number; by: string }): Promise<Case> {
  const c = (await readCases(kv)).items.find((x) => x.id === id);
  if (!c) throw new SetupError(`no case ${id}`, "not_found");
  if (!c.done) throw new SetupError(`${id} is not over yet`);
  const title = `${c.inputs.side} ${c.coin}${c.inputs.timeframe ? ` ${c.inputs.timeframe}` : ""} ${c.at.slice(0, 10)}: ${resultLine(c)}`.slice(0, 120);
  const held = c.parts ? `\n\nChecked by code: priced in ${c.parts.pricedIn.state}; not priced in ${c.parts.notPricedIn.state}; confirmation ${c.parts.confirmation.state}; kill ${c.parts.kill.state}.` : "";
  const raw = `${text}${held}`, linked = [c.id, ...c.real.map((t) => t.tradeId)];
  const old = c.review?.entryId && (await journal.get(c.review.entryId)) ? c.review.entryId : null;
  const entry = old ? (await journal.update(old, { raw, title, linked_trades: linked, edit: false })).entry
    : await journal.addSystemDraft({ kind: "trade_review", title, body: raw, raw, assets: [c.coin], tags: ["trade-record", c.result.outcome, c.source], linked_trades: linked, source: o.by });
  return changeCases(kv, o.now, (items) => {
    const next = items.map((x) => (x.id === id ? { ...x, review: { at: new Date(o.now).toISOString(), by: o.by, text, entryId: entry.id, afterR: x.after?.r ?? null } } : x));
    return { items: next, out: next.find((x) => x.id === id) ?? c };
  });
}
