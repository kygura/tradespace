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
import { maxLeverageForStop, qtyDecimals } from "../desk/risk.ts";
import { roundPx } from "../exec/guards.ts";
import { DAY, MAJORS } from "../journal/firms.ts";
import { entryStateReasons } from "../orders/state.ts";
import { floorRoom } from "../orders/sizing.ts";
import { firmLeverageOf, positionCapOf, rawLegs, riskCandidates } from "./size.ts";
import { buffersOf, dailyFloor, drawdownFloor, openRiskUsd, sameSideRiskUsd } from "./room.ts";
import { tightest, wonBy } from "./tight.ts";
import { AUTO_REFUSES, edgeOf, marketLine, stopAtCluster, zoneAt } from "../market-read.ts";
import { stopInDays } from "../volatility-day.ts";
import type { CheckCtx, CheckResult } from "./types.ts";

export { dailyFloor, drawdownFloor, openRiskUsd } from "./room.ts";

export type Check = (c: CheckCtx) => CheckResult;

const usd = (v: number) => `$${Math.round(v * 100) / 100}`;
const num = (v: number) => String(+v.toPrecision(6));
const res = (name: string, ok: boolean, detail: string, limit: number | null = null, value: number | null = null, source?: string): CheckResult => ({ name, ok, detail, limit, value, ...(source ? { source } : {}) });
const na = (name: string, why: string) => res(name, true, `not applicable: ${why}`);
const noSize = (name: string) => res(name, true, "not evaluated: no size could be worked out (see size_valid)");
const midnight = (now: number) => Math.floor(now / DAY) * DAY;

/** Room above each floor after the worst case of this trade and everything open, and the buffers each must keep. */
export function room(c: CheckCtx) {
  const { account: a, profile: p, sizing: s } = c;
  const df = dailyFloor(a, p);
  const ff = drawdownFloor(a, p);
  const r = floorRoom({ equity: a.equity, dayStartBalance: a.dayStartBalance, startingBalance: a.startBalance, dailyFloorUsd: df.usd, drawdownFloorUsd: ff.usd, openRiskUsd: openRiskUsd(a), pendingRiskUsd: a.pendingRiskUsd, worstUsd: s.worstLossUsd, dailyBufferPct: 0, floorBufferPct: 0 });
  const { dBuf, fBuf } = buffersOf(a, p);
  return { dailyUsd: r.dailyUsd, drawdownUsd: r.drawdownUsd, dBuf, fBuf, df, ff };
}

// ------------------------------------------------------------------------------------------------ account and state

export const accountActive: Check = ({ account: a }) => res("account_active", a.active, a.active ? `${a.id} is active` : `${a.id} is not active: it is not sized`);

export const tradingState: Check = ({ account: a, profile: p }) => {
  const why = entryStateReasons(p.switches, a.mode !== "dry");
  return res("trading_state", !why.length, why[0] ?? `entries allowed in ${a.mode} mode (TRADING_ENABLED ${p.switches.tradingEnabled}, kill ${p.switches.killed})`);
};

/** The profile could not be built live (stored limits or desk settings unreadable): no entry, with the reason named. */
export const profileReady: Check = ({ profile: p }) => res("profile_ready", !p.blocked, p.blocked ?? "risk profile built from the server env, the desk's settings and the stored limits");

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

/** Every intent must carry a stop: the one hard requirement on the order itself. */
export const stopPresent: Check = ({ intent: i }) => {
  const ok = typeof i.stop === "number" && Number.isFinite(i.stop) && i.stop > 0;
  return res("stop_present", ok, ok ? `stop ${num(i.stop)}` : "no stop: every entry must have one", null, ok ? i.stop : null);
};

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
  if (!i.targets.length && i.exit === "owner") return res("targets_present", true, "no take-profit on purpose: the owner decides when to sell, the size comes from the stop alone");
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

/** The maximum stop distance of a weekly setup, % of the entry. One weekly ATR is itself over the usual 8%: from September
 * to December 2026 it ran up to 17% on BTC, 20% on ETH and 24% on SOL, so 25% leaves room for a stop that clears it. The
 * dollar risk is the same at any distance, a wider stop is a smaller position. It only ever widens: a profile already over
 * it keeps its own. */
export const WEEKLY_MAX_STOP_PCT = 25;

export const stopDistanceMax: Check = ({ intent: i, profile: p }) => {
  const cap = (v: number | undefined) => (v != null && i.timeframe === "1w" ? Math.max(v, WEEKLY_MAX_STOP_PCT) : v);
  const t = tightest("min", [{ source: "desk", value: cap(p.desk?.maxStopPct) }, { source: "exec", value: cap(p.exec?.maxStopPct) }]);
  const legs = rawLegs(i);
  if (!t || !legs) return na("stop_distance_max_pct", "no maximum stop distance set");
  // the rung farthest from the stop is the binding one
  const v = Math.max(...legs.map((l) => stopPct(l.price, i.stop)));
  return res("stop_distance_max_pct", v <= t.value, `${v.toFixed(2)}% from the farthest rung to the stop; ${wonBy(t, (x) => `${x}%`)} maximum${i.timeframe === "1w" ? " for a weekly setup" : ""}`, t.value, +v.toFixed(4), t.source);
};

export const stopDistanceAtr: Check = ({ intent: i, profile: p }) => {
  if (!p.desk) return na("stop_distance_min_atr", "no ATR rule in the profile");
  // The stop is judged on the chart the setup is read on: a weekly swing's stop has to clear weekly noise. A named
  // timeframe whose ATR could not be read fails, it never falls back to the 1h one.
  const tf = i.timeframe ?? "1h";
  const atr = tf === "1h" ? i.market?.atr1h : i.market?.atrTf;
  const none = i.timeframe ? "" : "no timeframe given, measured against the 1h ATR";
  const legs = rawLegs(i);
  if (!(atr != null && atr > 0)) return res("stop_distance_min_atr", false, `no ${tf} ATR for this coin: cannot check the stop distance${none ? ` (${none})` : ""} (desk)`, null, null, "desk");
  if (!legs) return res("stop_distance_min_atr", false, "no entry price");
  const need = p.desk.minStopAtr * atr;
  const v = Math.min(...legs.map((l) => Math.abs(l.price - i.stop)));
  const r = res("stop_distance_min_atr", v >= need, `${num(v)} from the nearest rung to the stop vs ${p.desk.minStopAtr} x ${tf} ATR ${num(atr)} = ${num(need)}${none ? `; ${none}` : ""} (desk)`, need, v, "desk");
  return none ? { ...r, note: `stop distance: ${none}` } : r;
};

/** The stop against a normal day's range, and the size that follows from that distance. Context: it never fails. */
export const STOP_VS_DAY = "stop_vs_day_range";
export const stopVsDayRange: Check = ({ intent: i, sizing: s }) => {
  const legs = rawLegs(i);
  const w = legs?.reduce((a, l) => a + l.weight, 0) ?? 0;
  const entry = s.avgEntry > 0 ? s.avgEntry : w > 0 ? legs!.reduce((a, l) => a + l.price * l.weight, 0) / w : 0;
  const d = stopInDays(entry, i.stop, i.market?.atr1d);
  if (!d) return na(STOP_VS_DAY, "no normal 1d range read for this coin");
  const says = `stop ${d.stopPct.toFixed(2)}% from the average entry = ${d.days.toFixed(2)}x a normal 1d range (${d.dayPct.toFixed(2)}%)`;
  const oneDay = s.riskUsd / i.market!.atr1d!;
  const size = s.qty > 0 && s.riskUsd > 0 ? `; size ${num(s.qty)} ${i.coin} (${usd(s.notionalUsd)}), a stop one normal day wide would be ${+oneDay.toPrecision(3)} (${usd(oneDay * entry)}) for the same risk` : "";
  return res(STOP_VS_DAY, true, says + size, null, +d.days.toFixed(4));
};

/** Where the stop and the entries sit against the clusters read now. On auto a stop at a cluster is refused, unless the trade
 * says why it belongs at that one (Intent.stopAtCluster). Dry and approve accounts, and a send the owner approved, get a
 * warning. Code never moves the stop, and a missing map or an entry at a cluster never refuses. */
export const clusterCheck: Check = ({ intent: i, account: a }) => {
  const name = "stop_and_entry_vs_clusters";
  const m = i.market?.read;
  if (!m) return na(name, "the market around the coin was not read");
  const atr = i.market?.atrTf ?? i.market?.atr1h;
  const said: string[] = [];
  const at = stopAtCluster(m, i.side, i.stop, atr, i.stopAtCluster);
  const refuse = at != null && !at.kept && a.mode === "auto" && !i.ownerApproved;
  if (at) said.push(at.kept || i.ownerApproved ? at.words : refuse ? `${at.words}; move the stop past it, or say in stop_at_cluster why it stays there` : `${at.words} (${AUTO_REFUSES})`);
  for (const l of rawLegs(i) ?? []) {
    const e = zoneAt(m, i.side, l.price, edgeOf(l.price, atr));
    if (e) said.push(`the entry ${num(l.price)} sits at ${e.name}: price can run through it`);
  }
  const line = marketLine(m, i.side);
  const detail = [...said, line].filter(Boolean).join("; ") || "no cluster known on this side";
  if (m.gaps.length) said.push(`not known: ${m.gaps.join(", ")}`);
  return { ...res(name, !refuse, detail), ...(said.length ? { note: said.join("; ") } : {}) };
};

export const entryOrderType: Check = ({ intent: i, profile: p }) => {
  const market = i.orderType === "market";
  const pref = p.api?.limitEntriesPreferred ?? true;
  // never fails: a market entry is allowed, limit is only preferred
  const note = market && pref ? "market entry allowed; a resting limit is preferred (better fill, lower fee)" : undefined;
  return { ...res("entry_order_type", true, market ? `market entry allowed${pref ? "; limit is preferred" : ""}` : "limit entry (preferred)", null, null, p.api ? "api" : undefined), ...(note ? { note } : {}) };
};

/** How far through the mid a limit entry may sit, in % of the mid: a limit at the touch (a chase, a take at the current
 * price) is allowed, one clearly through it (it would fill at once as a taker) is not. The old desk allowed the same
 * 0.05% (git show ad1837b:src/desk/tools.ts, entryReasons). */
export const ENTRY_THROUGH_MID_PCT = 0.05;

/** How far a limit price sits through the mid in %, positive when through (a long above the mid, a short below it). */
export const throughMidPct = (side: "long" | "short", px: number, mid: number): number => ((side === "long" ? px - mid : mid - px) / mid) * 100;

/** How far a resting daily or weekly limit may wait from the mid: what that chart's bars usually cover in 20 of them, its
 * ATR times the square root. It follows current volatility and only ever widens the profile's own figure. */
export const ENTRY_AWAY_BARS = 20;

export const entryDistance: Check = ({ intent: i, profile: p }) => {
  const mid = i.market?.mid;
  const raw = rawLegs(i);
  if (i.orderType === "market") return na("entry_distance", "market entry fills at the mid");
  if (!(mid != null && mid > 0) || !raw) return res("entry_distance", false, "needs the mid price to see whether rungs rest");
  // The price that goes out is the rung rounded to the venue's tick (roundPx, as the sizing does): judge that one, so the
  // rounding can never carry a rung past the tolerance unseen.
  const sz = i.market?.szDecimals ?? qtyDecimals(i.coin, raw.reduce((t, l) => t + l.price, 0) / raw.length);
  const legs = raw.map((l) => ({ ...l, price: roundPx(l.price, sz) }));
  // 1e-9: the through-figure is a float quotient, a rung exactly at the tolerance is inside it.
  const crossing = legs.filter((l) => throughMidPct(i.side, l.price, mid) > ENTRY_THROUGH_MID_PCT + 1e-9);
  const away = Math.min(...legs.map((l) => (Math.abs(mid - l.price) / mid) * 100));
  // A daily or weekly limit waits at a level that is days away; only a shorter chart's has to be near.
  const own = p.desk?.maxEntryAwayPct;
  const atr = i.timeframe === "1d" || i.timeframe === "1w" ? i.market?.atrTf : null;
  const lim = own != null && atr ? Math.max(own, +((atr * Math.sqrt(ENTRY_AWAY_BARS) * 100) / mid).toFixed(1)) : own;
  const bad: string[] = [];
  if (crossing.length) bad.push(`${crossing.length} rung${crossing.length === 1 ? "" : "s"} (${crossing.map((l) => l.price).join(", ")}) ${crossing.length === 1 ? "is" : "are"} more than ${ENTRY_THROUGH_MID_PCT}% through the mid ${num(mid)}: it would fill at once as a taker, use a price that rests or a market order (api, desk)`);
  if (lim != null && away > lim && !i.rest) bad.push(`nearest rung ${away.toFixed(1)}% from the mid, over ${lim}% (desk: too far to be a plan for today)`);
  return res("entry_distance", !bad.length, bad.join("; ") || `nearest rung ${away.toFixed(2)}% from the mid, none more than ${ENTRY_THROUGH_MID_PCT}% through it`, lim ?? null, +away.toFixed(4), lim != null ? "desk" : undefined);
};

/** On top of entry_distance: a post-only entry gets none of its 0.05%, since past the mid the venue would refuse it. */
export const postOnlyRests: Check = ({ intent: i }) => {
  if (!i.postOnly) return na("post_only_rests", "not a post-only order");
  if (i.orderType === "market" || i.algo) return res("post_only_rests", false, "only a limit order can be post-only");
  const mid = i.market?.mid;
  const raw = rawLegs(i);
  if (!(mid != null && mid > 0) || !raw) return res("post_only_rests", false, "needs the mid price to see whether it rests");
  const sz = i.market?.szDecimals ?? qtyDecimals(i.coin, raw.reduce((t, l) => t + l.price, 0) / raw.length);
  const through = raw.map((l) => roundPx(l.price, sz)).filter((px) => throughMidPct(i.side, px, mid) > 1e-9);
  return res("post_only_rests", !through.length, through.length ? `${through.join(", ")} ${through.length === 1 ? "is" : "are"} through the mid ${num(mid)}: it would fill at once, so the venue would refuse it` : "every order rests at or behind the mid");
};

export const entryDrift: Check = ({ intent: i, profile: p }) => {
  const atr = i.market?.atr1h;
  const mid = i.market?.mid;
  if (i.orderType === "market") return na("entry_drift", "market entry fills at the mid");
  if (!p.exec || i.scanEntry == null) return na("entry_drift", "no scan entry to measure the move from");
  if (!(atr != null && atr > 0) || !(mid != null && mid > 0)) return na("entry_drift", "no ATR or mid (exec skips the check without ATR)");
  const d = Math.abs(mid - i.scanEntry) / atr;
  return res("entry_drift", d <= p.exec.maxDriftAtr, `price moved ${d.toFixed(2)} ATR since the scan; exec allows ${p.exec.maxDriftAtr}`, p.exec.maxDriftAtr, +d.toFixed(4), "exec");
};

export const minRR: Check = ({ intent: i, profile: p, sizing: s }) => {
  // the one hard R:R floor is the journal's; the desk's and journal's minRR are size ramps (see sizing), not floors
  const floor = p.journal?.rrFloor;
  if (floor == null) return na("min_rr", "no R:R floor set");
  if (!i.targets.length) return res("min_rr", true, "no target (see targets_present)");
  if (!s.targets.length) return noSize("min_rr");
  return res("min_rr", s.rr >= floor - 1e-9, `R:R ${s.rr} (lowest of fee-in, mean over targets, worst fill); hard floor ${floor} (journal), full size from ${p.journal!.minRR}${s.rrScale < 1 ? `, size at ${Math.round(s.rrScale * 100)}%` : ""}`, floor, s.rr, "journal");
};

// ------------------------------------------------------------------------------------------------------- the account

const off = (name: string) => res(name, true, "off");

export const maxOpenPositions: Check = ({ account: a, profile: p }) => {
  const cap = p.locks?.maxOpenPositions;
  if (cap == null) return off("max_open_positions");
  const v = a.positions.length + a.pendingEntries;
  return res("max_open_positions", v < cap, `${a.positions.length} open + ${a.pendingEntries} pending = ${v}; cap ${cap}`, cap, v, "profile");
};

export const maxEntriesPerDay: Check = ({ account: a, profile: p }) => {
  const cap = p.locks?.maxEntriesPerDay;
  if (cap == null) return off("max_entries_per_day");
  const v = p.guard ? (a.guard?.entriesToday ?? a.entriesToday) : a.entriesToday;
  return res("max_entries_per_day", v < cap, `${v} entries today; cap ${cap}`, cap, v, p.guard ? "guard" : "profile");
};

export const sameCoin: Check = ({ intent: i, account: a }) => {
  const c = i.coin.toUpperCase();
  const pos = a.positions.some((x) => x.coin.toUpperCase() === c);
  const work = a.working.some((w) => w.toUpperCase() === c);
  return res("same_coin", !pos && !work, pos ? `a ${i.coin} position is already open (no merging, no hedging)` : work ? `entry orders on ${i.coin} are already resting` : `no ${i.coin} position or resting entry`);
};

export const hedgeBan: Check = ({ intent: i, account: a, peers }) => {
  for (const x of [a, ...peers]) for (const p of x.positions) if (p.coin === i.coin && p.side !== i.side) return res("hedge_ban", false, `hedge ban: ${x.id} holds ${p.side} ${i.coin}`);
  for (const x of [a, ...peers]) for (const p of x.resting ?? []) if (p.coin === i.coin && p.side !== i.side) return res("hedge_ban", false, `hedge ban: ${x.id} has a ${p.side} ${i.coin} entry resting`);
  return res("hedge_ban", true, "no opposite position or resting entry on this coin in any account");
};

export const oneAlt: Check = ({ intent: i, account: a, peers, profile: p }) => {
  if (!p.locks?.oneAlt) return off("one_alt");
  if (MAJORS.includes(i.coin)) return res("one_alt", true, `${i.coin} is a major`);
  for (const x of [a, ...peers]) for (const q of x.positions) if (q.coin !== i.coin && !MAJORS.includes(q.coin)) return res("one_alt", false, `one alt at a time, ${x.id} holds ${q.coin}`, 1, 1, "profile");
  return res("one_alt", true, "no other alt open");
};

export const unprotectedPositions: Check = ({ account: a }) => {
  const bare = a.positions.filter((x) => x.stop == null).map((x) => x.coin);
  const pend = !Number.isFinite(a.pendingRiskUsd);
  return res("unprotected_positions", !bare.length && !pend, bare.length ? `open position without a stop: ${bare.join(", ")}` : pend ? "a resting entry has no stop" : "every open position and resting entry has a stop", 0, bare.length + (pend ? 1 : 0));
};

export const dailyHalt: Check = ({ account: a, profile: p }) => {
  const share = p.locks?.dailyHaltShare;
  if (share == null) return off("daily_halt");
  const df = dailyFloor(a, p);
  const limit = a.dayStartBalance * (df.pct.value / 100);
  const used = Math.max(0, a.dayStartBalance - a.equity);
  const cap = share * limit;
  return res("daily_halt", !(limit > 0 && used >= cap), `${usd(used)} of the ${usd(limit)} daily limit used (realised today ${usd(a.realisedPnlToday)}); halt at ${share * 100}% = ${usd(cap)}; daily limit ${wonBy(df.pct, (x) => `${x}%`)}`, cap, used, "profile");
};

const NO_BUFFER = { value: 0, source: "none", all: [{ source: "none", value: 0 }] };

export const dailyRoom: Check = (c) => {
  // The limit binds with no buffer set too.
  const { dailyUsd, dBuf: set, df } = room(c);
  const dBuf = set ?? NO_BUFFER;
  return res("daily_loss_room", dailyUsd >= dBuf.value - 0.005, `worst case leaves ${usd(dailyUsd)} above the daily floor ${usd(df.usd)} (${df.source}, limit ${wonBy(df.pct, (x) => `${x}%`)}); buffer ${wonBy(dBuf, usd)}`, dBuf.value, dailyUsd, dBuf.source);
};

export const drawdownRoom: Check = (c) => {
  const { drawdownUsd, fBuf: set, ff } = room(c);
  const fBuf = set ?? NO_BUFFER;
  return res("drawdown_floor_room", drawdownUsd >= fBuf.value - 0.005, `worst case leaves ${usd(drawdownUsd)} above the drawdown floor ${usd(ff.usd)} (${ff.source}, drawdown ${wonBy(ff.pct, (x) => `${x}%`)}); buffer ${wonBy(fBuf, usd)}`, fBuf.value, drawdownUsd, fBuf.source);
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
  if (p.lossStops === false) return na("journal_day_stop", "off for Hyperliquid accounts");
  const loss = a.dayStartBalance - a.equity;
  const lim = (L.dayLossPct / 100) * a.dayStartBalance;
  return res("journal_day_stop", !(loss >= lim), `down ${usd(loss)} today vs the own day stop ${usd(lim)} (${L.dayLossPct}% of the day-start balance)`, lim, loss, "journal");
};

export const journalDayLosses: Check = ({ account: a, profile: p, now }) => {
  const cap = p.locks?.maxLossesPerDay;
  if (cap == null) return off("journal_day_losses");
  const n = a.losses.filter((x) => x.at >= midnight(now)).length;
  return res("journal_day_losses", n < cap, `${n} losing trades today, limit ${cap}`, cap, n, "profile");
};

export const journalWeekStop: Check = ({ account: a, profile: p }) => {
  const L = p.journal;
  if (!L) return na("journal_week_stop", "no journal limits");
  if (p.lossStops === false) return na("journal_week_stop", "off for Hyperliquid accounts");
  const loss = a.weekStartBalance - a.equity;
  const lim = (L.weekLossPct / 100) * a.startBalance;
  return res("journal_week_stop", !(loss >= lim), `down ${usd(loss)} this week vs the week stop ${usd(lim)} (${L.weekLossPct}% of the account)`, lim, loss, "journal");
};

export const journalCooldown: Check = ({ account: a, profile: p, peers, now }) => {
  const min = p.locks?.cooldownMin;
  if (min == null || !(min > 0)) return off("journal_cooldown");
  const last = Math.max(0, ...[a, ...peers].flatMap((x) => x.losses.map((l) => l.at)));
  const left = last + min * 60_000 - now;
  return res("journal_cooldown", !(last && left > 0), last && left > 0 ? `cooldown after a loss: ${Math.ceil(left / 60_000)} more minutes of ${min}` : `no loss in the last ${min} minutes`, min, last ? Math.round((now - last) / 60_000) : null, "profile");
};

export const coinCooldown: Check = ({ intent: i, account: a, profile: p, peers, now }) => {
  const min = p.locks?.coinCooldownMin;
  if (min == null || !(min > 0)) return off("coin_cooldown");
  const last = Math.max(0, ...[a, ...peers].flatMap((x) => x.losses.filter((l) => l.coin === i.coin).map((l) => l.at)));
  const left = last + min * 60_000 - now;
  return res("coin_cooldown", !(last && left > 0), last && left > 0 ? `a loss on ${i.coin} ${Math.round((now - last) / 60_000)}m ago, no re-entry for ${min}m` : `no loss on ${i.coin} inside ${min}m`, min, last ? Math.round((now - last) / 60_000) : null, "profile");
};

export const probation: Check = ({ account: a, profile: p, now }) => {
  if (!p.journal) return na("probation", "no journal limits");
  if (p.own?.probation === false && !p.guard?.probation) return na("probation", "off for this account (its own setting)");
  if (p.guard?.probation && a.guard?.probationDue) return res("probation", false, "equity fell halfway to the floor: the guard starts probation on its next tick", null, null, "guard");
  const on = a.probationUntil != null && a.probationUntil > now;
  return res("probation", !on, on ? `probation: equity fell halfway to the floor, no new entry until ${new Date(a.probationUntil!).toISOString().slice(0, 16)}Z` : "not on probation", null, null, "journal");
};

// ------------------------------------------------------------------------------------------------- size and exposure

export const sizeValid: Check = ({ sizing: s }) => res("size_valid", s.ok, s.ok ? `${s.qty} for ${usd(s.notionalUsd)} notional, ${usd(s.riskUsd)} at the stop (budget ${usd(s.budgetUsd)}, set by ${s.budgetSource})` : (s.reason ?? "no size"));

export const maxRiskPerTrade: Check = ({ account: a, profile: p, intent: i, sizing: s }) => {
  if (!s.ok) return noSize("max_risk_per_trade");
  const t = tightest("min", riskCandidates(a, p, i.coin, i));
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

export const sameSideRiskCap: Check = ({ account: a, profile: p, intent: i, sizing: s }) => {
  const L = p.journal;
  if (!L) return na("same_side_risk_cap", "no journal limits");
  if (!s.ok) return noSize("same_side_risk_cap");
  const cap = (L.sameSideRisk / 100) * a.startBalance;
  const open = sameSideRiskUsd(a, i.side);
  if (!Number.isFinite(open)) return res("same_side_risk_cap", false, `${i.side} risk unknown (a position or resting entry has no stop)`, cap, null, "journal");
  return res("same_side_risk_cap", open + s.riskUsd <= cap + 0.005, `${i.side} risk would be ${usd(open + s.riskUsd)} (${usd(open)} + ${usd(s.riskUsd)}), cap ${usd(cap)} in one direction (${L.sameSideRisk}% of the account)`, cap, open + s.riskUsd, "journal");
};

export const leverageCap: Check = ({ account: a, profile: p, intent: i, sizing: s }) => {
  if (!s.ok) return noSize("leverage_cap");
  const t = tightest("min", [{ source: "firm", value: firmLeverageOf(a, i.coin) }, { source: "exec", value: p.exec?.maxLeverage }, { source: "api", value: p.api?.maxLeverage }, { source: "regime", value: i.regimeMaxLeverage }, { source: "requested leverage", value: i.maxLeverage }]);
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
  return res("min_order_size", v >= t.value, `smallest rung ${usd(v)}; minimum: ${wonBy(t, usd)}${s.shrink ? `; the size was cut to fit the room under the ${s.shrink.by}, now below the minimum` : ""}`, t.value, v, t.source);
};

export const liquidationBuffer: Check = ({ account: a, profile: p, intent: i, sizing: s }) => {
  if (!p.desk) return na("liquidation_buffer", "no liquidation rule in the profile");
  if (!s.ok) return noSize("liquidation_buffer");
  const need = p.firm.leverageMode === "fixed" ? firmLeverageOf(a, i.coin) : Math.max(1, Math.ceil(s.notionalUsd / a.equity - 1e-9));
  const cap = maxLeverageForStop(s.avgEntry, s.stop);
  return res("liquidation_buffer", need <= cap, `${need}x needed${p.firm.leverageMode === "fixed" ? " (fixed by the firm)" : ""}; the stop sits inside the estimated liquidation up to ${cap}x (desk)`, cap, need, "desk");
};

export const rungCount: Check = ({ profile: p, sizing: s, intent: i }) => {
  const max = p.locks?.maxRungs;
  if (max == null) return off("rung_count");
  const n = rawLegs(i)?.length ?? 0;
  return res("rung_count", n <= max, `${n} rungs, at most ${max}${s.legs.length && s.legs.length < n ? ` (${s.legs.length} distinct at the tick size)` : ""}`, max, n, "profile");
};

/** Every check with the name it reports, in the order the report lists them: state, the trade, the account, the locks,
 * the size. A test holds each function to its registered name. */
export const CHECKS: ReadonlyArray<readonly [string, Check]> = [
  ["account_active", accountActive], ["profile_ready", profileReady], ["trading_state", tradingState], ["session_window", sessionWindow], ["event_blackout", eventBlackout],
  ["account_figures", accountFigures], ["market_price", marketPrice],
  ["stop_present", stopPresent], ["stop_geometry", stopGeometry], ["targets_present", targetsPresent], ["stop_distance_min_pct", stopDistanceMin], ["stop_distance_max_pct", stopDistanceMax],
  ["stop_distance_min_atr", stopDistanceAtr], [STOP_VS_DAY, stopVsDayRange], ["stop_and_entry_vs_clusters", clusterCheck], ["entry_order_type", entryOrderType], ["entry_distance", entryDistance], ["post_only_rests", postOnlyRests], ["entry_drift", entryDrift], ["min_rr", minRR],
  ["max_open_positions", maxOpenPositions], ["max_entries_per_day", maxEntriesPerDay], ["same_coin", sameCoin], ["hedge_ban", hedgeBan], ["one_alt", oneAlt],
  ["unprotected_positions", unprotectedPositions], ["daily_halt", dailyHalt], ["profit_target", profitTarget],
  ["journal_day_stop", journalDayStop], ["journal_day_losses", journalDayLosses], ["journal_week_stop", journalWeekStop], ["journal_cooldown", journalCooldown],
  ["coin_cooldown", coinCooldown], ["probation", probation],
  ["size_valid", sizeValid], ["max_risk_per_trade", maxRiskPerTrade], ["open_risk_cap", openRiskCap], ["same_side_risk_cap", sameSideRiskCap], ["daily_loss_room", dailyRoom], ["drawdown_floor_room", drawdownRoom],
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
