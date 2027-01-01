// The algo runner: every few seconds it brings each running algo's orders in line with what src/algo/plan.ts wants now.
//
// Nothing here is a second way to trade. Each clip of an entry is the whole trade evaluated again by the engine on the
// account as it is, less what the algo holds already, cut to the clip, and sent by the engine's executor: same lock, same
// checks, same gateway, with the clip's own stop in its group. A reduce-only clip goes down the reduce lane, as a close does.
//
// It survives a restart: a clip is stored before it is sent, under an id worked out from the algo and the clip's number. On
// the next tick, in this process or another, the account is asked for that id; nothing new goes out until it is settled.
//
// It never adjusts a position it did not make: when the account holds something other than what its clips filled (the stop
// went, a target went, a hand closed it), the algo ends.
import type { KeyGate } from "../agent/key-limits.ts";
import { audit } from "../core/auth.ts";
import { engineDeps } from "../core/ladder.ts";
import type { TradeCtx } from "../core/propr.ts";
import type { DeskAccount } from "../desk/types.ts";
import { entryGate } from "../desk/windows.ts";
import { evaluate } from "../engine/engine.ts";
import { withEntryLock } from "../engine/entrylock.ts";
import { executeDecision } from "../engine/executor.ts";
import { resolveAccounts } from "../engine/fresh.ts";
import { modeOf, readModes } from "../engine/modes.ts";
import { clipId, slices } from "../engine/orders.ts";
import { peersOf, type Redecision } from "../engine/redecide.ts";
import { sizeIntent } from "../engine/size.ts";
import type { AcceptedDecision, AccountSnapshot, CheckResult, Intent } from "../engine/types.ts";
import { LockBusy, accountLock } from "../exec/lock.ts";
import { coinOf, isEntry, isOpen, reduces, restingGroups } from "../exec/match.ts";
import { tradeClient } from "../exec/client.ts";
import { scrub, type ProprClient, type ProprOrderRequest } from "../exec/propr.ts";
import { ulid } from "../exec/ulid.ts";
import { fetchDeskSettings, mergeSettings } from "../feed.ts";
import { loadEvents, type CalEvent } from "../intel/events.ts";
import type { Kv } from "../journal/store.ts";
import { mapMaxAge, readMarket } from "../market-read.ts";
import { SendUnsure, notTaken, statusOf, submitReduce } from "../orders/send.ts";
import { floorQty } from "../orders/sizing.ts";
import { switchesFromEnv } from "../orders/state.ts";
import { hlBook, hlCandles } from "../sources/hyperliquid.ts";
import { appendItems, deskItem } from "../watch/queue.ts";
import { CLIP_MS, OVERTIME_MS, accrue, durationMs, minQtyOf, step, sweepIndex, trailPx, type Look, type Progress, type Step } from "./plan.ts";
import { activeAlgos, askedToStop, endAlgo, saveAlgo, wish, type Algo, type Clip, type Ended } from "./store.ts";

type Row = Record<string, unknown>;
type Pos = { qty: number; entry: number; positionId?: string };
const MIN = 60_000;
/** A clip the account does not show after this long was not taken. */
const LOST_MS = 2 * MIN;
/** The venue's refusals in a row that end an algo. */
export const MAX_REJECTS = 5;
/** A resting clip is not moved sooner than this, and later once an algo has sent many: Propr has no amend, so each move is a cancel and an order. */
const MOVE_MS = 5_000;
const MOVE_SLOW_MS = 30_000;
const SLOW_AFTER = 60;
/** Clips an algo may send in all. */
export const MAX_CLIPS = 600;
/** Separate stops left on a position before they are folded into one. */
const STOPS_KEPT = 5;
const LOOK_MS = 30_000;
/** Propr's positions can trail its fills: a difference counts only once it has lasted this long. */
const LAG_MS = 8_000;
/** A resting order that is gone this soon after its send was turned down by the venue, not cancelled by someone. */
const CROSSED_MS = 4_000;

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const msg = (e: unknown) => scrub(e instanceof Error ? e.message : String(e));
const round = (x: number) => Math.round(x * 1e8) / 1e8;

export interface RunnerOptions {
  /** Where the audit log is: the real store, for paper too. */
  auditKv: Kv;
  /** Whether a key's algos may still open positions. */
  barred?: KeyGate;
  /** The event calendar, kept between passes; left out, it is read for each clip. */
  events?: () => Promise<CalEvent[]>;
  log?: (m: string) => void;
}

/** One pass over the running algos of a context (the real accounts, or paper). Returns how many it looked at. */
export async function tickAlgos(ctx0: TradeCtx, o: RunnerOptions): Promise<number> {
  const algos = await activeAlgos(ctx0.kv);
  if (!algos.length) return 0;
  const settings = await fetchDeskSettings(ctx0.kv);
  if (!settings.readable) throw new Error(`desk ${settings.note}: algos wait until the pause can be read`);
  const ctx = { ...ctx0, env: mergeSettings(ctx0.env, settings.env) };
  for (const a of algos) {
    const w = new Worker(ctx, o, structuredClone(a));
    try {
      await w.run();
    } catch (e) {
      // Whatever it was, the state saved so far stands and the next tick starts from the account.
      o.log?.(`algo ${a.id} (${a.spec.type} ${a.coin}): ${msg(e)}`);
      w.a.note = msg(e).slice(0, 300);
      await w.save().catch(() => {});
    }
  }
  return algos.length;
}

/** An account without what the algo itself has on it, so the whole trade can be judged again as if it were new. */
export function withoutOwn(s: AccountSnapshot, a: Algo, now: number): AccountSnapshot {
  const day = (t: number | undefined) => t != null && Math.floor(t / 86_400_000) === Math.floor(now / 86_400_000);
  // Its own resting clip is off the book before another goes out, so anything that rests on the coin is someone else's.
  const today = day(a.orderedAt) ? 1 : 0;
  const guarded = today || day(a.firstFillAt) ? 1 : 0;
  return {
    ...s,
    positions: a.filled ? s.positions.filter((p) => p.coin !== a.coin || p.side !== a.side) : s.positions,
    entriesToday: Math.max(0, s.entriesToday - today),
    ...(s.guard ? { guard: { ...s.guard, entriesToday: Math.max(0, s.guard.entriesToday - guarded) } } : {}),
  };
}

/** How much more the algo may buy at `px`: what the risk the engine allows the whole trade leaves after the risk it holds, under the same notional ceiling. */
export function roomFor(a: Pick<Algo, "qty" | "filled" | "cost">, whole: { riskUsd: number; stop: number; ceilingUsd: number | null }, side: "long" | "short", px: number): number {
  const s = side === "long" ? 1 : -1;
  const per = s * (px - whole.stop);
  if (!(per > 0)) return 0;
  const held = a.filled > 0 ? Math.max(0, s * (a.cost / a.filled - whole.stop)) * a.filled : 0;
  return Math.max(0, Math.min(a.qty - a.filled, (whole.riskUsd - held) / per, whole.ceilingUsd == null ? Infinity : whole.ceilingUsd / px - a.filled));
}

class Worker {
  readonly now: () => number;
  readonly client: ProprClient;
  readonly seen: Algo["want"];
  readonly buy: boolean;
  #rows: Row[] = [];
  #outside = false;
  /** Stops whose entry ended without a fill. */
  #orphans: string[] = [];

  constructor(
    readonly ctx: TradeCtx,
    readonly o: RunnerOptions,
    readonly a: Algo,
  ) {
    this.now = ctx.now ?? Date.now;
    this.seen = a.want;
    this.buy = (a.side === "long") !== a.reduce;
    const client = tradeClient(ctx.env, ctx.fetch ?? fetch, ctx.kv);
    if (!client) throw new Error("no trading key is set on the server (Propr or Hyperliquid)");
    this.client = client;
  }

  save() {
    this.a.updatedAt = this.now();
    return saveAlgo(this.ctx.kv, this.a, this.seen);
  }

  async run(): Promise<void> {
    const { a } = this;
    const now = this.now();
    if (a.want === "cancel") return this.end("cancelled", a.wantWhy ?? "cancelled");
    const barred = this.barred();
    if (barred?.over) return this.end("cancelled", barred.why);
    if (a.want === "pause" && a.status !== "paused") {
      // Stored before its order is pulled: a pull that fails is tried again, and nothing new goes out.
      a.heldFrom = a.status;
      a.status = "paused";
      a.pausedAt = now;
      a.note = "paused";
      await this.save();
    }
    if (a.want === "run" && a.status === "paused") {
      a.startedAt += now - (a.pausedAt ?? now);
      a.status = a.heldFrom ?? "running";
      delete a.pausedAt;
      delete a.heldFrom;
    }
    if (a.status === "paused") {
      if (a.live.length && (await this.pull()) === "ended") return;
      // The position it holds so far still needs its stop.
      if (now >= a.nextAt) {
        a.nextAt = now + LOOK_MS;
        await this.look();
      }
      return this.save();
    }

    const book = await hlBook(a.coin, this.ctx.fetch);
    const bid = book.bids[0]?.px, ask = book.asks[0]?.px;
    if (!(bid && ask)) throw new Error(`${a.coin} has no two-sided book now`);
    const mid = (bid + ask) / 2;
    if (a.status === "waiting" && !(await this.triggered(mid, now))) return this.save();

    // What stops an order from going out also takes the resting one off.
    const stopped = await this.stopped();
    if (stopped) {
      if (!a.reduce && now - a.startedAt > (a.spec.type === "market" ? 0 : durationMs(a.spec)) + OVERTIME_MS) return this.end("ended", `time ran out while ${stopped}`);
      await this.hold(stopped);
      return this.save();
    }

    let pos = await this.look();
    if (pos === "ended") return;
    if (this.unsettled()) {
      a.note = "waiting for the venue to show the last order";
      return this.save();
    }
    if (a.rejects >= MAX_REJECTS && a.reduce) {
      // An exit is never given up while the position is open: it says so, waits a moment and goes on.
      a.rejects = 0;
      a.nextAt = now + CLIP_MS;
      await this.tell("high", `the venue refused ${MAX_REJECTS} exit orders in a row (${a.note}); the position is still open and it is tried again`);
    }
    if (a.rejects >= MAX_REJECTS) return this.end("error", `the venue refused ${MAX_REJECTS} orders in a row: ${a.note}`);
    if (a.n >= MAX_CLIPS) return this.end("ended", `${MAX_CLIPS} orders sent, the most one algo may`);
    if (a.spec.type === "pov") await this.volume(now, bid, ask);

    if (a.odd) {
      a.note = "waiting for the account to show the last fill";
      return this.save();
    }

    for (let i = 0; i < 3; i++) {
      const rest = a.live.find((c) => c.rest);
      const l: Look = { now, bid, ask, szDecimals: a.szDecimals, minUsd: a.minUsd, resting: rest ? { px: rest.px, left: round(rest.qty - rest.filled) } : null };
      const st = step(this.progress(pos), l);
      if (st.done) return this.end(st.done.startsWith("filled") ? "filled" : "ended", st.done);
      a.note = st.note ?? "working";
      const wait = now < a.nextAt;
      if (st.take && !wait) {
        if (rest) {
          if ((pos = await this.pull()) === "ended") return;
          if (a.odd) break;
          continue;
        }
        a.sweeps = Math.max(a.sweeps, sweepIndex(this.progress(pos), now));
        return this.take(st.take, mid);
      }
      if (rest && this.holds(st, l)) break;
      if (rest && st.rest && now - a.lastSendAt < (a.n > SLOW_AFTER ? MOVE_SLOW_MS : MOVE_MS)) break;
      if (rest) {
        if ((pos = await this.pull()) === "ended") return;
        if (a.odd) break;
        continue;
      }
      if (st.rest && !wait) {
        a.issued++;
        if ((await this.send({ ...st.rest, rest: true }, mid)) === "ended" || (await this.look()) === "ended") return;
      }
      break;
    }
    await this.save();
  }

  /** An order whose outcome is not known yet: nothing else goes out until it is, or it would be sent twice. */
  unsettled(): boolean {
    return this.a.live.some((c) => !c.orderId || !c.rest);
  }

  progress(pos: Pos | null): Progress {
    const { a } = this;
    // A reduce-only algo never works more than is held, so it can never flip the position.
    const qty = a.reduce ? Math.min(a.qty, round(a.filled + (pos?.qty ?? 0))) : a.qty;
    return { id: a.id, spec: a.spec, buy: this.buy, qty, filled: a.filled, startedAt: a.startedAt, sweeps: a.sweeps, issued: a.issued, owed: a.owed, owedBefore: a.owedBefore, exit: a.reduce };
  }

  /** The resting clip already is what is wanted. */
  holds(st: Step, l: Look): boolean {
    return !!st.rest && Math.abs(st.rest.px - l.resting!.px) < 1e-9 && Math.abs(st.rest.qty - l.resting!.left) < minQtyOf(l) / 2;
  }

  async take(t: NonNullable<Step["take"]>, mid: number): Promise<void> {
    for (let k = 0; k < t.times; k++) {
      this.a.issued++;
      const went = await this.send({ qty: Math.min(t.qty, round(this.a.qty - this.a.filled)), px: t.px, tif: "IOC", rest: false }, mid);
      if (went === "ended" || (await this.look()) === "ended") return;
      if (!went || this.unsettled() || this.a.odd) break;
    }
    await this.save();
  }

  /** What the key that started it may no longer do. An exit goes on, and so does what the owner approved. */
  barred() {
    return this.a.reduce || this.a.approved ? null : (this.o.barred?.(this.a.by.keyId) ?? null);
  }

  /** Why nothing may be sent now, besides the checks: the switches and the account's mode, as the executor reads them. */
  async stopped(): Promise<string | null> {
    const sw = switchesFromEnv(this.ctx.env);
    if (!sw.tradingEnabled) return "TRADING_ENABLED is not true";
    // The kill switch stops entries. An exit goes on, as a close does.
    if (sw.killed && !this.a.reduce) return "kill switch on (PROPR_KILL, or the desk is paused)";
    const barred = this.barred();
    if (barred) return barred.why;
    const m = modeOf(await readModes(this.ctx.kv), this.a.accountId);
    return m === "auto" || (this.a.approved && m === "approve") ? null : `the account is in ${m} mode`;
  }

  /** Off the book, and nothing new, until the reason goes away. */
  async hold(why: string): Promise<void> {
    if (this.a.live.length) await this.pull();
    this.a.note = `waiting: ${why}`;
  }

  /** A trigger or a trailing stop: true once the price is there. */
  async triggered(mid: number, now: number): Promise<boolean> {
    const { a } = this;
    const long = a.side === "long";
    if (now >= a.nextAt) {
      a.nextAt = now + LOOK_MS;
      if (a.reduce && !(await this.position())) {
        await this.end("ended", "the position is closed");
        return false;
      }
    }
    let at = a.spec.trigger?.px;
    let above = a.spec.trigger?.above;
    if (a.spec.trail) {
      a.peak = a.peak == null ? mid : long ? Math.max(a.peak, mid) : Math.min(a.peak, mid);
      at = trailPx(a.spec.trail, a.peak, long);
      above = !long;
    }
    if (!(above ? mid >= at! : mid <= at!)) {
      a.note = `waits for ${round(at!)}`;
      return false;
    }
    if (a.spec.trail) {
      // It closes the whole position, whatever was added or taken off since it was set.
      const pos = await this.position();
      if (pos) a.qty = pos.qty;
    }
    a.status = "running";
    a.startedAt = now;
    a.nextAt = 0;
    await this.tell("medium", `triggered at ${mid}`);
    await this.save();
    return true;
  }

  async volume(now: number, bid: number, ask: number): Promise<void> {
    const { a } = this;
    const m = Math.floor(now / MIN) * MIN - MIN;
    if (a.minute === m) return;
    const bar = (await hlCandles(a.coin, "1m", 0.1, this.ctx.fetch, now).catch(() => [])).find((b) => b.t === m);
    if (!bar) return;
    const before = a.owed;
    // The minute it started in was not its to trade.
    if (m + MIN > a.startedAt) a.owed = accrue(this.progress(null), { h: bar.h, l: bar.l, v: bar.v ?? 0 }, minQtyOf({ bid, ask, szDecimals: a.szDecimals, minUsd: a.minUsd }));
    a.owedBefore = Math.min(before, a.owed);
    a.minute = m;
  }

  // ---------- the account ----------

  async position(): Promise<Pos | null> {
    const p = (await this.client.positions(this.a.proprId)).find((x) => String(x.base ?? x.asset).toUpperCase() === this.a.coin && (x.positionSide === "short" ? "short" : "long") === this.a.side && num(x.quantity) !== 0);
    return p ? { qty: Math.abs(num(p.quantity)), entry: num(p.entryPrice), ...(p.positionId ? { positionId: String(p.positionId) } : {}) } : null;
  }

  /** Read the account, count what filled, check the position is ours and has its stop. */
  async look(): Promise<Pos | null | "ended"> {
    const { a } = this;
    this.#rows = await this.client.recentOrders(a.proprId);
    const ids = new Set(this.#rows.map((r) => String(r.orderId)));
    const wanted = [...a.stops, ...a.live.flatMap((c) => (c.orderId ? [c.orderId] : []))];
    if (wanted.some((id) => !ids.has(id))) this.#rows.push(...(await this.client.workingOrders(a.proprId)).filter((r) => !ids.has(String(r.orderId))));
    // A clip that is neither recent nor working ended long ago: the whole list says how.
    const known = new Set(this.#rows.map((r) => String(r.intentId)));
    if (a.live.some((c) => c.orderId && !known.has(c.intentId))) this.#rows = await this.client.orders(a.proprId);
    await this.counted();
    const pos = await this.position();
    if (this.#outside) {
      const why = "its order was cancelled outside the algo";
      // Stored first: should ending it fail now, the next pass still ends it.
      await wish(this.ctx.kv, a.id, "cancel", why);
      await this.end("ended", why);
      return "ended";
    }
    const held = pos?.qty ?? 0;
    if (a.reduce) {
      if (held) return pos;
      await this.end(a.filled >= a.qty * 0.999 ? "filled" : "ended", "the position is closed");
      return "ended";
    }
    const off = Math.abs(held - a.filled) > 1.5 * 10 ** -a.szDecimals;
    a.odd = off ? a.odd || this.now() : 0;
    if (off && this.now() - a.odd >= LAG_MS) {
      await this.end("ended", held < a.filled ? "the position was closed or cut outside the algo (its stop, or by hand)" : "the account holds more than this algo bought: something else trades the coin");
      return "ended";
    }
    if (!off && held) await this.protect(pos!, false);
    return pos;
  }

  /** Count what filled, store it, and take off the stops that cover nothing. */
  async counted(): Promise<void> {
    this.settle();
    await this.save();
    for (const id of this.#orphans.splice(0)) await this.client.cancelOrder(this.a.proprId, id);
  }

  settle(): void {
    const { a } = this;
    const now = this.now();
    a.live = a.live.filter((c) => {
      const r = this.#rows.find((x) => String(x.intentId) === c.intentId);
      if (!r) return c.orderId != null || now - c.sentAt < LOST_MS;
      c.orderId = String(r.orderId);
      if (r.status !== "rejected") a.orderedAt = c.sentAt;
      const stop = a.reduce ? undefined : this.#rows.find((x) => String(x.intentId) === this.idOf(c.n, "stop"));
      if (stop) c.stopId = String(stop.orderId);
      const done = Math.max(c.filled, Math.abs(num(r.cumulativeQuantity)) || (r.status === "filled" ? c.qty : 0));
      const more = round(done - c.filled);
      if (more > 0) {
        a.filled = round(a.filled + more);
        a.cost += more * (num(r.averageFillPrice) || c.px);
        a.lastFillAt = now;
        a.firstFillAt ??= now;
        // A new fill may take its own moment to show.
        if (a.odd) a.odd = now;
        a.rejects = 0;
        c.filled = done;
      }
      if (isOpen(r)) return true;
      if (done > 0 && c.stopId) a.stops.push(c.stopId);
      else if (stop && isOpen(stop)) this.#orphans.push(String(stop.orderId));
      // A post-only order that would have crossed may come back rejected, or cancelled at once.
      // The venue's own times say so when it gives them: the loop may see it a few passes later.
      const lived = Date.parse(String(r.updatedAt ?? "")) - Date.parse(String(r.createdAt ?? ""));
      const crossed = c.rest && a.spec.type !== "iceberg" && a.spec.type !== "limit" && !c.pulled && r.status !== "filled" && (Number.isFinite(lived) ? lived : now - c.sentAt - 2 * MOVE_MS) < CROSSED_MS;
      if (!done && (r.status === "rejected" || crossed) && a.spec.type !== "swarm") {
        a.rejects++;
        a.note = "the venue rejected the order";
      } else if (!done && !c.rest && a.spec.type === "market") a.rejects++;
      else if (c.rest && !c.pulled && r.status !== "filled" && r.status !== "rejected") this.#outside = true;
      return false;
    });
  }

  /** Cancel what rests and count what it filled on the way out. */
  async pull(): Promise<Pos | null | "ended"> {
    const rest = this.a.live.filter((c) => c.orderId);
    for (const c of rest) c.pulled = true;
    if (rest.length) await this.save();
    for (const c of rest) await this.client.cancelOrder(this.a.proprId, c.orderId!);
    return this.look();
  }

  /** Every filled part of the position has a working stop; many small ones become one. `last`: the targets go on too. */
  async protect(pos: Pos, last: boolean): Promise<void> {
    const { a } = this;
    const long = a.side === "long";
    const working = () => new Map(this.#rows.filter(isOpen).map((r) => [String(r.orderId), r]));
    let open = working();
    const groups = () => restingGroups(this.#rows);
    // Any stop on the position counts, as long as it is no looser than the trade's: the guard, or a hand, may have moved it.
    const covered = (g = groups()) =>
      [...open.values()]
        .filter((r) => String(r.type).startsWith("stop") && reduces(r, { coin: a.coin, side: a.side, positionId: pos.positionId }) && !g.has(r.orderGroupId) && (long ? num(r.triggerPrice) >= a.decision!.stop * (1 - 1e-9) : num(r.triggerPrice) <= a.decision!.stop * (1 + 1e-9)))
        .reduce((t, r) => t + (r.closePosition === true ? Infinity : num(r.quantity)), 0);
    // A clip still resting covers its own partial fill, as long as its stop is there.
    const own = a.live.reduce((t, c) => t + (c.stopId && open.has(c.stopId) ? c.filled : 0), 0);
    const need = floorQty(round(pos.qty - own), a.szDecimals);
    let cover = covered();
    if (cover < need * 0.999) {
      // Not among the latest orders: ask for every one still working before calling it bare.
      const ids = new Set(this.#rows.map((r) => String(r.orderId)));
      this.#rows.push(...(await this.client.workingOrders(a.proprId)).filter((r) => !ids.has(String(r.orderId))));
      open = working();
      cover = covered();
    }
    a.stops = a.stops.filter((id) => open.has(id));
    const targets = last ? a.decision!.targets : [];
    // Stops are only put together when the account shows all that filled: a stale read would make one too small.
    const whole = pos.qty >= a.filled * 0.999;
    const fold = need > 0 && (cover < need * 0.999 || (whole && (a.stops.length > STOPS_KEPT || (last && a.stops.length > 1))));
    if (!fold && !targets.length) return;
    a.folds++;
    await this.save();
    const exit = (role: string, type: "stop_market" | "take_profit_market", qty: number, px: number): ProprOrderRequest => ({
      accountId: a.proprId, intentId: ulid(a.createdAt, `${a.proprId}:${a.id}:${role}:${a.folds}`), exchange: "hyperliquid", type, side: long ? "sell" : "buy", positionSide: a.side, productType: "perp",
      timeInForce: "GTC", asset: a.coin, base: a.coin, quote: "USDC", quantity: String(qty), triggerPrice: String(px), reduceOnly: true, closePosition: false,
    });
    try {
      await accountLock(
        this.ctx.env,
        async () => {
          const one = async (req: ProprOrderRequest): Promise<string> => {
            const r = await submitReduce(this.client, a.proprId, { orders: [req] });
            const st = statusOf(r, req.intentId);
            if (st == null || notTaken(st)) throw new Error(`${req.type} at ${req.triggerPrice}: ${st ?? "not answered"}`);
            return String(r.rows.find((x) => x.intentId === req.intentId)?.orderId ?? r.rows[0]?.orderId);
          };
          if (fold) {
            // The new stop works before an old one goes.
            const id = await one(exit("stop", "stop_market", need, a.decision!.stop));
            const old = a.stops;
            a.stops = [id];
            await this.save();
            if (whole) for (const x of old) await this.client.cancelOrder(a.proprId, x);
            else a.stops = [id, ...old];
          }
          const parts = slices(floorQty(pos.qty, a.szDecimals), targets.length, a.szDecimals);
          for (const [i, q] of parts.entries()) if (q > 0) await one(exit(`tp${i}`, "take_profit_market", q, targets[i]!));
        },
        { kv: this.ctx.kv, reduce: true, accountId: a.proprId },
      );
      delete a.alarmed;
    } catch (e) {
      if (!a.alarmed) {
        a.alarmed = true;
        await this.tell("high", cover < need * 0.999 ? `PROTECT ${a.coin}: ${need} held, stops for ${cover}, and the new stop failed (${msg(e)}); it is tried again` : `its stop is in place, but an exit order failed (${msg(e)})`);
      }
      // Short of a stop: nothing else happens until there is one. A target that failed only leaves the stop.
      if (cover < need * 0.999) throw e;
    }
  }

  // ---------- sending ----------

  idOf(n: number, role: "entry" | "stop") {
    return clipId(this.a.proprId, { algo: this.a.id, n, tif: "GTC", price: 0, idAt: this.a.createdAt }, role);
  }

  /** Send one clip. False when it did not go, or might not have; "ended" when its stop was refused, which ends the algo. */
  async send(c: { qty: number; px: number; tif: "GTX" | "GTC" | "IOC"; rest: boolean }, mid: number): Promise<boolean | "ended"> {
    const { a } = this;
    const t0 = Date.now();
    const n = a.n++;
    const clip: Clip = { n, intentId: this.idOf(n, "entry"), qty: c.qty, px: c.px, rest: c.rest, sentAt: this.now(), filled: 0 };
    a.live.push(clip);
    a.lastSendAt = this.now();
    await this.save();
    const drop = () => void (a.live = a.live.filter((x) => x !== clip));
    let out: { status: string; reasons: string[]; order_ids?: string[] };
    try {
      out = a.reduce ? await this.sendExit(c, n) : await this.sendEntry(c, n, mid, clip);
    } catch (e) {
      out = e instanceof SendUnsure ? { status: "unsure", reasons: [msg(e)] } : { status: "refused", reasons: [msg(e)] };
    }
    if (out.status === "refused") {
      drop();
      a.nextAt = this.now() + CLIP_MS;
      a.note = `waiting: ${out.reasons.join("; ")}`.slice(0, 300);
    } else if (out.status === "rejected") {
      // The venue answered no: there is no order to look for.
      drop();
      a.rejects++;
      a.note = out.reasons.join("; ").slice(0, 300);
    }
    await this.save();
    await audit(this.o.auditKv, {
      at: new Date(this.now()).toISOString(), key_id: a.by.keyId ?? null, key_name: a.by.name, via: "algo", tool: "algo_clip",
      args: { algo: a.id, type: a.spec.type, clip: n, account: a.accountId, symbol: a.coin, side: this.buy ? "buy" : "sell", reduce_only: a.reduce, qty: clip.qty, price: c.px, tif: c.tif }, ok: out.status === "placed", status: out.status === "placed" ? 200 : 422, result: out, ms: Date.now() - t0,
    });
    if (out.status === "stop_refused") {
      const why = `the venue refused the stop of a clip: ${out.reasons.join("; ")}`.slice(0, 400);
      await wish(this.ctx.kv, a.id, "cancel", why);
      await this.end("error", why);
      return "ended";
    }
    return out.status === "placed";
  }

  async sendExit(c: { qty: number; px: number; tif: "GTX" | "GTC" | "IOC" }, n: number): Promise<{ status: string; reasons: string[]; order_ids?: string[] }> {
    const { a } = this;
    const order: ProprOrderRequest = {
      accountId: a.proprId, intentId: this.idOf(n, "entry"), exchange: "hyperliquid", type: "limit", side: this.buy ? "buy" : "sell", positionSide: a.side, productType: "perp", timeInForce: c.tif, asset: a.coin, base: a.coin, quote: "USDC",
      quantity: String(floorQty(c.qty, a.szDecimals)), price: String(c.px), reduceOnly: true, closePosition: false,
    };
    try {
      const go = async () => ((await askedToStop(this.ctx.kv, a.id)) ? null : submitReduce(this.client, a.proprId, { orders: [order] }));
      const sent = await accountLock(this.ctx.env, go, { kv: this.ctx.kv, reduce: true, accountId: a.proprId });
      if (!sent) return { status: "refused", reasons: ["it was asked to stop"] };
      return { status: "placed", reasons: [], order_ids: sent.rows.flatMap((r) => (r.orderId ? [String(r.orderId)] : [])) };
    } catch (e) {
      if (e instanceof SendUnsure) throw e;
      return { status: "rejected", reasons: [msg(e)] };
    }
  }

  async sendEntry(c: { qty: number; px: number; tif: "GTX" | "GTC" | "IOC"; rest: boolean }, n: number, mid: number, clip: Clip): Promise<{ status: string; reasons: string[]; order_ids?: string[] }> {
    const { a, ctx } = this;
    const deps = engineDeps(ctx);
    const base = a.intent!;
    const events = await (this.o.events?.() ?? loadEvents(ctx.env, ctx.fetch).then((r) => r.events));
    const at = this.now();
    const { entry: _e, ladder: _l, ...rest } = base;
    const intent: Intent = {
      ...rest,
      ...(c.rest ? { orderType: "limit" as const, entry: c.px } : { orderType: "market" as const }),
      clip: { algo: a.id, n, tif: c.tif, price: c.px, idAt: a.createdAt },
      // A resting clip is the algo's to take off; this is only for when no algo runs any more.
      restUntil: at + 24 * 60 * MIN,
      ...(a.approved ? { ownerApproved: true as const } : {}),
      market: { ...base.market, mid, blackout: entryGate(at, events, { coin: a.coin }).blackout, read: await readMarket(ctx.kv, a.coin, mid, at, mapMaxAge(ctx.env)) },
    };
    let account: DeskAccount | undefined;
    const decide = async (): Promise<Redecision> => {
      // Also read under the account's lock: a close by hand that got there first must not be bought back.
      if (await askedToStop(ctx.kv, a.id)) return { unreadable: "it was asked to stop" };
      const now = this.now();
      const { resolved } = await resolveAccounts(deps.state, now, undefined, a.id);
      const r = resolved.find((x) => x.id === a.accountId);
      if (!r || !r.ok) return { unreadable: r && !r.ok ? r.reason : `account ${a.accountId} is not on the desk` };
      // One clip can wait for the next: an algo never sizes on an old read.
      if (r.staleSnapshotAgeMs != null) return { unreadable: "the account could not be read now" };
      account = r.account;
      const held = r.snapshot.positions.find((p) => p.coin === a.coin && p.side === a.side)?.qty ?? 0;
      if (a.filled && Math.abs(held - a.filled) > 1.5 * 10 ** -a.szDecimals) return { unreadable: `the account holds ${held} ${a.coin}, not the ${a.filled} this filled` };
      const mode = a.approved && r.snapshot.mode === "approve" ? "auto" : r.snapshot.mode;
      if (mode !== "auto") return { unreadable: `the account is in ${mode} mode` };
      const net = { ...withoutOwn(r.snapshot, a, now), mode };
      const d = evaluate(intent, net, r.profile, now, peersOf(ctx.kv, resolved, now, a.accountId));
      const ok = (x: typeof d): Redecision => ({ decision: x, intent, staleSnapshotAgeMs: null });
      if (!d.accepted) return ok(d);
      // A market clip is sized at the mid, as the engine sizes any market entry.
      const room = roomFor(a, { riskUsd: d.riskUsd, stop: d.stop, ceilingUsd: sizeIntent(intent, net, r.profile).ceilingUsd }, a.side, c.rest ? c.px : mid);
      const qty = floorQty(Math.min(c.qty, room), a.szDecimals);
      if (qty * c.px < a.minUsd) {
        const check: CheckResult = { name: "algo_room", ok: false, detail: `the trade's limits leave ${round(Math.max(0, room))} ${a.coin} more at ${c.px}, under the minimum order`, limit: a.minUsd, value: Math.round(qty * c.px * 100) / 100 };
        return ok({ accepted: false, accountId: d.accountId, mode: d.mode, coin: d.coin, side: d.side, skipped: false, reasons: [`${check.name}: ${check.detail}`], failed: [check], checks: [...d.checks, check], sizing: null });
      }
      clip.qty = qty;
      return ok(cut(d, qty, c.px));
    };
    // The account's own lock is taken inside; this one keeps two entries from being judged on the same desk at once.
    return withEntryLock({ kv: ctx.kv, ...(deps.entryLock ? { entryLock: deps.entryLock } : {}) }, async (held) => {
      const first = await decide();
      if ("unreadable" in first) return { status: "refused", reasons: [first.unreadable] };
      if (!first.decision.accepted) return { status: "refused", reasons: first.decision.reasons };
      await this.save();
      const r = await executeDecision(first.decision, { env: ctx.env, kv: ctx.kv, now: this.now, intent, account: account!, client: deps.client, origin: { agent: a.by.name, keyId: a.by.keyId }, ...(a.approved ? { approved: true } : {}), redecide: decide, held });
      const ids = r.orderIds?.length ? { order_ids: r.orderIds } : {};
      if (r.stopRefused) return { status: "stop_refused", reasons: r.reasons, ...ids };
      if (r.unsure) return { status: "unsure", reasons: r.reasons, ...ids };
      if (r.status === "placed") return { status: "placed", reasons: r.reasons, ...ids };
      if (r.status === "failed") return r.rows?.length ? { status: "failed", reasons: r.reasons, ...ids } : { status: "rejected", reasons: r.reasons };
      return { status: "refused", reasons: r.reasons };
    }).catch((e) => {
      if (e instanceof LockBusy) return { status: "refused", reasons: [e.message] };
      throw e;
    });
  }

  // ---------- the end ----------

  async end(outcome: Ended["outcome"], why: string): Promise<void> {
    const { a } = this;
    const rest = a.live.filter((c) => c.orderId);
    for (const c of rest) c.pulled = true;
    if (rest.length) await this.save();
    for (const c of rest) await this.client.cancelOrder(a.proprId, c.orderId!);
    if (a.live.length || a.stops.length || a.filled) {
      this.#rows = await this.client.recentOrders(a.proprId);
      const ids = new Set(this.#rows.map((r) => String(r.orderId)));
      this.#rows.push(...(await this.client.workingOrders(a.proprId)).filter((r) => !ids.has(String(r.orderId))));
      await this.counted();
      // An order that may still show up is waited for: ending now would leave it to nobody.
      if (a.live.some((c) => !c.orderId || this.#rows.some((r) => String(r.intentId) === c.intentId && isOpen(r)))) throw new Error(`ending (${why}): waiting for its last order`);
      const pos = await this.position();
      // Right after a fill the position may not show it: no stop goes on that word.
      if (a.filled && this.now() - a.lastFillAt < LAG_MS && (a.reduce ? !!pos : (pos?.qty ?? 0) < a.filled * 0.999)) throw new Error(`ending (${why}): waiting for the account to show the last fill`);
      if (pos && !a.reduce) await this.protect(pos, true);
      // An empty read is believed when an exit order explains it (or the algo was the exit); else the stops stay.
      const closed = a.reduce || this.#rows.some((r) => !isEntry(r) && coinOf(r) === a.coin && (r.status === "filled" || num(r.cumulativeQuantity) !== 0) && !(Date.parse(String(r.createdAt ?? "")) < a.createdAt - MIN));
      if (!pos && a.filled && !closed) await this.tell("high", `the account shows no ${a.coin} position though it filled ${a.filled}, and no exit order of that time: its stops were left in place, check Propr`);
      if (!pos && closed) {
        // Reduce-only leftovers of a position that is gone.
        const groups = restingGroups(this.#rows);
        for (const r of this.#rows) if (isOpen(r) && !isEntry(r) && coinOf(r) === a.coin && reduces(r, { coin: a.coin, side: a.side }) && !groups.has(r.orderGroupId)) await this.client.cancelOrder(a.proprId, String(r.orderId));
      }
    }
    const avg = a.filled ? round(a.cost / a.filled) : null;
    a.note = why;
    await endAlgo(this.ctx.kv, { ...a, live: [], endedAt: this.now(), outcome, why });
    await this.tell(outcome === "error" ? "high" : "medium", `${outcome}: ${why}. Filled ${a.filled} of ${a.qty}${avg ? ` at ${avg}` : ""}`);
  }

  async tell(severity: "medium" | "high", text: string): Promise<void> {
    const { a } = this;
    const at = new Date(Math.max(this.now(), Date.now())).toISOString();
    await appendItems(this.ctx.kv, [deskItem({ id: `algo-${a.id}-${at}`, kind: severity === "high" ? "order_failed" : "order_placed", severity, coin: a.coin, at, text: `Algo ${a.spec.type}${a.reduce ? " (exit)" : ""} ${a.side} ${a.coin} on ${a.accountId}: ${text}`, detail: { algo: a.id, accountId: a.accountId } })], at).catch(() => {});
  }
}

/** The accepted whole trade, cut to one clip at `px`. */
function cut(d: AcceptedDecision, qty: number, px: number): AcceptedDecision {
  const riskUsd = Math.round(qty * Math.abs(px - d.stop) * 100) / 100;
  const notionalUsd = Math.round(qty * px * 100) / 100;
  const k = qty / d.qty;
  return { ...d, legs: [{ price: px, qty, notionalUsd, riskUsd }], qty, avgEntry: px, notionalUsd, riskUsd, riskPct: d.riskPct * k, worstLossUsd: d.worstLossUsd * k, leverage: d.leverage * k };
}
