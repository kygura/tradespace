// A conjecture (docs/conjecture.md): the one way the model can start a trade. It is a strict object with four parts, and
// code reads or checks every one of them. A part that is missing, unsourced, stale or not checkable means no trade.
//
//   priced in      the crowded side, stamped by code from the trapped-side map (src/watch/forced.ts). The trade is always
//                  on the other side: one level above the tape, never two.
//   not priced in  exactly one fact: a number code reads itself, a dated event on the calendar, or a published sentence
//                  code finds on the page. Each carries its source and date.
//   confirmation   one level check and one flow check, in the thesis ledger's own check kinds.
//   kill           a listed level. It rests at the exchange as the stop.
//
// The model names ids; every price and value comes from the catalogue below, never from the model. It gives no
// probability, no confidence and no size: a field for any of them is refused.
//
// Entry follows the chart. On 1d and 1w the limit rests at the on-chain zone and may fill before the confirmation; on 4h
// it waits for the confirmation and then rests at the level that confirmed. Pure apart from the schema: conjecture-run.ts
// does the reading and the sending.
import { z } from "zod";
import type { ChainDoc } from "../chain/index.ts";
import { LEVEL_LABEL, RULES } from "../chain/signals.ts";
import { crowdRead, FORCED_MAX_AGE_DEFAULT_MIN } from "../gates.ts";
import type { CalEvent } from "../intel/events.ts";
import { liquidityLevels, resample } from "../levels.ts";
import { allBacked, src, type Src } from "../provenance.ts";
import { atr } from "../stats.ts";
import { cmp } from "../thesis/checks.ts";
import { CMP_OPS, type CmpOp, type ThesisCheck } from "../thesis/contract.ts";
import type { Bar } from "../types.ts";
import type { ForcedFlow } from "../watch/forced.ts";
import type { Side } from "./types.ts";

const H = 3_600_000;
const D = 24 * H;

export const CONJECTURE_COINS = ["BTC", "ETH"] as const;
export const CONJECTURE_TFS = ["4h", "1d", "1w"] as const;
export type ConjectureTf = (typeof CONJECTURE_TFS)[number];

/** What each chart allows: how far the limit may rest from the mark, how far the stop may sit from the entry, how long
 * the order lives. The engine applies its own limits again when it sizes. */
export const TF_RULES: Record<ConjectureTf, { rest: boolean; maxAwayPct: number; maxStopPct: number; ttlH: number; maxTtlH: number }> = {
  "4h": { rest: false, maxAwayPct: 4, maxStopPct: 8, ttlH: 72, maxTtlH: 168 },
  "1d": { rest: true, maxAwayPct: 10, maxStopPct: 8, ttlH: 168, maxTtlH: 336 },
  "1w": { rest: true, maxAwayPct: 20, maxStopPct: 25, ttlH: 336, maxTtlH: 720 },
};

export const MAX_AGE_H = { chain: 72, etf: 144, narrative: 168 } as const;
/** The stop sits at least this many ATRs of the conjecture's own chart from the entry. */
export const MIN_STOP_ATR = 1;
/** An on-chain level that moved less than this leaves the resting order where it is. */
export const MOVE_PCT = 0.5;

// ------------------------------------------------------------------------------------------------------- the schema

const id = z.string().trim().min(1).max(60);
const why = z.string().trim().min(10).max(300);
const op = z.enum(CMP_OPS as unknown as [CmpOp, ...CmpOp[]]);
const win = z.number().int().min(1).max(168);

const factSchema = z.union([
  z.object({ fact: id, op, value: z.number().finite(), why }).strict(),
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
    not_priced_in: factSchema,
    zone: z.object({ level: id.refine((x) => x.startsWith("chain:"), "the zone is an on-chain level (chain:...)"), within_pct: z.number().positive().max(20) }).strict(),
    confirm: z.object({ level: levelCheck, flow: flowCheck }).strict(),
    kill: z.object({ at: id }).strict(),
    /** A fade or a range trade names the level it is going to. Left out on 1d and 1w: no take-profit, the owner sells. */
    target: z.object({ at: id }).strict().optional(),
    expires_h: win.max(720).optional(),
  })
  .strict();
export type ConjectureInput = z.output<typeof ConjectureSchema>;

// ---------------------------------------------------------------------------------------------------- the catalogue

export interface ZLevel { id: string; px: number; asOf: string; src: Src }
/** A number that is not in the price of itself: what it reads, when it is from, and which side it speaks for. The side is
 * code's reading by a fixed threshold, so a fact that says nothing, or says the opposite, cannot be cited. */
export interface Fact { id: string; label: string; value: number; unit: string; asOf: string; maxAgeH: number; leans: Side | "none"; rule: string; src: Src }

export interface Catalog {
  coin: string;
  at: number;
  mark: number;
  atr: Partial<Record<ConjectureTf, number>>;
  levels: ZLevel[];
  facts: Fact[];
  events: CalEvent[];
  forced: ForcedFlow | null;
  /** The 12-week range on closed daily bars; null when there are too few. */
  range: DailyRange | null;
  /** What could not be read and why. */
  gaps: string[];
}

/** `brokeAbove`: the old high price closed above and has not closed back under. While it is set the top is not a top. */
export interface DailyRange { high: number; low: number; asOf: string; brokeAbove: number | null; src: Src }

/** The range src/levels.ts reads (daily bars of the last 12 weeks, 28 at least), and whether a daily close broke its top. */
export function dailyRange(c1d: Bar[], now: number): DailyRange | null {
  const h = c1d.filter((b) => b.t >= now - 84 * D && b.t + D <= now);
  if (h.length < 28) return null;
  let broke: number | null = null, top = -Infinity;
  h.forEach((b, i) => {
    if (broke != null && b.c < broke) broke = null;
    else if (broke == null && i >= 27 && b.c > top) broke = top;
    top = Math.max(top, b.h);
  });
  const low = Math.min(...h.map((b) => b.l)), at = h.at(-1)!.t + D;
  return { high: top, low, asOf: iso(at), brokeAbove: broke, src: src(`high of ${h.length} closed daily bars`, "hyperliquid", at, top) };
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

export function buildCatalog(o: { coin: string; now: number; mark: number; bars1h: Bar[]; chain: ChainDoc | null; forced: ForcedFlow | null; events: CalEvent[] }): Catalog {
  const { coin, now, mark, chain } = o;
  const gaps: string[] = [];
  const bars = o.bars1h.filter((b) => b.t + H <= now);
  const c4h = resample(bars, 4 * H, now), c1d = resample(bars, D, now), c1w = weekBars(c1d, now);
  const levels: ZLevel[] = [];
  const atr1d = atr(c1d);
  if (atr1d) for (const l of liquidityLevels({ mark, c4h, c1d, atr1d, now })) levels.push({ id: levelId(l), px: l.px, asOf: iso(now), src: src(`${l.key} from closed bars`, "hyperliquid", now, l.px) });
  else gaps.push(`price levels: too few hourly bars for ${coin}`);

  const facts: Fact[] = [];
  const fact = (x: Omit<Fact, "maxAgeH"> & { maxAgeH?: number }) => facts.push({ maxAgeH: MAX_AGE_H.chain, ...x });
  const lean = (v: number, long: boolean, short: boolean): Side | "none" => (long ? "long" : short ? "short" : "none");
  if (!chain) gaps.push("on-chain: nothing collected (desk:chain)");
  else if (coin === "BTC") {
    for (const l of chain.levels) {
      if (!l.primary) { gaps.push(`${LEVEL_LABEL[l.id]}: not read`); continue; }
      if (l.diffPct != null && Math.abs(l.diffPct) > RULES.crossPct) { gaps.push(`${LEVEL_LABEL[l.id]}: two sources ${l.diffPct}% apart`); continue; }
      levels.push({ id: `chain:${l.id}`, px: l.primary.value, asOf: l.primary.asOf, src: l.primary.src });
    }
    for (const [k, v] of Object.entries(chain.more ?? {})) levels.push({ id: `chain:${k}`, px: v.value, asOf: v.asOf, src: v.src });
    const f = chain.flows;
    if (f.realizedLoss1w && f.realizedCap) {
      const v = r((f.realizedLoss1w.value / f.realizedCap.value) * 100, 3);
      fact({ id: "realized_loss_7d_pct", label: "losses realized over 7 days, % of the realized cap", value: v, unit: "%", asOf: f.realizedLoss1w.asOf, src: f.realizedLoss1w.src, leans: lean(v, v >= RULES.lossElevatedPct, false), rule: `at ${RULES.lossElevatedPct}% or more holders are giving up: speaks for a long` });
    } else gaps.push("realized losses: not read");
    if (f.lthSupply5d && f.lthSupply) {
      const v = r((f.lthSupply5d.value / f.lthSupply.value) * 100, 3);
      fact({ id: "lth_supply_5d_pct", label: "long-term holder supply, 5-day change", value: v, unit: "%", asOf: f.lthSupply5d.asOf, src: f.lthSupply5d.src, leans: lean(v, v >= RULES.lthFlatPct, v <= -RULES.lthFlatPct), rule: `rising ${RULES.lthFlatPct}% or more speaks for a long, falling as much for a short` });
    } else gaps.push("long-term holder supply: not read");
    if (f.exNet3d) {
      const v = Math.round(f.exNet3d.value);
      fact({ id: "exchange_net_3d", label: "net flow into exchanges, 3 days", value: v, unit: "BTC", asOf: f.exNet3d.asOf, src: f.exNet3d.src, leans: lean(v, v <= -RULES.netflowBtc, v >= RULES.netflowBtc), rule: `${RULES.netflowBtc} BTC out speaks for a long, as much in for a short` });
    } else gaps.push("exchange flows: not read");
  } else if (coin === "ETH") {
    const e = chain.eth;
    if (e?.realized) levels.push({ id: "chain:realized", px: e.realized.value, asOf: e.realized.asOf, src: e.realized.src });
    else gaps.push("ETH realized price: not read");
    if (e?.exNet3d) {
      const v = Math.round(e.exNet3d.value);
      fact({ id: "exchange_net_3d", label: "net flow into exchanges, 3 days", value: v, unit: "ETH", asOf: e.exNet3d.asOf, src: e.exNet3d.src, leans: lean(v, v <= -RULES.netflowEth, v >= RULES.netflowEth), rule: `${RULES.netflowEth} ETH out speaks for a long, as much in for a short` });
    } else gaps.push("ETH exchange flows: not read");
  }
  // Holder cost basis against the mark: what coins cost the people holding them is known; that price has crossed it is the fact.
  const level = (k: string) => levels.find((l) => l.id === `chain:${k}`);
  const real = level("realized"), sth = level("sth");
  if (real && mark > 0) {
    const v = r((mark / real.px - 1) * 100);
    fact({ id: "mark_vs_realized_pct", label: "price against what all coins cost their holders", value: v, unit: "%", asOf: real.asOf, src: real.src, leans: lean(v, v <= RULES.levelAtPct, false), rule: `at or under cost speaks for a long` });
  }
  if (sth && mark > 0) {
    const v = r((mark / sth.px - 1) * 100);
    fact({ id: "mark_vs_sth_pct", label: "price against what recent buyers paid", value: v, unit: "%", asOf: sth.asOf, src: sth.src, leans: lean(v, false, v <= -RULES.levelAtPct), rule: `recent buyers under water sell into strength: speaks for a short` });
  }
  const etf = coin === "BTC" ? chain?.etf?.BTC : chain?.etf?.ETH;
  if (etf) {
    const v = Math.round(etf.value);
    fact({ id: "etf_flow_7d", label: "US spot ETF net flow, last 5 trading days", value: v, unit: "USD m", asOf: etf.asOf, maxAgeH: MAX_AGE_H.etf, src: etf.src, leans: lean(v, v > 0, v < 0), rule: "money in speaks for a long, money out for a short" });
  } else if (chain) gaps.push("ETF flows: not read");

  const at: Catalog["atr"] = {};
  for (const [tf, b] of [["4h", c4h], ["1d", c1d], ["1w", c1w]] as const) { const v = atr(b, tf === "1w" ? Math.min(14, Math.max(2, b.length - 1)) : 14); if (v) at[tf] = v; }
  return { coin, at: now, mark, atr: at, levels, facts, events: o.events.filter((e) => !e.coin || e.coin === coin), forced: o.forced, range: dailyRange(c1d, now), gaps };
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

/** A level by id. A round number is checked, not listed: it must be a whole step at this price. */
export function findLevel(c: Catalog, lid: string): ZLevel | { error: string } {
  const hit = c.levels.find((l) => l.id === lid);
  if (hit) {
    const ageH = (c.at - Date.parse(hit.asOf)) / H;
    return lid.startsWith("chain:") && !(ageH <= MAX_AGE_H.chain) ? { error: `${lid} is ${Math.round(ageH)}h old (max ${MAX_AGE_H.chain}h)` } : hit;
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
  | { kind: "series"; id: string; op: CmpOp; bound: number; value: number; unit: string; asOf: string; maxAgeH: number; src: Src; why: string }
  | { kind: "event"; id: string; name: string; asOf: string; src: Src; why: string }
  | { kind: "narrative"; url: string; quote: string; asOf: string; maxAgeH: number; src: Src; why: string };

export interface Conjecture {
  v: 1;
  timeframe: ConjectureTf;
  /** True: the limit rests at the zone before the confirmation (1d, 1w). */
  rest: boolean;
  pricedIn: { crowd: Side; crowding: number; at: string; src: Src[] };
  fact: FactStamp;
  /** What stands beside a fact that is not enough alone (NEEDS_SECOND). Found by code; absent when none is needed. */
  second?: Second | null;
  zone: { id: string; px: number; withinPct: number; asOf: string; src: Src };
  confirm: { levelId: string; px: number };
  kill: { id: string; px: number };
  /** owner: no take-profit rests, he decides when to sell. */
  exit: { kind: "owner" } | { kind: "target"; id: string; px: number };
  entry: number;
  /** A confirm-first conjecture must have been seen unconfirmed once: a check already true when written confirms nothing. */
  sawUnmet?: boolean;
  live?: ConjectureLive | null;
}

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
  /** Outcome in R from the entry to where it closed, before fees and funding (paper trades). */
  resultR?: number | null;
  /** What the model asked for: only ever less risk. */
  request?: { at: string; action: "cancel" | "close" | "reduce"; reason: string } | null;
}

export type Judged = { ok: true; conjecture: Conjecture; checks: ThesisCheck[]; stop: number; targets: number[]; entry: number; expiresH: number } | { ok: false; refusals: string[] };

/** What the page fetch found for a narrative (conjecture-run.ts checkQuote). */
export type QuoteCheck = { ok: true; publishedAt: string } | { ok: false; why: string };

/** Is the cited fact true, dated, fresh and on the trade's side right now? */
export function readFact(f: ConjectureInput["not_priced_in"], side: Side, c: Catalog, expiresAt: number, quote?: QuoteCheck): FactStamp | { error: string } {
  if ("fact" in f) {
    const x = c.facts.find((y) => y.id === f.fact);
    if (!x) return { error: `not priced in: ${f.fact} is not a fact code can read for ${c.coin} now` };
    const ageH = (c.at - Date.parse(x.asOf)) / H;
    if (!(ageH <= x.maxAgeH)) return { error: `not priced in: ${x.id} is from ${x.asOf.slice(0, 10)}, older than ${x.maxAgeH}h` };
    if (!cmp(x.value, f.op, f.value)) return { error: `not priced in: ${x.id} is ${x.value} ${x.unit}, not ${f.op} ${f.value}` };
    if (x.leans !== side) return { error: `not priced in: ${x.id} at ${x.value} ${x.unit} ${x.leans === "none" ? "speaks for neither side" : `speaks for a ${x.leans}`} (${x.rule})` };
    return { kind: "series", id: x.id, op: f.op, bound: f.value, value: x.value, unit: x.unit, asOf: x.asOf, maxAgeH: x.maxAgeH, src: x.src, why: f.why };
  }
  if ("event" in f) {
    const e = c.events.find((y) => y.id === f.event);
    if (!e) return { error: `not priced in: no event ${f.event} on the calendar` };
    if (e.t <= c.at) return { error: `not priced in: ${e.id} already happened (${iso(e.t).slice(0, 16)}Z)` };
    if (e.t > expiresAt) return { error: `not priced in: ${e.id} (${iso(e.t).slice(0, 10)}) falls after the conjecture expires` };
    return { kind: "event", id: e.id, name: e.name, asOf: iso(e.t), src: src(`calendar: ${e.name}`, e.source, e.t, e.id), why: f.why };
  }
  if (!quote) return { error: "not priced in: the page was not checked" };
  if (!quote.ok) return { error: `not priced in: ${quote.why}` };
  const t = Date.parse(quote.publishedAt);
  if (!(t <= c.at + H) || c.at - t > MAX_AGE_H.narrative * H) return { error: `not priced in: the page is dated ${quote.publishedAt.slice(0, 10)}, outside the last ${MAX_AGE_H.narrative / 24} days` };
  return { kind: "narrative", url: f.url, quote: f.quote, asOf: quote.publishedAt, maxAgeH: MAX_AGE_H.narrative, src: src(f.quote.slice(0, 120), new URL(f.url).hostname, t, f.url), why: f.why };
}

/** Facts that are true for months at a time, by the side they cannot carry alone. Price sat under recent buyers' cost most
 * of the summer: by itself it would justify a short on almost any day. */
export const NEEDS_SECOND: Readonly<Record<string, Side>> = { mark_vs_sth_pct: "short" };
/** The order is at the top of the range when it sits within this many daily ATRs of the range high, or above it. */
export const RANGE_TOP_ATR = 1;

export type Second =
  | { kind: "range_top"; px: number; asOf: string; src: Src }
  | { kind: "fact"; id: string; value: number; unit: string; asOf: string; maxAgeH: number; src: Src };

const needsSecond = (f: FactStamp, side: Side) => f.kind === "series" && NEEDS_SECOND[f.id] === side;

/** The second reason, read by code: the order at the top of a 12-week range no daily close has broken, or another catalogue
 * fact that speaks for the same side now. */
export function readSecond(f: FactStamp, side: Side, entry: number, c: Catalog): Second | null | { error: string } {
  if (!needsSecond(f, side)) return null;
  const top = side === "short" && !topGone(c.range?.high ?? 0, entry, c) ? c.range! : null;
  if (top) return { kind: "range_top", px: top.high, asOf: top.asOf, src: top.src };
  const x = c.facts.find((y) => f.kind === "series" && y.id !== f.id && y.leans === side && NEEDS_SECOND[y.id] !== side && c.at - Date.parse(y.asOf) <= y.maxAgeH * H);
  if (x) return { kind: "fact", id: x.id, value: x.value, unit: x.unit, asOf: x.asOf, maxAgeH: x.maxAgeH, src: x.src };
  const why = c.range ? topGone(c.range.high, entry, c) : "the 12-week range could not be read";
  return { error: `not priced in: ${f.kind === "series" ? f.id : f.kind} is not enough for a ${side} by itself, and nothing stands beside it: ${why}, and no other fact speaks for a ${side}` };
}

/** Why `entry` is not at an unbroken range top; null when it is. `high` is the range high it was written at. */
function topGone(high: number, entry: number, c: Catalog): string | null {
  const a = c.atr["1d"];
  if (!c.range || !a) return "the 12-week range could not be read";
  if (c.range.brokeAbove != null) return `price closed above the range top ${r(c.range.brokeAbove)}`;
  if (entry < high - RANGE_TOP_ATR * a) return `the entry ${r(entry)} is not at the range top ${r(high)}`;
  return null;
}

/** The second reason, read again. An unreadable value stands until its own age runs out, as for the fact. */
export function secondGone(s: Second | null | undefined, side: Side, entry: number, c: Catalog): string | null {
  if (!s) return null;
  if (s.kind === "range_top") return c.range && c.atr["1d"] ? topGone(s.px, entry, c) : null;
  const x = c.facts.find((y) => y.id === s.id);
  if (!x) return c.at - Date.parse(s.asOf) > s.maxAgeH * H ? `${s.id} has not been readable for ${s.maxAgeH}h` : null;
  if (c.at - Date.parse(x.asOf) > x.maxAgeH * H) return `${s.id} is stale (${x.asOf.slice(0, 10)})`;
  return x.leans === side ? null : `${s.id} is now ${x.value} ${x.unit}`;
}

/** The crowd on the other side, from a fresh, backed map. */
export function readCrowd(side: Side, c: Catalog, maxAgeMin = FORCED_MAX_AGE_DEFAULT_MIN): Conjecture["pricedIn"] | { error: string } {
  const f = crowdRead(c.forced, side);
  if (!f) return { error: `priced in: no trapped-side map for ${c.coin}` };
  const age = (c.at - Date.parse(f.at)) / 60_000;
  if (!(age <= maxAgeMin)) return { error: `priced in: the trapped-side map is ${Number.isFinite(age) ? `${Math.round(age)}m old` : "undated"}` };
  if (f.crowdSide === "none") return { error: `priced in: no crowded side on ${c.coin}, so there is nothing to be one step ahead of` };
  if (!allBacked(f.src)) return { error: "priced in: the crowd reading carries no source" };
  if (!f.against) return { error: `priced in: the crowd is ${f.crowdSide}, the same side as the trade` };
  return { crowd: f.crowdSide, crowding: f.crowding, at: f.at, src: f.src };
}

/** Every rule on one conjecture. All failures are listed, not only the first. */
export function judge(x: ConjectureInput, c: Catalog, o: { quote?: QuoteCheck; forcedMaxAgeMin?: number } = {}): Judged {
  const bad: string[] = [];
  const tf = TF_RULES[x.timeframe];
  const long = x.side === "long";
  const expiresH = x.expires_h ?? tf.ttlH;
  if (expiresH > tf.maxTtlH) bad.push(`expires_h: at most ${tf.maxTtlH} on ${x.timeframe}`);
  if (!(c.mark > 0)) bad.push(`no live price for ${c.coin}`);

  const crowd = readCrowd(x.side, c, o.forcedMaxAgeMin);
  if ("error" in crowd) bad.push(crowd.error);
  const fact = readFact(x.not_priced_in, x.side, c, c.at + expiresH * H, o.quote);
  if ("error" in fact) bad.push(fact.error);

  const get = (part: string, lid: string): ZLevel | null => {
    const l = findLevel(c, lid);
    if ("error" in l) { bad.push(`${part}: ${l.error}`); return null; }
    return l;
  };
  const zone = get("zone", x.zone.level), kill = get("kill", x.kill.at), conf = get("confirmation", x.confirm.level.at), tgt = x.target ? get("target", x.target.at) : null;
  if (zone) {
    const away = Math.abs(c.mark / zone.px - 1) * 100, cap = Math.min(x.zone.within_pct, tf.rest ? tf.maxAwayPct : 20);
    if (away > cap) bad.push(`zone: price is ${r(away, 1)}% from ${zone.id} (${r(zone.px)}), over ${cap}%`);
  }
  // Confirmation: the level on the trade's side, the flow showing the crowd leaving.
  const lc = x.confirm.level, fc = x.confirm.flow;
  if (long ? !lc.op.startsWith(">") : !lc.op.startsWith("<")) bad.push(`confirmation: a ${x.side} is confirmed ${long ? "above" : "below"} its level, not ${lc.op}`);
  if (lc.kind === "price_held" && lc.window_h == null) bad.push("confirmation: price_held needs window_h");
  if (fc.kind === "oi_change" && (fc.price_dir !== (long ? "up" : "down"))) bad.push(`confirmation: the flow must come with price going ${long ? "up" : "down"}`);
  if (fc.kind === "liquidations" && fc.side !== other(x.side)) bad.push(`confirmation: a ${x.side} is confirmed by ${other(x.side)}s being liquidated`);

  // At the top of the range a short may rest ahead of its confirmation. Away from it, one that leans on a fact that is not
  // enough alone needs its timing too: it waits for the confirmation, on any chart.
  const at0 = tf.rest ? zone?.px : conf?.px;
  const second = "error" in fact || at0 == null ? null : readSecond(fact, x.side, at0, c);
  if (second && "error" in second) bad.push(second.error);
  const rest = tf.rest && !(second && !("error" in second) && second.kind === "fact");
  const entry = rest ? (zone?.px ?? null) : (conf?.px ?? null);
  if (entry != null && rest && (long ? entry > c.mark : entry < c.mark)) bad.push(`zone: price is already through ${x.zone.level} (${r(entry)}), so a resting ${x.side} would fill at once`);
  if (entry != null && kill) {
    const dist = long ? entry - kill.px : kill.px - entry;
    const pct = (Math.abs(dist) / entry) * 100;
    const a = c.atr[x.timeframe];
    if (dist <= 0) bad.push(`kill: ${kill.id} (${r(kill.px)}) is not on the losing side of the entry ${r(entry)}`);
    else if (!a) bad.push(`kill: no ${x.timeframe} ATR to measure the stop against`);
    else if (dist < MIN_STOP_ATR * a) bad.push(`kill: ${r(dist)} from the entry, under ${MIN_STOP_ATR} ${x.timeframe} ATR (${r(a)})`);
    else if (pct > tf.maxStopPct) bad.push(`kill: ${r(pct, 1)}% from the entry, over ${tf.maxStopPct}% on ${x.timeframe}`);
  }
  if (conf && kill && (long ? conf.px <= kill.px : conf.px >= kill.px)) bad.push(`confirmation: ${conf.id} is beyond the kill`);
  if (!x.target && !tf.rest) bad.push("target: a 4h trade needs one; only a daily or weekly one leaves the exit to the owner");
  if (tgt && entry != null && (long ? tgt.px <= entry : tgt.px >= entry)) bad.push(`target: ${tgt.id} (${r(tgt.px)}) is not beyond the entry ${r(entry)}`);

  if (bad.length || "error" in crowd || "error" in fact || (second && "error" in second) || !zone || !kill || !conf || entry == null) return { ok: false, refusals: bad };
  const checks: ThesisCheck[] = [
    lc.kind === "price_held" ? { kind: "price_held", asset: c.coin, op: lc.op, level: conf.px, window_h: lc.window_h! } : { kind: "price_vs_level", asset: c.coin, op: lc.op, level: conf.px },
    { ...fc, asset: c.coin } as ThesisCheck,
  ];
  return {
    ok: true, checks, stop: kill.px, targets: tgt ? [tgt.px] : [], entry, expiresH,
    conjecture: {
      v: 1, timeframe: x.timeframe, rest, pricedIn: crowd, fact, ...(second ? { second } : {}),
      zone: { id: zone.id, px: zone.px, withinPct: x.zone.within_pct, asOf: zone.asOf, src: zone.src },
      confirm: { levelId: conf.id, px: conf.px }, kill: { id: kill.id, px: kill.px },
      exit: tgt ? { kind: "target", id: tgt.id, px: tgt.px } : { kind: "owner" }, entry, live: null,
    },
  };
}

// ------------------------------------------------------------------------------------------------------- the upkeep

export type Upkeep = { act: "keep" } | { act: "cancel"; why: string } | { act: "move"; entry: number; zoneAsOf: string; why: string };

/** The fact, read again. A value that could not be read this time stands until its own age runs out. */
export function factGone(f: FactStamp, side: Side, c: Catalog): string | null {
  if (f.kind === "event") return Date.parse(f.asOf) <= c.at ? `${f.name} has happened` : null;
  const old = (asOf: string, maxH: number) => c.at - Date.parse(asOf) > maxH * H;
  if (f.kind === "narrative") return old(f.asOf, f.maxAgeH) ? `the page it rests on is over ${f.maxAgeH / 24} days old` : null;
  const x = c.facts.find((y) => y.id === f.id);
  if (!x) return old(f.asOf, f.maxAgeH) ? `${f.id} has not been readable for ${f.maxAgeH}h` : null;
  if (old(x.asOf, x.maxAgeH)) return `${f.id} is stale (${x.asOf.slice(0, 10)})`;
  if (!cmp(x.value, f.op, f.bound) || x.leans !== side) return `${f.id} is now ${x.value} ${x.unit}`;
  return null;
}

/** The crowd moved to the trade's own side: there is no one left to be ahead of. A crowd that only thinned out is no flip. */
export function crowdFlipped(side: Side, c: Catalog, maxAgeMin = FORCED_MAX_AGE_DEFAULT_MIN): boolean {
  const f = crowdRead(c.forced, side);
  return !!f && f.crowdSide === side && allBacked(f.src) && c.at - Date.parse(f.at) <= maxAgeMin * 60_000;
}

/** What to do with an order that has not filled. Pure. The stop is fixed: only the entry can move, and only to where the
 * on-chain level went. */
export function restingUpkeep(x: Pick<Conjecture, "second" | "timeframe" | "rest" | "fact" | "zone" | "kill" | "exit">, side: Side, entry: number, c: Catalog, maxAgeMin?: number): Upkeep {
  if (crowdFlipped(side, c, maxAgeMin)) return { act: "cancel", why: `the crowd is now ${side}, the same side as the trade` };
  const gone = factGone(x.fact, side, c);
  if (gone) return { act: "cancel", why: `the fact no longer holds: ${gone}` };
  const lost = secondGone(x.second, side, entry, c);
  if (lost) return { act: "cancel", why: `its second reason no longer holds: ${lost}` };
  const long = side === "long";
  const tf = TF_RULES[x.timeframe];
  const away = Math.abs(c.mark / entry - 1) * 100;
  if (away > tf.maxAwayPct) return { act: "cancel", why: `price is ${r(away, 1)}% away, over ${tf.maxAwayPct}% on ${x.timeframe}` };
  if (!x.rest) return { act: "keep" };
  const z = findLevel(c, x.zone.id);
  if ("error" in z) return c.at - Date.parse(x.zone.asOf) > MAX_AGE_H.chain * H ? { act: "cancel", why: `the zone cannot be read: ${z.error}` } : { act: "keep" };
  if (Math.abs(z.px / entry - 1) * 100 < MOVE_PCT) return { act: "keep" };
  const what = `${x.zone.id} moved to ${r(z.px)}`;
  const dist = long ? z.px - x.kill.px : x.kill.px - z.px;
  const a = c.atr[x.timeframe];
  if (!a) return { act: "keep" };
  const off = secondGone(x.second, side, z.px, c);
  if (off) return { act: "cancel", why: `${what}, and its second reason no longer holds: ${off}` };
  if (dist < MIN_STOP_ATR * a) return { act: "cancel", why: `${what}, too close to the kill ${r(x.kill.px)}` };
  if ((dist / z.px) * 100 > tf.maxStopPct) return { act: "cancel", why: `${what}, over ${tf.maxStopPct}% from the kill` };
  if (x.exit.kind === "target" && (long ? z.px >= x.exit.px : z.px <= x.exit.px)) return { act: "cancel", why: `${what}, past the target` };
  if (long ? z.px > c.mark : z.px < c.mark) return { act: "keep" };
  return { act: "move", entry: z.px, zoneAsOf: z.asOf, why: what };
}

/** Bars on each side that make a swing. */
const SWING = 2;
/** The stop sits this share of an ATR behind the swing. */
export const TRAIL_ATR = 0.1;

/** Where the stop goes on an open daily or weekly trade: behind the last swing of its own chart that formed after the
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
 * by at least the trade's own risk. Being within 1% of it is worth a ping, never an order. */
export function topZone(side: Side, entry: number, stop0: number, c: Catalog): ZLevel | null {
  const long = side === "long", risk = Math.abs(entry - stop0);
  const pool = c.levels.filter((l) => /^(chain:|PWH|PWL|range12w_)/.test(l.id) && (long ? l.px >= entry + risk : l.px <= entry - risk) && Math.abs(c.mark / l.px - 1) <= 0.01);
  return pool.sort((a, b) => Math.abs(a.px - c.mark) - Math.abs(b.px - c.mark))[0] ?? null;
}
