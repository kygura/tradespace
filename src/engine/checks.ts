// Every pre-trade check the three paths run today, as named pure functions: (ctx) => CheckResult. A check never throws
// and never short-circuits another: the engine runs them all so a refusal lists every failing check, not the first.
//
// Where two paths implement the same check with different limits, the tightest wins (smallest cap, largest floor or
// buffer) and `detail` names whose limit it was. Where a path shrinks a trade and another refuses it, the engine
// refuses (the stricter). Where a path has no such check, its block in the profile is simply absent for that check.
//
// Reused: floorRoom (orders/sizing.ts), openRisk (exec/guards.ts), entryStateReasons (orders/state.ts), localHHMM
// (core/risk.ts), maxLeverageForStop (desk/risk.ts), MAJORS / DAY / firmCaps (journal/firms.ts). The journal's day,
// loss, week, cooldown and probation locks are src/guard/propr-guard.ts locksFor, which cannot be imported without
// pulling in the Propr client, the account lock and the store; they are re-expressed below from the snapshot.
import { localHHMM } from "../core/risk.ts";
import { maxLeverageForStop } from "../desk/risk.ts";
import { openRisk } from "../exec/guards.ts";
import { DAY, MAJORS } from "../journal/firms.ts";
import { entryStateReasons } from "../orders/state.ts";
import { floorRoom } from "../orders/sizing.ts";
import { firmLeverageOf, positionCapOf, rawLegs, riskCandidates } from "./size.ts";
import { tightest, wonBy, type Tight } from "./tight.ts";
import type { AccountSnapshot, CheckCtx, CheckResult, RiskProfile } from "./types.ts";

export type Check = (c: CheckCtx) => CheckResult;

const usd = (v: number) => `$${Math.round(v * 100) / 100}`;
const num = (v: number) => String(+v.toPrecision(6));
const res = (name: string, ok: boolean, detail: string, limit: number | null = null, value: number | null = null, source?: string): CheckResult => ({ name, ok, detail, limit, value, ...(source ? { source } : {}) });
const na = (name: string, why: string) => res(name, true, `not applicable: ${why}`);
const noSize = (name: string) => res(name, true, "not evaluated: no size could be worked out (see size_valid)");
const midnight = (now: number) => Math.floor(now / DAY) * DAY;
const pctOf = (v: number, of: number) => (of > 0 ? (v / of) * 100 : 0);

/** The firm's daily-loss pct (smallest of every path's copy) and the dollar floor it gives (or the account's own, if higher). */
export function dailyFloor(a: AccountSnapshot, p: RiskProfile): { usd: number; pct: Tight; source: string } {
  const pct = tightest("min", [{ source: "firm", value: p.firm.dailyLossPct }, { source: "exec", value: p.exec?.dailyLossPct }, { source: "api", value: p.api?.dailyLossPct }])!;
  const fl = tightest("max", [{ source: pct.source, value: a.dayStartBalance * (1 - pct.value / 100) }, { source: "account", value: a.dailyFloorUsd }])!;
  return { usd: fl.value, pct, source: fl.source };
}

/** The drawdown floor: the smallest drawdown pct any path allows, static or trailing, or the account's own level if higher. */
export function drawdownFloor(a: AccountSnapshot, p: RiskProfile): { usd: number; pct: Tight; source: string } {
  const pct = tightest("min", [{ source: "firm", value: p.firm.maxDdPct }, { source: "exec", value: p.exec?.maxDrawdownPct }, { source: "api", value: p.api?.maxDrawdownPct }])!;
  const dd = (a.startBalance * pct.value) / 100;
  const level = p.firm.ddType === "static" ? a.startBalance - dd : Math.min(a.startBalance, Math.max(a.highWater ?? Math.max(a.startBalance, a.balance, a.equity), a.startBalance) - dd);
  const fl = tightest("max", [{ source: pct.source, value: level }, { source: "account", value: a.floorUsd }])!;
  return { usd: fl.value, pct, source: fl.source };
}

/** What open positions lose at their stops: the larger of the mark-based (exec) and entry-based (desk) measures. */
export function openRiskUsd(a: AccountSnapshot): number {
  const byMark = openRisk(a as unknown as Parameters<typeof openRisk>[0]);
  let byEntry = 0;
  for (const x of a.positions) {
    if (x.stop == null) return Infinity;
    byEntry += Math.abs(x.entry - x.stop) * x.qty;
  }
  return Math.max(byMark, byEntry);
}

/** Room above each floor after the worst case of this trade and everything open, and the buffers each must keep. */
export function room(c: CheckCtx) {
  const { account: a, profile: p, sizing: s } = c;
  const df = dailyFloor(a, p);
  const ff = drawdownFloor(a, p);
  const r = floorRoom({ equity: a.equity, dayStartBalance: a.dayStartBalance, startingBalance: a.startBalance, dailyFloorUsd: df.usd, drawdownFloorUsd: ff.usd, openRiskUsd: openRiskUsd(a), pendingRiskUsd: a.pendingRiskUsd, worstUsd: s.worstLossUsd, dailyBufferPct: 0, floorBufferPct: 0 });
  // Buffers in dollars: the desk's is a share of the starting balance, the executor's of the day-start (daily) and start (floor).
  const dBuf = tightest("max", [{ source: "desk", value: p.desk ? (a.startBalance * p.desk.bufferPct) / 100 : undefined }, { source: "exec", value: p.exec ? (a.dayStartBalance * p.exec.dailyBufferPct) / 100 : undefined }, { source: "api", value: p.api ? (a.dayStartBalance * p.api.ruleBufferPct) / 100 : undefined }]);
  const fBuf = tightest("max", [{ source: "desk", value: p.desk ? (a.startBalance * p.desk.bufferPct) / 100 : undefined }, { source: "exec", value: p.exec ? (a.startBalance * p.exec.floorBufferPct) / 100 : undefined }, { source: "api", value: p.api ? (a.startBalance * p.api.ruleBufferPct) / 100 : undefined }]);
  return { dailyUsd: r.dailyUsd, drawdownUsd: r.drawdownUsd, dBuf, fBuf, df, ff };
}

// ------------------------------------------------------------------------------------------------ account and state

export const accountActive: Check = ({ account: a }) => res("account_active", a.active, a.active ? `${a.id} is active` : `${a.id} is not active: it is not sized`);

export const tradingState: Check = ({ account: a, profile: p }) => {
  const why = entryStateReasons(p.switches, a.mode !== "dry");
  return res("trading_state", !why.length, why[0] ?? `entries allowed in ${a.mode} mode (TRADING_ENABLED ${p.switches.tradingEnabled}, kill ${p.switches.killed})`);
};

export const sessionWindow: Check = ({ profile: p, now }) => {
  const end = p.api?.sessionEnd;
  if (!p.api || !end) return na("session_window", "no session end set");
  const at = localHHMM(now, p.api.timeZone);
  return res("session_window", !(at >= end), at >= end ? `past the session end (${end} ${p.api.timeZone}, now ${at}): api limit` : `before the session end ${end} ${p.api.timeZone} (now ${at})`);
};

export const eventBlackout: Check = ({ profile: p, intent: i }) => {
  if (!p.desk?.eventBlackout) return na("event_blackout", "the profile does not refuse inside a release blackout");
  const b = i.market?.blackout;
  return res("event_blackout", !b, b ? `desk: ${b}` : "no high-impact release blackout open");
};

export const accountFigures: Check = ({ account: a }) => {
  const ok = a.balance > 0 && a.equity > 0 && a.startBalance > 0 && a.dayStartBalance > 0;
  return res("account_figures", ok, ok ? "balance, equity, start and day-start balance readable" : "account figures unreadable (exec: balance, equity and starting balance must be above 0)");
};

export const marketPrice: Check = ({ intent: i }) => {
  const m = i.market?.mid;
  return res("market_price", m != null && m > 0, m != null && m > 0 ? `mid ${num(m)}` : `no price for ${i.coin} (desk, exec and api all refuse without a live price)`, null, m ?? null);
};

// ------------------------------------------------------------------------------------------------------- the trade

const wrong = (side: string, px: number, stop: number) => (side === "long" ? px <= stop : px >= stop);

export const stopGeometry: Check = ({ intent: i }) => {
  const legs = rawLegs(i);
  if (!legs) return res("stop_geometry", false, "no entry price");
  const prices = legs.map((l) => l.price);
  const bad: string[] = [];
  if (prices.some((px) => wrong(i.side, px, i.stop))) bad.push(`stop ${i.stop} is not beyond every rung for a ${i.side} (desk, exec, api)`);
  const farTargets = i.targets.filter((t) => (i.side === "long" ? !(t > Math.max(...prices)) : !(t < Math.min(...prices))));
  if (farTargets.length) bad.push(`target ${farTargets.join(", ")} is not beyond every rung (api: targets past the far edge of the range)`);
  return res("stop_geometry", !bad.length, bad[0] ? bad.join("; ") : "stop beyond every rung and every target past every rung");
};

export const targetsPresent: Check = ({ intent: i, profile: p }) => {
  const need = [p.desk && "desk", p.journal && "journal", p.exec && "exec"].filter(Boolean).join("/");
  if (!need) return na("targets_present", "no path requiring a target");
  const max = p.api ? 4 : Infinity;
  const ok = i.targets.length > 0 && i.targets.length <= max;
  return res("targets_present", ok, !i.targets.length ? `no target: R:R cannot be checked (${need} require one)` : i.targets.length > max ? `${i.targets.length} targets, api allows at most ${max}` : `${i.targets.length} target${i.targets.length === 1 ? "" : "s"}`, max === Infinity ? null : max, i.targets.length);
};

/** Distance of a rung from the stop as % of the rung. */
const stopPct = (px: number, stop: number) => (Math.abs(px - stop) / px) * 100;

export const stopDistanceMin: Check = ({ intent: i, profile: p }) => {
  const t = tightest("max", [{ source: "exec", value: p.exec?.minStopPct }]);
  const legs = rawLegs(i);
  if (!t || !legs) return na("stop_distance_min_pct", "no minimum stop distance set");
  // the rung nearest the stop is the binding one
  const v = Math.min(...legs.map((l) => stopPct(l.price, i.stop)));
  return res("stop_distance_min_pct", v >= t.value, `${v.toFixed(2)}% from the nearest rung to the stop; ${wonBy(t, (x) => `${x}%`)} minimum`, t.value, +v.toFixed(4), t.source);
};

export const stopDistanceMax: Check = ({ intent: i, profile: p }) => {
  const t = tightest("min", [{ source: "desk", value: p.desk?.maxStopPct }, { source: "exec", value: p.exec?.maxStopPct }]);
  const legs = rawLegs(i);
  if (!t || !legs) return na("stop_distance_max_pct", "no maximum stop distance set");
  // the rung farthest from the stop is the binding one
  const v = Math.max(...legs.map((l) => stopPct(l.price, i.stop)));
  return res("stop_distance_max_pct", v <= t.value, `${v.toFixed(2)}% from the farthest rung to the stop; ${wonBy(t, (x) => `${x}%`)} maximum`, t.value, +v.toFixed(4), t.source);
};

export const stopDistanceAtr: Check = ({ intent: i, profile: p }) => {
  if (!p.desk) return na("stop_distance_min_atr", "no ATR rule in the profile");
  const atr = i.market?.atr1h;
  const legs = rawLegs(i);
  if (!(atr != null && atr > 0)) return res("stop_distance_min_atr", false, "no 1h ATR for this coin: cannot check the stop distance (desk)", null, null, "desk");
  if (!legs) return res("stop_distance_min_atr", false, "no entry price");
  const need = p.desk.minStopAtr * atr;
  const v = Math.min(...legs.map((l) => Math.abs(l.price - i.stop)));
  return res("stop_distance_min_atr", v >= need, `${num(v)} from the nearest rung to the stop vs ${p.desk.minStopAtr} x 1h ATR ${num(atr)} = ${num(need)} (desk)`, need, v, "desk");
};

export const entryOrderType: Check = ({ intent: i, profile: p }) => {
  if (!p.api?.limitEntriesOnly) return na("entry_order_type", "market entries are allowed by the profile");
  const market = i.orderType === "market";
  return res("entry_order_type", !market, market ? "market entry: api refuses (entries must be post-only limits; the executor's first-rung-at-market is not allowed here)" : "limit entry", null, null, "api");
};

export const entryDistance: Check = ({ intent: i, profile: p }) => {
  const mid = i.market?.mid;
  const legs = rawLegs(i);
  if (i.orderType === "market") return na("entry_distance", "market entry fills at the mid");
  if (!(mid != null && mid > 0) || !legs) return res("entry_distance", false, "needs the mid price to see whether rungs rest");
  const crossing = legs.filter((l) => (i.side === "long" ? l.price >= mid : l.price <= mid));
  const away = Math.min(...legs.map((l) => (Math.abs(mid - l.price) / mid) * 100));
  const lim = p.desk?.maxEntryAwayPct;
  const bad: string[] = [];
  if (crossing.length) bad.push(`${crossing.length} rung${crossing.length === 1 ? "" : "s"} (${crossing.map((l) => l.price).join(", ")}) would cross the mid ${num(mid)}: limit entries must rest (api, desk)`);
  if (lim != null && away > lim) bad.push(`nearest rung ${away.toFixed(1)}% from the mid, over ${lim}% (desk: too far to be a plan for today)`);
  return res("entry_distance", !bad.length, bad.join("; ") || `nearest rung ${away.toFixed(2)}% from the mid, all rungs rest`, lim ?? null, +away.toFixed(4), lim != null ? "desk" : undefined);
};

export const entryDrift: Check = ({ intent: i, profile: p }) => {
  const atr = i.market?.atr1h;
  const mid = i.market?.mid;
  if (!p.exec || i.scanEntry == null) return na("entry_drift", "no scan entry to measure the move from");
  if (!(atr != null && atr > 0) || !(mid != null && mid > 0)) return na("entry_drift", "no ATR or mid (exec skips the check without ATR)");
  const d = Math.abs(mid - i.scanEntry) / atr;
  return res("entry_drift", d <= p.exec.maxDriftAtr, `price moved ${d.toFixed(2)} ATR since the scan; exec allows ${p.exec.maxDriftAtr}`, p.exec.maxDriftAtr, +d.toFixed(4), "exec");
};

export const minRR: Check = ({ intent: i, profile: p, sizing: s }) => {
  const t = tightest("max", [{ source: "journal", value: p.journal?.rrFloor }, { source: "exec", value: p.exec?.minRR }, { source: "desk", value: p.desk ? 0 : undefined }]);
  if (!t) return na("min_rr", "no R:R floor set");
  if (!i.targets.length) return res("min_rr", true, "no target (see targets_present)");
  if (!s.targets.length) return noSize("min_rr");
  // desk's own minRR is a size ramp, not a floor (owner, 13 Dec 2026: "No hard cutoffs"); it is applied in sizing.
  return res("min_rr", s.rr >= t.value - 1e-9, `R:R ${s.rr} (lowest of fee-in, mean over targets, worst fill); floor: ${wonBy(t)}`, t.value, s.rr, t.source);
};

// ------------------------------------------------------------------------------------------------------- the account

export const maxOpenPositions: Check = ({ account: a, profile: p }) => {
  const t = tightest("min", [{ source: "desk", value: p.desk?.maxOpenTrades }, { source: "exec", value: p.exec?.maxOpenPositions }]);
  if (!t) return na("max_open_positions", "no cap set");
  const v = a.positions.length + a.pendingEntries;
  return res("max_open_positions", v < t.value, `${a.positions.length} open + ${a.pendingEntries} pending = ${v}; cap: ${wonBy(t)}`, t.value, v, t.source);
};

export const maxEntriesPerDay: Check = ({ account: a, profile: p }) => {
  const t = tightest("min", [{ source: "desk", value: p.desk?.maxEntriesPerDay }, { source: "exec", value: p.exec?.maxEntriesPerDay }]);
  if (!t) return na("max_entries_per_day", "no cap set");
  return res("max_entries_per_day", a.entriesToday < t.value, `${a.entriesToday} entries today; cap: ${wonBy(t)}`, t.value, a.entriesToday, t.source);
};

export const sameCoin: Check = ({ intent: i, account: a }) => {
  const c = i.coin.toUpperCase();
  const pos = a.positions.some((x) => x.coin.toUpperCase() === c);
  const work = a.working.some((w) => w.toUpperCase() === c);
  return res("same_coin", !pos && !work, pos ? `a ${i.coin} position is already open (no merging, no hedging)` : work ? `entry orders on ${i.coin} are already resting` : `no ${i.coin} position or resting entry`);
};

export const hedgeBan: Check = ({ intent: i, account: a, peers }) => {
  for (const x of [a, ...peers]) for (const p of x.positions) if (p.coin === i.coin && p.side !== i.side) return res("hedge_ban", false, `hedge ban: ${x.id} holds ${p.side} ${i.coin}`);
  return res("hedge_ban", true, "no opposite position on this coin in any account");
};

export const oneAlt: Check = ({ intent: i, account: a, peers, profile: p }) => {
  if (!p.journal?.oneAlt) return na("one_alt", "the journal allows several alts");
  if (MAJORS.includes(i.coin)) return res("one_alt", true, `${i.coin} is a major`);
  for (const x of [a, ...peers]) for (const q of x.positions) if (q.coin !== i.coin && !MAJORS.includes(q.coin)) return res("one_alt", false, `journal: one alt at a time, ${x.id} holds ${q.coin}`, 1, 1, "journal");
  return res("one_alt", true, "no other alt open");
};

export const unprotectedPositions: Check = ({ account: a }) => {
  const bare = a.positions.filter((x) => x.stop == null).map((x) => x.coin);
  const pend = !Number.isFinite(a.pendingRiskUsd);
  return res("unprotected_positions", !bare.length && !pend, bare.length ? `open position without a stop: ${bare.join(", ")}` : pend ? "a resting entry has no stop" : "every open position and resting entry has a stop", 0, bare.length + (pend ? 1 : 0));
};

export const dailyHalt: Check = ({ account: a, profile: p }) => {
  if (!p.exec) return na("daily_halt", "no halt share set");
  const df = dailyFloor(a, p);
  const limit = a.dayStartBalance * (df.pct.value / 100);
  const used = Math.max(0, a.dayStartBalance - a.equity);
  const cap = p.exec.haltDailyUsedShare * limit;
  return res("daily_halt", !(limit > 0 && used >= cap), `${usd(used)} of the ${usd(limit)} daily limit used (realised today ${usd(a.realisedPnlToday)}); halt at ${p.exec.haltDailyUsedShare * 100}% = ${usd(cap)}: exec; daily limit ${wonBy(df.pct, (x) => `${x}%`)}`, cap, used, "exec");
};

export const dailyRoom: Check = (c) => {
  const { dailyUsd, dBuf, df } = room(c);
  if (!dBuf) return na("daily_loss_room", "no buffer set");
  return res("daily_loss_room", dailyUsd >= dBuf.value, `worst case leaves ${usd(dailyUsd)} above the daily floor ${usd(df.usd)} (${df.source}, limit ${wonBy(df.pct, (x) => `${x}%`)}); buffer ${wonBy(dBuf, usd)}`, dBuf.value, dailyUsd, dBuf.source);
};

export const drawdownRoom: Check = (c) => {
  const { drawdownUsd, fBuf, ff } = room(c);
  if (!fBuf) return na("drawdown_floor_room", "no buffer set");
  return res("drawdown_floor_room", drawdownUsd >= fBuf.value, `worst case leaves ${usd(drawdownUsd)} above the drawdown floor ${usd(ff.usd)} (${ff.source}, drawdown ${wonBy(ff.pct, (x) => `${x}%`)}); buffer ${wonBy(fBuf, usd)}`, fBuf.value, drawdownUsd, fBuf.source);
};

export const profitTarget: Check = ({ account: a, profile: p }) => {
  if (!p.desk || a.targetEquity == null) return na("profit_target", "no evaluation target");
  const left = a.targetEquity - a.equity;
  return res("profit_target", left > 0, left > 0 ? `${usd(left)} to the target` : "profit target reached: stop trading and report to the owner (desk)", 0, left, "desk");
};

// ---------------------------------------------------------------------------------------------- the journal's locks

export const journalDayStop: Check = ({ account: a, profile: p }) => {
  const L = p.journal;
  if (!L) return na("journal_day_stop", "no journal limits");
  const loss = a.dayStartBalance - a.equity;
  const lim = (L.dayLossPct / 100) * a.dayStartBalance;
  return res("journal_day_stop", !(loss >= lim), `down ${usd(loss)} today vs the own day stop ${usd(lim)} (${L.dayLossPct}% of the day-start balance)`, lim, loss, "journal");
};

export const journalDayLosses: Check = ({ account: a, profile: p, now }) => {
  const L = p.journal;
  if (!L) return na("journal_day_losses", "no journal limits");
  const n = a.losses.filter((x) => x.at >= midnight(now)).length;
  return res("journal_day_losses", n < L.dayLosses, `${n} losing trades today, limit ${L.dayLosses}`, L.dayLosses, n, "journal");
};

export const journalWeekStop: Check = ({ account: a, profile: p }) => {
  const L = p.journal;
  if (!L) return na("journal_week_stop", "no journal limits");
  const loss = a.weekStartBalance - a.equity;
  const lim = (L.weekLossPct / 100) * a.startBalance;
  return res("journal_week_stop", !(loss >= lim), `down ${usd(loss)} this week vs the week stop ${usd(lim)} (${L.weekLossPct}% of the account)`, lim, loss, "journal");
};

export const journalCooldown: Check = ({ account: a, profile: p, peers, now }) => {
  const L = p.journal;
  if (!L || !(L.cooldownMin > 0)) return na("journal_cooldown", "no cooldown after a loss");
  const last = Math.max(0, ...[a, ...peers].flatMap((x) => x.losses.map((l) => l.at)));
  const left = last + L.cooldownMin * 60_000 - now;
  return res("journal_cooldown", !(last && left > 0), last && left > 0 ? `cooldown after a loss: ${Math.ceil(left / 60_000)} more minutes of ${L.cooldownMin}` : `no loss in the last ${L.cooldownMin} minutes`, L.cooldownMin, last ? Math.round((now - last) / 60_000) : null, "journal");
};

export const coinCooldown: Check = ({ intent: i, account: a, profile: p, peers, now }) => {
  const t = tightest("max", [{ source: "desk", value: p.desk?.cooldownMin }, { source: "journal", value: p.journal ? p.journal.coinCooldownHours * 60 : undefined }]);
  if (!t || !(t.value > 0)) return na("coin_cooldown", "no coin lock after a loss");
  const last = Math.max(0, ...[a, ...peers].flatMap((x) => x.losses.filter((l) => l.coin === i.coin).map((l) => l.at)));
  const left = last + t.value * 60_000 - now;
  return res("coin_cooldown", !(last && left > 0), last && left > 0 ? `a loss on ${i.coin} ${Math.round((now - last) / 60_000)}m ago, no re-entry for ${t.value}m (${wonBy(t, (x) => `${x}m`)})` : `no loss on ${i.coin} inside ${wonBy(t, (x) => `${x}m`)}`, t.value, last ? Math.round((now - last) / 60_000) : null, t.source);
};

export const probation: Check = ({ account: a, profile: p, now }) => {
  if (!p.journal) return na("probation", "no journal limits");
  const on = a.probationUntil != null && a.probationUntil > now;
  return res("probation", !on, on ? `probation: equity fell halfway to the floor, no new entry until ${new Date(a.probationUntil!).toISOString().slice(0, 16)}Z` : "not on probation", null, null, "journal");
};

// ------------------------------------------------------------------------------------------------- size and exposure

export const sizeValid: Check = ({ sizing: s }) => res("size_valid", s.ok, s.ok ? `${s.qty} for ${usd(s.notionalUsd)} notional, ${usd(s.riskUsd)} at the stop (budget ${usd(s.budgetUsd)}, set by ${s.budgetSource})` : (s.reason ?? "no size"));

export const maxRiskPerTrade: Check = ({ account: a, profile: p, intent: i, sizing: s }) => {
  if (!s.ok) return noSize("max_risk_per_trade");
  const t = tightest("min", riskCandidates(a, p, i.coin));
  if (!t) return na("max_risk_per_trade", "no risk limit");
  return res("max_risk_per_trade", s.riskWithFeesUsd <= t.value + 0.005, `${usd(s.riskWithFeesUsd)} at the stop with fees (${s.riskPct}% of the lower of balance and equity); cap: ${wonBy(t, usd)}`, t.value, s.riskWithFeesUsd, t.source);
};

export const openRiskCap: Check = ({ account: a, profile: p, sizing: s }) => {
  const L = p.journal;
  if (!L) return na("open_risk_cap", "no journal limits");
  if (!s.ok) return noSize("open_risk_cap");
  const cap = (L.openRisk / 100) * a.startBalance;
  const open = openRiskUsd(a) + a.pendingRiskUsd;
  if (!Number.isFinite(open)) return res("open_risk_cap", false, "open risk unknown (a position or resting entry has no stop)", cap, null, "journal");
  return res("open_risk_cap", open + s.riskUsd <= cap + 0.005, `open risk would be ${usd(open + s.riskUsd)} (${usd(open)} + ${usd(s.riskUsd)}), cap ${usd(cap)} (${L.openRisk}% of the account)`, cap, open + s.riskUsd, "journal");
};

export const leverageCap: Check = ({ account: a, profile: p, intent: i, sizing: s }) => {
  if (!s.ok) return noSize("leverage_cap");
  const t = tightest("min", [{ source: "firm", value: firmLeverageOf(a, i.coin) }, { source: "exec", value: p.exec?.maxLeverage }, { source: "api", value: p.api?.maxLeverage }, { source: "regime", value: i.regimeMaxLeverage }]);
  if (!t) return na("leverage_cap", "no leverage cap");
  return res("leverage_cap", s.leverage <= t.value + 0.005, `${s.leverage}x of equity if every rung fills; cap: ${wonBy(t, (x) => `${x}x`)}`, t.value, s.leverage, t.source);
};

export const positionSizeCap: Check = ({ account: a, profile: p, intent: i, sizing: s }) => {
  if (!s.ok) return noSize("position_size_cap");
  const cap = positionCapOf(a, p, i.coin);
  if (cap == null) return na("position_size_cap", `no ${i.coin} size cap`);
  const held = a.positions.filter((x) => x.coin === i.coin).reduce((t, x) => t + x.qty * x.entry, 0);
  return res("position_size_cap", held + s.notionalUsd <= cap + 0.005, `${usd(held + s.notionalUsd)} ${i.coin} notional vs the firm's ${usd(cap)} cap`, cap, held + s.notionalUsd, "firm");
};

export const minOrderSize: Check = ({ profile: p, sizing: s }) => {
  const t = tightest("max", [{ source: "exec", value: p.exec?.minRungUsd }, { source: "api", value: p.api?.minOrderUsd }]);
  if (!t) return na("min_order_size", "no minimum order");
  if (!s.legs.length) return noSize("min_order_size");
  const v = Math.min(...s.legs.map((l) => l.notionalUsd));
  return res("min_order_size", v >= t.value, `smallest rung ${usd(v)}; minimum: ${wonBy(t, usd)}`, t.value, v, t.source);
};

export const liquidationBuffer: Check = ({ account: a, profile: p, intent: i, sizing: s }) => {
  if (!p.desk) return na("liquidation_buffer", "no liquidation rule in the profile");
  if (!s.ok) return noSize("liquidation_buffer");
  const need = p.firm.leverageMode === "fixed" ? firmLeverageOf(a, i.coin) : Math.max(1, Math.ceil(s.notionalUsd / a.equity - 1e-9));
  const cap = maxLeverageForStop(s.avgEntry, s.stop);
  return res("liquidation_buffer", need <= cap, `${need}x needed${p.firm.leverageMode === "fixed" ? " (fixed by the firm)" : ""}; the stop sits inside the estimated liquidation up to ${cap}x (desk)`, cap, need, "desk");
};

export const rungCount: Check = ({ profile: p, sizing: s, intent: i }) => {
  if (!p.api) return na("rung_count", "no rung limit");
  const n = rawLegs(i)?.length ?? 0;
  return res("rung_count", n <= p.api.maxOrders, `${n} rungs, api allows at most ${p.api.maxOrders}${s.legs.length && s.legs.length < n ? ` (${s.legs.length} distinct at the tick size)` : ""}`, p.api.maxOrders, n, "api");
};

/** Every check with the name it reports, in the order the report lists them: state, the trade, the account, the locks,
 * the size. A test holds each function to its registered name. */
export const CHECKS: ReadonlyArray<readonly [string, Check]> = [
  ["account_active", accountActive], ["trading_state", tradingState], ["session_window", sessionWindow], ["event_blackout", eventBlackout],
  ["account_figures", accountFigures], ["market_price", marketPrice],
  ["stop_geometry", stopGeometry], ["targets_present", targetsPresent], ["stop_distance_min_pct", stopDistanceMin], ["stop_distance_max_pct", stopDistanceMax],
  ["stop_distance_min_atr", stopDistanceAtr], ["entry_order_type", entryOrderType], ["entry_distance", entryDistance], ["entry_drift", entryDrift], ["min_rr", minRR],
  ["max_open_positions", maxOpenPositions], ["max_entries_per_day", maxEntriesPerDay], ["same_coin", sameCoin], ["hedge_ban", hedgeBan], ["one_alt", oneAlt],
  ["unprotected_positions", unprotectedPositions], ["daily_halt", dailyHalt], ["profit_target", profitTarget],
  ["journal_day_stop", journalDayStop], ["journal_day_losses", journalDayLosses], ["journal_week_stop", journalWeekStop], ["journal_cooldown", journalCooldown],
  ["coin_cooldown", coinCooldown], ["probation", probation],
  ["size_valid", sizeValid], ["max_risk_per_trade", maxRiskPerTrade], ["open_risk_cap", openRiskCap], ["daily_loss_room", dailyRoom], ["drawdown_floor_room", drawdownRoom],
  ["leverage_cap", leverageCap], ["position_size_cap", positionSizeCap], ["min_order_size", minOrderSize], ["liquidation_buffer", liquidationBuffer], ["rung_count", rungCount],
];
export const ALL_CHECKS: Check[] = CHECKS.map(([, f]) => f);

/** Run every check. A check that throws becomes a failed result, so one bad input cannot hide the rest. */
export function runChecks(c: CheckCtx): CheckResult[] {
  return CHECKS.map(([name, f]) => {
    try {
      return f(c);
    } catch (e) {
      return res(name, false, `check could not run: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
}
