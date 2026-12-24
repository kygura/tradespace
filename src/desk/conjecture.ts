// A conjecture (docs/conjecture.md): the one way the model can start a trade. The conjecture brings the market view: side,
// chart, horizon, the levels it trades, the evidence and why it matters, and what proves it wrong. Code holds no view of
// its own. It checks that every input is real, sourced, fresh for that horizon, unusual against its own past, placed on
// levels that exist, and wide enough for that chart's noise. Longs and shorts go through the same checks.
//
//   priced in      with the crowd, against it, or no crowd, and why. Code reads the crowded side itself from the
//                  trapped-side map (src/watch/forced.ts), stamps it, and refuses a claim that does not match.
//   not priced in  exactly one fact: a series code reads and ranks in its own past, a dated event on the calendar, or a
//                  published sentence code finds on the page. Each carries its source and date.
//   confirmation   one level check and one flow check, in the thesis ledger's own check kinds.
//   kill           a listed level. It rests at the exchange as the stop.
//
// The model names ids; every price and value comes from the catalogue below, never from the model. It gives no
// probability, no confidence and no size: a field for any of them is refused. Pure apart from the schema:
// conjecture-run.ts does the reading and the sending.
import { z } from "zod";
import { PUBLISH_LAG_H, readSeries, UNUSUAL, type ChainHistory, type FactSeries } from "../chain/history.ts";
import type { ChainDoc } from "../chain/index.ts";
import { LEVEL_LABEL, RULES } from "../chain/signals.ts";
import { claimProblem, CrowdClaimSchema, crowdRead, FORCED_MAX_AGE_DEFAULT_MIN, StopAtClusterSchema, type CrowdClaim } from "../gates.ts";
import type { CalEvent } from "../intel/events.ts";
import { WEEKLY_MAX_STOP_PCT } from "../engine/checks.ts";
import { liquidityLevels, resample } from "../levels.ts";
import { allBacked, src, type Src } from "../provenance.ts";
import { atr } from "../stats.ts";
import { CMP_OPS, type CmpOp, type ThesisCheck } from "../thesis/contract.ts";
import { TF_HOURS } from "../timeframe.ts";
import type { Bar } from "../types.ts";
import type { ForcedFlow } from "../watch/forced.ts";
import type { Side } from "./types.ts";

const H = 3_600_000;
const D = 24 * H;

export const CONJECTURE_COINS = ["BTC", "ETH"] as const;
export const CONJECTURE_TFS = ["4h", "1d", "1w"] as const;
export type ConjectureTf = (typeof CONJECTURE_TFS)[number];

/** A horizon is this many bars of its own chart, whichever chart it is. */
export const HORIZON_BARS = { min: 3, max: 20 } as const;
/** The widest stop the accounts take, % of the entry (src/engine/checks.ts applies it again when it sizes). An account
 * limit, not a view: a wider stop is only a smaller position. */
export const ACCOUNT_MAX_STOP_PCT = (tf: ConjectureTf) => (tf === "1w" ? WEEKLY_MAX_STOP_PCT : 8);
/** The stop sits at least this many ATRs of the conjecture's own chart from the entry: inside that is noise. */
export const MIN_STOP_ATR = 1;
/** On-chain levels are daily: one day, and the time it takes to publish. */
const LEVEL_MAX_AGE_H = 24 + PUBLISH_LAG_H;
/** Under this share of the chart's ATR two prices are the same place: a level that moved less leaves its order alone. */
export const SAME_ATR = 0.1;

/** A resting order is dropped only this many times past its reach: one written near the edge must not go on the next wobble
 * of the ATR. */
const RAN_AWAY = 1.5;

/** How far price can be expected to travel within the horizon: the chart's ATR times the square root of its bars. A level
 * or a stop beyond it is not in play on this horizon. */
export const reach = (atrTf: number, tf: ConjectureTf, horizonH: number) => atrTf * Math.sqrt(horizonH / TF_HOURS[tf]);

// ------------------------------------------------------------------------------------------------------- the schema

const id = z.string().trim().min(1).max(60);
const why = z.string().trim().min(10).max(300);
const op = z.enum(CMP_OPS as unknown as [CmpOp, ...CmpOp[]]);

const factSchema = z.union([
  /** The reading over `window_d` days is unusually high or low for itself. `why`: why that favours this side on this horizon. */
  z.object({ fact: id, window_d: z.number().int().min(1).max(60), reading: z.enum(["high", "low"]), why }).strict(),
  z.object({ event: id, why }).strict(),
  z.object({ url: z.string().trim().url().startsWith("https://"), quote: z.string().trim().min(25).max(300), why }).strict(),
]);

const levelCheck = z.object({ kind: z.enum(["price_held", "price_vs_level"]), at: id, op, window_h: z.number().int().min(1).max(24).optional() }).strict();
const flowCheck = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("oi_change"), window_h: z.number().int().min(1).max(24), op, pct: z.number().finite(), price_dir: z.enum(["up", "down"]) }).strict(),
  z.object({ kind: z.literal("funding_sign"), sign: z.enum(["positive", "negative"]) }).strict(),
  z.object({ kind: z.literal("liquidations"), side: z.enum(["long", "short"]), window_h: z.number().int().min(1).max(24), op: z.enum([">", ">="]), usd: z.number().positive() }).strict(),
]);

export const ConjectureSchema = z
  .object({
    thesis_id: z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9_.:-]+$/, "a ledger thesis id"),
    coin: z.string().trim().transform((s) => s.toUpperCase()).pipe(z.enum(CONJECTURE_COINS)),
    side: z.enum(["long", "short"]),
    timeframe: z.enum(CONJECTURE_TFS),
    /** Hours the idea has to play out: 3 to 20 bars of the chart. The order rests no longer than this. */
    horizon_h: z.number().int().min(12).max(20 * 168),
    /** Where the trade stands to the crowd on this timeframe and horizon, and why that pays. */
    crowd: CrowdClaimSchema,
    not_priced_in: factSchema,
    /** Where it trades: an on-chain level, a range edge, any listed level. */
    zone: z.object({ level: id }).strict(),
    /** at_level: the limit rests at the zone before the confirmation (1d and 1w). on_confirmation: it waits, then rests at
     * the level that confirmed. */
    entry: z.enum(["at_level", "on_confirmation"]),
    confirm: z.object({ level: levelCheck, flow: flowCheck }).strict(),
    kill: z.object({ at: id }).strict(),
    /** Why the kill belongs at the cluster it sits at: without it an account on auto refuses the entry. */
    stop_at_cluster: StopAtClusterSchema.optional(),
    /** The level it is going to, when it has one. Left out: no take-profit, the stop trails and the owner sells. */
    target: z.object({ at: id }).strict().optional(),
    /** What is different from the past ideas like it (the catalogue's `past`). Kept with the trade; leaving it out, or
     * whatever it says, changes nothing about whether the trade is accepted or how it is sized. */
    different: z.string().trim().transform((s) => s.slice(0, 600)).optional(),
  })
  .strict();
export type ConjectureInput = z.output<typeof ConjectureSchema>;

// ---------------------------------------------------------------------------------------------------- the catalogue

export interface ZLevel { id: string; px: number; asOf: string; src: Src }
export interface Catalog {
  coin: string;
  at: number;
  mark: number;
  atr: Partial<Record<ConjectureTf, number>>;
  levels: ZLevel[];
  /** Closed bars per chart, for the ranges a conjecture asks for. */
  bars: Record<ConjectureTf, Bar[]>;
  facts: FactSeries[];
  events: CalEvent[];
  forced: ForcedFlow | null;
  /** What could not be read and why. */
  gaps: string[];
}

const r = (x: number, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const iso = (t: number) => new Date(t).toISOString();
export const other = (s: Side): Side => (s === "long" ? "short" : "long");

const LEVEL_KEYS: Record<string, string> = { "4h range high": "range4h_high", "4h range low": "range4h_low", "equal highs": "equal_high", "equal lows": "equal_low" };
/** The id of a price level as src/levels.ts names it. */
export function levelId(l: { key: string; px: number }): string {
  if (l.key === "round") return `round:${l.px}`;
  const range = /^\d+d (high|low)$/.exec(l.key);
  if (range) return `range12w_${range[1]}`;
  return LEVEL_KEYS[l.key] ? (l.key.startsWith("equal") ? `${LEVEL_KEYS[l.key]}:${l.px}` : LEVEL_KEYS[l.key]!) : l.key;
}

/** The size of a round step at this price: 1,000 at 60,000, 100 at 1,500. */
export const roundStep = (mark: number) => 10 ** (Math.floor(Math.log10(mark)) - 1);

export function buildCatalog(o: { coin: string; now: number; mark: number; bars1h: Bar[]; chain: ChainDoc | null; history: ChainHistory | null; forced: ForcedFlow | null; events: CalEvent[] }): Catalog {
  const { coin, now, mark, chain } = o;
  const gaps: string[] = [];
  const bars = o.bars1h.filter((b) => b.t + H <= now);
  const c4h = resample(bars, 4 * H, now), c1d = resample(bars, D, now), c1w = weekBars(c1d, now);
  const levels: ZLevel[] = [];
  const atr1d = atr(c1d);
  if (atr1d) for (const l of liquidityLevels({ mark, c4h, c1d, atr1d, now })) levels.push({ id: levelId(l), px: l.px, asOf: iso(now), src: src(`${l.key} from closed bars`, "hyperliquid", now, l.px) });
  else gaps.push(`price levels: too few hourly bars for ${coin}`);

  // On-chain levels: the collector's own four with their second source, and the rest from the year of history. A level whose
  // two sources disagree is no level, and price against it is no fact.
  const hist = coin === "BTC" || coin === "ETH" ? o.history?.coins[coin] : undefined;
  const out = new Set<string>();
  if (coin === "BTC") for (const l of chain?.levels ?? []) {
    if (l.primary && l.diffPct != null && Math.abs(l.diffPct) > RULES.crossPct) { out.add(l.id); gaps.push(`${LEVEL_LABEL[l.id]}: two sources ${l.diffPct}% apart`); }
    else if (l.primary) levels.push({ id: `chain:${l.id}`, px: l.primary.value, asOf: l.primary.asOf, src: l.primary.src });
  }
  for (const l of hist?.levels ?? []) if (!out.has(l.id) && !levels.some((y) => y.id === `chain:${l.id}`)) levels.push({ id: `chain:${l.id}`, px: l.px, asOf: iso(l.t), src: src(l.source, l.venue, l.t, l.px) });
  const facts = (hist?.facts ?? []).filter((f) => !out.has(f.id.replace("price_vs_", "")));
  if (!hist) gaps.push("on-chain and ETF history: nothing collected (desk:chain:history)");
  else for (const e of o.history!.errors) gaps.push(e);

  const at: Catalog["atr"] = {};
  for (const [tf, b] of [["4h", c4h], ["1d", c1d], ["1w", c1w]] as const) { const v = atr(b, tf === "1w" ? Math.min(14, Math.max(2, b.length - 1)) : 14); if (v) at[tf] = v; }
  return { coin, at: now, mark, atr: at, levels, bars: { "4h": c4h, "1d": c1d, "1w": c1w }, facts, events: o.events.filter((e) => !e.coin || e.coin === coin), forced: o.forced, gaps };
}

/** Closed Monday-to-Sunday bars from closed daily ones. */
export function weekBars(c1d: Bar[], now: number): Bar[] {
  const W = 7 * D;
  const out = new Map<number, Bar>();
  for (const b of c1d) {
    const t = Math.floor((b.t - 4 * D) / W) * W + 4 * D;
    const w = out.get(t);
    if (!w) out.set(t, { ...b, t });
    else out.set(t, { ...w, h: Math.max(w.h, b.h), l: Math.min(w.l, b.l), c: b.c, v: w.v + b.v });
  }
  return [...out.values()].filter((b) => b.t + W <= now);
}

/** Fewer closed bars than this is a swing, not a range. */
const MIN_RANGE_BARS = 5;

/** A level by id. Two kinds are worked out, not listed: `round:<price>`, a whole step at this price, and
 * `range:<chart>:<bars>:high|low`, the edge of the last so many closed bars. */
export function findLevel(c: Catalog, lid: string): ZLevel | { error: string } {
  const hit = c.levels.find((l) => l.id === lid);
  if (hit) {
    const ageH = (c.at - Date.parse(hit.asOf)) / H;
    return lid.startsWith("chain:") && !(ageH <= LEVEL_MAX_AGE_H) ? { error: `${lid} is ${Math.round(ageH)}h old (max ${LEVEL_MAX_AGE_H}h)` } : hit;
  }
  const g = /^range:(4h|1d|1w):(\d{1,3}):(high|low)$/.exec(lid);
  if (g) {
    const tf = g[1] as ConjectureTf, k = Number(g[2]), b = c.bars[tf].slice(-k);
    if (k < MIN_RANGE_BARS || b.length < k) return { error: `${lid}: a range is ${MIN_RANGE_BARS} to ${c.bars[tf].length} closed ${tf} bars here` };
    const px = g[3] === "high" ? Math.max(...b.map((x) => x.h)) : Math.min(...b.map((x) => x.l)), t = b.at(-1)!.t + TF_HOURS[tf] * H;
    return { id: lid, px, asOf: iso(t), src: src(`${g[3]} of the last ${k} closed ${tf} bars`, "hyperliquid", t, px) };
  }
  const n = /^round:(\d+(?:\.\d+)?)$/.exec(lid);
  if (n && c.mark > 0) {
    const px = Number(n[1]), step = roundStep(c.mark), k = px / step;
    if (px > 0 && Math.abs(k - Math.round(k)) < 1e-9 && Math.abs(px / c.mark - 1) <= 0.4) return { id: lid, px, asOf: iso(c.at), src: src(`round number, step ${step}`, "code", c.at, px) };
    return { error: `${lid} is not a round level here: whole steps of ${step} within 40% of the price` };
  }
  return { error: `${lid} is not a level code lists for ${c.coin}` };
}

// ------------------------------------------------------------------------------------------------------- the judge

/** The fact as code read it when the conjecture was written. */
export type FactStamp =
  | { kind: "series"; id: string; reading: "high" | "low"; windowD: number; lookbackD: number; value: number; unit: string; /** share of its own past at or under it */ rank: number; asOf: string; maxAgeH: number; src: Src; why: string }
  | { kind: "event"; id: string; name: string; asOf: string; src: Src; why: string }
  | { kind: "narrative"; url: string; quote: string; asOf: string; maxAgeH: number; src: Src; why: string };

export interface Conjecture {
  v: 1;
  timeframe: ConjectureTf;
  horizonH: number;
  /** True: the limit rests at the zone before the confirmation. */
  rest: boolean;
  /** The crowded side code read when it was written, and the stance the idea took to it. */
  pricedIn: { crowd: Side | "none"; crowding: number; at: string; src: Src[]; stance: CrowdClaim["stance"]; why: string };
  fact: FactStamp;
  zone: { id: string; px: number; asOf: string; src: Src };
  confirm: { levelId: string; px: number };
  kill: { id: string; px: number };
  /** owner: no take-profit rests, he decides when to sell. */
  exit: { kind: "owner" } | { kind: "target"; id: string; px: number };
  entry: number;
  /** The entry it was written with; `entry` follows the zone. Absent on conjectures from before it was kept. */
  entry0?: number;
  /** The past ideas shown when it was submitted (src/desk/cases.ts) and what the model said is different this time;
   * null when it said nothing. Information only: nothing reads it to accept, size or rank a trade. */
  past?: { ids: string[]; different: string | null } | null;
  /** How it ended and which part ended it, for the trade record. */
  ended?: Ended | null;
  /** A confirm-first conjecture must have been seen unconfirmed once: a check already true when written confirms nothing. */
  sawUnmet?: boolean;
  live?: ConjectureLive | null;
}

/** What ended a conjecture: one of its own parts, or something outside them. */
export type EndPart = "crowd" | "fact" | "zone" | "thesis" | "kill" | "trailed_stop" | "target" | "asked" | "note" | "expired" | "account" | "firm";
export interface Ended { at: string; part: EndPart; why: string }

export interface LiveAccount { accountId: string; status: "paper" | "asked" | "resting" | "open" | "done"; orderIds: string[]; qty: number; riskUsd: number; note?: string }
export interface ConjectureLive {
  phase: "resting" | "open" | "done";
  since: string;
  /** When the stop was last set: price before this does not count against it. */
  stopSince: string;
  /** The entry the current orders went out at. */
  entry: number;
  stop: number;
  /** How many times the order was moved. */
  moves: number;
  accounts: LiveAccount[];
  confirmedAt?: string | null;
  filledAt?: string | null;
  /** Pings already sent, by key. */
  pings: string[];
  /** Paper trades: outcome in R from the entry to where it closed, after fees both ways and slippage on every market
   * fill (stops, and exits at the mark), the parts taken off early included; funding is not. */
  resultR?: number | null;
  /** Paper trades: parts taken off before the end, each a share of the whole position. */
  cuts?: Array<{ at: string; px: number; frac: number }>;
  /** What the model asked for: only ever less risk. */
  request?: { at: string; action: "cancel" | "close" | "reduce"; reason: string; /** set when code asked: the part that ended it */ part?: EndPart } | null;
}

export type Judged = { ok: true; conjecture: Conjecture; checks: ThesisCheck[]; stop: number; targets: number[]; entry: number; expiresH: number } | { ok: false; refusals: string[] };

/** What the page fetch found for a narrative (conjecture-run.ts checkQuote). */
export type QuoteCheck = { ok: true; publishedAt: string } | { ok: false; why: string };

/** Is the cited fact real, dated, fresh for the horizon and unusual for itself? Which side it favours is the conjecture's
 * own argument (`why`): code records it and does not vouch for it. */
export function readFact(f: ConjectureInput["not_priced_in"], horizonH: number, c: Catalog, quote?: QuoteCheck): FactStamp | { error: string } {
  if ("fact" in f) {
    const s = c.facts.find((y) => y.id === f.fact);
    if (!s) return { error: `not priced in: ${f.fact} is not a fact code can read for ${c.coin} now` };
    if (f.window_d > Math.ceil(horizonH / 24)) return { error: `not priced in: a ${f.window_d}-day window is longer than the ${horizonH}h horizon` };
    const x = readSeries(s, f.window_d, horizonH, c.at);
    if ("error" in x) return { error: `not priced in: ${x.error}` };
    if (f.reading === "high" ? x.rank < 1 - UNUSUAL : x.rank > UNUSUAL) return { error: `not priced in: ${s.id} over ${x.windowD}d is ${x.value} ${s.unit}, above ${r(x.rank * 100, 0)}% of its last ${x.lookbackD} days: not unusually ${f.reading}` };
    return { kind: "series", id: s.id, reading: f.reading, windowD: x.windowD, lookbackD: x.lookbackD, value: x.value, unit: s.unit, rank: r(x.rank), asOf: x.asOf, maxAgeH: x.maxAgeH, src: src(`${s.source}, ${x.windowD} days`, s.venue, Date.parse(x.asOf), x.value), why: f.why };
  }
  if ("event" in f) {
    const e = c.events.find((y) => y.id === f.event);
    if (!e) return { error: `not priced in: no event ${f.event} on the calendar` };
    if (e.t <= c.at) return { error: `not priced in: ${e.id} already happened (${iso(e.t).slice(0, 16)}Z)` };
    if (e.t > c.at + horizonH * H) return { error: `not priced in: ${e.id} (${iso(e.t).slice(0, 10)}) falls after the horizon` };
    return { kind: "event", id: e.id, name: e.name, asOf: iso(e.t), src: src(`calendar: ${e.name}`, e.source, e.t, e.id), why: f.why };
  }
  if (!quote) return { error: "not priced in: the page was not checked" };
  if (!quote.ok) return { error: `not priced in: ${quote.why}` };
  const t = Date.parse(quote.publishedAt);
  // News older than the time the idea has to play out has had that long to be priced.
  if (!(t <= c.at + H) || c.at - t > horizonH * H) return { error: `not priced in: the page is dated ${quote.publishedAt.slice(0, 10)}, outside the last ${r(horizonH / 24, 1)} days, this trade's horizon` };
  return { kind: "narrative", url: f.url, quote: f.quote, asOf: quote.publishedAt, maxAgeH: horizonH, src: src(f.quote.slice(0, 120), new URL(f.url).hostname, t, f.url), why: f.why };
}

/** The crowd from a fresh, backed map, when it is what the idea says it is. */
export function readCrowd(claim: CrowdClaim, side: Side, c: Catalog, maxAgeMin = FORCED_MAX_AGE_DEFAULT_MIN): Conjecture["pricedIn"] | { error: string } {
  const f = crowdRead(c.forced, side);
  if (!f) return { error: `priced in: no trapped-side map for ${c.coin}` };
  const age = (c.at - Date.parse(f.at)) / 60_000;
  if (!(age <= maxAgeMin)) return { error: `priced in: the trapped-side map is ${Number.isFinite(age) ? `${Math.round(age)}m old` : "undated"}` };
  if (!allBacked(f.src)) return { error: "priced in: the crowd reading carries no source" };
  const bad = claimProblem(claim, side, f);
  if (bad) return { error: `priced in: ${bad}` };
  return { crowd: f.crowdSide, crowding: f.crowding, at: f.at, src: f.src, stance: claim.stance, why: claim.why };
}

/** Every rule on one conjecture. All failures are listed, not only the first. */
export function judge(x: ConjectureInput, c: Catalog, o: { quote?: QuoteCheck; forcedMaxAgeMin?: number } = {}): Judged {
  const bad: string[] = [];
  const tf = x.timeframe, long = x.side === "long", rest = x.entry === "at_level";
  const barsN = x.horizon_h / TF_HOURS[tf];
  if (barsN < HORIZON_BARS.min || barsN > HORIZON_BARS.max) bad.push(`horizon_h: ${HORIZON_BARS.min * TF_HOURS[tf]} to ${HORIZON_BARS.max * TF_HOURS[tf]} on ${tf}`);
  if (rest && tf === "4h") bad.push("entry: a 4h conjecture waits for its confirmation; only 1d and 1w may rest at the level first");
  const a = c.atr[tf];
  const far = a ? reach(a, tf, x.horizon_h) : null;
  if (!a) bad.push(`no ${tf} ATR to measure distances against`);
  if (!(c.mark > 0)) bad.push(`no live price for ${c.coin}`);

  const crowd = readCrowd(x.crowd, x.side, c, o.forcedMaxAgeMin);
  if ("error" in crowd) bad.push(crowd.error);
  const fact = readFact(x.not_priced_in, x.horizon_h, c, o.quote);
  if ("error" in fact) bad.push(fact.error);

  const get = (part: string, lid: string): ZLevel | null => {
    const l = findLevel(c, lid);
    if ("error" in l) { bad.push(`${part}: ${l.error}`); return null; }
    return l;
  };
  const zone = get("zone", x.zone.level), kill = get("kill", x.kill.at), conf = get("confirmation", x.confirm.level.at), tgt = x.target ? get("target", x.target.at) : null;
  const inReach = (what: string, l: ZLevel | null) => {
    if (l && far && Math.abs(c.mark - l.px) > far) bad.push(`${what}: ${l.id} (${r(l.px)}) is ${r(Math.abs(c.mark - l.px))} from price, more than ${tf} bars usually cover in ${x.horizon_h}h (${r(far)})`);
  };
  inReach("zone", zone);
  inReach("confirmation", conf);
  // Confirmation: the level on the trade's side, the flow showing the other side giving way.
  const lc = x.confirm.level, fc = x.confirm.flow;
  if (long ? !lc.op.startsWith(">") : !lc.op.startsWith("<")) bad.push(`confirmation: a ${x.side} is confirmed ${long ? "above" : "below"} its level, not ${lc.op}`);
  if (lc.kind === "price_held" && lc.window_h == null) bad.push("confirmation: price_held needs window_h");
  if (fc.kind === "oi_change" && (fc.price_dir !== (long ? "up" : "down"))) bad.push(`confirmation: the flow must come with price going ${long ? "up" : "down"}`);
  if (fc.kind === "liquidations" && fc.side !== other(x.side)) bad.push(`confirmation: a ${x.side} is confirmed by ${other(x.side)}s being liquidated`);

  const entry = rest ? (zone?.px ?? null) : (conf?.px ?? null);
  if (entry != null && rest && (long ? entry > c.mark : entry < c.mark)) bad.push(`zone: price is already through ${x.zone.level} (${r(entry)}), so a resting ${x.side} would fill at once`);
  if (entry != null && kill) {
    const dist = long ? entry - kill.px : kill.px - entry;
    const pct = (Math.abs(dist) / entry) * 100;
    if (dist <= 0) bad.push(`kill: ${kill.id} (${r(kill.px)}) is not on the losing side of the entry ${r(entry)}`);
    else if (a && dist < MIN_STOP_ATR * a) bad.push(`kill: ${r(dist)} from the entry, under ${MIN_STOP_ATR} ${tf} ATR (${r(a)})`);
    else if (far && dist > far) bad.push(`kill: ${r(dist)} from the entry, more than ${tf} bars usually cover in ${x.horizon_h}h (${r(far)}): it would not prove this wrong in time`);
    else if (pct > ACCOUNT_MAX_STOP_PCT(tf)) bad.push(`kill: ${r(pct, 1)}% from the entry, over the ${ACCOUNT_MAX_STOP_PCT(tf)}% the accounts take on ${tf}`);
  }
  if (kill && c.mark > 0 && (long ? c.mark <= kill.px : c.mark >= kill.px)) bad.push(`kill: price ${r(c.mark)} is already past ${kill.id} (${r(kill.px)})`);
  if (kill && zone && (long ? kill.px >= zone.px : kill.px <= zone.px)) bad.push(`kill: ${kill.id} (${r(kill.px)}) is not beyond the zone ${zone.id} (${r(zone.px)})`);
  if (conf && kill && (long ? conf.px <= kill.px : conf.px >= kill.px)) bad.push(`confirmation: ${conf.id} is beyond the kill`);
  if (tgt && entry != null && (long ? tgt.px <= entry : tgt.px >= entry)) bad.push(`target: ${tgt.id} (${r(tgt.px)}) is not beyond the entry ${r(entry)}`);

  if (bad.length || "error" in crowd || "error" in fact || !zone || !kill || !conf || entry == null) return { ok: false, refusals: bad };
  const checks: ThesisCheck[] = [
    lc.kind === "price_held" ? { kind: "price_held", asset: c.coin, op: lc.op, level: conf.px, window_h: lc.window_h! } : { kind: "price_vs_level", asset: c.coin, op: lc.op, level: conf.px },
    { ...fc, asset: c.coin } as ThesisCheck,
  ];
  return {
    ok: true, checks, stop: kill.px, targets: tgt ? [tgt.px] : [], entry, expiresH: x.horizon_h,
    conjecture: {
      v: 1, timeframe: tf, horizonH: x.horizon_h, rest, pricedIn: crowd, fact,
      zone: { id: zone.id, px: zone.px, asOf: zone.asOf, src: zone.src },
      confirm: { levelId: conf.id, px: conf.px }, kill: { id: kill.id, px: kill.px },
      exit: tgt ? { kind: "target", id: tgt.id, px: tgt.px } : { kind: "owner" }, entry, entry0: entry, live: null,
    },
  };
}

// ------------------------------------------------------------------------------------------------------- the upkeep

export type Upkeep = { act: "keep" } | { act: "cancel"; part: "crowd" | "fact" | "zone"; why: string } | { act: "move"; entry: number; zoneAsOf: string; why: string };

/** The fact, read again: gone once it is back past the middle of its own past, so noise at the edge of unusual does not
 * end a trade. A value that could not be read this time stands until its own age runs out. */
export function factGone(f: FactStamp, horizonH: number, c: Catalog): string | null {
  if (f.kind === "event") return Date.parse(f.asOf) <= c.at ? `${f.name} has happened` : null;
  const old = (asOf: string, maxH: number) => c.at - Date.parse(asOf) > maxH * H;
  if (f.kind === "narrative") return old(f.asOf, f.maxAgeH) ? `the page it rests on is over ${r(f.maxAgeH / 24, 1)} days old` : null;
  const s = c.facts.find((y) => y.id === f.id);
  const x = s ? readSeries(s, f.windowD, horizonH, c.at) : null;
  if (!x || "error" in x) return old(f.asOf, f.maxAgeH) ? `${f.id} has had no fresh reading for ${f.maxAgeH}h` : null;
  return (f.reading === "high" ? x.rank < 0.5 : x.rank > 0.5) ? `${f.id} over ${f.windowD}d is back to ${x.value} ${f.unit}, the ordinary half of its past` : null;
}

/** The side that is crowded now, when it is not the one the idea was written on: the crowd it leaned on or stood against
 * is on the other side, or one formed where it said there was none. Null otherwise: a crowd that only thinned out has not
 * proved the idea wrong, and a map that is old or unsourced says nothing. */
export function crowdMoved(p: Pick<Conjecture["pricedIn"], "crowd">, side: Side, c: Catalog, maxAgeMin = FORCED_MAX_AGE_DEFAULT_MIN): Side | null {
  const f = crowdRead(c.forced, side);
  if (!f || f.crowdSide === "none" || f.crowdSide === p.crowd || !allBacked(f.src)) return null;
  return c.at - Date.parse(f.at) <= maxAgeMin * 60_000 ? f.crowdSide : null;
}
/** The idea's claim about the crowd against what it is now, in words. */
export const movedText = (p: Pick<Conjecture["pricedIn"], "crowd" | "stance">, now: Side) => `the crowd is ${now} now; the idea was written ${p.stance === "none" ? "on no crowd" : `${p.stance} crowded ${p.crowd}s`}`;

/** What to do with an order that has not filled. Pure. The stop is fixed: only the entry can move, and only to where the
 * on-chain level went. A chart level stays where it was when the conjecture was written. */
export function restingUpkeep(x: Pick<Conjecture, "timeframe" | "horizonH" | "rest" | "pricedIn" | "fact" | "zone" | "kill" | "exit">, side: Side, entry: number, c: Catalog, maxAgeMin?: number): Upkeep {
  const moved = crowdMoved(x.pricedIn, side, c, maxAgeMin);
  if (moved) return { act: "cancel", part: "crowd", why: movedText(x.pricedIn, moved) };
  const gone = factGone(x.fact, x.horizonH, c);
  if (gone) return { act: "cancel", part: "fact", why: `the fact no longer holds: ${gone}` };
  const long = side === "long";
  const a = c.atr[x.timeframe];
  if (!a) return { act: "keep" };
  const far = reach(a, x.timeframe, x.horizonH), away = Math.abs(c.mark - entry);
  if (away > far * RAN_AWAY) return { act: "cancel", part: "zone", why: `price is ${r(away)} away, over ${RAN_AWAY} times what ${x.timeframe} bars usually cover in ${x.horizonH}h (${r(far)})` };
  if (!x.rest || !x.zone.id.startsWith("chain:")) return { act: "keep" };
  const z = findLevel(c, x.zone.id);
  if ("error" in z) return c.at - Date.parse(x.zone.asOf) > LEVEL_MAX_AGE_H * H ? { act: "cancel", part: "zone", why: `the zone cannot be read: ${z.error}` } : { act: "keep" };
  if (Math.abs(z.px - entry) < SAME_ATR * a) return { act: "keep" };
  const what = `${x.zone.id} moved to ${r(z.px)}`;
  const dist = long ? z.px - x.kill.px : x.kill.px - z.px;
  if (dist < MIN_STOP_ATR * a) return { act: "cancel", part: "zone", why: `${what}, too close to the kill ${r(x.kill.px)}` };
  if (dist > far || (dist / z.px) * 100 > ACCOUNT_MAX_STOP_PCT(x.timeframe)) return { act: "cancel", part: "zone", why: `${what}, too far from the kill ${r(x.kill.px)}` };
  if (x.exit.kind === "target" && (long ? z.px >= x.exit.px : z.px <= x.exit.px)) return { act: "cancel", part: "zone", why: `${what}, past the target` };
  if (long ? z.px > c.mark : z.px < c.mark) return { act: "keep" };
  return { act: "move", entry: z.px, zoneAsOf: z.asOf, why: what };
}

/** Bars on each side that make a swing. */
const SWING = 2;
/** The stop sits this share of an ATR behind the swing. */
export const TRAIL_ATR = 0.1;

/** Where the stop goes on an open trade with no target: behind the last swing of its own chart that formed after the
 * entry and in the trade's favour. Null when there is none, or when it is no tighter than the stop there now. */
export function trailedStop(side: Side, stop: number, filledAt: number, bars: Bar[], mark: number): number | null {
  const long = side === "long";
  const a = atr(bars, Math.min(14, Math.max(2, bars.length - 1)));
  if (!a) return null;
  for (let i = bars.length - 1 - SWING; i >= SWING; i--) {
    const b = bars[i]!;
    if (b.t < filledAt) return null;
    const near = [...bars.slice(i - SWING, i), ...bars.slice(i + 1, i + 1 + SWING)];
    if (!near.every((n) => (long ? n.l > b.l : n.h < b.h))) continue;
    const to = long ? b.l - TRAIL_ATR * a : b.h + TRAIL_ATR * a;
    if ((long ? to > stop : to < stop) && (long ? mark > to : mark < to)) return to;
    return null;
  }
  return null;
}

/** The nearest level that could be where the move ends: an on-chain level or a weekly or 12-week extreme beyond the entry
 * by at least the trade's own risk. Being within a quarter of the chart's ATR of it is worth a ping, never an order. */
export function topZone(side: Side, entry: number, stop0: number, tf: ConjectureTf, c: Catalog): ZLevel | null {
  const long = side === "long", risk = Math.abs(entry - stop0);
  const pool = c.levels.filter((l) => /^(chain:|PWH|PWL|range12w_)/.test(l.id) && (long ? l.px >= entry + risk : l.px <= entry - risk) && Math.abs(c.mark - l.px) <= (c.atr[tf] ?? 0) / 4);
  return pool.sort((a, b) => Math.abs(a.px - c.mark) - Math.abs(b.px - c.mark))[0] ?? null;
}
