// Pure risk maths for the desk: day boundaries, room under each firm limit, order sizing, intent checks.
// No I/O. All money in USD, all prices in the same unit as `marks`.
import { DAY, FEE } from "../journal/firms.ts";
import type { EntryGate } from "./windows.ts";
import type { AccountState, DeskAccount, Intent, OpenPosition, Room, Side, SizingResult, Ticket } from "./types.ts";

export type Marks = Record<string, number>;
const sgn = (s: Side) => (s === "long" ? 1 : -1);
const feeRate = (a: DeskAccount) => FEE[a.platform] / 100;
const r2 = (x: number) => Math.round(x * 100) / 100;

/** Start (ms) of the firm day that contains `now`; the day resets `resetOffsetMin` after 00:00 UTC. */
export function dayStart(now: number, resetOffsetMin: number): number {
  const off = resetOffsetMin * 60_000;
  return Math.floor((now - off) / DAY) * DAY + off;
}

/** Quantity decimals: Hyperliquid szDecimals for the majors, else the step is worth about $1 or less. */
const SZ: Record<string, number> = { BTC: 5, ETH: 4, SOL: 2, XRP: 0, DOGE: 0, HYPE: 2, BNB: 3, AVAX: 2, LINK: 1, SUI: 1, AAVE: 2, ZEC: 2, TAO: 3, LTC: 2 };
export function qtyDecimals(coin: string, price: number): number {
  return SZ[coin] ?? Math.max(0, Math.ceil(Math.log10(Math.max(price, 1e-9))));
}
const floorTo = (q: number, d: number) => Math.floor(q * 10 ** d + 1e-9) / 10 ** d;

/** P&L of a position at price `px`, after round-trip fees. */
function pnlAt(a: DeskAccount, p: Pick<OpenPosition, "side" | "qty" | "entry">, px: number): number {
  return sgn(p.side) * (px - p.entry) * p.qty - feeRate(a) * p.qty * (p.entry + px);
}
/** Worst-case P&L of an open position: at its stop; with no stop the price is taken to the worst case (zero for a long, double for a short), i.e. a loss of qty x entry. */
function worstPnl(a: DeskAccount, p: OpenPosition): number {
  return p.stop == null ? pnlAt(a, p, p.side === "long" ? 0 : p.entry * 2) : pnlAt(a, p, p.stop);
}
const pendingOpens = (s: AccountState) => s.pending.filter((t) => t.status === "sent" && t.intent.kind === "open");

/** Unrealized P&L (no fees) at the marks; null when a position has no mark. */
function openPnl(s: AccountState, marks: Marks): number | null {
  let t = 0;
  for (const p of s.positions) {
    const m = marks[p.coin];
    if (m == null) return null;
    t += sgn(p.side) * (m - p.entry) * p.qty;
  }
  return t;
}
/** Equity at the marks (balance + open P&L); the reported equity when some mark is missing, or when the firm's API
 * reports it (the owner's own positions are in it, and the ledger does not hold them). */
export function equityAt(s: AccountState, marks: Marks): number {
  if (s.firm) return s.equity;
  const o = openPnl(s, marks);
  return o == null ? s.equity : s.balance + o;
}

/** The max-drawdown floor in USD: static under the start, or trailing the high-water mark (never above the start). */
export function floorLevel(a: DeskAccount, s: AccountState): number {
  const dd = (a.size * a.rules.maxDdPct) / 100;
  return a.rules.ddType === "static" ? a.size - dd : Math.min(a.size, Math.max(s.highWater, a.size) - dd);
}

/** Room under each limit after the worst case of every open stop and every pending open ticket. */
export function room(a: DeskAccount, s: AccountState, marks: Marks = {}): Room & { warnings: string[] } {
  const warnings: string[] = [];
  const eq = equityAt(s, marks);
  let worst = s.balance;
  if (s.firm) {
    // The firm's own book: its equity, less what its open positions and resting entries lose at their stops.
    const { openRiskUsd: open, pendingRiskUsd: resting } = s.firm;
    if (open == null) warnings.push("a position at the firm has no stop: counted as a total loss");
    if (resting == null) warnings.push("a resting entry at the firm has no stop: counted as a total loss");
    worst = open == null || resting == null ? 0 : s.equity - open - resting;
    if (open) warnings.push(`$${r2(open)} reserved for the stops of positions at the firm`);
    if (resting) warnings.push(`$${r2(resting)} reserved for entries resting at the firm`);
  } else
    for (const p of s.positions) {
      worst += worstPnl(a, p);
      if (p.stop == null) warnings.push(`${p.coin} ${p.side} ${p.id} has no stop: counted as a total loss`);
    }
  // equity after every stop hits = balance + sum of P&L at the stops (the open P&L drops out)
  const pend = pendingOpens(s).reduce((t, x) => t + (x.riskUsd ?? 0), 0);
  if (pend) warnings.push(`$${r2(pend)} reserved for unconfirmed tickets`);
  const worstEq = worst - pend;
  const dailyLimit = (s.dayStartBalance * a.rules.dailyLossPct) / 100;
  const dailyUsd = worstEq - (s.dayStartBalance - dailyLimit);
  const floorUsd = worstEq - floorLevel(a, s);
  const t = a.rules.targetPct;
  const toTargetUsd = t == null ? null : Math.max(0, a.size * (1 + t / 100) - eq);
  const slack = (s.balance * a.policy.riskPctPerTrade * 3) / 100;
  const binding = Math.min(dailyUsd, floorUsd) >= slack ? "none" : dailyUsd <= floorUsd ? "daily" : "floor";
  return { dailyUsd: r2(dailyUsd), floorUsd: r2(floorUsd), toTargetUsd: toTargetUsd == null ? null : r2(toTargetUsd), binding, warnings };
}

/**
 * Share of the policy risk a trade gets at this R:R (first target, fees in): (rr / minRR)^2, capped at 1. R:R is fuzzy,
 * never a cutoff (owner, 13 Dec 2026: "No hard cutoffs"): full size from minRR, shrinking smoothly toward zero as the R:R
 * falls (1.86 of 2 about 86%, 1.2 36%, 1.0 25%, 0.5 about 6%), weighed together with the setup's own riskScale and
 * confidence, which multiply on top. 0 only when there is no reward after fees (rr <= 0), which is invalid geometry.
 */
export function rrSizeScale(rr: number, minRR: number): number {
  if (!(rr > 0)) return 0;
  if (!(minRR > 0)) return 1;
  return Math.min(1, (rr / minRR) ** 2);
}

const refuse = (reason: string, checks: string[] = [], warnings: string[] = []): SizingResult => ({ ok: false, reason, qty: 0, notionalUsd: 0, leverage: 0, marginUsd: 0, riskUsd: 0, riskPct: 0, rr: null, sizedBy: "risk", checks, warnings });

/** Any desk account (this one included) holding or about to open the opposite side of `coin`: firms ban hedging. */
export function hedgeConflict(coin: string, side: Side, all: AccountState[]): string | null {
  for (const s of all) {
    for (const p of [...s.positions, ...(s.firm?.positions ?? [])]) if (p.coin === coin && p.side !== side) return `${s.accountId} holds ${p.side} ${coin}`;
    for (const t of pendingOpens(s)) if (t.intent.kind === "open" && t.intent.coin === coin && t.intent.side !== side) return `${s.accountId} has an unconfirmed ${t.intent.side} ${coin} ticket`;
  }
  return null;
}

/** qty-weighted average price of a ladder; null when there is none, "bad" when a rung is invalid. */
export function ladderAvg(l: { price: number; qtyFrac: number }[] | undefined): number | null | "bad" {
  if (!l?.length) return null;
  if (l.some((r) => !(r.price > 0) || !(r.qtyFrac > 0))) return "bad";
  const w = l.reduce((t, r) => t + r.qtyFrac, 0);
  return l.reduce((t, r) => t + r.price * r.qtyFrac, 0) / w;
}

/** Size an "open" intent. `all` = states of every desk account (for the hedge ban); defaults to just this one. `gate`:
 * the volatility-window gate at the time of sizing (src/desk/windows.ts entryGate); it refuses only for an account whose
 * policy sets eventBlackout, and otherwise adds its warnings. */
/** An estimated liquidation: half the initial margin's distance (a conservative stand-in for maintenance margin and fees). */
export const LIQ_BUFFER = 0.5;
/** The stop must sit within this share of the way from the entry to that liquidation. */
export const STOP_LIQ_SHARE = 0.8;
export const liquidationPrice = (side: Side, entry: number, leverage: number) => entry + (side === "long" ? -1 : 1) * (entry / leverage) * (1 - LIQ_BUFFER);
/** The highest whole leverage at which the stop still triggers before the estimated liquidation. */
export const maxLeverageForStop = (entry: number, stop: number) => Math.floor((entry * (1 - LIQ_BUFFER) * STOP_LIQ_SHARE) / Math.abs(entry - stop) - 1e-9);
export function liquidationStopError(side: Side, entry: number, stop: number, leverage: number): string | null {
  const liq = liquidationPrice(side, entry, leverage), limit = entry + (liq - entry) * STOP_LIQ_SHARE;
  return (side === "long" ? stop > limit : stop < limit) ? null : `stop ${stop} is too close to the estimated liquidation ${+liq.toPrecision(6)} at ${leverage}x (it must be ${side === "long" ? "above" : "below"} ${+limit.toPrecision(6)}): a tighter stop or less leverage`;
}

export function sizeOpen(a: DeskAccount, s: AccountState, intent: Extract<Intent, { kind: "open" }>, marks: Marks = {}, all: AccountState[] = [s], gate?: EntryGate | null): SizingResult {
  const checks: string[] = [];
  const { coin, side, stop } = intent;
  if (!a.enabled) return refuse(`account ${a.id} is disabled`);
  if (gate?.blackout && a.policy.eventBlackout) return refuse(gate.blackout, [], gate.warnings);
  const avg = ladderAvg(intent.ladder);
  if (avg === "bad") return refuse("ladder rungs need positive prices and fractions");
  // A ladder is sized at its qty-weighted average entry: the risk to the stop is the planned one once every rung fills.
  const entry = avg ?? intent.entry;
  if (avg != null) checks.push(`sized on the ladder's average entry ${+entry.toPrecision(6)} (${intent.ladder!.length} rungs); fewer fills = less risk`);
  if (intent.ladder?.some((r) => (side === "long" ? r.price <= stop : r.price >= stop))) return refuse("a ladder rung is beyond the stop");
  if (!(entry > 0) || !(stop > 0)) return refuse("entry and stop must be positive prices");
  if (side === "long" ? stop >= entry : stop <= entry) return refuse(`stop ${stop} is on the wrong side of entry ${entry} for a ${side}`);
  const wrongTp = intent.targets.some((t) => (side === "long" ? t <= entry : t >= entry));
  if (wrongTp) return refuse("a target is on the wrong side of entry");
  if (!intent.targets.length) return refuse("no target: R:R cannot be checked");
  const conflict = hedgeConflict(coin, side, all.some((x) => x.accountId === s.accountId) ? all : [...all, s]);
  if (conflict) return refuse(`hedge ban: ${conflict}`);
  checks.push("no opposite position on this coin in any desk account");
  const open = Math.max(s.positions.length, s.firm?.positions.length ?? 0) + pendingOpens(s).length;
  if (open >= a.policy.maxOpenTrades) return refuse(`max open trades reached (${open}/${a.policy.maxOpenTrades})`);
  checks.push(`open trades ${open}/${a.policy.maxOpenTrades}`);

  const f = feeRate(a);
  const perUnit = Math.abs(entry - stop) + f * (entry + stop);
  const tp = intent.targets[0]!; // R:R to the first target: the conservative one when targets scale out
  const rr = (Math.abs(tp - entry) - f * (entry + tp)) / perUnit;
  // R:R is fuzzy, never a cutoff: size shrinks smoothly toward zero under minRR; only no reward after fees refuses.
  if (!(rr > 0)) return { ...refuse(`R:R ${rr.toFixed(2)}: no reward after fees to the first target`, checks), rr: r2(rr) };
  const rrMult = rrSizeScale(rr, a.policy.minRR);
  checks.push(rrMult < 1 ? `R:R ${rr.toFixed(2)} (fees in): size ${Math.round(rrMult * 100)}% at R:R ${rr.toFixed(2)} (full size from ${a.policy.minRR})` : `R:R ${rr.toFixed(2)} (fees in)`);

  const rm = room(a, s, marks);
  const warnings = [...rm.warnings, ...(gate?.warnings ?? [])];
  if (s.firm && (s.firm.openRiskUsd == null || s.firm.pendingRiskUsd == null)) return refuse(`${s.firm.openRiskUsd == null ? "an open position" : "a resting entry"} at the firm has no stop: no new risk until it does`, checks, warnings);
  if (rm.dailyUsd <= 0 || rm.floorUsd <= 0) return refuse(`no room: daily $${rm.dailyUsd}, floor $${rm.floorUsd}`, checks, warnings);
  const buffer = (a.size * a.policy.bufferPct) / 100;
  const avail = Math.min(rm.dailyUsd, rm.floorUsd) - buffer;
  if (avail <= 0) return refuse(`room $${Math.min(rm.dailyUsd, rm.floorUsd)} is inside the $${r2(buffer)} buffer`, checks, warnings);

  // riskScale (a setup's read sizing it down) only ever shrinks the policy's risk, never grows it
  const scale = intent.riskScale != null && intent.riskScale > 0 ? Math.min(1, intent.riskScale) : 1;
  let risk = (s.balance * a.policy.riskPctPerTrade * scale * rrMult) / 100;
  let sizedBy: SizingResult["sizedBy"] = "risk";
  if (rrMult < 1) warnings.push(`size ${Math.round(rrMult * 100)}% at R:R ${rr.toFixed(2)} (full size from ${a.policy.minRR})`);
  if (rm.toTargetUsd != null) {
    if (rm.toTargetUsd <= 0) return refuse("profit target reached: stop trading and report to the owner", checks, warnings);
    if (rm.toTargetUsd <= (a.size * a.policy.protectNearTargetPct) / 100) {
      // reaching the target needs reward = toTarget, so risk beyond toTarget / rr is oversized
      const cap = rm.toTargetUsd / rr;
      if (cap < risk) {
        risk = cap;
        warnings.push(`near target ($${rm.toTargetUsd} left): risk cut to $${r2(cap)}`);
      }
    }
  }
  if (avail < risk) {
    risk = avail;
    sizedBy = "room";
    warnings.push(`risk limited by room (${rm.binding}) to $${r2(avail)}`);
  }
  let qty = risk / perUnit;

  // leverage and margin: margin of all positions and pending tickets may not exceed equity
  const eq = equityAt(s, marks);
  const lev = (c: string) => a.rules.leverage.byCoin[c] ?? a.rules.leverage.default;
  const used = Math.max(s.firm?.marginUsd ?? 0, s.positions.reduce((t, p) => t + (p.qty * p.entry) / lev(p.coin), 0)) + pendingOpens(s).reduce((t, x) => t + (x.notionalUsd ?? 0) / (x.leverage || 1), 0);
  const free = Math.max(0, eq - used);
  const cap = lev(coin);
  const fixed = a.rules.leverage.mode === "fixed";
  let leverage = cap;
  let maxNotional = free * cap;
  if (!fixed) {
    // chosen leverage: the lowest that fits the order in free margin, up to the coin's cap
    leverage = Math.min(cap, Math.max(1, Math.ceil((qty * entry) / Math.max(free, 1e-9))));
    maxNotional = free * leverage;
  }
  // The stop must trigger well before an estimated liquidation (ported from propr-desk): a fixed leverage that does not
  // allow it refuses; a chosen one is lowered until it does.
  const liqCap = maxLeverageForStop(entry, stop);
  if (leverage > liqCap) {
    if (fixed || liqCap < 1) return refuse(liquidationStopError(side, entry, stop, leverage)!, checks, warnings);
    leverage = liqCap;
    maxNotional = free * leverage;
    warnings.push(`leverage capped at ${liqCap}x so the stop sits inside ${STOP_LIQ_SHARE * 100}% of the way to an estimated liquidation`);
  }
  checks.push(`stop inside the liquidation buffer at ${leverage}x (est. liquidation ${+liquidationPrice(side, entry, leverage).toPrecision(6)})`);
  if (qty * entry > maxNotional) {
    qty = maxNotional / entry;
    sizedBy = "leverage";
    warnings.push(`size limited by ${cap}x ${fixed ? "fixed " : ""}leverage and free margin $${r2(free)}`);
  }
  const posCap = a.rules.maxPositionUsdByCoin?.[coin];
  if (posCap != null) {
    const held = s.positions.filter((p) => p.coin === coin).reduce((t, p) => t + p.qty * p.entry, 0);
    const left = Math.max(0, posCap - held);
    if (qty * entry > left) {
      qty = left / entry;
      sizedBy = "position_cap";
      warnings.push(`size limited by the firm's $${posCap} ${coin} position cap`);
    }
  }
  qty = floorTo(qty, qtyDecimals(coin, entry));
  if (!(qty > 0)) return refuse("size rounds to zero (stop too wide for the room or margin)", checks, warnings);

  const notionalUsd = r2(qty * entry);
  const riskUsd = r2(qty * perUnit);
  checks.push(`leverage ${leverage}x${fixed ? " (fixed by firm)" : ""}, margin $${r2(notionalUsd / leverage)} of equity $${r2(eq)}`);
  checks.push(`room after this loss: daily $${r2(rm.dailyUsd - riskUsd)}, floor $${r2(rm.floorUsd - riskUsd)}`);
  return { ok: true, qty, notionalUsd, leverage, marginUsd: r2(notionalUsd / leverage), riskUsd, riskPct: r2((riskUsd / s.balance) * 100), rr: r2(rr), sizedBy, checks, warnings };
}

export interface IntentCheck {
  ok: boolean;
  reason?: string;
  checks: string[];
  warnings: string[];
}
const bad = (reason: string): IntentCheck => ({ ok: false, reason, checks: [], warnings: [] });

/** Rule-check a non-open intent: a stop may only tighten, reduce and close must name a live position, cancel a pending ticket. */
export function checkIntent(a: DeskAccount, s: AccountState, intent: Intent, marks: Marks = {}, all: AccountState[] = [s], gate?: EntryGate | null): IntentCheck {
  if (intent.kind === "open") {
    const z = sizeOpen(a, s, intent, marks, all, gate);
    return { ok: z.ok, reason: z.reason, checks: z.checks, warnings: z.warnings };
  }
  if (intent.kind === "cancel") {
    const t = s.pending.find((x: Ticket) => x.id === intent.ticketId && x.status === "sent");
    return t ? { ok: true, checks: [`ticket ${t.id} is pending`], warnings: [] } : bad(`no pending ticket ${intent.ticketId}`);
  }
  const p = s.positions.find((x) => x.id === intent.positionId);
  if (!p) return bad(`no open position ${intent.positionId}`);
  if (intent.kind === "close") return { ok: true, checks: [`close ${p.side} ${p.coin}`], warnings: [] };
  if (intent.kind === "reduce") return intent.qtyFrac > 0 && intent.qtyFrac <= 1 ? { ok: true, checks: [`reduce ${p.coin} by ${Math.round(intent.qtyFrac * 100)}%`], warnings: [] } : bad("qtyFrac must be in (0, 1]");
  const ns = intent.stop;
  if (!(ns > 0)) return bad("stop must be a positive price");
  const m = marks[p.coin];
  if (p.stop != null && (p.side === "long" ? ns < p.stop : ns > p.stop)) return bad(`never loosen a stop: ${p.stop} to ${ns} moves it away from price`);
  if (m != null && (p.side === "long" ? ns >= m : ns <= m)) return bad(`stop ${ns} is not behind the mark ${m}: it would trigger at once (close instead)`);
  return { ok: true, checks: [p.stop == null ? `first stop ${ns}` : `stop tightened ${p.stop} to ${ns}`], warnings: [] };
}
