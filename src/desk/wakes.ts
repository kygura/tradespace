// What wakes the desk beyond the book, ported from propr-desk (agent/src/regime.ts, soft.ts, tune.ts, sessions.ts and the
// thesis-level approach in wake.ts):
//
// - Regime: a coin is active while a volatility window is open (a session edge, an event, its own outlier) or it is
//   held; otherwise quiet. In quiet, the move threshold doubles and soft wakes on coins with nothing held are dropped.
// - Thesis levels: price within approachAtr x the 1h ATR of a thesis level wakes once (re-arms at 3x that distance).
// - Session react: after a measured session edge (T+post), one wake to read what the open did. The plan side (T-15m) is
//   the watch's own "window" item (src/watch/windows.ts), so the desk does not queue a second one.
// - Soft debounce: a soft key fires after softPersist consecutive wakes, or when two or more keys are active at once;
//   then it cools down for softCooldown. Hard triggers never wait.
// - Tune: the agent may change only these wake settings, inside bounds, twice a UTC day, while a coin is active, with a
//   reason. Risk, entries, budget and models are never tunable. Persisted to the state dir.
//
// Timings are timeframes ("30m", "1h"), as everywhere on the desk.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { sessionEdges } from "../intel/sessions.ts";
import type { WindowsNow } from "../intel/windows.ts";
import { formatTimeframe, parseTimeframe } from "../timeframe.ts";
import type { Level } from "./levels.ts";
import { MEASURED_EDGE_RANGE } from "./windows.ts";

type Env = Record<string, string | undefined>;
const MIN = 60_000;

export interface WakeTuning {
  /** A move of moveAtr x the 1h ATR wakes (twice that is a hard wake); doubled in a quiet regime. */
  moveAtr: number;
  /** Price within approachAtr x the 1h ATR of a thesis level wakes once. */
  approachAtr: number;
  /** Price within nearAtr x the 1h ATR of a stop, target or entry. */
  nearAtr: number;
  /** A soft key fires after this many consecutive wakes. */
  softPersist: number;
  /** ...and then stays quiet this long (minutes, written as a timeframe). */
  softCooldownMin: number;
  /** A review with nothing changed is skipped for up to this long (minutes). */
  maxIdleMin: number;
  /** The session react wake comes this long after the edge (minutes). */
  sessionPostMin: number;
}
export const TUNE_BOUNDS: Record<keyof WakeTuning, { min: number; max: number; timeframe?: boolean }> = {
  moveAtr: { min: 0.5, max: 3 },
  approachAtr: { min: 0.2, max: 1.5 },
  nearAtr: { min: 0.05, max: 1 },
  softPersist: { min: 1, max: 6 },
  softCooldownMin: { min: 30, max: 360, timeframe: true },
  maxIdleMin: { min: 30, max: 480, timeframe: true },
  sessionPostMin: { min: 15, max: 120, timeframe: true },
};
export const TUNE_KEYS = Object.keys(TUNE_BOUNDS) as (keyof WakeTuning)[];
export const TUNES_PER_DAY = 2;

export function wakeTuning(env: Env, base: { moveAtr: number; nearAtr: number; maxIdleMin: number }): WakeTuning {
  const n = (k: string, d: number, b: { min: number; max: number }) => { const v = Number(env[k]?.trim()); return env[k]?.trim() && Number.isFinite(v) ? Math.min(b.max, Math.max(b.min, v)) : d; };
  const tf = (k: string, d: number, b: { min: number; max: number }) => { const v = env[k]?.trim() ? parseTimeframe(env[k]!) : null; return v == null ? d : Math.min(b.max, Math.max(b.min, v)); };
  return {
    moveAtr: base.moveAtr,
    nearAtr: base.nearAtr,
    maxIdleMin: base.maxIdleMin,
    approachAtr: n("DESK_APPROACH_ATR", 0.5, TUNE_BOUNDS.approachAtr),
    softPersist: Math.round(n("DESK_SOFT_PERSIST", 1, TUNE_BOUNDS.softPersist)),
    softCooldownMin: tf("DESK_SOFT_COOLDOWN", 30, TUNE_BOUNDS.softCooldownMin),
    sessionPostMin: tf("DESK_SESSION_REACT_AFTER", 30, TUNE_BOUNDS.sessionPostMin),
  };
}

// ---------- regime ----------

export type Regime = "active" | "quiet";

/** Active while any volatility window is open (an outlier counts only on its own coin) or the coin is held. */
export function regimeOf(coin: string, w: WindowsNow, held: ReadonlySet<string>): Regime {
  if (held.has(coin)) return "active";
  return w.active.some((x) => x.kind !== "outlier" || x.coin === coin) ? "active" : "quiet";
}

// ---------- thesis level approach ----------

export interface ApproachIn { levels: readonly Level[]; mids: Record<string, number>; atr: Record<string, number | null | undefined>; approachAtr: number; armed: Set<string> }

/** Thesis levels price has come within approachAtr x the 1h ATR of, once each until price leaves 3x that distance. */
export function levelApproaches(i: ApproachIn): Array<{ key: string; coin: string; reason: string }> {
  const out: Array<{ key: string; coin: string; reason: string }> = [];
  for (const l of i.levels) {
    const m = i.mids[l.coin], a = i.atr[l.coin];
    if (!m || !a) continue;
    const key = `level:${l.coin}:${l.px}`, d = Math.abs(m - l.px), n = i.approachAtr * a;
    if (d > 3 * n) i.armed.delete(key);
    else if (d <= n && !i.armed.has(key)) {
      i.armed.add(key);
      out.push({ key, coin: l.coin, reason: `${l.coin} at ${+m.toPrecision(6)} is ${(d / a).toFixed(2)} ATR from the thesis level ${l.px}${l.label ? ` (${l.label.slice(0, 40)})` : ""}` });
    }
  }
  return out;
}

// ---------- session react ----------

/** Measured session edges whose react moment (T+postMin) has come within the last hour, not yet fired. */
export function dueSessionReacts(now: number, postMin: number, seen: Readonly<Record<string, number>>): Array<{ key: string; reason: string }> {
  return sessionEdges(now - 3 * 60 * MIN, now)
    .filter((e) => MEASURED_EDGE_RANGE[e.id] != null && now >= e.t + postMin * MIN && now < e.t + (postMin + 60) * MIN)
    .map((e) => ({ key: `session:${e.key}|post`, reason: `session react: ${e.label} was ${formatTimeframe((now - e.t) / MIN)} ago (that hour measured ${MEASURED_EDGE_RANGE[e.id]}x a weekday off-window hour's range): read what it did` }))
    .filter((x) => !seen[x.key]);
}

// ---------- soft debounce ----------

export interface SoftTrigger { key: string; reason: string }
export interface GateResult<T extends SoftTrigger> { fire: T[]; waiting: string[] }

/** In memory: a restart costs at most one extra wake. Call once per poll with that poll's soft triggers. */
export function createSoftGate() {
  const seen = new Map<string, number>();
  const firedAt = new Map<string, number>();
  return {
    evaluate<T extends SoftTrigger>(soft: T[], now: number, cfg: Pick<WakeTuning, "softPersist" | "softCooldownMin">): GateResult<T> {
      const active = new Map(soft.map((t) => [t.key, t]));
      for (const k of [...seen.keys()]) if (!active.has(k)) seen.delete(k);
      for (const k of active.keys()) seen.set(k, (seen.get(k) ?? 0) + 1);
      const several = active.size >= 2;
      const fire: T[] = [], waiting: string[] = [];
      for (const [k, t] of active) {
        const n = seen.get(k)!;
        const ripe = several || n >= cfg.softPersist;
        const cooled = now - (firedAt.get(k) ?? -Infinity) >= cfg.softCooldownMin * MIN;
        if (ripe && cooled) fire.push(t);
        else waiting.push(`${t.reason} (${!ripe ? `${n}/${cfg.softPersist} wakes` : "cooling down"})`);
      }
      for (const t of fire) firedAt.set(t.key, now);
      return { fire, waiting };
    },
  };
}

// ---------- tune ----------

export interface TuneState { day: string; used: number; values: Partial<WakeTuning>; log: string[] }

/** Validate a tune: known keys only, inside bounds, changed, a reason, at most TUNES_PER_DAY a UTC day, while active.
 * Timeframe keys take "45m" / "2h". Returns the patch and its journal line, or throws with a message the agent can act on. */
export function planTune(input: Record<string, unknown>, cur: WakeTuning, o: { usedToday: number; anyActive: boolean }): { patch: Partial<WakeTuning>; line: string } {
  if (o.usedToday >= TUNES_PER_DAY) throw new Error(`already tuned ${o.usedToday} times today (max ${TUNES_PER_DAY} per UTC day)`);
  if (!o.anyActive) throw new Error("wake settings can only be tuned while a coin is in an active regime (a session window, an event or a position)");
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!reason) throw new Error("reason is required");
  const bad = Object.keys(input).filter((k) => k !== "reason" && !(k in TUNE_BOUNDS));
  if (bad.length) throw new Error(`cannot tune ${bad.join(", ")}: only ${TUNE_KEYS.join(", ")} may change (risk, entries, budget and models never)`);
  const patch: Partial<WakeTuning> = {};
  for (const k of TUNE_KEYS) {
    const raw = input[k];
    if (raw === undefined) continue;
    const b = TUNE_BOUNDS[k];
    const v = b.timeframe ? (typeof raw === "string" ? parseTimeframe(raw) : typeof raw === "number" ? raw : null) : typeof raw === "number" ? raw : Number(raw);
    if (v == null || !Number.isFinite(v) || v < b.min || v > b.max) throw new Error(`${k} must be between ${b.timeframe ? formatTimeframe(b.min) : b.min} and ${b.timeframe ? formatTimeframe(b.max) : b.max}`);
    const val = k === "softPersist" ? Math.round(v) : v;
    if (val !== cur[k]) patch[k] = val;
  }
  const keys = Object.keys(patch) as (keyof WakeTuning)[];
  if (!keys.length) throw new Error("no change: give at least one setting with a new value");
  const show = (k: keyof WakeTuning, v: number) => (TUNE_BOUNDS[k].timeframe ? formatTimeframe(v) : String(v));
  return { patch, line: `${keys.map((k) => `${k} ${show(k, cur[k])} -> ${show(k, patch[k]!)}`).join(", ")} (${reason})` };
}

/** The tune file: today's count and the values that override the env. */
export function tuneStore(file: string, now: () => number) {
  const day = () => new Date(now()).toISOString().slice(0, 10);
  let s: TuneState = { day: day(), used: 0, values: {}, log: [] };
  try { if (existsSync(file)) s = { ...s, ...(JSON.parse(readFileSync(file, "utf8")) as TuneState) }; } catch {}
  const save = () => { try { writeFileSync(file, JSON.stringify(s, null, 1)); } catch {} };
  return {
    apply: (base: WakeTuning): WakeTuning => ({ ...base, ...s.values }),
    usedToday: () => (s.day === day() ? s.used : 0),
    record(patch: Partial<WakeTuning>, line: string) {
      if (s.day !== day()) s = { ...s, day: day(), used: 0 };
      s.used++;
      s.values = { ...s.values, ...patch };
      s.log = [`${new Date(now()).toISOString().slice(0, 16)}Z ${line}`, ...s.log].slice(0, 20);
      save();
    },
  };
}

// ---------- one poll's extra wakes ----------

export interface ExtraWake { tier: "soft"; kind: "level" | "session"; key: string; reason: string; coin?: string }

/** The regime per coin and the extra soft wakes for one poll: thesis-level approaches and due session reacts. */
export function deskWakes(i: {
  now: number; windows: WindowsNow; held: ReadonlySet<string>; levels: readonly Level[]; mids: Record<string, number>;
  atr: Record<string, number | null | undefined>; tuning: WakeTuning; armed: Set<string>; seen: Readonly<Record<string, number>>;
}): { quiet: Set<string>; extra: ExtraWake[] } {
  const quiet = new Set(Object.keys(i.mids).filter((c) => regimeOf(c, i.windows, i.held) === "quiet"));
  const extra: ExtraWake[] = [
    ...levelApproaches({ levels: i.levels, mids: i.mids, atr: i.atr, approachAtr: i.tuning.approachAtr, armed: i.armed }).map((x) => ({ tier: "soft" as const, kind: "level" as const, key: x.key, coin: x.coin, reason: x.reason })),
    ...dueSessionReacts(i.now, i.tuning.sessionPostMin, i.seen).map((x) => ({ tier: "soft" as const, kind: "session" as const, key: x.key, reason: x.reason })),
  ];
  return { quiet, extra };
}

// ---------- narrative flips ----------

/** What each open narrative expects per coin: "slug|COIN" -> "up" | "down" | "none"; a closed one maps to its status. */
export function narrativeView(list: ReadonlyArray<{ slug: string; status: string; odds: number; assets: ReadonlyArray<{ symbol: string; ifYes: "up" | "down" }> }>): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of list) for (const a of n.assets) {
    const mv = n.status !== "open" ? n.status : n.odds === 0.5 ? "none" : n.odds > 0.5 ? a.ifYes : a.ifYes === "up" ? "down" : "up";
    out.set(`${n.slug}|${a.symbol.toUpperCase()}`, mv);
  }
  return out;
}

/** A narrative whose expected move on a coin the desk holds or has a ticket on changed (or that resolved or was dropped). */
export function narrativeFlips(prev: Map<string, string> | null, cur: Map<string, string>, coins: ReadonlySet<string>): ExtraFlip[] {
  if (!prev) return [];
  const out: ExtraFlip[] = [];
  for (const [key, mv] of cur) {
    const [slug, coin] = key.split("|") as [string, string];
    const was = prev.get(key);
    if (!coins.has(coin) || was === undefined || was === mv) continue;
    out.push({ tier: "soft", kind: "flip", coin, key: `flip:${key}:${mv}`, reason: `narrative ${slug} on ${coin}: ${was} -> ${mv}` });
  }
  return out;
}
export interface ExtraFlip { tier: "soft"; kind: "flip"; key: string; reason: string; coin: string }
