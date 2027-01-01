// The journal's maths and the pre-trade gate. Pure functions: the stored journal, the time and (when read) Propr's live
// account in, rows, account state and GO/BLOCK out. Nothing here touches the network or places an order.
import { ACCT_ROOM_EPS, round2 } from "./util.ts";
import { ACCOUNT_DEFAULT, ACCTS, DAY, DD, FEE, MAJORS, NAME, PLANS, RESET_OFFSET, firmCaps, rulesOf, tierOf, type Account, type AcctId, type Side, type Status } from "./firms.ts";
import { rrScale, type Limits } from "./limits.ts";
import type { PlanTarget, Rung } from "./plan-math.ts";

export type GateStamp = { verdict: "go" | "block"; reasons: string[]; override: boolean; by: "app" | "propr-sync"; checked_at: string; regime: string | null };

export type Trade = {
  id: string;
  account: AcctId;
  pair: string;
  side: Side;
  order: "market" | "limit" | "stop" | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  /** % of the account lost if the stop fills. */
  risk_pct: number | null;
  /** Propr leverage he set (Breakout's is fixed). */
  leverage: number | null;
  status: Status;
  exit: number | null;
  /** The firm's own result in %, when known (Propr's realized P&L, or typed from Breakout's dashboard). */
  result_pct: number | null;
  opened: string | null;
  closed: string | null;
  source: "manual" | "screenshot" | "propr";
  /** Propr position this row mirrors, for sync. */
  propr_key: string | null;
  /** When that position opened at Propr, where `opened` says something else (a row he typed). */
  propr_opened?: string | null;
  /** The Propr account the row is on (its full Propr id), set by the sync. Absent: the account the journal mirrored before
   * it read them all, or a row typed by hand (the primary account's). */
  propr_account?: string | null;
  /** That account's starting balance, which the row's percentages are of. Absent: the firm card's size. */
  propr_size?: number | null;
  line: string;
  note: string;
  gate: GateStamp | null;
  /** The plan's entry ladder and the plan it came from, when placed from a written plan. */
  ladder?: Rung[] | null;
  /** Its targets with a share each, when there is more than the one in `target` (the first reached). */
  targets?: PlanTarget[] | null;
  plan_id?: string | null;
  /** Shared by the trades one press placed on several accounts. */
  plan_group?: string | null;
};

export type Payout = { id: string; date: string; account: AcctId; net_usd: number; note: string };

/** Propr's account as read from its API (read-only). */
export type ProprLive = {
  readAt: string;
  accountId: string;
  startingBalance: number;
  balance: number;
  equity: number;
  dayStartBalance: number;
  /** A 2-Step account: its trailing floor in dollars and its daily limit, %. */
  floorUsd?: number;
  dailyPct?: number;
  /** What the open positions lose at their stops; Infinity when one has no stop. */
  openRiskUsd: number;
  unprotected: string[];
  firmLeverage: { defaultMax: number; overrides: Record<string, number> } | null;
};

export type RegimeFit = { riskScale: number; maxLeverage: number; note: string };

const ts = (s: string | null | undefined) => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isFinite(t) ? t : null;
};
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
const mean = (a: number[]) => (a.length ? sum(a) / a.length : 0);

/** Whether two rows are on one account. An untagged Propr row could be on any, so it counts with each. */
const sameAcct = (a: Trade, b: Trade) => a.account === b.account && (a.account !== "propr" || !a.propr_account || !b.propr_account || a.propr_account === b.propr_account);

const conf = (accounts: Record<AcctId, Account>, id: AcctId) => {
  const a = { ...ACCOUNT_DEFAULT[id], ...(accounts[id] ?? {}) };
  return { ...a, plan: DD[a.plan] ? a.plan : "classic", sinceT: ts(a.since), ...rulesOf(a) };
};

const weekStart = (now: number) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * DAY;
};
const dayStart = (acct: AcctId, now: number) => {
  const f = RESET_OFFSET[acct];
  return Date.parse(new Date(now - f).toISOString().slice(0, 10) + "T00:00:00Z") + f;
};

/** Per-trade risk cap in %: the account's cap, scaled by tier, halved below −4%. */
export const riskCap = (G: Limits, acct: AcctId, pair: string, halved: boolean) =>
  Math.round(((acct === "breakout" ? G.riskBreakout : G.riskPropr) * tierOf(pair) * (halved ? 0.5 : 1)) * 1000) / 1000;

export type Row = Trade & {
  n: number;
  stop_pct: number | null;
  planned_rr: number | null;
  realized_r: number | null;
  pnl_pct: number | null;
  pnl_usd: number | null;
  size_usd: number | null;
  prior: boolean;
  flags: string[];
};

type Journal = { accounts: Record<AcctId, Account>; trades: Trade[]; payouts: Payout[] };

/** Each trade with its R:R, realized R, P&L estimate and the rules it broke when it was opened. */
export function computeRows(j: Journal, G: Limits): Row[] {
  const C = { breakout: conf(j.accounts, "breakout"), propr: conf(j.accounts, "propr") };
  const pays = j.payouts
    .map((p) => ({ acct: p.account, t: ts(p.date), net: p.net_usd }))
    .filter((p): p is { acct: AcctId; t: number; net: number } => p.t != null && Number.isFinite(p.net) && (C[p.acct].sinceT == null || p.t >= C[p.acct].sinceT!))
    .map((p) => ({ ...p, gross: (p.net / (C[p.acct].split / 100) / C[p.acct].size) * 100 }));
  const base = j.trades.map((t) => {
    const c = C[t.account];
    const s = t.side === "short" ? -1 : 1;
    const dist = t.entry != null && t.stop != null ? s * (t.entry - t.stop) : null;
    const ok = dist != null && dist > 0;
    const stopPct = ok ? (dist / t.entry!) * 100 : null;
    const plannedRr = ok && t.target != null ? (s * (t.target - t.entry!)) / dist! : null;
    const isClosed = t.status === "closed";
    const realizedR = ok && isClosed && t.exit != null ? (s * (t.exit - t.entry!)) / dist! : null;
    const lever = ok && t.risk_pct != null ? t.risk_pct / stopPct! : null;
    const tOpen = ts(t.opened);
    const tClose = ts(t.closed);
    const prior = c.sinceT != null && tOpen != null && tOpen < c.sinceT;
    let pnl: number | null = null;
    if (isClosed) {
      if (t.result_pct != null) pnl = t.result_pct;
      else if (realizedR != null && t.risk_pct != null && lever != null) {
        const days = tOpen != null && tClose != null ? Math.max(0, (tClose - tOpen) / DAY) : 0;
        pnl = realizedR * t.risk_pct - lever * FEE[t.account] - (t.account === "breakout" ? lever * 0.033 * days : 0);
      }
    }
    return { t, ok, stopPct, plannedRr, realizedR, lever, tOpen, tClose, pnl, isClosed, prior, risk: t.risk_pct ?? 0 };
  });
  type B = (typeof base)[number];
  const live = base.filter((b) => b.t.status !== "cancelled" && b.t.status !== "blocked" && !b.prior);
  // The account as it stood just before `self` was opened, to judge that trade by the rules at the time.
  const state = (acct: AcctId, T: number, self: B) => {
    const here = (o: B) => o !== self && sameAcct(o.t, self.t);
    const d0 = dayStart(acct, T);
    const my = pays.filter((p) => p.acct === acct && p.t <= T);
    const resetT = acct === "propr" && my.length ? Math.max(...my.map((p) => p.t)) : -Infinity;
    const grossAll = acct === "propr" ? 0 : sum(my.map((p) => p.gross));
    const grossBefore = acct === "propr" ? 0 : sum(my.filter((p) => p.t < d0).map((p) => p.gross));
    const anchorT = Math.max(d0, resetT);
    const done = live.filter((o) => here(o) && o.isClosed && o.pnl != null && o.tClose != null && o.tClose <= T);
    const sinceReset = done.filter((o) => o.tClose! > resetT);
    const bal = sum(sinceReset.map((o) => o.pnl!)) - grossAll;
    const anchorBal = 100 + sum(sinceReset.filter((o) => o.tClose! < anchorT).map((o) => o.pnl!)) - grossBefore;
    const today = done.filter((o) => o.tClose! >= d0);
    const open = sum(live.filter((o) => here(o) && o.t.status !== "planned" && o.tOpen != null && o.tOpen < T && (o.tClose == null || o.tClose > T)).map((o) => o.risk));
    return {
      bal,
      open,
      dailyLimit: (C[acct].daily / 100) * anchorBal,
      dayPnl: sum(done.filter((o) => o.tClose! >= anchorT).map((o) => o.pnl!)),
      ownDayPnl: sum(today.map((o) => o.pnl!)),
      dayLosses: today.filter((o) => o.pnl! < 0).length,
      weekPnl: sum(done.filter((o) => o.tClose! >= weekStart(T)).map((o) => o.pnl!)),
    };
  };
  const rows: Row[] = base.map((b) => {
    const t = b.t;
    const c = C[t.account];
    const firm = NAME[t.account];
    const dd = c.dd;
    const size = t.propr_size || c.size;
    const flags: string[] = [];
    if (t.status !== "blocked") {
      if (!b.ok) flags.push("Stop on the wrong side or missing");
      if (b.tOpen != null && !b.prior) {
        const st = state(t.account, b.tOpen, b);
        const cap = riskCap(G, t.account, t.pair, st.bal <= -4);
        if (b.risk > cap + 1e-9) flags.push(`Risk above your ${cap}% cap for ${t.pair}`);
        if (st.dayLosses >= G.dayLosses) flags.push(`Opened after ${G.dayLosses} losses that day`);
        if (G.dayLossPct + st.ownDayPnl - st.open - b.risk < -1e-9) flags.push(`Its stop would take the day past −${G.dayLossPct}%`);
        if (G.weekLossPct + st.weekPnl - st.open - b.risk < -1e-9) flags.push(`Its stop would take the week past −${G.weekLossPct}%`);
        if (st.open + b.risk > G.openRisk + 1e-9) flags.push(`Open risk on ${firm} over ${G.openRisk}%`);
        if (st.dailyLimit + st.dayPnl - st.open - b.risk < 0) flags.push(`Its stop would breach ${firm}'s daily limit`);
        if (st.bal - st.open - b.risk < -dd) flags.push(`Its stop would breach the ${dd}% floor on ${firm} ${PLANS[c.plan]}`);
      }
      if (b.ok && t.target == null) flags.push("No target");
      else if (b.plannedRr != null && b.plannedRr <= 0) flags.push("Target on the wrong side");
      else if (b.plannedRr != null && b.plannedRr < G.rrFloor) flags.push(`Plan R:R under ${G.rrFloor}`);
      if (t.gate?.override) flags.push("Entered against the gate");
      const caps = firmCaps(t.account, t.pair);
      if (b.lever != null && b.lever > caps.lev + 1e-9) flags.push(`Size needs more than ${caps.lev}x on ${firm}`);
      if (b.lever != null && caps.capUsd && b.lever * size > caps.capUsd) flags.push(`Size over ${firm}'s cap for ${t.pair}`);
    }
    return {
      ...t,
      n: 0,
      stop_pct: round2(b.stopPct),
      planned_rr: round2(b.plannedRr),
      realized_r: round2(b.realizedR),
      pnl_pct: round2(b.pnl),
      pnl_usd: b.pnl == null ? null : Math.round((b.pnl / 100) * size),
      size_usd: b.lever == null ? null : Math.round(b.lever * size),
      prior: b.prior,
      flags,
    };
  });
  rows.sort((a, b) => (ts(a.opened) ?? 0) - (ts(b.opened) ?? 0));
  rows.forEach((r, i) => (r.n = i + 1));
  return rows;
}

export type AcctState = {
  id: AcctId;
  firm: string;
  label: string;
  size: number;
  plan: string;
  dd: number;
  tgt: number;
  /** The firm's daily loss limit, % of the day's starting balance. */
  daily: number;
  balance_usd: number;
  bal_pct: number;
  daily_room_usd: number;
  floor_room_usd: number;
  floor_usd: number;
  target_usd: number;
  progress_usd: number;
  own_day_room: number;
  week_room: number;
  open_risk: number;
  /** Risk open per direction, %. What Propr's own stops add over the journal's rows counts on both sides. */
  side_risk: Record<Side, number>;
  today_losses: number;
  halved: boolean;
  source: "journal" | "propr";
  unprotected: string[];
};

export type Stats = {
  breakout: AcctState;
  propr: AcctState;
  all: { last_loss_t: number | null; blocked_week: number; override_week: number; logged: number; closed: number; wins: number; win_rate: number | null; avg_r: number | null; total_r: number | null; worst_streak: number; avg_plan_rr: number | null; pnl_usd: number };
};

/** Where each account stands now. Propr's own balance, equity and stops win over the journal when they've been read.
 * `proprId`: which Propr account the `propr` figures are for; rows tagged with another one are left out of them. */
export function computeStats(j: Journal, rows: Row[], G: Limits, now: number, propr: ProprLive | null = null, proprId: string | null = propr?.accountId ?? null): Stats {
  const live = rows.filter((r) => r.status !== "cancelled" && r.status !== "blocked");
  const closedAll = live.filter((r) => r.status === "closed" && r.pnl_pct != null).sort((a, b) => (ts(a.closed) ?? 0) - (ts(b.closed) ?? 0));
  const out: Partial<Stats> = {};
  const elsewhere = (r: Row) => r.account === "propr" && proprId != null && !!r.propr_account && r.propr_account !== proprId;
  // The other Propr accounts' closed trades still count in the total.
  let pnlAll = sum(live.filter((r) => elsewhere(r) && !r.prior && r.status === "closed").map((r) => r.pnl_usd ?? 0));
  for (const id of ACCTS) {
    const c = conf(j.accounts, id);
    const S = c.size;
    const dd = c.dd;
    const mine = live.filter((r) => r.account === id && !r.prior && !elsewhere(r));
    const closed = mine.filter((r) => r.status === "closed" && r.pnl_pct != null && ts(r.closed) != null);
    const pays = j.payouts
      .filter((p) => p.account === id && ts(p.date) != null && ts(p.date)! <= now && (c.sinceT == null || ts(p.date)! >= c.sinceT))
      .map((p) => ({ t: ts(p.date)!, gross: (p.net_usd / (c.split / 100) / S) * 100 }));
    const d0 = dayStart(id, now);
    const resetT = id === "propr" && pays.length ? Math.max(...pays.map((p) => p.t)) : -Infinity;
    const grossAll = id === "propr" ? 0 : sum(pays.map((p) => p.gross));
    const grossBefore = id === "propr" ? 0 : sum(pays.filter((p) => p.t < d0).map((p) => p.gross));
    const anchorT = Math.max(d0, resetT);
    const sinceReset = closed.filter((r) => ts(r.closed)! > resetT);
    let bal = sum(sinceReset.map((r) => r.pnl_pct!)) - grossAll;
    const anchorBal = 100 + sum(sinceReset.filter((r) => ts(r.closed)! < anchorT).map((r) => r.pnl_pct!)) - grossBefore;
    const dayPnl = sum(closed.filter((r) => ts(r.closed)! >= anchorT).map((r) => r.pnl_pct!));
    const today = closed.filter((r) => ts(r.closed)! >= d0);
    const ownDay = sum(today.map((r) => r.pnl_pct!));
    const weekPnl = sum(closed.filter((r) => ts(r.closed)! >= weekStart(now)).map((r) => r.pnl_pct!));
    let open = sum(mine.filter((r) => r.status === "open").map((r) => r.risk_pct ?? 0));
    const logged = open;
    const sideRisk = (side: Side) => sum(mine.filter((r) => r.status === "open" && r.side === side).map((r) => r.risk_pct ?? 0)) + Math.max(0, open - logged);
    let dailyRoomUsd = ((c.daily / 100) * anchorBal + dayPnl - open) / 100 * S;
    let floorRoomUsd = ((dd + bal - open) / 100) * S;
    let source: AcctState["source"] = "journal";
    let unprotected: string[] = [];
    if (id === "propr" && propr && propr.startingBalance > 0) {
      // Propr's own figures: equity against its daily floor and static floor, minus what every open stop would lose.
      const start = propr.startingBalance;
      const riskUsd = Number.isFinite(propr.openRiskUsd) ? propr.openRiskUsd : propr.equity;
      bal = (propr.balance / start - 1) * 100;
      open = Math.max(open, (riskUsd / start) * 100);
      dailyRoomUsd = propr.equity - propr.dayStartBalance * (1 - (propr.dailyPct ?? c.daily) / 100) - riskUsd;
      floorRoomUsd = propr.equity - (propr.floorUsd ?? start * (1 - dd / 100)) - riskUsd;
      unprotected = propr.unprotected;
      source = "propr";
    }
    const size = id === "propr" && propr?.startingBalance ? propr.startingBalance : S;
    pnlAll += (sum(closed.map((r) => r.pnl_pct!)) / 100) * S;
    out[id] = {
      id,
      firm: NAME[id],
      label: `$${Math.round(size).toLocaleString("en-US")} · ${PLANS[c.plan]} · ${c.split}% split · ${c.stage === "funded" ? "funded" : c.stage === "passed" ? "passed, funding pending" : "evaluation"}`,
      size,
      plan: c.plan,
      dd,
      tgt: c.tgt,
      daily: c.daily,
      balance_usd: size * (1 + bal / 100),
      bal_pct: round2(bal) ?? 0,
      daily_room_usd: dailyRoomUsd,
      floor_room_usd: floorRoomUsd,
      floor_usd: size * (1 - dd / 100),
      target_usd: (c.tgt / 100) * size,
      progress_usd: (bal / 100) * size,
      own_day_room: round2(G.dayLossPct + ownDay - open) ?? 0,
      week_room: round2(G.weekLossPct + weekPnl - open) ?? 0,
      open_risk: round2(open) ?? 0,
      side_risk: { long: round2(sideRisk("long")) ?? 0, short: round2(sideRisk("short")) ?? 0 },
      today_losses: today.filter((r) => r.pnl_pct! < 0).length,
      halved: bal <= -4,
      source,
      unprotected,
    };
  }
  const wins = closedAll.filter((r) => r.pnl_pct! > 0).length;
  let worst = 0;
  let run = 0;
  for (const r of closedAll) {
    run = r.pnl_pct! <= 0 ? run + 1 : 0;
    worst = Math.max(worst, run);
  }
  const rs = closedAll.map((r) => r.realized_r).filter((x): x is number => x != null);
  const plans = live.map((r) => r.planned_rr).filter((x): x is number => x != null);
  const losses = closedAll.filter((r) => r.pnl_pct! < 0).map((r) => ts(r.closed)).filter((x): x is number => x != null);
  const wk = weekStart(now);
  out.all = {
    last_loss_t: losses.length ? Math.max(...losses) : null,
    blocked_week: rows.filter((r) => r.status === "blocked" && (ts(r.opened) ?? 0) >= wk).length,
    override_week: rows.filter((r) => r.gate?.override && (ts(r.opened) ?? 0) >= wk).length,
    logged: live.length,
    closed: closedAll.length,
    wins,
    win_rate: closedAll.length ? (wins / closedAll.length) * 100 : null,
    avg_r: rs.length ? round2(mean(rs)) : null,
    total_r: rs.length ? round2(sum(rs)) : null,
    worst_streak: worst,
    avg_plan_rr: plans.length ? round2(mean(plans)) : null,
    pnl_usd: Math.round(pnlAll),
  };
  return out as Stats;
}

export type Draft = { account: AcctId; pair: string; side: Side; entry: number; stop: number | null; target: number | null; risk_pct: number | null; leverage: number | null };

export type GateAcct = { risk: number; cap: number; riskUsd: number; notional: number | null; units: number | null; levNeed: number | null; firmLev: number; setLev: number | null; blocks: string[]; go: boolean };
/** rrScale: share of the risk cap the R:R allows (1 at minRR and above). */
export type GateResult = { rr: number | null; rrScale: number; stopPct: number | null; regime: RegimeFit | null; per: Record<AcctId, GateAcct> };

const fx = (x: number, d = 2) => x.toFixed(d).replace(/\.?0+$/, "");
const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;

/** GO or BLOCK, with the size, for the same trade on both accounts. Risk left blank means "size me at my cap". */
export function gateCheck(t: Draft, ctx: { rows: Row[]; stats: Stats; G: Limits; now: number; regime: RegimeFit | null; propr: ProprLive | null; /** The Propr account the trade is on. */ proprId?: string | null }): GateResult {
  const { rows, stats, G, now, regime: rg } = ctx;
  const s = t.side === "short" ? -1 : 1;
  const dist = t.stop != null && Number.isFinite(t.stop) ? s * (t.entry - t.stop) : NaN;
  const okStop = dist > 0;
  const stopPct = okStop ? (dist / t.entry) * 100 : null;
  const rr = okStop && t.target != null && Number.isFinite(t.target) ? (s * (t.target - t.entry)) / dist : null;
  const open = rows.filter((r) => r.status === "open");
  const common: string[] = [];
  if (t.stop == null || !Number.isFinite(t.stop)) common.push("No stop. Every trade needs one before it can be sized.");
  else if (!okStop) common.push(`The stop is on the wrong side of the entry for a ${t.side}.`);
  if (okStop && rr == null) common.push("No target, so the R:R can't be checked.");
  else if (rr != null && rr < G.rrFloor) common.push(`R:R is ${fx(rr)}, under your ${G.rrFloor} floor.`);
  const scale = rr != null && rr >= G.rrFloor ? rrScale(rr, G) : 1;
  const last = stats.all.last_loss_t;
  if (G.cooldownMin > 0 && last != null && now - last < G.cooldownMin * 60_000) common.push(`Cooling off after a loss: ${Math.ceil((G.cooldownMin * 60_000 - (now - last)) / 60_000)} min to go.`);
  if (G.oneAlt && t.pair && !MAJORS.includes(t.pair)) {
    const o = open.find((r) => !MAJORS.includes(r.pair));
    if (o) common.push(`An alt is already open (${o.pair} on ${NAME[o.account]}). One alt at a time.`);
  }
  const per = {} as Record<AcctId, GateAcct>;
  for (const id of ACCTS) {
    const st = stats[id];
    const blocks: string[] = [];
    if (st.unprotected.length) blocks.push(`Open ${st.unprotected.join(", ")} on ${NAME[id]} has no stop. Set one first.`);
    const cap = Math.round(riskCap(G, id, t.pair, st.halved) * (rg ? rg.riskScale : 1) * scale * 1000) / 1000;
    const risk = t.risk_pct != null && Number.isFinite(t.risk_pct) ? t.risk_pct : cap;
    const riskUsd = (st.size * risk) / 100;
    const notional = okStop ? riskUsd / (stopPct! / 100) : null;
    const units = notional != null ? notional / t.entry : null;
    const levNeed = notional != null ? notional / st.size : null;
    const caps = firmCaps(id, t.pair, ctx.propr?.firmLeverage);
    if (!(risk > 0)) blocks.push("Risk has to be above 0.");
    if (risk > cap + 1e-9) blocks.push(`Risk ${fx(risk)}% is over your ${cap}% cap for ${t.pair}${rg && rg.riskScale < 1 ? " in this regime" : ""}${scale < 1 ? ` at R:R ${fx(rr!)}` : ""}.`);
    if (st.today_losses >= G.dayLosses) blocks.push(`Day stopped: ${st.today_losses} losses today.`);
    else if (st.own_day_room - risk < -1e-9) blocks.push(`Its stop would take your day past −${G.dayLossPct}%.`);
    if (st.week_room - risk < -1e-9) blocks.push(`Its stop would take your week past −${G.weekLossPct}%.`);
    if (st.open_risk + risk > G.openRisk + 1e-9) blocks.push(`Open risk would be ${fx(st.open_risk + risk)}%, over your ${G.openRisk}%.`);
    if (st.side_risk[t.side] + risk > G.sameSideRisk + 1e-9) blocks.push(`Open ${t.side} risk would be ${fx(st.side_risk[t.side] + risk)}%, over your ${G.sameSideRisk}% in one direction.`);
    if (riskUsd > st.daily_room_usd + ACCT_ROOM_EPS) blocks.push(`Its stop would break ${NAME[id]}'s daily loss limit (${usd(Math.max(0, st.daily_room_usd))} left).`);
    if (riskUsd > st.floor_room_usd + ACCT_ROOM_EPS) blocks.push(`Its stop would break the ${st.dd}% floor (${usd(Math.max(0, st.floor_room_usd))} left).`);
    if (levNeed != null && levNeed > caps.lev + 1e-9) blocks.push(`The size needs ${fx(levNeed, 1)}x, over ${NAME[id]}'s ${caps.lev}x on ${t.pair}.`);
    if (notional != null && caps.capUsd && notional > caps.capUsd) blocks.push(`Size is over ${NAME[id]}'s ${usd(caps.capUsd)} cap for ${t.pair}.`);
    let setLev: number | null = null;
    if (id === "propr") {
      const regCap = rg ? rg.maxLeverage : null;
      const want = t.leverage != null && t.leverage > 0 ? t.leverage : null;
      if (want != null && want > caps.lev) blocks.push(`Propr allows ${caps.lev}x on ${t.pair}.`);
      else if (regCap != null && want != null && want > regCap) blocks.push(`Leverage ${fx(want, 1)}x is over the regime's ${regCap}x cap for this trade.`);
      if (regCap != null && levNeed != null && levNeed > regCap + 1e-9) blocks.push(`The size needs ${fx(levNeed, 1)}x, over the regime's ${regCap}x cap.`);
      if (want != null && levNeed != null && want < levNeed - 1e-9) blocks.push(`At ${fx(want, 1)}x the margin can't carry this size; it needs ${Math.ceil(levNeed - 1e-9)}x.`);
      setLev = want ?? (levNeed != null ? Math.max(1, Math.ceil(levNeed - 1e-9)) : null);
    }
    const other = (r: Row) => r.account !== id || (id === "propr" && !!ctx.proprId && !!r.propr_account && r.propr_account !== ctx.proprId);
    const opp = open.find((r) => other(r) && r.pair === t.pair && r.side !== t.side);
    if (opp) blocks.push(`It offsets your open ${t.pair} ${opp.side} on ${NAME[opp.account]}, which both firms ban.`);
    const all = common.concat(blocks);
    per[id] = { risk, cap, riskUsd, notional, units, levNeed, firmLev: caps.lev, setLev, blocks: all, go: all.length === 0 };
  }
  return { rr, rrScale: scale, stopPct, regime: rg, per };
}
