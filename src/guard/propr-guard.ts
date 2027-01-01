// The Propr guardian: his own limits made binding on Propr, whatever terminal the trade came from. Every tick (default
// 1m) it reads each tradable Propr account (challenge or funded), checks the positions against his limits (the journal's
// gate doc: risk per trade, day and week stop, losses per day, cooldowns, open risk) plus a few of its own (entries per
// day, a stop within a grace window, no stop moved further away, room to the floor, probation halfway to the floor),
// and closes what breaks them. In dry mode (the default) it only records what it would close or cancel, once per
// position and reason, in the store under GUARD_KEY. In live mode it sends reduce-only market closes and cancels resting
// entry orders. It never opens anything and never loosens a stop.
//
// Settings (timeframes as the desk writes them: "1m", "2m", "2d"):
//   PROPR_GUARD          dry (default) | live | off. Live, the engine applies the same limits before it opens a trade
//                        (src/engine/readers/live.ts), so the two agree on what may be held
//   PROPR_GUARD_EVERY    how often it checks, default 1m
//   PROPR_GUARD_GRACE    how long a new position may sit without a stop, default 2m
//   PROPR_GUARD_ENTRIES  new positions per UTC day per account, default 3 (a ladder on one coin counts once)
//   PROPR_GUARD_ROOM     room to the floor ÷ this = the most one trade may risk, default 8 ("off" to drop the rule)
//   PROPR_GUARD_PROBATION  lock after equity falls halfway to the floor, default 2d ("off" to drop the rule)
//   PROPR_GUARD_UPKEEP   off (default) | on: order upkeep (src/guard/upkeep.ts). On, a trade over its risk cap or over
//                        the account's open risk is no longer closed outright: one beyond saving is closed, one a
//                        tighter stop can save gets that stop, and the agent loop reviews it (keep or close)
//   PROPR_GUARD_PROTECT* day protection (src/guard/protect.ts): stops of trades well in profit move when every open stop
//                        hitting would pass the day stop
//
// Room to the floor is measured from the closed balance: Propr's `balance` leaves out the margin an isolated position
// holds (equity is balance + uPnL + that margin), so it is read back as balance + margin, never as cash lost. A close
// the guard makes (or the agent's close on a review) is not his loss: it starts no cooldown, no coin lock and does not
// count toward the losing trades of the day. The equity-based day and week stops still see the money.
//
// The day stop measures from the realized balance at 00:00 UTC, as Propr's own daily limit does; the guard keeps the first
// figure of each day for the other readers (src/exec/day-start.ts).
//
// The store (Upstash, shared with everything else) is spared on the 1m cadence: the loop keeps its own state in memory
// (a GuardMemo, one per run of the loop, so a lease lost and won back starts from the store again) and writes
// GUARD_KEY only when something the gateway or the next host needs changed (a new position seen, a stop ratcheted, a
// lock, an event, a dedupe key), not for lastRun / lastNote alone (those still go out at least hourly). The journal's
// gate doc is cached and fetched again only when journal:ver moved, so a tightened limit reaches the guard on the next
// tick for the price of one small read.
import { accountShut, OPEN_ORDER_STATUSES, ProprClient, proprBaseUrl, proprFigures, scrub, type ProprOrderRequest } from "../exec/propr.ts";
import { estimateDayStart } from "../exec/execute.ts";
import { floorUsdOf, highWaterOf, limitsOf } from "../exec/propr-limits.ts";
import { firmDayStart, keepDayStart, keptDayStart } from "../exec/day-start.ts";
import { actsOn, coinOf, isEntry, isOpen, reduces, restingGroups } from "../exec/match.ts";
import { ulid } from "../exec/ulid.ts";
import { accountLock } from "../exec/lock.ts";
import { notTaken, statusOf, submitReduce } from "../orders/send.ts";
import { DAILY_PCT, tierOf } from "../journal/firms.ts";
import { limitsNow, type GateDoc, type Limits } from "../journal/limits.ts";
import { toLivePositions, type LivePosition } from "../journal/propr-sync.ts";
import type { Kv } from "../journal/store.ts";
import { journalVersion, normalize } from "../journal/store.ts";
import { deskIdOf, planOf } from "../desk/propr-accounts.ts";
import { asTimeframe, parseTimeframe, TF_HOURS, type Timeframe } from "../timeframe.ts";
import type { Fetch } from "../http.ts";
import { deskItem, appendItems } from "../watch/queue.ts";
import { readSetupsSince } from "../desk/setups.ts";
import type { Bar } from "../types.ts";
import { loadMaps, mapMaxAge, marketLine, marketRead, marketWords, type MarketRead, type Maps } from "../market-read.ts";
import { dayAtStops, protectMoves, winning, type Held, type ProtectConfig } from "./protect.ts";
import { REVIEW_TTL_MS, UPKEEP_KEY, cleanUpkeep, rrOf, upkeepCall, type Room, type Tightened } from "./upkeep.ts";

type Env = Record<string, string | undefined>;

export const GUARD_KEY = "guard:propr";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const EVENTS_MAX = 200;
/** A position may risk up to this much over its cap before it counts as a break (fills, fees, rounding). */
const TOLERANCE = 1.1;

export type GuardMode = "off" | "dry" | "live";
export type GuardConfig = { mode: GuardMode; everyMin: number; graceMin: number; maxEntries: number; roomLosses: number | null; probationMin: number | null; upkeep: boolean; /** Day protection; null when off. */ protect: ProtectConfig | null; /** How old the watch's map may be, in minutes. */ mapMaxAgeMin?: number };

export function guardMode(env: Env): GuardMode {
  const v = env.PROPR_GUARD?.trim().toLowerCase();
  if (v === "off" || v === "0" || v === "false") return "off";
  return v === "live" ? "live" : "dry";
}

const tf = (env: Env, key: string, def: number | null, allowOff = false): number | null => {
  const v = env[key]?.trim();
  if (!v) return def;
  if (allowOff && v.toLowerCase() === "off") return null;
  return parseTimeframe(v) ?? def;
};
const int = (env: Env, key: string, def: number | null, allowOff = false): number | null => {
  const v = env[key]?.trim();
  if (!v) return def;
  if (allowOff && v.toLowerCase() === "off") return null;
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : def;
};

/** A number from the environment inside [lo, hi], or the default. */
const between = (env: Env, key: string, def: number, lo: number, hi: number) => {
  const v = env[key]?.trim();
  const n = v ? Number(v) : NaN;
  return Number.isFinite(n) && n >= lo && n <= hi ? n : def;
};

export function guardConfig(env: Env): GuardConfig {
  return {
    mode: guardMode(env),
    mapMaxAgeMin: mapMaxAge(env),
    everyMin: Math.max(1, tf(env, "PROPR_GUARD_EVERY", 1)!),
    graceMin: tf(env, "PROPR_GUARD_GRACE", 2)!,
    maxEntries: int(env, "PROPR_GUARD_ENTRIES", 3)!,
    roomLosses: int(env, "PROPR_GUARD_ROOM", 8, true),
    probationMin: tf(env, "PROPR_GUARD_PROBATION", 2 * 1440, true),
    upkeep: ["on", "true", "1"].includes(env.PROPR_GUARD_UPKEEP?.trim().toLowerCase() ?? ""),
    protect: ["off", "false", "0"].includes(env.PROPR_GUARD_PROTECT?.trim().toLowerCase() ?? "")
      ? null
      : { at: between(env, "PROPR_GUARD_PROTECT_AT", 100, 10, 100), minR: between(env, "PROPR_GUARD_PROTECT_R", 1, 0.1, 20), gapR: between(env, "PROPR_GUARD_PROTECT_GAP", 0.25, 0.01, 5), tf: asTimeframe(env.PROPR_GUARD_PROTECT_TF) ?? "4h" },
  };
}

/** Runs beside the desk loop (or on its own when SERVER_LOOPS names "guard"), only with a Propr key and not "off". */
export const guardOn = (env: Env, loops: Set<string>) => guardMode(env) !== "off" && !!env.PROPR_API_KEY?.trim() && (loops.has("guard") || loops.has("desk"));

// ---------------------------------------------------------------------------------------------------------------- state

export type PosMemo = { firstSeen: string; stop0: number | null; /** Distance from entry to the first stop seen on the losing side: one R. */ risk0?: number };
export type AcctState = {
  seen: Record<string, PosMemo>;
  entries: { day: string; keys: string[] };
  probation: { since: string; until: string } | null;
  /** Equity is below the halfway line; probation re-arms only after it climbs back above. */
  belowHalf: boolean;
  /** Positions the guard closed (key → when): their loss is not his, so no cooldown, coin lock or loss count. */
  guardClosed?: Record<string, string>;
  /** Since when Propr refuses to open the account (accountShut). Gone on the next good read. */
  shut?: string;
};
export type GuardEvent = { at: string; accountId: string; mode: GuardMode; kind: "close" | "cancel" | "lock" | "tighten" | "verdict"; target: string; reason: string; result: string; /** The market when it acted (src/market-read.ts). */ market?: string };
/** A tightened trade waiting on the agent loop's keep or close (src/guard/upkeep.ts). */
export type Review = { id: string; accountId: string; key: string; coin: string; side: "long" | "short"; from: number; to: number; at: string; status: "open" | "kept" | "closed" | "gone" | "expired"; verdict?: string };
export type GuardState = { accounts: Record<string, AcctState>; events: GuardEvent[]; done: Record<string, string>; reviews: Record<string, Review>; lastRun: string | null; lastNote: string | null };

export const emptyGuard = (): GuardState => ({ accounts: {}, events: [], done: {}, reviews: {}, lastRun: null, lastNote: null });
const emptyAcct = (): AcctState => ({ seen: {}, entries: { day: "", keys: [] }, probation: null, belowHalf: false, guardClosed: {} });

export function cleanGuard(raw: unknown): GuardState {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<GuardState>;
  return {
    accounts: r.accounts && typeof r.accounts === "object" ? r.accounts : {},
    events: Array.isArray(r.events) ? r.events.slice(-EVENTS_MAX) : [],
    done: r.done && typeof r.done === "object" ? r.done : {},
    reviews: r.reviews && typeof r.reviews === "object" ? r.reviews : {},
    lastRun: r.lastRun ?? null,
    lastNote: r.lastNote ?? null,
  };
}

// ---------------------------------------------------------------------------------------------------------- the checks

/** `key`: the position it closed (Propr's positionId), when the fills carry one. */
export type Loss = { coin: string; at: number; pnl: number; key?: string };
export type EntryOrder = { orderId: string; coin: string };
/** `entryId`: the entry still resting that this stop was placed with; its only protection once that entry fills. */
export type StopOrder = { orderId: string; px: number; qty: number; entryId?: string };
export type AcctView = {
  accountId: string;
  start: number;
  floorPct: number;
  /** The floor in dollars when it trails the highest equity (2-Step); else floorPct under the start. */
  floorUsd?: number;
  /** Propr's daily limit on this account, %; else DAILY_PCT. */
  dailyPct?: number;
  /** The closed balance: Propr's balance plus the margin isolated positions hold (see the header). */
  balance: number;
  equity: number;
  dayStart: number;
  weekStart: number;
  positions: LivePosition[];
  entryOrders: EntryOrder[];
  /** Losing trades closed in the last 48h, one per position. */
  losses: Loss[];
  /** The resting reduce-only stops of each position (by its key), for upkeep to replace. */
  stops?: Record<string, StopOrder[]>;
};
export type Action =
  | { kind: "close"; pos: LivePosition; reason: string }
  | { kind: "cancel"; order: EntryOrder; reason: string }
  | { kind: "tighten"; /** Day protection moved it (src/guard/protect.ts): no review by the agent. */ protect?: true; pos: LivePosition; to: Tightened; reason: string; facts: Record<string, unknown> };
export type Lock = { reason: string; since: number; until: number; flatten: boolean; coin?: string };

const iso = (ms: number) => new Date(ms).toISOString();
const utcDay = (ms: number) => iso(ms).slice(0, 10);
const midnight = (ms: number) => Date.parse(`${utcDay(ms)}T00:00:00Z`);
/** Monday 00:00 UTC of the week `ms` falls in. */
export const weekStartMs = (ms: number) => midnight(ms) - ((new Date(ms).getUTCDay() + 6) % 7) * DAY;
const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;
const floorOf = (v: Pick<AcctView, "start" | "floorPct" | "floorUsd">) => v.floorUsd ?? v.start * (1 - v.floorPct / 100);
/** What the position loses at its stop; one past the entry locks profit in and risks nothing. */
const riskOf = (p: LivePosition) => (p.stop == null ? null : p.qty * Math.max(0, p.side === "long" ? p.entry - p.stop : p.stop - p.entry));

/** The locks in force for one account now. Pure. */
export function locksFor(v: AcctView, s: AcctState, L: Limits, now: number): Lock[] {
  const out: Lock[] = [];
  // The guard's own closes are not his losses: they start no cooldown, no coin lock and are not counted.
  const mine = s.guardClosed ?? {};
  v = { ...v, losses: v.losses.filter((x) => !x.key || !mine[x.key]) };
  const nextReset = midnight(now) + DAY;
  const dayLoss = v.dayStart - v.equity;
  if (dayLoss >= (L.dayLossPct / 100) * v.dayStart) out.push({ reason: `day stop: down ${usd(dayLoss)}, over ${L.dayLossPct}% of the day-start balance`, since: now, until: nextReset, flatten: true });
  const today = v.losses.filter((x) => x.at >= midnight(now)).sort((a, b) => a.at - b.at);
  if (today.length >= L.dayLosses) out.push({ reason: `${today.length} losing trades today (limit ${L.dayLosses})`, since: today[L.dayLosses - 1]!.at, until: nextReset, flatten: false });
  const weekLoss = v.weekStart - v.equity;
  if (weekLoss >= (L.weekLossPct / 100) * v.start) out.push({ reason: `week stop: down ${usd(weekLoss)} this week, over ${L.weekLossPct}%`, since: now, until: weekStartMs(now) + 7 * DAY, flatten: true });
  const last = v.losses.reduce((m, x) => Math.max(m, x.at), 0);
  if (L.cooldownMin > 0 && last && last + L.cooldownMin * MIN > now) out.push({ reason: `cooldown after a loss (${L.cooldownMin}m)`, since: last, until: last + L.cooldownMin * MIN, flatten: false });
  if (L.coinCooldownHours > 0)
    for (const x of v.losses)
      if (x.at + L.coinCooldownHours * HOUR > now) out.push({ reason: `${x.coin} locked after a stop-out (${L.coinCooldownHours}h)`, since: x.at, until: x.at + L.coinCooldownHours * HOUR, flatten: false, coin: x.coin });
  if (s.probation && Date.parse(s.probation.until) > now) out.push({ reason: "probation: equity fell halfway to the floor", since: Date.parse(s.probation.since), until: Date.parse(s.probation.until), flatten: false });
  return out;
}

/** Update the memo for this tick (first sight of positions, ratcheted stops, entries today, probation). Mutates `s`. */
export function remember(v: AcctView, s: AcctState, cfg: GuardConfig, now: number): void {
  const day = utcDay(now);
  if (s.entries.day !== day) s.entries = { day, keys: [] };
  const live = new Set(v.positions.map((p) => p.key));
  for (const k of Object.keys(s.seen)) if (!live.has(k)) delete s.seen[k];
  for (const p of v.positions) {
    let m = s.seen[p.key];
    if (!m) {
      const opened = p.opened ? Date.parse(p.opened) : NaN;
      m = s.seen[p.key] = { firstSeen: iso(Number.isFinite(opened) ? Math.min(opened, now) : now), stop0: p.stop };
      // A ladder adds to one position; a second position on the same coin the same day is still one entry.
      if (utcDay(Date.parse(m.firstSeen)) === day && !s.entries.keys.includes(p.key)) s.entries.keys.push(p.key);
    }
    const away = p.stop == null ? 0 : p.side === "long" ? p.entry - p.stop : p.stop - p.entry;
    if (m.risk0 == null && away > 0) m.risk0 = away;
    // The stop only ratchets: a tighter stop becomes the reference, a looser one is a break (judge()).
    if (p.stop != null && (m.stop0 == null || (p.side === "long" ? p.stop > m.stop0 : p.stop < m.stop0))) m.stop0 = p.stop;
  }
  if (cfg.probationMin != null) {
    const half = floorOf(v) + (v.start * v.floorPct) / 200;
    if (v.equity <= half) {
      if (!s.belowHalf) s.probation = { since: iso(now), until: iso(now + cfg.probationMin * MIN) };
      s.belowHalf = true;
    } else s.belowHalf = false;
  }
}

/** What to close and cancel for one account now. Pure, given the memo `remember` left. */
export function judge(v: AcctView, s: AcctState, L: Limits, cfg: GuardConfig, now: number): { actions: Action[]; locks: Lock[] } {
  const locks = locksFor(v, s, L, now);
  const actions: Action[] = [];
  const closing = new Set<string>();
  const close = (p: LivePosition, reason: string) => {
    if (closing.has(p.key)) return;
    closing.add(p.key);
    actions.push({ kind: "close", pos: p, reason });
  };
  const seenAt = (p: LivePosition) => Date.parse(s.seen[p.key]?.firstSeen ?? iso(now));

  for (const lk of locks) {
    for (const p of v.positions) {
      if (lk.coin && lk.coin !== p.coin) continue;
      if (lk.flatten || seenAt(p) >= lk.since) close(p, lk.flatten ? lk.reason : `opened during a lock: ${lk.reason}`);
    }
    for (const o of v.entryOrders) if (!lk.coin || lk.coin === o.coin) actions.push({ kind: "cancel", order: o, reason: lk.reason });
  }

  const floor = floorOf(v);
  const room = Math.max(0, v.balance - floor);
  const rooms: Room = { floor: room, day: Math.max(0, v.balance - v.dayStart * (1 - (v.dailyPct ?? DAILY_PCT) / 100)) };
  const tightened = new Map<string, Tightened>();
  // Over a risk cap: closed, or with upkeep on, sorted by upkeepCall (closed when beyond saving, else tightened to fit).
  const overCap = (p: LivePosition, risk: number, cap: number, why: string) => {
    if (!cfg.upkeep) return close(p, why);
    const call = upkeepCall(p, risk, cap, rooms, why);
    if (call.tier === "cancel") return close(p, call.reason);
    tightened.set(p.key, call.to);
  };
  for (const p of v.positions) {
    const m = s.seen[p.key];
    if (p.stop == null) {
      if (now - seenAt(p) >= cfg.graceMin * MIN) close(p, `no stop after ${cfg.graceMin}m`);
      continue;
    }
    if (m?.stop0 != null && (p.side === "long" ? p.stop < m.stop0 - 1e-9 : p.stop > m.stop0 + 1e-9)) {
      close(p, `stop moved further away (${m.stop0} → ${p.stop})`);
      continue;
    }
    const caps = [(L.riskPropr / 100) * v.start * tierOf(p.coin)];
    if (cfg.roomLosses != null) caps.push(room / cfg.roomLosses);
    const cap = Math.min(...caps);
    const risk = riskOf(p)!;
    if (risk > cap * TOLERANCE) overCap(p, risk, cap, `risks ${usd(risk)} at its stop, cap ${usd(cap)}`);
  }

  // Entries past the day's cap: the latest ones go.
  const over = s.entries.keys.slice(cfg.maxEntries);
  for (const p of v.positions) if (over.includes(p.key)) close(p, `entry ${s.entries.keys.indexOf(p.key) + 1} today (cap ${cfg.maxEntries})`);

  // Open risk across the account, counted at the stops as they will stand (tightened ones at their new stop): the
  // newest goes (or, with upkeep on, is tightened by the excess) until it fits.
  const riskNow = (p: LivePosition) => (tightened.has(p.key) ? tightened.get(p.key)!.risk : riskOf(p)!);
  const left = v.positions.filter((p) => !closing.has(p.key) && p.stop != null).sort((a, b) => seenAt(a) - seenAt(b));
  let open = left.reduce((t, p) => t + riskNow(p), 0);
  const openCap = (L.openRisk / 100) * v.start;
  while (open > openCap * TOLERANCE && left.length > 1) {
    const p = left.pop()!;
    const r = riskNow(p);
    const why = `open risk over ${L.openRisk}% of the account`;
    open -= r;
    if (!cfg.upkeep) {
      tightened.delete(p.key);
      close(p, why);
      continue;
    }
    const call = upkeepCall(p, r, openCap - open, rooms, why);
    if (call.tier === "cancel") {
      tightened.delete(p.key);
      close(p, call.reason);
    } else {
      tightened.set(p.key, call.to);
      open += call.to.risk;
    }
  }

  for (const p of v.positions) {
    const to = tightened.get(p.key);
    if (!to || closing.has(p.key)) continue;
    const risk = riskOf(p)!;
    actions.push({
      kind: "tighten",
      pos: p,
      to,
      reason: `risk ${usd(risk)} → ${usd(to.risk)}: stop ${p.stop} → ${to.stop} (${Math.round(to.keep * 100)}% of its distance kept)`,
      facts: { coin: p.coin, side: p.side, qty: p.qty, entry: p.entry, mark: p.mark, target: p.target, stopFrom: p.stop, stopTo: to.stop, riskFrom: Math.round(risk * 100) / 100, riskTo: Math.round(to.risk * 100) / 100, keep: Math.round(to.keep * 100) / 100, rrFrom: rrOf(p, p.stop!), rrTo: rrOf(p, to.stop), roomFloor: Math.round(rooms.floor), roomDay: Math.round(rooms.day), openRiskCap: Math.round(openCap) },
    });
  }

  const seenOrder = new Set<string>();
  return { actions: actions.filter((a) => a.kind !== "cancel" || (seenOrder.has(a.order.orderId) ? false : (seenOrder.add(a.order.orderId), true))), locks };
}

// --------------------------------------------------------------------------------------------------------- reading Propr

const num = (x: unknown): number | null => {
  const v = typeof x === "string" ? Number(x) : typeof x === "number" ? x : NaN;
  return Number.isFinite(v) ? v : null;
};
const first = (o: Record<string, unknown> | undefined, keys: string[]) => {
  for (const k of keys) {
    const v = num(o?.[k]);
    if (v != null) return v;
  }
  return null;
};
const timeOf = (f: Record<string, unknown>) => Date.parse(String(f.executedAt ?? f.createdAt ?? ""));

/** Losing closes from fills: realized P&L net of fees summed per position (or per coin within an hour when fills carry
 * no position id), negative ones only. */
export function lossesFrom(fills: Array<Record<string, unknown>>, now: number): Loss[] {
  const groups = new Map<string, Loss>();
  for (const f of fills) {
    const at = timeOf(f);
    const pnl = num(f.realizedPnl);
    if (!Number.isFinite(at) || now - at > 2 * DAY || pnl == null || pnl === 0) continue;
    const coin = String(f.base ?? f.asset ?? "?").toUpperCase();
    const key = f.positionId ? `p:${String(f.positionId)}` : `c:${coin}:${Math.floor(at / HOUR)}`;
    const g = groups.get(key) ?? { coin, at, pnl: 0, ...(f.positionId ? { key: String(f.positionId) } : {}) };
    g.pnl += pnl - Math.abs(num(f.fee) ?? 0);
    g.at = Math.max(g.at, at);
    groups.set(key, g);
  }
  return [...groups.values()].filter((g) => g.pnl < 0);
}

export type GuardClient = Pick<ProprClient, "activeAttempts" | "account" | "positions" | "orders" | "trades" | "cancelOrder" | "createOrders"> & Partial<Pick<ProprClient, "dailyMetrics">>;

async function view(client: GuardClient, attempt: Record<string, unknown>, now: number, kv: Kv, memo: GuardMemo): Promise<AcctView | string> {
  const accountId = String(attempt.accountId ?? "");
  const challenge = (attempt.challenge ?? {}) as Record<string, unknown>;
  const start = first(attempt, ["initialBalance", "startingBalance", "accountSize"]) ?? first(challenge, ["initialBalance", "startingBalance", "accountSize"]);
  if (!accountId || !start) return `account ${accountId || "?"}: starting balance unknown, skipped`;
  const limits = limitsOf(attempt, planOf(attempt));
  const [acct, firm, pos, orders, fills] = await Promise.all([client.account(accountId), firmDayStart(client, accountId, now), client.positions(accountId), client.orders(accountId), client.trades(accountId, Math.min(weekStartMs(now), now - 2 * DAY))]);
  // The closed balance, with the margin isolated positions hold put back (see proprFigures).
  const figures = proprFigures(acct);
  if (!figures) return `account ${accountId}: balance missing, skipped`;
  const { balance, equity } = figures;
  const realizedWeek = fills.filter((f) => timeOf(f) >= weekStartMs(now)).reduce((t, f) => t + (num(f.realizedPnl) ?? 0) - Math.abs(num(f.fee) ?? 0), 0);
  const entryOrders = orders
    .filter((o) => o.reduceOnly !== true && (o.type === "limit" || o.type === "market") && OPEN_ORDER_STATUSES.includes(String(o.status)) && o.orderId)
    .map((o) => ({ orderId: String(o.orderId), coin: String(o.base ?? o.asset ?? "?").toUpperCase() }));
  const positions = toLivePositions(pos, orders);
  const known = memo.dayStarts?.[accountId];
  const kept = known?.day === utcDay(now) ? known.balance : await keptDayStart(kv, accountId, now);
  const dayStart = estimateDayStart(balance, acct, fills, now, kept, firm);
  if (kept == null) await keepDayStart(kv, accountId, dayStart, now).catch(() => {});
  (memo.dayStarts ??= {})[accountId] = { day: utcDay(now), balance: kept ?? dayStart };
  return {
    accountId,
    start,
    floorPct: limits.ddPct,
    ...(limits.trailing ? { floorUsd: floorUsdOf(limits, start, highWaterOf(acct, equity, start).high) } : {}),
    dailyPct: limits.dailyPct,
    balance,
    equity,
    dayStart,
    weekStart: balance - realizedWeek,
    positions,
    entryOrders,
    losses: lossesFrom(fills, now),
    stops: stopsOf(positions, pos, orders),
  };
}

/** The resting reduce-only stops of each position, matched as toLivePositions matches them. */
export function stopsOf(positions: LivePosition[], pos: Array<Record<string, unknown>>, orders: Array<Record<string, unknown>>): Record<string, StopOrder[]> {
  const out: Record<string, StopOrder[]> = {};
  const live = orders.filter((o) => o.reduceOnly === true && OPEN_ORDER_STATUSES.includes(String(o.status)) && (o.type === "stop_market" || o.type === "stop_limit") && o.orderId);
  const groups = restingGroups(orders);
  for (const p of positions) {
    const raw = pos.find((x) => String(x.positionId ?? "") === p.key);
    out[p.key] = live
      .filter((o) => reduces(o, { coin: p.coin, side: p.side, positionId: raw?.positionId }))
      .map((o) => ({ orderId: String(o.orderId), px: num(o.triggerPrice) ?? num(o.price) ?? NaN, qty: Math.abs(num(o.quantity) ?? 0), ...(groups.get(o.orderGroupId) ? { entryId: groups.get(o.orderGroupId)! } : {}) }))
      .filter((o) => Number.isFinite(o.px));
  }
  return out;
}

/** A reduce-only market order that closes the whole position. */
export function closeRequest(accountId: string, p: LivePosition, now: number): ProprOrderRequest {
  return {
    accountId,
    intentId: ulid(now, `guard:${accountId}:${p.key}`),
    exchange: "hyperliquid",
    type: "market",
    side: p.side === "long" ? "sell" : "buy",
    positionSide: p.side,
    productType: "perp",
    timeInForce: "IOC",
    asset: p.coin,
    base: p.coin,
    quote: "USDC",
    quantity: String(p.qty),
    reduceOnly: true,
    closePosition: true,
  };
}

/** A reduce-only stop for the whole position at `stop`: upkeep's tightened stop. Placed before the old stops are
 * cancelled, so the position is never without one. */
export function stopRequest(accountId: string, p: LivePosition, stop: number, now: number): ProprOrderRequest {
  return {
    accountId,
    intentId: ulid(now, `guard:stop:${accountId}:${p.key}:${stop}`),
    exchange: "hyperliquid",
    type: "stop_market",
    side: p.side === "long" ? "sell" : "buy",
    positionSide: p.side,
    productType: "perp",
    timeInForce: "GTC",
    asset: p.coin,
    base: p.coin,
    quote: "USDC",
    quantity: String(p.qty),
    triggerPrice: String(stop),
    reduceOnly: true,
    closePosition: false,
  };
}

/** The review id for one tightening: the account, the position and the new stop, so a retry finds the same one. */
export const reviewId = (accountId: string, key: string, stop: number) => `gu_${accountId.replace(/^urn:prp-account:/, "").slice(-8)}_${key.replace(/^urn:prp-position:/, "").slice(-8)}_${stop}`;

// ------------------------------------------------------------------------------------------------------------- one tick

/** What one run of the loop keeps between ticks. `state`: the guard's own state, read from the store on the first tick
 * and kept here after; `saved`: what the store last got (lastRun / lastNote left out), `savedAt` when. `gate`: the
 * journal's gate doc as of `journalVer`, fetched at `gateAt`. */
export type GuardMemo = { /** Day protection: each position's chart, and the closed bars read for it. */ charts?: Record<string, { tf: Timeframe; coin: string }>; bars?: Record<string, { slot: number; bars: Bar[] }>; /** Each account's day start, so the store is asked once a day. */ dayStarts?: Record<string, { day: string; balance: number }>; state: GuardState | null; saved: string | null; savedAt: number; gate: GateDoc | null; journalVer: number | null; gateAt: number };
export const guardMemo = (): GuardMemo => ({ state: null, saved: null, savedAt: 0, gate: null, journalVer: null, gateAt: 0 });

/** The state as it matters to a reader: everything but the per-tick lastRun / lastNote. */
const persisted = (s: GuardState) => JSON.stringify({ ...s, lastRun: null, lastNote: null });
/** lastRun / lastNote alone still reach the store this often, so the stored copy never looks abandoned. */
const SAVE_AT_LEAST_EVERY = HOUR;
/** A backstop on top of journal:ver, for a journal written by something that skipped the counter (a restore by hand):
 * the gate doc is fetched again at least this often. journal:ver moving still forces a fetch on the very next tick. */
const GATE_REREAD_EVERY = HOUR;

/** `apiUrl`: the server's PROPR_API_URL, so a close takes the same per-account lock as the agent path and the executor.
 * `memo`: kept by the loop across ticks (guardMemo()); without it every tick reads the store afresh. */
export type TickDeps = { /** Candles of a Hyperliquid market over the last `hours`. */ candles?: (coin: string, tf: Timeframe, hours: number) => Promise<Bar[]>; kv: Kv; client: GuardClient; cfg: GuardConfig; now: number; log?: (m: string) => void; apiUrl?: string; memo?: GuardMemo };

/** The gate doc: the cached one unless journal:ver moved since (or the backstop is due). The version is read before
 * the document, the order writeJournal relies on. A store error throws, as a failed journal read always did. */
async function gateNow(kv: Kv, memo: GuardMemo, now: number): Promise<GateDoc> {
  const ver = await journalVersion(kv);
  if (memo.gate == null || ver !== memo.journalVer || now - memo.gateAt >= GATE_REREAD_EVERY) {
    memo.gate = normalize((await kv.get("journal")) as never).gate;
    memo.journalVer = ver;
    memo.gateAt = now;
  }
  return memo.gate;
}

type TightenAction = Extract<Action, { kind: "tighten" }>;

/** Send a position's new stop and return only once Propr has it working: by its answer, else by reading the orders back.
 * Throws otherwise, so the stops it was to replace are left alone. */
async function placeStop(client: GuardClient, accountId: string, req: ProprOrderRequest): Promise<void> {
  const st = statusOf(await submitReduce(client, accountId, { orders: [req] }), req.intentId);
  if (st != null && OPEN_ORDER_STATUSES.includes(st)) return;
  if (!notTaken(st)) {
    const row = (await client.orders(accountId)).find((o) => o.intentId === req.intentId);
    if (row && OPEN_ORDER_STATUSES.includes(String(row.status))) return;
  }
  throw new Error(`the new stop at ${req.triggerPrice} is not working (${st ?? "no status"}): the old stop stays`);
}

/** Move a position's stop to `to`, tighter only: the new stop goes out first (unless one already rests there: a retry), then,
 * once it is working, every stop farther than it is cancelled, under the account's lock. A farther stop that belongs to an entry still resting
 * is that entry's only stop, so the entry is withdrawn before anything else: a position being cut does not add size. Throws when it would loosen, or on a failed send. */
export async function tightenTo(d: Pick<TickDeps, "kv" | "client" | "now" | "log" | "apiUrl">, accountId: string, pos: LivePosition, stops: StopOrder[], to: number): Promise<string> {
  const long = pos.side === "long";
  if (pos.stop != null && (long ? to < pos.stop : to > pos.stop)) throw new Error(`a stop at ${to} would be looser than ${pos.stop}`);
  const at = (px: number) => Math.abs(px - to) <= Math.abs(to) * 1e-9;
  const farther = stops.filter((o) => !at(o.px) && (long ? o.px < to : o.px > to));
  return accountLock(
    { PROPR_API_URL: d.apiUrl },
    async () => {
      const entries = [...new Set(farther.flatMap((o) => (o.entryId ? [o.entryId] : [])))];
      if (entries.length) {
        for (const id of entries) await d.client.cancelOrder(accountId, id);
        // One may have filled before its cancel landed: the new stop covers what is held now.
        const [raw, orders] = await Promise.all([d.client.positions(accountId), d.client.orders(accountId)]);
        const held = toLivePositions(raw, orders).find((p) => p.key === pos.key);
        if (!held) return "the position is gone";
        pos = held;
      }
      if (!stops.some((o) => at(o.px) && o.qty >= pos.qty * 0.99)) await placeStop(d.client, accountId, stopRequest(accountId, pos, to, d.now));
      let gone = 0;
      for (const o of farther) if (await d.client.cancelOrder(accountId, o.orderId)) gone++;
      return `stop moved to ${to}${entries.length ? `, ${entries.length} resting entr${entries.length === 1 ? "y" : "ies"} withdrawn` : ""}${farther.length ? `, ${gone}/${farther.length} old stop(s) cancelled` : ""}`;
    },
    { kv: d.kv, reduce: true, log: d.log, accountId },
  );
}

/** Upkeep's tightening on one position. Dry: recorded once. Live: the new stop goes out first (unless one already rests
 * at that price: a retry), then every stop farther than it is cancelled, under the account's lock. A failure is
 * recorded and the next tick tries again (the position still breaks the cap until its farthest stop is gone). */
async function tighten(d: TickDeps, v: AcctView, a: TightenAction, seen: boolean): Promise<{ result: string; event: boolean; review: boolean }> {
  if (d.cfg.mode === "dry") {
    if (!seen) d.log?.(`guard (dry) would tighten ${a.pos.coin} ${a.pos.side}: ${a.reason}`);
    return { result: "would act (dry)", event: !seen, review: false };
  }
  let result: string;
  try {
    result = await tightenTo(d, v.accountId, a.pos, v.stops?.[a.pos.key] ?? [], a.to.stop);
  } catch (e) {
    result = `failed: ${scrub(e instanceof Error ? e.message : String(e))}`;
  }
  d.log?.(`guard tighten ${a.pos.coin} ${a.pos.side}: ${a.reason} → ${result}`);
  const failed = result.startsWith("failed");
  return { result, event: !seen || failed, review: !failed && !a.protect };
}

/** A tightened trade goes to the agent loop: a review in the guard's state and a high guard_upkeep item on the signal
 * queue (it wakes the routine). Once per tightening. */
async function openReview(d: TickDeps, state: GuardState, v: AcctView, a: TightenAction, now: number): Promise<void> {
  const id = reviewId(v.accountId, a.pos.key, a.to.stop);
  if (state.reviews[id]) return;
  // An earlier review of the same position is settled by this one: the agent judges the stop as it now stands.
  for (const r of Object.values(state.reviews)) if (r.accountId === v.accountId && r.key === a.pos.key && r.status === "open") r.status = "gone";
  state.reviews[id] = { id, accountId: v.accountId, key: a.pos.key, coin: a.pos.coin, side: a.pos.side, from: a.pos.stop!, to: a.to.stop, at: iso(now), status: "open" };
  const f = a.facts;
  const rr = f.rrTo != null ? `, R:R ${f.rrFrom} → ${f.rrTo}` : "";
  const text = `Guard tightened ${a.pos.coin} ${a.pos.side} on Propr: stop ${a.pos.stop} → ${a.to.stop}, risk $${Math.round(Number(f.riskFrom))} → $${Math.round(a.to.risk)}${rr}. Keep it or close it? Review ${id}.`;
  try {
    await appendItems(d.kv, [deskItem({ kind: "guard_upkeep", severity: "high", coin: a.pos.coin, text, at: iso(now), id, detail: { reviewId: id, accountId: v.accountId, positionKey: a.pos.key, why: a.reason, ...f } })], iso(now));
  } catch (e) {
    d.log?.(`guard review ${id}: queue write failed (${scrub(e instanceof Error ? e.message : String(e))}); the stop stands`);
  }
}

/** The chart each position was read on: the newest setup sent on this account for its coin and side before it opened.
 * Asked once per position. */
async function chartOf(d: TickDeps, memo: GuardMemo, v: AcctView, p: LivePosition, def: Timeframe): Promise<{ tf: Timeframe; coin: string }> {
  const known = memo.charts?.[p.key];
  if (known) return known;
  const id = deskIdOf(v.accountId);
  const opened = p.opened ? Date.parse(p.opened) : d.now;
  const log = await readSetupsSince(d.kv, opened - 14 * DAY, { cap: 500 }).catch(() => null);
  const s = log?.find((x) => x.accountId === id && x.status === "ready" && x.timeframe && x.coin.toUpperCase() === p.coin && x.side === p.side && Date.parse(x.at) <= opened + MIN);
  // A dex prefix is lower case at Hyperliquid (xyz:NVDA); Propr's reads come back in capitals.
  const out = { tf: s?.timeframe ?? def, coin: s?.coin ?? p.coin.replace(/^[^:]+:/, (x) => x.toLowerCase()) };
  if (log) (memo.charts ??= {})[p.key] = out;
  return out;
}

/** Closed bars of one chart, fetched again only once the next bar has closed. None when they cannot be read: the entry
 * is then the only place a stop can go. */
async function closedBars(d: TickDeps, memo: GuardMemo, coin: string, tf: Timeframe): Promise<Bar[]> {
  const span = TF_HOURS[tf] * HOUR;
  const key = `${coin}:${tf}`;
  const slot = Math.floor(d.now / span);
  const kept = memo.bars?.[key];
  if (kept?.slot === slot) return kept.bars;
  const bars = await d.candles?.(coin, tf, PROTECT_BARS * TF_HOURS[tf]).catch(() => null);
  if (!bars) return [];
  const closed = bars.filter((b) => b.t + span <= d.now);
  (memo.bars ??= {})[key] = { slot, bars: closed };
  return closed;
}
const PROTECT_BARS = 60;

type ReadOf = (p: Pick<LivePosition, "coin" | "mark">) => Promise<MarketRead>;

/** Day protection for one account: `actions` with the stops it moves added. A note when moving them is not enough. */
async function protectDay(d: TickDeps, memo: GuardMemo, v: AcctView, s: AcctState, L: Limits, actions: Action[], market: ReadOf): Promise<{ actions: Action[]; note?: string }> {
  const cfg = d.cfg.protect;
  if (!cfg) return { actions };
  const closing = new Set(actions.flatMap((a) => (a.kind === "close" ? [a.pos.key] : [])));
  const moved = new Map(actions.flatMap((a) => (a.kind === "tighten" ? [[a.pos.key, a.to.stop] as const] : [])));
  // A position with no stop has no loss to add: the grace rule closes it.
  const open = v.positions.filter((p) => p.stop != null && !closing.has(p.key)).map((pos) => ({ pos, stop: moved.get(pos.key) ?? pos.stop! }));
  // His own day stop, or the firm's daily limit where that is tighter.
  const limitUsd = (Math.min(L.dayLossPct, v.dailyPct ?? DAILY_PCT) / 100) * v.dayStart;
  const day = dayAtStops({ dayStart: v.dayStart, equity: v.equity, limitUsd }, open, cfg);
  if (!(day.overUsd > 0) || !open.length) return { actions };
  const held: Held[] = [];
  for (const h of open) {
    const base: Held = { ...h, risk0: s.seen[h.pos.key]?.risk0 ?? null, tf: cfg.tf, bars: [] };
    if (!winning(base, cfg)) continue;
    const c = await chartOf(d, memo, v, h.pos, cfg.tf);
    held.push({ ...base, tf: c.tf, bars: await closedBars(d, memo, c.coin, c.tf), read: await market(h.pos) });
  }
  const { moves, leftUsd } = protectMoves(day.overUsd, held, cfg);
  const keys = new Set(moves.map((m) => m.pos.key));
  const why = `every stop hitting would put the day down ${usd(day.lossUsd)}, over ${usd(day.lineUsd)}`;
  return {
    actions: [
      ...actions.filter((a) => a.kind !== "tighten" || !keys.has(a.pos.key)),
      ...moves.map((m): Action => {
        const risk = riskOf({ ...m.pos, stop: m.stop })!;
        return { kind: "tighten", protect: true, pos: m.pos, to: { stop: m.stop, risk, keep: 0 }, reason: `${why}; stop ${m.pos.stop} → ${m.stop} (${m.basis}), ${usd(m.frees)} less to lose`, facts: {} };
      }),
    ],
    ...(leftUsd > 0.5 ? { note: `${deskIdOf(v.accountId)}: ${why}, ${usd(leftUsd)} of it not covered by trades in profit` } : {}),
  };
}

/** Close a position at market, under the account's lock. What still rests of an entry on its coin and side goes first:
 * filling after the close, it would open the position again. Stops stay until the close has filled; then those of the
 * withdrawn entries that never filled go too. An entry that can't be withdrawn does not hold up the close. */
async function closeNow(d: TickDeps, accountId: string, asked: LivePosition): Promise<string> {
  const { client, now } = d;
  return accountLock(
    { PROPR_API_URL: d.apiUrl },
    async () => {
      const notes: string[] = [];
      const orders = await client.orders(accountId).catch(() => (notes.push("resting entries could NOT be read"), []));
      const entries = orders.filter((o) => isOpen(o) && isEntry(o) && coinOf(o) === asked.coin && actsOn(o) === asked.side && o.orderId);
      for (const o of entries) await client.cancelOrder(accountId, String(o.orderId)).catch(() => notes.push(`entry ${String(o.orderId)} could NOT be withdrawn`));
      let pos = asked;
      let after: typeof orders = [];
      if (entries.length) {
        // One may have filled more before its cancel landed. Unreadable: the first read is closed.
        try {
          after = await client.orders(accountId);
          pos = toLivePositions(await client.positions(accountId), after).find((p) => p.key === asked.key) ?? asked;
        } catch {}
      }
      const req = closeRequest(accountId, pos, now);
      const sent = await submitReduce(client, accountId, { orders: [req] });
      const st = statusOf(sent, req.intentId);
      const note = notes.length ? `; ${notes.join("; ")}` : "";
      if (notTaken(st)) throw new Error(`Propr ${st} the close; the position is still open${note}`);
      if (st === "filled") {
        const unfilled = new Set(entries.flatMap((e) => after.filter((o) => o.orderId === e.orderId && !isOpen(o) && o.status !== "filled" && !Number(o.cumulativeQuantity ?? 0) && o.orderGroupId).map((o) => o.orderGroupId)));
        for (const o of after) if (o.reduceOnly === true && isOpen(o) && o.orderId && unfilled.has(o.orderGroupId)) await client.cancelOrder(accountId, String(o.orderId)).catch(() => false);
      }
      return `${st === "filled" ? "closed" : `close sent (${st || "no status"})`}${sent.reconciled ? " (the send errored, Propr has the order)" : ""}${note}`;
    },
    { kv: d.kv, reduce: true, log: d.log, accountId },
  );
}

/** An account Propr shuts while the guard last saw a trade open keeps the loop failing this long: nobody has seen it close. */
const SHUT_WITH_TRADE_MS = DAY;

/** One pass over every tradable Propr account. Returns a short note for the loop's heartbeat. */
export async function guardTick(d: TickDeps): Promise<string> {
  const { kv, client, cfg, now } = d;
  const memo = d.memo ?? guardMemo();
  if (!memo.state) {
    memo.state = cleanGuard(await kv.get(GUARD_KEY));
    memo.saved = persisted(memo.state);
    memo.savedAt = memo.state.lastRun ? Date.parse(memo.state.lastRun) || 0 : 0;
  }
  const state = memo.state;
  const L = limitsNow(await gateNow(kv, memo, now), now);
  const attempts = await client.activeAttempts();
  const notes: string[] = [];
  // The market around each trade, read once a tick and only when something is to be done. Never stops an action.
  let maps: Promise<Maps> | null = null;
  const market: ReadOf = async (p) => marketRead(await (maps ??= loadMaps(kv)), p.coin, p.mark > 0 ? p.mark : null, now, cfg.mapMaxAgeMin);
  let acted = 0;
  let unread = 0;
  let shut = 0;
  for (const at of attempts) {
    // One account that cannot be read must not leave the others unguarded.
    const v = await view(client, at, now, kv, memo).catch((e) => {
      const id = String(at.accountId ?? "");
      if (id && accountShut(e)) {
        const s = (state.accounts[id] ??= emptyAcct());
        const held = Object.keys(s.seen).length;
        if (!s.shut) {
          s.shut = iso(now);
          d.log?.(`account ${id}: Propr refuses to open it (403), ended or the key lost its rights${held ? `; ${held} trade(s) open when last read, check Propr` : ""}. Still asked every pass, not logged again`);
        }
        if (!held || now - Date.parse(s.shut) >= SHUT_WITH_TRADE_MS) {
          shut++;
          return `account ${id}: refused by Propr since ${s.shut.slice(0, 16)}Z, not guarded`;
        }
      }
      unread++;
      return `account ${String(at.accountId ?? "?")}: unreadable (${scrub(e instanceof Error ? e.message : String(e))}), not guarded this pass`;
    });
    if (typeof v === "string") {
      notes.push(v);
      continue;
    }
    const s = (state.accounts[v.accountId] ??= emptyAcct());
    s.guardClosed ??= {};
    delete s.shut;
    remember(v, s, cfg, now);
    const judged = judge(v, s, L, cfg, now);
    const { locks } = judged;
    const { actions, note } = await protectDay(d, memo, v, s, L, judged.actions, market);
    if (note) notes.push(note);
    // The agent loop's answers on this account's open reviews: a close goes out with this tick's actions.
    const open = Object.values(state.reviews).filter((r) => r.accountId === v.accountId && r.status === "open");
    if (open.length) {
      const live = new Map(v.positions.map((p) => [p.key, p]));
      const doc = cleanUpkeep(await kv.get(UPKEEP_KEY));
      for (const r of open) {
        const p = live.get(r.key);
        const ans = doc.verdicts[r.id];
        if (!p) r.status = "gone";
        else if (ans?.verdict === "close") {
          r.status = "closed";
          r.verdict = ans.reason;
          if (!actions.some((a) => a.kind === "close" && a.pos.key === p.key)) actions.push({ kind: "close", pos: p, reason: `agent's review: ${ans.reason}` });
        } else if (ans?.verdict === "keep") {
          r.status = "kept";
          r.verdict = ans.reason;
          state.events.push({ at: iso(now), accountId: v.accountId, mode: cfg.mode, kind: "verdict", target: `${r.coin} ${r.side}`, reason: ans.reason, result: `kept at ${r.to}` });
        } else if (now - Date.parse(r.at) > REVIEW_TTL_MS) r.status = "expired";
      }
    }
    for (const lk of locks) {
      const key = `${v.accountId}:lock:${lk.reason.split(":")[0]}:${lk.until}`;
      if (state.done[key]) continue;
      state.done[key] = iso(now);
      state.events.push({ at: iso(now), accountId: v.accountId, mode: cfg.mode, kind: "lock", target: lk.coin ?? "account", reason: lk.reason, result: `until ${iso(lk.until).slice(0, 16)}Z` });
    }
    for (const a of actions) {
      const target = a.kind === "cancel" ? `${a.order.coin} order ${a.order.orderId}` : `${a.pos.coin} ${a.pos.side}`;
      const key = `${v.accountId}:${a.kind}:${a.kind === "cancel" ? a.order.orderId : a.kind === "tighten" ? `${a.pos.key}:${a.to.stop}` : a.pos.key}`;
      const seen = async (): Promise<string> => {
        if (a.kind === "cancel") return marketWords(await market({ coin: a.order.coin, mark: NaN }));
        const l = marketLine(await market(a.pos), a.pos.side, { stop: a.kind === "tighten" ? a.to.stop : null });
        // A stop the limits put at a cluster stays there: farther would break the limit.
        return a.kind === "tighten" && l.startsWith("stop ") ? `${l} (the account's limit sets it)` : l;
      };
      if (a.kind === "tighten") {
        const res = await tighten(d, v, a, state.done[key] != null);
        const line = res.event || res.review ? await seen() : "";
        if (res.event) state.events.push({ at: iso(now), accountId: v.accountId, mode: cfg.mode, kind: "tighten", target, reason: a.reason, result: res.result, market: line });
        if (res.review) await openReview(d, state, v, { ...a, facts: { ...a.facts, market: line } }, now);
        state.done[key] ??= iso(now);
        if (res.event) acted++;
        continue;
      }
      if (cfg.mode === "dry") {
        if (state.done[key]) continue;
        state.done[key] = iso(now);
        state.events.push({ at: iso(now), accountId: v.accountId, mode: "dry", kind: a.kind, target, reason: a.reason, result: "would act (dry)", market: await seen() });
        d.log?.(`guard (dry) would ${a.kind} ${target}: ${a.reason}`);
        acted++;
        continue;
      }
      let result: string;
      try {
        if (a.kind === "close") {
          // Through the order gateway's reduce lane, under the account's lock (src/orders/send.ts, src/exec/lock.ts).
          result = await closeNow(d, v.accountId, a.pos);
          // Its loss, if any, is the guard's, not his: no cooldown, coin lock or loss count from it (locksFor).
          s.guardClosed[a.pos.key] = iso(now);
        } else result = (await client.cancelOrder(v.accountId, a.order.orderId)) ? "cancelled" : "already gone";
      } catch (e) {
        result = `failed: ${scrub(e instanceof Error ? e.message : String(e))}`;
      }
      // Live: retried every tick until the position or order is gone; logged on first try and on failures.
      if (!state.done[key] || result.startsWith("failed")) state.events.push({ at: iso(now), accountId: v.accountId, mode: "live", kind: a.kind, target, reason: a.reason, result, market: await seen() });
      state.done[key] = iso(now);
      d.log?.(`guard ${a.kind} ${target}: ${a.reason} → ${result}`);
      acted++;
    }
  }
  // Forget dedupe keys older than a week, guard closes older than the 48h of losses read, settled reviews after a
  // week, accounts Propr no longer lists.
  for (const [k, t] of Object.entries(state.done)) if (now - Date.parse(t) > 7 * DAY) delete state.done[k];
  for (const a of Object.values(state.accounts)) for (const [k, t] of Object.entries(a.guardClosed ?? {})) if (now - Date.parse(t) > 3 * DAY) delete a.guardClosed![k];
  for (const [k, r] of Object.entries(state.reviews)) if (r.status !== "open" && now - Date.parse(r.at) > 7 * DAY) delete state.reviews[k];
  const ids = new Set(attempts.map((a) => String(a.accountId)));
  for (const k of Object.keys(state.accounts)) if (!ids.has(k)) delete state.accounts[k];
  state.events = state.events.slice(-EVENTS_MAX);
  state.lastRun = iso(now);
  state.lastNote = `${cfg.mode}: ${attempts.length} account(s), ${acted} action(s)${notes.length ? `; ${notes.join("; ")}` : ""}`;
  // Written when it changed; a failed write leaves `saved` behind, so the next tick tries again.
  const out = persisted(state);
  if (out !== memo.saved || now - memo.savedAt >= SAVE_AT_LEAST_EVERY) {
    await kv.set(GUARD_KEY, state);
    memo.saved = out;
    memo.savedAt = now;
  }
  if (unread && unread + shut === attempts.length) throw new Error(`no account could be read: ${notes.join("; ")}`);
  return state.lastNote;
}

/** The client from the environment, or null without PROPR_API_KEY. */
export function guardClient(env: Env, f: Fetch = fetch): GuardClient | null {
  const key = env.PROPR_API_KEY?.trim();
  return key ? new ProprClient(key, proprBaseUrl(env.PROPR_API_URL), f) : null;
}
