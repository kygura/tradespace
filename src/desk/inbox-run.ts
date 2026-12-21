// The desk loop's pass over the setups inbox (inbox.ts), once per poll on Ample:
//
//   expire      a live setup past its expiry
//   preview     size a new or edited setup for every target account (proposeOpen with nothing sent; logged to the
//               setups log only when the desk is dry)
//               so he and the routine see entry, size, $ risk and room before anything fires
//   near        an armed setup within SETUP_NEAR_PCT of its trigger wakes the "tradespace events" routine (a high
//               desk_wake, which passes the watch's quiet hours) so it hydrates the setup before the trigger
//   trigger     an armed setup whose trigger is met: the guards (max fires per window), then the decider (decider.ts),
//               then a take goes through proposeOpen (guards, sizing, room, the setups log) with each account's mode:
//               dry logs only, approve queues (Propr approval queue; Breakout phone ticket), auto sends (Propr)
//   cadence     on SETUP_REVIEW_EVERY (by default the scan schedule's slots; "4h", a cron line or "off") a desk_wake
//               asks the routine to review and hydrate the live setups; none live, no wake
//
// Every write to a setup is a compare-and-set against the version read, so his cancel or hold between the read and
// the write wins, and a setup is marked fired before it is routed, so it is never routed twice.
import type { Kv } from "../journal/store.ts";
import { appendItems, deskItem } from "../watch/queue.ts";
import type { Severity, Side } from "../watch/types.ts";
import { brokerFactory, type Broker, type BrokerDeps } from "./broker.ts";
import { timingAllows } from "./timing.ts";
import { codeGate, readMaxAgeMin, rulesCfg, type Decider, type DeciderInput, type PerpCtx, type RulesCfg } from "./decider.ts";
import { crowdGate, FORCED_MAX_AGE_DEFAULT_MIN } from "../gates.ts";
import type { ForcedFlow } from "../watch/forced.ts";
import { readForcedMap } from "../watch/forced-store.ts";
import type { Fetch } from "../http.ts";
import { describeCadence, formatTimeframe, reviewCadence, reviewDue, tfEnv, type Cadence } from "../timeframe.ts";
import { hlCandles, hlContexts } from "../sources/hyperliquid.ts";
import {
  changeInbox, deadBy, freshRead, INBOX_STATE_KEY, levelsSince, LIVE_STATES, modeOf, readInboxIfMoved, readInboxState, rrOf, triggerMet, triggerOf,
  type AccountMode, type AccountView, type ManualSetup,
} from "./inbox.ts";
import { room } from "./risk.ts";
import { readModes } from "../engine/modes.ts";
import { placeLadder, proprAccount, proprCancel, proprClose } from "../core/propr.ts";
import type { ProprOps } from "./broker-propr.ts";
import { proposeOpen, type DeskCtx, type OpenIn } from "./tools.ts";
import type { DeskAccount } from "./types.ts";

type Env = Record<string, string | undefined>;
const numEnv = (env: Env, k: string, d: number, min: number, max: number) => {
  const v = Number(env[k]?.trim() || NaN);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d;
};

export interface InboxCfg {
  /** Wake the routine when the mark is within this % of an armed trigger. */
  nearPct: number;
  /** When the routine gets a review wake: off, a fixed timeframe or a schedule's slots (SETUP_REVIEW_EVERY). */
  review: Cadence;
  reviewSeverity: Severity;
  /** At most this many setups fire within windowMin. */
  maxFires: number;
  windowMin: number;
  /** A desk-wide cap on a fired ticket's risk, % of the account's balance; null: each account's policy alone. */
  maxRiskPct: number | null;
  /** A read older than this is no read. */
  readMaxAgeMin: number;
  /** What an auto account does with a setup that fires without a fresh read from the routine. */
  autoWithoutRead: AccountMode;
  /** The gates code applies before any decider (decider.ts codeGate), from the same env as the rules decider. */
  rules: RulesCfg;
  /** A trapped-side map older than this is no map (FORCED_MAX_AGE, a timeframe; 2h by default). */
  forcedMaxAgeMin: number;
}

export function inboxCfg(env: Env): InboxCfg {
  const sev = env.SETUP_REVIEW_SEVERITY?.trim().toLowerCase();
  const cap = Number(env.SETUP_MAX_RISK_PCT?.trim() || NaN);
  return {
    nearPct: numEnv(env, "SETUP_NEAR_PCT", 1, 0.05, 20),
    review: reviewCadence(env),
    reviewSeverity: sev === "low" || sev === "medium" ? sev : "high",
    maxFires: numEnv(env, "SETUP_MAX_FIRES", 2, 0, 20),
    windowMin: tfEnv(env, ["SETUP_WINDOW", "SETUP_WINDOW_MINUTES"], 360, 15, 10_080),
    maxRiskPct: Number.isFinite(cap) && cap > 0 ? Math.min(10, cap) : null,
    readMaxAgeMin: readMaxAgeMin(env),
    autoWithoutRead: (["dry", "approve", "auto"] as const).find((m) => m === env.SETUP_AUTO_WITHOUT_READ?.trim().toLowerCase()) ?? "approve",
    rules: rulesCfg(env),
    forcedMaxAgeMin: tfEnv(env, ["FORCED_MAX_AGE"], FORCED_MAX_AGE_DEFAULT_MIN, 15, 1440),
  };
}

export interface Wake { id: string; severity: Severity; text: string; detail: Record<string, unknown> }

export interface InboxDeps {
  kv: Kv;
  ctx: DeskCtx;
  cfg: InboxCfg;
  decider: Decider;
  /** The broker an account gets in a mode (modeBrokers below). */
  brokerFor: (mode: Exclude<AccountMode, "dry">, a: DeskAccount) => Broker;
  wake: (w: Wake) => Promise<boolean>;
  /** The trapped-side map for a coin as the watch last wrote it (forcedFromKv below); null with none. */
  forced: (coin: string) => Promise<ForcedFlow | null>;
  /** The perp market for a coin at signal time (hlPerp below); null when unreachable. */
  perp?: (coin: string) => Promise<PerpCtx | null>;
  /** calibrationScale (src/verdicts/calibration.ts) for a setup's tags (each tag a signal kind) and side: the lowest
   * in [0.25, 1], 1 without data. Absent: no scale. */
  calibration?: (setups: readonly string[], side: Side) => Promise<{ scale: number; note: string }>;
  /** The high and low a coin traded from `from` to now (hlRange below); null when unreachable. Absent: only the live
   * mid is checked against a setup's stop and invalidation level. */
  range?: (coin: string, from: number, now: number) => Promise<{ hi: number; lo: number } | null>;
  /** `--once`: read and decide nothing, write nothing. */
  inspect?: boolean;
  /** Dry desk: each preview also goes to the setups log (status dry), so a setup posted to the inbox shows with the
   * desk's other setups, on the main page and per account. */
  logPreviews?: boolean;
}

const RANGE_TTL_MS = 5 * 60_000;
const FIVE_M = 5 * 60_000;

/** Hyperliquid candles for the high and low since `from`: 5m bars over the last 3 days, 15m bars beyond (up to the
 * inbox's 30-day life). Bars that start before `from` are left out, so a level is never judged on what price did
 * before it was set; the live mid covers the bar in progress. One candle read per coin and bar size, reused 5 minutes. */
export function hlRange(fetchFn?: Fetch) {
  const cache = new Map<string, { at: number; from: number; bars: Array<{ t: number; h: number; l: number }> }>();
  return async (coin: string, from: number, now: number): Promise<{ hi: number; lo: number } | null> => {
    const span = Math.max(0, now - from);
    const interval = span <= 72 * 3_600_000 ? "5m" : "15m";
    const key = `${coin}:${interval}`;
    let hit = cache.get(key);
    if (!hit || now - hit.at >= RANGE_TTL_MS || hit.from > from) {
      const bars = await hlCandles(coin, interval, Math.ceil((span + FIVE_M) / 3_600_000) + 1, fetchFn, now);
      hit = { at: now, from, bars };
      cache.set(key, hit);
    }
    const inWindow = hit.bars.filter((b) => b.t >= from);
    if (!inWindow.length) return null;
    return { hi: Math.max(...inWindow.map((b) => b.h)), lo: Math.min(...inWindow.map((b) => b.l)) };
  };
}

/** A live setup whose stop or invalidation level has traded since its levels were set (deadBy in inbox.ts). */
async function deadNow(d: InboxDeps, s: ManualSetup, mid: number | undefined, now: number) {
  const r = d.range ? await d.range(s.coin, levelsSince(s), now).catch(() => null) : null;
  const hi = Math.max(r?.hi ?? 0, mid ?? 0);
  const lo = Math.min(r && r.lo > 0 ? r.lo : Infinity, mid && mid > 0 ? mid : Infinity);
  if (!(hi > 0) || !Number.isFinite(lo)) return null;
  return deadBy(s, { hi, lo });
}

/** Hyperliquid's asset context for one coin, read fresh (one call per trigger, never cached). */
export function hlPerp(now: () => number, fetchFn?: Fetch) {
  return async (coin: string): Promise<PerpCtx | null> => {
    const all = await hlContexts(fetchFn).catch(() => null);
    const c = all?.find((x) => x.coin === coin);
    if (!c || !(c.mark > 0)) return null;
    return {
      at: new Date(now()).toISOString(),
      fundingHourly: c.funding,
      oiUsd: Math.round(c.oi * c.mark),
      dayVolumeUsd: Math.round(c.dayNtlVlm),
      change24hPct: c.prevDayPx > 0 ? Number((((c.mark - c.prevDayPx) / c.prevDayPx) * 100).toFixed(2)) : null,
      premiumPct: c.oracle > 0 ? Number((((c.mark - c.oracle) / c.oracle) * 100).toFixed(3)) : null,
    };
  };
}

/** The last look before routing, at a price read after the decider answered: past the stop skips, a mark that ran
 * away from the trigger by more than nearPct holds (no chasing), no reward left to the first target skips. */
export function liveRecheck(s: ManualSetup, trig: { op: "above" | "below"; level: number } | null, mid: number, nearPct: number): { ok: true } | { ok: false; decision: "skip" | "hold"; reason: string } {
  if (!(mid > 0)) return { ok: false, decision: "hold", reason: "no live price at send time" };
  if (s.side === "long" ? mid <= s.stop : mid >= s.stop) return { ok: false, decision: "skip", reason: `live ${mid} is past the stop ${s.stop} at send time` };
  if (trig && !triggerMet(trig, mid) && pct(mid, trig.level) > nearPct) return { ok: false, decision: "hold", reason: `live ${mid} left the trigger ${trig.op} ${trig.level} by ${pct(mid, trig.level).toFixed(2)}% while deciding` };
  const rr = rrOf(s, mid);
  // No R:R cutoff here either: a low R:R only shrinks size when the ticket is sized; no reward at all skips.
  if (rr != null && rr <= 0) return { ok: false, decision: "skip", reason: `R:R from the live ${mid} is ${rr}: no reward to the first target` };
  return { ok: true };
}

/** Brokers per mode, behind the desk's own dry flag. The Propr ladder path reads the account's mode from the engine's
 * store (src/engine/modes.ts) on its own; here each mode is pinned for the one send: approve forces the approval queue,
 * auto lets the ladder send (setupBroker has already turned auto without a fresh read into approve), the live flags
 * unchanged. The pin rides on the trade context (TradeCtx.tradeMode), not on the environment. */
export function modeBrokers(d: Omit<BrokerDeps, "env"> & { env: Env }): InboxDeps["brokerFor"] {
  const base: ProprOps = d.propr ?? { placeLadder, proprClose, proprCancel, proprAccount };
  const pinned = (tradeMode: "approval" | "auto"): ProprOps => ({ ...base, placeLadder: (ctx, raw) => base.placeLadder({ ...ctx, tradeMode }, raw) });
  const approve = brokerFactory({ ...d, propr: pinned("approval") });
  const auto = brokerFactory({ ...d, propr: pinned("auto") });
  return (mode, a) => (mode === "approve" ? approve(a) : auto(a));
}

/** The trapped-side map from the desk's store, read fresh at each trigger. */
export const forcedFromKv = (kv: Kv) => async (coin: string): Promise<ForcedFlow | null> => (await readForcedMap(kv).catch(() => null))?.coins[coin] ?? null;

/** The queue item the watch turns into a routine wake. */
export function queueInboxWake(kv: Kv, now: () => number) {
  return async (w: Wake): Promise<boolean> => {
    const at = new Date(now()).toISOString();
    try {
      await appendItems(kv, [deskItem({ id: w.id, kind: "desk_wake", severity: w.severity, coin: (w.detail.coin as string) ?? "", at, text: w.text, detail: w.detail })], at);
      return true;
    } catch (e) {
      console.error("inbox wake not queued:", (e as Error).message);
      return false;
    }
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
const pct = (a: number, b: number) => (Math.abs(a - b) / b) * 100;

export function accountViews(ctx: DeskCtx, mids: Record<string, number>): AccountView[] {
  const states = ctx.book.states();
  return ctx.accounts.map((a) => {
    const s = states.find((x) => x.accountId === a.id);
    const rm = s ? room(a, s, mids) : null;
    return {
      id: a.id, label: a.label, platform: a.platform, broker: a.broker, enabled: a.enabled,
      balance: s?.balance ?? null, equity: s?.equity ?? null,
      room: rm ? { dailyUsd: rm.dailyUsd, floorUsd: rm.floorUsd, toTargetUsd: rm.toTargetUsd, binding: rm.binding } : null,
      openPositions: s?.positions.length ?? 0, pendingTickets: s?.pending.filter((t) => t.status === "sent").length ?? 0,
    };
  });
}

/** proposeOpen's input for a setup. A ladder sizes at its average entry and splits evenly across the rungs. */
/**
 * The order the desk proposes for a setup at the mark `mid`. Limit rungs the price already went through would fill at
 * once, which the entry guards refuse, so they are dropped and the rest keep resting; when every rung is through, the
 * entry goes in at market (the live re-check has already confirmed the mark is short of the stop and near the trigger).
 */
export function openIn(s: ManualSetup, accounts: string[] | null, why: string, now: number, mid = 0): OpenIn {
  const through = (p: number) => mid > 0 && (s.side === "long" ? p > mid * 1.0005 : p < mid * 0.9995);
  const resting = s.orderType === "limit" ? s.entries.filter((p) => !through(p)) : s.entries;
  const market = s.orderType === "market" || (s.entries.length > 0 && !resting.length);
  const rungs = market ? [] : resting;
  const ladder = rungs.length > 1 ? rungs.map((price) => ({ price, qtyFrac: 1 / rungs.length })) : undefined;
  const avg = rungs.length ? rungs.reduce((a, b) => a + b, 0) / rungs.length : undefined;
  const t = triggerOf(s);
  const note = market && s.orderType === "limit" ? " (the price went through every rung: at market)" : rungs.length < s.entries.length ? ` (${s.entries.length - rungs.length} rung(s) already through the mark dropped)` : "";
  why = why + note;
  return {
    coin: s.coin, side: s.side, orderType: market ? "market" : "limit", ...(avg != null ? { entry: Number(avg.toPrecision(8)) } : {}), ...(ladder ? { ladder } : {}),
    stop: s.stop, targets: s.targets, reason: `inbox ${s.id}: ${why} | ${s.rationale}`.slice(0, 480), setup: `inbox_${s.id}`,
    ...(accounts?.length ? { accounts } : {}),
    trigger: t ? `setup ${s.id}: price ${t.op} ${t.level}` : `setup ${s.id}: market`,
    ...(s.invalidation ? { invalidation: s.invalidation } : {}),
    ...(s.expiresAt ? { expiryMin: Math.max(10, Math.min(720, Math.round((Date.parse(s.expiresAt) - now) / 60_000))) } : {}),
  };
}

/** A broker that applies the setup's risk cap and the account's mode: dry builds and sends nothing. */
function setupBroker(d: InboxDeps, modes: Record<string, AccountMode>, capPct: number | null, hasRead: boolean) {
  return (a: DeskAccount): Broker => {
    const set = modeOf(modes, a.id);
    // auto sends only on the back of a fresh read; without one it falls back (approve by default)
    const mode: AccountMode = set === "auto" && !hasRead ? d.cfg.autoWithoutRead : set;
    const live = mode === "dry" ? null : d.brokerFor(mode, a);
    return {
      kind: a.broker,
      async send(t, acct, s, rm) {
        if (capPct != null && t.riskPct != null && t.riskPct > capPct) return { status: "refused", detail: `${t.id}: risk ${t.riskPct}% over the setup's cap ${capPct}%` };
        if (!live) return { status: "dry_run", detail: `${t.id}: ${acct.id} is in dry mode${mode !== set ? " (auto, no fresh read)" : ""}, nothing sent` };
        const r = await live.send(t, acct, s, rm);
        return { ...r, detail: `[${mode}${mode !== set ? `, auto without a fresh read` : ""}] ${r.detail}` };
      },
    };
  };
}

/** Sizing for every target account, nothing sent and nothing logged. */
async function preview(d: InboxDeps, s: ManualSetup): Promise<string[]> {
  const ctx: DeskCtx = {
    ...d.ctx,
    setups: d.logPreviews && !d.inspect ? d.ctx.setups : undefined,
    journal: () => {},
    entries: { today: () => d.ctx.entries.today(), reserve: () => true, release: () => {} },
    broker: (a) => ({ kind: a.broker, send: async (t) => ({ status: "dry_run", detail: `${t.id}: preview` }) }),
  };
  const out = await proposeOpen(ctx, openIn(s, s.accounts.length ? s.accounts : null, "preview", d.ctx.now()));
  return out.split("\n").map((l) => l.replace(/^(\S+): dry_run \S+: preview \| /, "$1: ")).slice(0, 10);
}

/** Compare-and-set one setup if it has not changed since `seen`. Returns the new setup, or null if it moved. */
async function commit(d: InboxDeps, id: string, seen: string, fn: (s: ManualSetup) => ManualSetup): Promise<ManualSetup | null> {
  return changeInbox(d.kv, d.ctx.now(), (doc) => {
    const i = doc.items.findIndex((x) => x.id === id);
    const cur = doc.items[i];
    if (!cur || cur.updatedAt !== seen) return { doc: null, out: null };
    const next = fn(cur);
    const items = doc.items.slice();
    items[i] = next;
    return { doc: { ...doc, items }, out: next };
  });
}

const ev = (s: ManualSetup, at: string, what: string): ManualSetup => ({ ...s, updatedAt: at, events: [...s.events, { at, by: "desk", what: what.slice(0, 300) }].slice(-60) });

const lastStateWrite = new WeakMap<Kv, number>();
/** The last review wake, as this process last read or wrote it in desk:inbox:state. Only the desk loop writes that key,
 * so it is read once per process (per store) and then kept here: no GET on every pass. */
const reviewWakeSeen = new WeakMap<Kv, string | null>();

/** The "waiting for trigger" line once per setup and reason, not every poll. */
const waitingSaid = new Map<string, string>();

/** One pass. Returns journal lines. Never throws for one setup's failure. */
export async function runInbox(d: InboxDeps, mids: Record<string, number>): Promise<string[]> {
  const now = d.ctx.now();
  const at = iso(now);
  const out: string[] = [];
  const doc = await readInboxIfMoved(d.kv);
  // Modes come from the engine's store (src/engine/modes.ts), read at every tick: a switch on the desk page counts at once.
  const modes = await readModes(d.kv);
  const views = accountViews(d.ctx, mids);
  if (!reviewWakeSeen.has(d.kv)) reviewWakeSeen.set(d.kv, (await readInboxState(d.kv)).lastReviewWakeAt);
  const st = { lastReviewWakeAt: reviewWakeSeen.get(d.kv) ?? null };

  for (const s of doc.items.filter((x) => LIVE_STATES.includes(x.state))) {
    try {
      const dead = await deadNow(d, s, mids[s.coin], now);
      if (dead) {
        const what = `retired: ${dead.why} ${dead.level} traded (${s.side === "long" ? "low" : "high"} ${dead.price}) before entry`;
        if (!d.inspect && (await commit(d, s.id, s.updatedAt, (x) => ev({ ...x, state: "cancelled", retired: { at, ...dead } }, at, what)))) out.push(`setup ${s.id} ${what}`);
        else if (d.inspect) out.push(`setup ${s.id} would be ${what} (inspect)`);
        continue;
      }
      if (s.expiresAt && Date.parse(s.expiresAt) <= now) {
        if (!d.inspect && (await commit(d, s.id, s.updatedAt, (x) => ev({ ...x, state: "expired" }, at, "expired")))) out.push(`setup ${s.id} expired`);
        continue;
      }
      if (s.needsPreview) {
        const lines = await preview(d, s).catch((e) => [`preview failed: ${(e as Error).message}`]);
        if (!d.inspect) await commit(d, s.id, s.updatedAt, (x) => ({ ...x, needsPreview: false, preview: { at, lines } }));
        out.push(`setup ${s.id} previewed: ${lines.join(" || ").slice(0, 300)}`);
        continue; // the next poll acts on the version just written
      }
      if (s.state !== "armed") continue;
      // The timing layer (src/desk/timing.ts): stale never goes on; armed waits for its trigger and never reaches the
      // decider, though the price may already be there.
      if (s.timingState?.state === "stale") continue;
      const mid = mids[s.coin] ?? 0;
      if (!(mid > 0)) continue;
      const trig = triggerOf(s);
      if (!triggerMet(trig, mid)) {
        if (trig && !s.nearWakeAt && pct(mid, trig.level) <= d.cfg.nearPct && !d.inspect) {
          const ok = await d.wake({
            id: `setup-near-${s.id}`, severity: "high",
            text: `Setup ${s.id} ${s.side} ${s.coin} is ${pct(mid, trig.level).toFixed(2)}% from its trigger (${trig.op} ${trig.level}, mark ${mid}): research it now and write a setup_read (verdict go/hold/skip, bias, confidence, size_mult, thesis) before it fires; the desk acts on that read.`,
            detail: { type: "setup_near", setupId: s.id, coin: s.coin, side: s.side, mid, trigger: trig },
          });
          if (ok) await commit(d, s.id, s.updatedAt, (x) => ev({ ...x, nearWakeAt: at }, at, `near trigger at ${mid}, routine woken`));
          out.push(`setup ${s.id} near trigger (${mid} vs ${trig.op} ${trig.level}), wake ${ok ? "queued" : "failed"}`);
        }
        continue;
      }
      if (!timingAllows(s)) {
        const why = s.timingState?.reason ?? "";
        if (waitingSaid.get(s.id) === why) continue;
        waitingSaid.set(s.id, why);
        if (waitingSaid.size > 500) waitingSaid.clear();
        out.push(`setup ${s.id} at its price trigger (${mid}), waiting for trigger: ${(s.timingState?.reason ?? "timing not read yet").replace(/^waiting for trigger: /, "")}`.slice(0, 400));
        continue;
      }
      if (s.decision?.holdUntil && Date.parse(s.decision.holdUntil) > now) continue;
      if (d.inspect) { out.push(`setup ${s.id} trigger met at ${mid} (inspect: not decided)`); continue; }

      const fires = doc.items.filter((x) => x.fired && now - Date.parse(x.fired.at) < d.cfg.windowMin * 60_000).length;
      if (fires >= d.cfg.maxFires) {
        await commit(d, s.id, s.updatedAt, (x) => ev({ ...x, state: "skipped", decision: { at, by: "guard", decision: "skip", reason: `${fires} setup(s) already fired in the last ${formatTimeframe(d.cfg.windowMin)} (max ${d.cfg.maxFires})`, accounts: null, holdUntil: null } }, at, "skipped by the max-fires window"));
        out.push(`setup ${s.id} skipped: max fires per window`);
        continue;
      }

      const targets = views.filter((a) => a.enabled && (!s.accounts.length || s.accounts.includes(a.id)));
      const radar = await d.ctx.market.radar().catch(() => null);
      const perp = d.perp ? await d.perp(s.coin).catch(() => null) : null;
      const forced = await d.forced(s.coin).catch(() => null);
      const input: DeciderInput = {
        version: 1, at, setup: s, trigger: trig,
        market: { coin: s.coin, mid, atr1h: radar?.features[s.coin]?.atr1h ?? null, rr: rrOf(s, mid), signals: (radar?.signals ?? []).filter((x) => !x.coin || x.coin === s.coin).slice(0, 12), idea: radar?.ideas.find((i) => i.coin === s.coin) ?? null, perp, forced },
        accounts: targets.map((a) => ({ ...a, mode: modeOf(modes, a.id) })),
        guards: { ...d.ctx.guards, maxFiresPerWindow: d.cfg.maxFires, windowMin: d.cfg.windowMin, firesInWindow: fires },
      };
      // Code's gates first, whichever decider is set: a refusal here is final and the decider is never asked.
      const crowd = crowdGate(s.coin, s.side, forced, now, d.cfg.forcedMaxAgeMin);
      const gate = codeGate(input, d.cfg.rules) ?? (crowd.ok ? null : { decision: "hold" as const, reason: crowd.reason, hold_minutes: d.cfg.rules.holdMin });
      const by = gate ? "code" : d.decider.name;
      let r = gate ?? (await d.decider.decide(input).catch((e) => ({ decision: "hold" as const, reason: `decider threw: ${String((e as Error).message).slice(0, 160)}`, hold_minutes: 15 }) as Awaited<ReturnType<Decider["decide"]>>));
      if (r.decision === "take" && crowd.ok) r = { ...r, reason: `${r.reason} [code: ${crowd.reason}]`.slice(0, 600) };
      let liveMid = 0;
      if (r.decision === "take") {
        const live = (await d.ctx.market.mids().catch(() => ({} as Record<string, number>)))[s.coin] ?? 0;
        liveMid = live;
        const chk = liveRecheck(s, trig, live, d.cfg.nearPct);
        if (!chk.ok) r = { decision: chk.decision, reason: `${by} took (${r.reason.slice(0, 200)}), but ${chk.reason}`, ...(chk.decision === "hold" ? { hold_minutes: 15 } : {}) };
      }
      const pick = r.accounts?.length ? r.accounts.filter((id) => targets.some((a) => a.id === id)) : null;
      const decision = { at, by, decision: r.decision, reason: r.reason, accounts: pick, holdUntil: r.decision === "hold" ? iso(now + (r.hold_minutes ?? 15) * 60_000) : null };

      if (r.decision === "hold") {
        await commit(d, s.id, s.updatedAt, (x) => ev({ ...x, decision }, at, `decider (${by}) holds: ${r.reason}`));
        // A code gate waits on the market, not on research: no wake for a read that cannot change it.
        if (!gate) await d.wake({ id: `setup-hold-${s.id}-${now}`, severity: "high", text: `Setup ${s.id} ${s.side} ${s.coin} hit its trigger at ${mid}; the ${by} decider holds it until ${decision.holdUntil}: ${r.reason}. Write a fresh setup_read (go, hold or skip) so the desk can act.`, detail: { type: "setup_hold", setupId: s.id, coin: s.coin, mid, reason: r.reason } });
        out.push(`setup ${s.id} held by the ${by} decider: ${r.reason}`);
        continue;
      }
      if (r.decision === "skip") {
        await commit(d, s.id, s.updatedAt, (x) => ev({ ...x, state: "skipped", decision }, at, `decider (${by}) skips: ${r.reason}`));
        out.push(`setup ${s.id} skipped by the ${by} decider: ${r.reason}`);
        continue;
      }
      // take: mark fired first, so a lost race or a restart never routes it twice
      const marked = await commit(d, s.id, s.updatedAt, (x) => ev({ ...x, state: "fired", decision, fired: { at, lines: ["routing"] } }, at, `decider (${by}) takes: ${r.reason}`));
      if (!marked) { out.push(`setup ${s.id} changed under the decision; not routed`); continue; }
      const cap = [s.maxRiskPct, d.cfg.maxRiskPct].filter((x): x is number => x != null);
      const read = freshRead(s, now, d.cfg.readMaxAgeMin);
      // calibration shrinks only: min(risk_scale, read.size_mult, calibrationScale), never above 1
      const cal = d.calibration ? await d.calibration(s.tags, s.side).catch(() => ({ scale: 1, note: "" })) : { scale: 1, note: "" };
      const scales = [r.risk_scale, read?.sizeMult, cal.scale].filter((x): x is number => x != null && x > 0 && x < 1);
      const ctx: DeskCtx = { ...d.ctx, broker: setupBroker(d, modes, cap.length ? Math.min(...cap) : null, read != null) };
      const oin = openIn(s, pick ?? (s.accounts.length ? s.accounts : null), `${d.decider.name} take: ${r.reason}`, now, liveMid || mid);
      if (scales.length) oin.riskScale = Math.max(0.1, Math.min(...scales));
      const res = await proposeOpen(ctx, oin).catch((e) => `routing failed: ${(e as Error).message}`);
      const lines = [...(cal.note ? [cal.note] : []), ...res.split("\n")].slice(0, 10);
      await commit(d, s.id, marked.updatedAt, (x) => ev({ ...x, fired: { at, lines } }, at, `routed: ${lines.join(" || ")}`));
      await d.wake({ id: `setup-fired-${s.id}`, severity: "high", text: `Setup ${s.id} ${s.side} ${s.coin} fired at ${mid} (${d.decider.name}: ${r.reason}). ${lines.join(" | ")}`.slice(0, 900), detail: { type: "setup_fired", setupId: s.id, coin: s.coin, mid, lines } });
      out.push(`setup ${s.id} fired: ${lines.join(" || ")}`);
    } catch (e) {
      out.push(`setup ${s.id}: ${(e as Error).message}`);
    }
  }

  if (d.inspect) return out;
  // cadence wake for the routine, any hour; nothing live, nothing to review (the scan's own wake covers new ideas)
  const live = doc.items.filter((x) => LIVE_STATES.includes(x.state) || x.state === "open");
  const wakeDue = live.length > 0 && reviewDue(d.cfg.review, now, st.lastReviewWakeAt ? Date.parse(st.lastReviewWakeAt) : null);
  let lastReviewWakeAt = st.lastReviewWakeAt;
  if (wakeDue) {
    const list = live.slice(0, 12).map((x) => `${x.id} ${x.state} ${x.side} ${x.coin}${x.annotations.length ? ` (${x.annotations.length} notes)` : ""}`).join("; ");
    const ok = await d.wake({
      id: `setup-review-${now}`, severity: d.cfg.reviewSeverity,
      text: `Setup review (${describeCadence(d.cfg.review)}): ${live.length} live or open: ${list}. Research each one and write a fresh setup_read (verdict, bias, confidence, size_mult, thesis; annotations for the detail), and submit new setups worth watching.`,
      detail: { type: "setup_review", setups: live.map((x) => x.id) },
    });
    if (ok) {
      lastReviewWakeAt = at;
      reviewWakeSeen.set(d.kv, at);
    }
    out.push(`setup review wake ${ok ? "queued" : "failed"}`);
  }
  if (wakeDue || now - (lastStateWrite.get(d.kv) ?? 0) >= 300_000) {
    lastStateWrite.set(d.kv, now);
    await d.kv.set(INBOX_STATE_KEY, { at, accounts: views, lastReviewWakeAt });
  }
  return out;
}
