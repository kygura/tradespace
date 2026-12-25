// What a running algo wants on the book right now: pure, no I/O, no clock of its own. The runner (src/algo/run.ts) asks this
// once a tick, then cancels, sends and reconciles until the account matches the answer. The rules follow Hyperdash's order
// pages; where Propr forces a difference, docs/algos.md names it.
//
//   twap        market clips, one per slot, against a cumulative target
//   chase_twap  each slot's shortfall rests post-only at the touch; a capped market sweep takes what is left at intervals
//   vwap        the same, with the target following the market's usual volume by time of day
//   pov         the same, with the target following the volume that just traded
//   chase       the whole size rests post-only one tick ahead of the touch and only moves toward the market
//   iceberg     one clip at the limit price at a time, the next when it fills
//   swarm       many capped IOC clips, a few a tick, none retried
//   market, limit  a single order (what a trigger starts)
import { createHash } from "node:crypto";
import { roundPx } from "../exec/guards.ts";
import { floorQty } from "../orders/sizing.ts";

export const ALGO_TYPES = ["market", "limit", "twap", "chase_twap", "vwap", "pov", "chase", "iceberg", "swarm"] as const;
export type AlgoType = (typeof ALGO_TYPES)[number];

export interface AlgoSpec {
  type: AlgoType;
  /** How long it runs. Required for twap, chase_twap and vwap; for the others, when to give up (default 24h). */
  minutes?: number;
  /** The worst price any order trades at. iceberg and limit need one. */
  limit?: number;
  /** Vary clip size and timing by up to 20%. */
  randomize?: boolean;
  /** pov: the share of the market's volume, %. */
  rate?: number;
  /** iceberg, swarm: how many clips. */
  clips?: number;
  /** swarm: clips sent per tick. */
  aggression?: number;
  /** vwap: the share of the volume in each half hour from the start; they sum to 1. */
  weights?: number[];
  /** Start only once the price gets here. */
  trigger?: { px: number; above: boolean };
  /** Reduce-only: a trigger that follows the best price since the start. */
  trail?: { pct?: number; usd?: number };
}

const MIN = 60_000;
export const CLIP_MS = 30_000;
/** Propr has no order stream: every clip reads the account again. Longer runs space their clips out instead of sending more. */
export const MAX_SLOTS = 240;
export const GIVE_UP_MIN = 1440;
/** How far past the touch a market clip may trade. Hyperdash allows 8%; the engine sizes a market entry at the mid, so this stays close to it. */
export const SWEEP_CAP_PCT = 0.5;
/** A last sweep that did not fill is tried again for this long after the end. */
export const OVERTIME_MS = 3 * MIN;
const SWARM_PER_TICK = [1, 2, 5, 10, 20];

export const durationMs = (s: AlgoSpec) => (s.minutes ?? GIVE_UP_MIN) * MIN;
export const slotMs = (s: AlgoSpec) => Math.max(CLIP_MS, Math.ceil(durationMs(s) / MAX_SLOTS / 1000) * 1000);
export const paced = (t: AlgoType) => t === "twap" || t === "chase_twap" || t === "vwap" || t === "pov";
/** How often what the resting clip missed is taken at market. */
export function sweepMs(s: AlgoSpec): number {
  const m = s.minutes ?? GIVE_UP_MIN;
  const every = s.type === "pov" ? MIN : s.type === "chase_twap" && m <= 30 ? CLIP_MS : m <= 180 ? MIN : 3 * MIN;
  return Math.max(every, slotMs(s));
}

/** The price step at `px` on Hyperliquid: five significant figures, at most 6 − szDecimals decimals. */
export function tickOf(px: number, szDecimals: number): number {
  const digits = Math.floor(Math.log10(px)) + 1;
  return Math.max(10 ** (digits - 5), 10 ** -(6 - szDecimals));
}
/** Snap a price to the grid without making it worse for the trader: down for a buy, up for a sell. */
export function snap(px: number, buy: boolean, szDecimals: number): number {
  const r = roundPx(px, szDecimals);
  const worse = buy ? r > px * (1 + 1e-12) : r < px * (1 - 1e-12);
  return worse ? roundPx(r + (buy ? -1 : 1) * tickOf(px, szDecimals), szDecimals) : r;
}

/** −1..1, always the same for one algo and slot, so a restart draws the same sizes. */
const noise = (seed: string, k: number) => (createHash("sha256").update(`${seed}:${k}`).digest().readUInt32BE(0) / 0xffffffff) * 2 - 1;

/** The share of the size due by the slot `ms` after the start falls in, 0..1. */
export function dueShare(s: AlgoSpec, seed: string, ms: number): number {
  const slot = slotMs(s);
  const n = Math.max(1, Math.round(durationMs(s) / slot));
  const start = (k: number) => (k <= 0 || k >= n || !s.randomize ? k : k + 0.1 * noise(`${seed}:t`, k)) * slot;
  let k = Math.floor(ms / slot);
  if (ms >= start(k + 1)) k++;
  else if (ms < start(k)) k--;
  k = Math.min(n, Math.max(0, k) + 1);
  if (k >= n) return 1;
  // A clip's size is the gap between two edges: each moves by a tenth of a clip at most, so a clip by a fifth.
  const at = s.randomize ? k + 0.1 * noise(seed, k) : k;
  if (!s.weights?.length) return at / n;
  const half = (at * slot) / (30 * MIN);
  const whole = Math.min(s.weights.length, Math.floor(half));
  return Math.min(1, s.weights.slice(0, whole).reduce((t, w) => t + w, 0) + (half - whole) * (s.weights[whole] ?? 0));
}

export interface Progress {
  id: string;
  spec: AlgoSpec;
  /** Whether its orders buy (a long's entry, a short's exit). */
  buy: boolean;
  qty: number;
  filled: number;
  /** The clock's zero; a pause moves it forward. */
  startedAt: number;
  /** The last sweep interval taken. */
  sweeps: number;
  /** swarm: clips sent, filled or not. iceberg: clips placed. */
  issued: number;
  /** pov: what it owes in total so far, and what it owed before the last minute was added (a sweep takes only that). */
  owed: number;
  owedBefore: number;
  /** Works out of a position: a market exit is tried until it is done. */
  exit?: boolean;
}
export interface Look {
  now: number;
  bid: number;
  ask: number;
  szDecimals: number;
  /** The smallest order worth sending, in USD. */
  minUsd: number;
  /** The clip that rests now. */
  resting?: { px: number; left: number } | null;
}
export type Step = {
  rest?: { qty: number; px: number; tif: "GTX" | "GTC" };
  /** Market clips to send now, each capped at `px`. */
  take?: { qty: number; px: number; times: number };
  /** Nothing more to do, and why. */
  done?: string;
  note?: string;
};

export const minQtyOf = (l: Pick<Look, "bid" | "ask" | "szDecimals" | "minUsd">) => {
  const f = 10 ** l.szDecimals;
  return Math.ceil((l.minUsd / Math.min(l.bid, l.ask)) * f - 1e-9) / f;
};

/** Whether a sweep is due, and the interval it belongs to (kept once it was tried). */
export const sweepIndex = (p: Pick<Progress, "spec" | "startedAt">, now: number) => Math.floor((now - p.startedAt) / sweepMs(p.spec));

export function step(p: Progress, l: Look): Step {
  const { spec: s, buy } = p;
  const t = l.now - p.startedAt;
  const end = durationMs(s);
  const min = minQtyOf(l);
  const floor = (q: number) => floorQty(q, l.szDecimals);
  const left = floor(p.qty - p.filled);
  if (left < min) return { done: left > 0 ? `filled, but for ${left} under the minimum order` : "filled" };

  const touch = buy ? l.bid : l.ask;
  const far = buy ? l.ask : l.bid;
  const beyond = (px: number) => s.limit != null && (buy ? px > s.limit : px < s.limit);
  const inside = (px: number) => (beyond(px) ? s.limit! : px);
  const cap = snap(inside(far * (1 + ((buy ? 1 : -1) * SWEEP_CAP_PCT) / 100)), buy, l.szDecimals);
  /** Never leave a rest too small to send. */
  const whole = (q: number) => (left - q < min ? left : floor(q));
  /** Orders only move toward the market. Our own order may be the touch: that is no reason to move. */
  const toward = (px: number) => (l.resting && (buy ? l.resting.px >= px : l.resting.px <= px) && !beyond(l.resting.px) ? l.resting.px : px);

  if (s.type === "market" && !p.exit && t >= OVERTIME_MS) return { done: "time is up" };
  if (s.type === "market") return { take: { qty: left, px: cap, times: 1 } };
  if (s.type === "limit" || s.type === "iceberg") {
    if (t >= end) return { done: "time is up" };
    const px = snap(s.limit!, buy, l.szDecimals);
    if (l.resting) return { rest: { qty: l.resting.left, px: l.resting.px, tif: "GTC" } };
    const base = p.qty / (s.clips ?? 1);
    const q = s.type === "limit" ? left : Math.min(left, Math.max(min, base * (s.randomize ? 1 + 0.2 * noise(p.id, p.issued) : 1)));
    return { rest: { qty: whole(q), px, tif: "GTC" } };
  }
  if (s.type === "swarm") {
    if (p.issued >= s.clips!) return { done: "every clip was sent" };
    if (t >= end) return { done: "time is up" };
    if (beyond(far)) return { note: "paused: the price is past the limit" };
    const last = p.issued === s.clips! - 1;
    const q = (p.qty / s.clips!) * (s.randomize && !last ? 1 + 0.2 * noise(p.id, p.issued) : 1);
    return { take: { qty: Math.min(left, Math.max(min, floor(q))), px: cap, times: Math.min(SWARM_PER_TICK[(s.aggression ?? 3) - 1]!, s.clips! - p.issued) } };
  }
  if (s.type === "chase") {
    if (t >= end) return { done: "time is up" };
    if (beyond(touch)) return { done: "the market passed the limit" };
    const tick = tickOf(touch, l.szDecimals);
    const ahead = roundPx(touch + (buy ? tick : -tick), l.szDecimals);
    const px = snap(inside(buy ? (ahead < l.ask ? ahead : l.bid) : ahead > l.bid ? ahead : l.ask), buy, l.szDecimals);
    const own = l.resting && Math.abs(l.resting.px - touch) < tick / 2;
    return { rest: { qty: l.resting ? l.resting.left : left, px: own ? l.resting!.px : toward(px), tif: "GTX" } };
  }

  // The paced ones: what is due so far, less what filled.
  const over = t >= end;
  if (over && t >= end + OVERTIME_MS) return { done: "time is up" };
  // pov trades what the volume allows and has no last sweep.
  if (over && s.type === "pov") return { done: "time is up" };
  const target = s.type === "pov" ? Math.min(p.qty, p.owed) : p.qty * dueShare(s, p.id, t);
  const short = over ? left : target - p.filled;
  // A sweep takes what was due when its interval closed; the slot that just opened gets its turn on the book first.
  const nth = sweepIndex(p, l.now);
  const missed = s.type === "twap" || over ? short : nth > p.sweeps ? (s.type === "pov" ? Math.min(p.qty, p.owedBefore) : p.qty * dueShare(s, p.id, nth * sweepMs(s) - 1)) - p.filled : 0;
  if (missed >= min && !beyond(far)) return { take: { qty: Math.min(left, whole(missed)), px: cap, times: 1 } };
  if (over) return { note: short >= min && beyond(far) ? "waiting for the price to come back inside the limit" : "ending" };
  if (short < min) return { note: "on schedule" };
  const q = Math.min(left, whole(short));
  if (s.type === "twap") return { note: "paused: the price is past the limit" };
  return { rest: { qty: q, px: toward(snap(inside(touch), buy, l.szDecimals)), tif: "GTX" }, ...(beyond(touch) ? { note: "resting at the limit: the price is past it" } : {}) };
}

/** pov: one closed minute's volume added to what is owed. Volume past the limit does not count, and a backlog of more than
 * about two minutes is dropped, never traded in a burst. `v` counts our own fills, so the share is of everything traded. */
export function accrue(p: Progress, bar: { h: number; l: number; v: number }, min: number): number {
  const { limit, rate } = p.spec;
  const span = bar.h - bar.l;
  const share = limit == null ? 1 : span > 0 ? Math.min(1, Math.max(0, (p.buy ? limit - bar.l : bar.h - limit) / span)) : (p.buy ? bar.l <= limit : bar.h >= limit) ? 1 : 0;
  const add = bar.v * share * (rate! / 100);
  return Math.min(p.owed + add, p.filled + Math.max(2 * add, 1.5 * min));
}

/** The trigger a trailing stop stands at, from the best price so far. */
export const trailPx = (t: NonNullable<AlgoSpec["trail"]>, peak: number, long: boolean) => {
  const back = t.usd ?? (peak * t.pct!) / 100;
  return long ? peak - back : peak + back;
};
