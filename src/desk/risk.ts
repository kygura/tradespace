// Pure risk maths for the desk: day boundaries, room under each firm limit, order sizing, intent checks.
// No I/O. All money in USD, all prices in the same unit as `marks`.
import { DAY, PLATFORM_FEE } from "../journal/firms.ts";
import type { AccountState, DeskAccount, Intent, OpenPosition, Room, Side, Ticket } from "./types.ts";
import type { EntryGate } from "./windows.ts";

export type Marks = Record<string, number>;
const sgn = (s: Side) => (s === "long" ? 1 : -1);
const feeRate = (a: DeskAccount) => PLATFORM_FEE[a.platform] / 100;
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

/** An estimated liquidation: half the initial margin's distance (a conservative stand-in for maintenance margin and fees). */
export const LIQ_BUFFER = 0.5;
/** The stop must sit within this share of the way from the entry to that liquidation. */
export const STOP_LIQ_SHARE = 0.8;
export const liquidationPrice = (side: Side, entry: number, leverage: number) => entry + (side === "long" ? -1 : 1) * (entry / leverage) * (1 - LIQ_BUFFER);
/** The highest whole leverage at which the stop still triggers before the estimated liquidation. */
export const maxLeverageForStop = (entry: number, stop: number) => Math.floor((entry * (1 - LIQ_BUFFER) * STOP_LIQ_SHARE) / Math.abs(entry - stop) - 1e-9);

export interface IntentCheck {
  ok: boolean;
  reason?: string;
  checks: string[];
  warnings: string[];
}
const bad = (reason: string): IntentCheck => ({ ok: false, reason, checks: [], warnings: [] });

/** Rule-check a non-open intent: a stop may only tighten, reduce and close must name a live position, cancel a pending ticket. */
export function checkIntent(a: DeskAccount, s: AccountState, intent: Intent, marks: Marks = {}, all: AccountState[] = [s], gate?: EntryGate | null): IntentCheck {
  // An entry is sized and checked by the execution engine (src/engine/run.ts), never here.
  if (intent.kind === "open") return bad("an entry goes through the execution engine, not this check");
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
