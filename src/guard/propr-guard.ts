// The Propr guardian: his own limits made binding on Propr, whatever terminal the trade came from. Every tick (default
// 1m) it reads each tradable Propr account (challenge or funded), checks the positions against his limits (the journal's
// gate doc: risk per trade, day and week stop, losses per day, cooldowns, open risk) plus a few of its own (entries per
// day, a stop within a grace window, no stop moved further away, room to the floor, probation halfway to the floor),
// and closes what breaks them. In dry mode (the default) it only records what it would close or cancel, once per
// position and reason, in the store under GUARD_KEY. In live mode it sends reduce-only market closes and cancels resting
// entry orders. It never opens anything and never loosens a stop.
//
// Settings (timeframes as the desk writes them: "1m", "2m", "2d"):
//   PROPR_GUARD          dry (default) | live | off
//   PROPR_GUARD_EVERY    how often it checks, default 1m
//   PROPR_GUARD_GRACE    how long a new position may sit without a stop, default 2m
//   PROPR_GUARD_ENTRIES  new positions per UTC day per account, default 3 (a ladder on one coin counts once)
//   PROPR_GUARD_ROOM     room to the floor ÷ this = the most one trade may risk, default 8 ("off" to drop the rule)
//   PROPR_GUARD_PROBATION  lock after equity falls halfway to the floor, default 2d ("off" to drop the rule)
//
// The store (Upstash, shared with everything else) is spared on the 1m cadence: the loop keeps its own state in memory
// (a GuardMemo, one per run of the loop, so a lease lost and won back starts from the store again) and writes
// GUARD_KEY only when something the gateway or the next host needs changed (a new position seen, a stop ratcheted, a
// lock, an event, a dedupe key), not for lastRun / lastNote alone (those still go out at least hourly). The journal's
// gate doc is cached and fetched again only when journal:ver moved, so a tightened limit reaches the guard on the next
// tick for the price of one small read.
import { OPEN_ORDER_STATUSES, ProprClient, proprBaseUrl, scrub, type ProprOrderRequest } from "../exec/propr.ts";
import { estimateDayStart } from "../exec/execute.ts";
import { ulid } from "../exec/ulid.ts";
import { accountLock } from "../exec/lock.ts";
import { submitReduce } from "../orders/send.ts";
import { DD, tierOf } from "../journal/firms.ts";
import { limitsNow, type GateDoc, type Limits } from "../journal/limits.ts";
import { toLivePositions, type LivePosition } from "../journal/propr-sync.ts";
import type { Kv } from "../journal/store.ts";
import { journalVersion, normalize } from "../journal/store.ts";
import { planOf } from "../desk/propr-accounts.ts";
import { parseTimeframe } from "../timeframe.ts";
import type { Fetch } from "../http.ts";

type Env = Record<string, string | undefined>;

export const GUARD_KEY = "guard:propr";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const EVENTS_MAX = 200;
/** A position may risk up to this much over its cap before it counts as a break (fills, fees, rounding). */
const TOLERANCE = 1.1;

export type GuardMode = "off" | "dry" | "live";
export type GuardConfig = { mode: GuardMode; everyMin: number; graceMin: number; maxEntries: number; roomLosses: number | null; probationMin: number | null };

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

export function guardConfig(env: Env): GuardConfig {
  return {
    mode: guardMode(env),
    everyMin: Math.max(1, tf(env, "PROPR_GUARD_EVERY", 1)!),
    graceMin: tf(env, "PROPR_GUARD_GRACE", 2)!,
    maxEntries: int(env, "PROPR_GUARD_ENTRIES", 3)!,
    roomLosses: int(env, "PROPR_GUARD_ROOM", 8, true),
    probationMin: tf(env, "PROPR_GUARD_PROBATION", 2 * 1440, true),
  };
}

/** Runs beside the desk loop (or on its own when SERVER_LOOPS names "guard"), only with a Propr key and not "off". */
export const guardOn = (env: Env, loops: Set<string>) => guardMode(env) !== "off" && !!env.PROPR_API_KEY?.trim() && (loops.has("guard") || loops.has("desk"));

// ---------------------------------------------------------------------------------------------------------------- state

export type PosMemo = { firstSeen: string; stop0: number | null };
export type AcctState = {
  seen: Record<string, PosMemo>;
  entries: { day: string; keys: string[] };
  probation: { since: string; until: string } | null;
  /** Equity is below the halfway line; probation re-arms only after it climbs back above. */
  belowHalf: boolean;
};
export type GuardEvent = { at: string; accountId: string; mode: GuardMode; kind: "close" | "cancel" | "lock"; target: string; reason: string; result: string };
export type GuardState = { accounts: Record<string, AcctState>; events: GuardEvent[]; done: Record<string, string>; lastRun: string | null; lastNote: string | null };

export const emptyGuard = (): GuardState => ({ accounts: {}, events: [], done: {}, lastRun: null, lastNote: null });
const emptyAcct = (): AcctState => ({ seen: {}, entries: { day: "", keys: [] }, probation: null, belowHalf: false });

export function cleanGuard(raw: unknown): GuardState {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<GuardState>;
  return {
    accounts: r.accounts && typeof r.accounts === "object" ? r.accounts : {},
    events: Array.isArray(r.events) ? r.events.slice(-EVENTS_MAX) : [],
    done: r.done && typeof r.done === "object" ? r.done : {},
    lastRun: r.lastRun ?? null,
    lastNote: r.lastNote ?? null,
  };
}

// ---------------------------------------------------------------------------------------------------------- the checks

export type Loss = { coin: string; at: number; pnl: number };
export type EntryOrder = { orderId: string; coin: string };
export type AcctView = {
  accountId: string;
  start: number;
  floorPct: number;
  balance: number;
  equity: number;
  dayStart: number;
  weekStart: number;
  positions: LivePosition[];
  entryOrders: EntryOrder[];
  /** Losing trades closed in the last 48h, one per position. */
  losses: Loss[];
};
export type Action = { kind: "close"; pos: LivePosition; reason: string } | { kind: "cancel"; order: EntryOrder; reason: string };
export type Lock = { reason: string; since: number; until: number; flatten: boolean; coin?: string };

const iso = (ms: number) => new Date(ms).toISOString();
const utcDay = (ms: number) => iso(ms).slice(0, 10);
const midnight = (ms: number) => Date.parse(`${utcDay(ms)}T00:00:00Z`);
/** Monday 00:00 UTC of the week `ms` falls in. */
export const weekStartMs = (ms: number) => midnight(ms) - ((new Date(ms).getUTCDay() + 6) % 7) * DAY;
const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;
const riskOf = (p: LivePosition) => (p.stop == null ? null : p.qty * Math.abs(p.entry - p.stop));

/** The locks in force for one account now. Pure. */
export function locksFor(v: AcctView, s: AcctState, L: Limits, now: number): Lock[] {
  const out: Lock[] = [];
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
    // The stop only ratchets: a tighter stop becomes the reference, a looser one is a break (judge()).
    if (p.stop != null && (m.stop0 == null || (p.side === "long" ? p.stop > m.stop0 : p.stop < m.stop0))) m.stop0 = p.stop;
  }
  if (cfg.probationMin != null) {
    const half = v.start * (1 - v.floorPct / 200);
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

  const floor = v.start * (1 - v.floorPct / 100);
  const room = Math.max(0, v.balance - floor);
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
    if (risk > cap * TOLERANCE) close(p, `risks ${usd(risk)} at its stop, cap ${usd(cap)}`);
  }

  // Entries past the day's cap: the latest ones go.
  const over = s.entries.keys.slice(cfg.maxEntries);
  for (const p of v.positions) if (over.includes(p.key)) close(p, `entry ${s.entries.keys.indexOf(p.key) + 1} today (cap ${cfg.maxEntries})`);

  // Open risk across the account: close the newest until it fits.
  const left = v.positions.filter((p) => !closing.has(p.key) && p.stop != null).sort((a, b) => seenAt(a) - seenAt(b));
  let open = left.reduce((t, p) => t + riskOf(p)!, 0);
  const openCap = (L.openRisk / 100) * v.start;
  while (open > openCap * TOLERANCE && left.length > 1) {
    const p = left.pop()!;
    open -= riskOf(p)!;
    close(p, `open risk over ${L.openRisk}% of the account`);
  }

  const seenOrder = new Set<string>();
  return { actions: actions.filter((a) => a.kind === "close" || (seenOrder.has(a.order.orderId) ? false : (seenOrder.add(a.order.orderId), true))), locks };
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
  const groups = new Map<string, { coin: string; at: number; pnl: number }>();
  for (const f of fills) {
    const at = timeOf(f);
    const pnl = num(f.realizedPnl);
    if (!Number.isFinite(at) || now - at > 2 * DAY || pnl == null || pnl === 0) continue;
    const coin = String(f.base ?? f.asset ?? "?").toUpperCase();
    const key = f.positionId ? `p:${String(f.positionId)}` : `c:${coin}:${Math.floor(at / HOUR)}`;
    const g = groups.get(key) ?? { coin, at, pnl: 0 };
    g.pnl += pnl - Math.abs(num(f.fee) ?? 0);
    g.at = Math.max(g.at, at);
    groups.set(key, g);
  }
  return [...groups.values()].filter((g) => g.pnl < 0);
}

type GuardClient = Pick<ProprClient, "activeAttempts" | "account" | "positions" | "orders" | "trades" | "cancelOrder" | "createOrders">;

async function view(client: GuardClient, attempt: Record<string, unknown>, now: number): Promise<AcctView | string> {
  const accountId = String(attempt.accountId ?? "");
  const challenge = (attempt.challenge ?? {}) as Record<string, unknown>;
  const start = first(attempt, ["initialBalance", "startingBalance", "accountSize"]) ?? first(challenge, ["initialBalance", "startingBalance", "accountSize"]);
  if (!accountId || !start) return `account ${accountId || "?"}: starting balance unknown, skipped`;
  const plan = planOf(attempt);
  // Unknown plan: the strictest floor Propr sells, so room is never overstated.
  const floorPct = plan ? DD[plan as keyof typeof DD] : Math.min(...Object.values(DD));
  const [acct, pos, orders, fills] = await Promise.all([client.account(accountId), client.positions(accountId), client.orders(accountId), client.trades(accountId, Math.min(weekStartMs(now), now - 2 * DAY))]);
  const balance = first(acct, ["balance"]);
  if (balance == null) return `account ${accountId}: balance missing, skipped`;
  const upnl = first(acct, ["totalUnrealizedPnl"]) ?? 0;
  const isoMargin = first(acct, ["isolatedPositionMargin"]) ?? 0;
  const equity = Math.min(...[first(acct, ["marginBalance", "equity"]), balance + upnl + isoMargin].filter((x): x is number => x != null));
  const realizedWeek = fills.filter((f) => timeOf(f) >= weekStartMs(now)).reduce((t, f) => t + (num(f.realizedPnl) ?? 0) - Math.abs(num(f.fee) ?? 0), 0);
  const entryOrders = orders
    .filter((o) => o.reduceOnly !== true && (o.type === "limit" || o.type === "market") && OPEN_ORDER_STATUSES.includes(String(o.status)) && o.orderId)
    .map((o) => ({ orderId: String(o.orderId), coin: String(o.base ?? o.asset ?? "?").toUpperCase() }));
  return {
    accountId,
    start,
    floorPct,
    balance,
    equity,
    dayStart: estimateDayStart(balance, acct, fills, now),
    weekStart: balance - realizedWeek,
    positions: toLivePositions(pos, orders),
    entryOrders,
    losses: lossesFrom(fills, now),
  };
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

// ------------------------------------------------------------------------------------------------------------- one tick

/** What one run of the loop keeps between ticks. `state`: the guard's own state, read from the store on the first tick
 * and kept here after; `saved`: what the store last got (lastRun / lastNote left out), `savedAt` when. `gate`: the
 * journal's gate doc as of `journalVer`, fetched at `gateAt`. */
export type GuardMemo = { state: GuardState | null; saved: string | null; savedAt: number; gate: GateDoc | null; journalVer: number | null; gateAt: number };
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
export type TickDeps = { kv: Kv; client: GuardClient; cfg: GuardConfig; now: number; log?: (m: string) => void; apiUrl?: string; memo?: GuardMemo };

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
  let acted = 0;
  for (const at of attempts) {
    const v = await view(client, at, now);
    if (typeof v === "string") {
      notes.push(v);
      continue;
    }
    const s = (state.accounts[v.accountId] ??= emptyAcct());
    remember(v, s, cfg, now);
    const { actions, locks } = judge(v, s, L, cfg, now);
    for (const lk of locks) {
      const key = `${v.accountId}:lock:${lk.reason.split(":")[0]}:${lk.until}`;
      if (state.done[key]) continue;
      state.done[key] = iso(now);
      state.events.push({ at: iso(now), accountId: v.accountId, mode: cfg.mode, kind: "lock", target: lk.coin ?? "account", reason: lk.reason, result: `until ${iso(lk.until).slice(0, 16)}Z` });
    }
    for (const a of actions) {
      const target = a.kind === "close" ? `${a.pos.coin} ${a.pos.side}` : `${a.order.coin} order ${a.order.orderId}`;
      const key = `${v.accountId}:${a.kind}:${a.kind === "close" ? a.pos.key : a.order.orderId}`;
      if (cfg.mode === "dry") {
        if (state.done[key]) continue;
        state.done[key] = iso(now);
        state.events.push({ at: iso(now), accountId: v.accountId, mode: "dry", kind: a.kind, target, reason: a.reason, result: "would act (dry)" });
        d.log?.(`guard (dry) would ${a.kind} ${target}: ${a.reason}`);
        acted++;
        continue;
      }
      let result: string;
      try {
        if (a.kind === "close") {
          // Through the order gateway's reduce lane, under the account's lock (src/orders/send.ts, src/exec/lock.ts).
          const sent = await accountLock({ PROPR_API_URL: d.apiUrl, PROPR_ACCOUNT_ID: v.accountId }, () => submitReduce(client, v.accountId, { orders: [closeRequest(v.accountId, a.pos, now)] }), { kv, reduce: true, log: d.log });
          result = sent.reconciled ? "closed (the send errored, Propr has the order)" : "closed";
        } else result = (await client.cancelOrder(v.accountId, a.order.orderId)) ? "cancelled" : "already gone";
      } catch (e) {
        result = `failed: ${scrub(e instanceof Error ? e.message : String(e))}`;
      }
      // Live: retried every tick until the position or order is gone; logged on first try and on failures.
      if (!state.done[key] || result.startsWith("failed")) state.events.push({ at: iso(now), accountId: v.accountId, mode: "live", kind: a.kind, target, reason: a.reason, result });
      state.done[key] = iso(now);
      d.log?.(`guard ${a.kind} ${target}: ${a.reason} → ${result}`);
      acted++;
    }
  }
  // Forget dedupe keys older than a week, accounts Propr no longer lists.
  for (const [k, t] of Object.entries(state.done)) if (now - Date.parse(t) > 7 * DAY) delete state.done[k];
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
  return state.lastNote;
}

/** The client from the environment, or null without PROPR_API_KEY. */
export function guardClient(env: Env, f: Fetch = fetch): GuardClient | null {
  const key = env.PROPR_API_KEY?.trim();
  return key ? new ProprClient(key, proprBaseUrl(env.PROPR_API_URL), f) : null;
}
