// Guardrails for agent-placed trades. Pure functions: a ladder request, the account and the market in, a sized plan or
// the reasons it was refused out. Every limit comes from the server's environment; nothing the caller sends can loosen
// one. R:R is reported, never used to refuse a trade.
import { DEFAULT_EXEC, execConfigFromEnv, type ExecConfig } from "../exec/config.ts";
import { entryStateReasons, switchesFromEnv } from "../orders/state.ts";
import { riskBase, roundPx, sameCoinReasons, stopDistanceReasons } from "../exec/guards.ts";
import { floorRoom, sizeRungs, worstCaseLoss } from "../orders/sizing.ts";

export type Side = "long" | "short";

export type RiskConfig = {
  /** Largest risk per trade, % of equity (MAX_RISK_PCT, default 1, hard max 2). */
  maxRiskPct: number;
  /** Largest leverage (MAX_LEVERAGE, default 5; Propr allows 1 to 10). */
  maxLeverage: number;
  /** Refuse new risk when the worst case leaves less than this % of the account above the daily-loss or drawdown
   * floor (RULE_BUFFER_PCT, default 1). */
  ruleBufferPct: number;
  /** Propr's rules: daily loss from the day-start balance, static drawdown from the starting balance, both on equity. */
  dailyLossPct: number;
  maxDrawdownPct: number;
  /** Local "HH:MM" after which no new entry is taken (SESSION_END), in `timeZone`. Null = no session end. */
  sessionEnd: string | null;
  timeZone: string;
  /** TRADING_ENABLED: false stops new entries, dry runs included, but never a cancel or close; unset keeps agent
   * calls dry; true arms them. See src/orders/state.ts. */
  tradingEnabled: boolean | null;
  /** Smallest order Hyperliquid takes, in dollars (about $10; a little over for rounding). */
  minOrderUsd: number;
  /** Fee per side, % (Propr: 0.075). */
  feePct: number;
  /** Most rungs in one ladder. */
  maxOrders: number;
  /** PROPR_KILL, the executor's kill switch (also the desk's pause): blocks every new entry, dry runs included.
   * Cancels, reduce-only closes and the session sweep still work under it. */
  killed: boolean;
  /** The scan executor's settings (src/exec/config.ts, PROPR_* env). Agent ladders run under its account and per-trade
   * guards too: entries a day, open positions, the daily halt, stop distance, stop slip in the worst case. */
  exec: ExecConfig;
};

export const RISK_DEFAULTS: RiskConfig = {
  maxRiskPct: 1,
  maxLeverage: 5,
  ruleBufferPct: 1,
  dailyLossPct: 3,
  maxDrawdownPct: 6,
  sessionEnd: null,
  timeZone: "Atlantic/Canary",
  tradingEnabled: null,
  minOrderUsd: 11,
  feePct: 0.075,
  maxOrders: 20,
  killed: false,
  exec: DEFAULT_EXEC,
};

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const numEnv = (env: Record<string, string | undefined>, k: string) => {
  const v = env[k]?.trim();
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export function riskConfigFromEnv(env: Record<string, string | undefined>): RiskConfig {
  const c = { ...RISK_DEFAULTS };
  const r = numEnv(env, "MAX_RISK_PCT");
  if (r != null) c.maxRiskPct = clamp(r, 0.05, 2);
  const l = numEnv(env, "MAX_LEVERAGE");
  if (l != null) c.maxLeverage = clamp(l, 1, 10);
  const b = numEnv(env, "RULE_BUFFER_PCT");
  if (b != null) c.ruleBufferPct = clamp(b, 0, 5);
  const d = numEnv(env, "PROPR_DAILY_LOSS_PCT");
  if (d != null) c.dailyLossPct = clamp(d, 1, 5);
  const dd = numEnv(env, "PROPR_MAX_DRAWDOWN_PCT");
  if (dd != null) c.maxDrawdownPct = clamp(dd, 1, 10);
  const s = env.SESSION_END?.trim();
  if (s && /^([01]?\d|2[0-3]):[0-5]\d$/.test(s)) c.sessionEnd = s.padStart(5, "0");
  const tz = env.SESSION_TZ?.trim();
  if (tz) c.timeZone = tz;
  // One parse for every path (src/orders/state.ts): the executor's resolveMode reads the same switches.
  Object.assign(c, switchesFromEnv(env));
  c.exec = execConfigFromEnv(env);
  return c;
}

/** The gate for new entries, from the one trading state (src/orders/state.ts): off and halted (PROPR_KILL, or the
 * desk's pause) refuse dry runs too; unarmed refuses live. A cancel, a reduce-only close and the session sweep pull
 * risk and answer to reduceStateReasons instead. */
export const killSwitchReasons = (cfg: RiskConfig, live: boolean): string[] => entryStateReasons(cfg, live);

/** "HH:MM" of `now` in a time zone. */
export function localHHMM(now: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("hour")}:${get("minute")}`;
}

/** The local calendar day of `now`, YYYY-MM-DD. */
export const localDay = (now: number, timeZone: string) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));

/** True from SESSION_END until local midnight. */
export const pastSessionEnd = (now: number, cfg: RiskConfig) => cfg.sessionEnd != null && localHHMM(now, cfg.timeZone) >= cfg.sessionEnd;

export function sessionReasons(now: number, cfg: RiskConfig): string[] {
  return pastSessionEnd(now, cfg) ? [`past the session end (${cfg.sessionEnd} ${cfg.timeZone}, now ${localHHMM(now, cfg.timeZone)}): no new entries until tomorrow`] : [];
}

export type LadderInput = {
  symbol: string;
  side: Side;
  range_low: number;
  range_high: number;
  orders: number;
  total_risk_usd: number | null;
  risk_pct: number | null;
  stop: number;
  targets: number[];
  leverage: number;
  dry_run: boolean;
  reason: string;
  /** Rungs given one by one (a desk ladder): each price and its share of the size. Range and orders come from them;
   * left out, `orders` rungs are spread evenly across the range with equal sizes. */
  rungs?: Array<{ price: number; weight: number }> | null;
};

export class InputError extends Error {}

/** `dry_run` as sent. Absent (or null) is a dry run; only the boolean false or the string "false" is live. Anything
 * else ("False", 0, "no"...) is an input error, never a guess: a typo must not send orders. */
export function parseDryRun(v: unknown): boolean {
  if (v == null || v === true || v === "true") return true;
  if (v === false || v === "false") return false;
  throw new InputError("dry_run: true or false (default true; only false sends orders)");
}

const posNum = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN);

/** A raw request body as a ladder input, or every problem with it. `dry_run` defaults to true. */
export function parseLadderInput(raw: Record<string, unknown>): LadderInput {
  const errs: string[] = [];
  const symbol = String(raw.symbol ?? "").trim().toUpperCase().replace(/[-/](USDC|USDT|USD|PERP)$/, "");
  if (!/^[A-Z0-9:]{1,20}$/i.test(symbol)) errs.push("symbol: a coin like BTC");
  const side = raw.side === "long" || raw.side === "short" ? raw.side : null;
  if (!side) errs.push("side: long or short");
  let rungs: LadderInput["rungs"] = null;
  if (raw.rungs != null) {
    const list = Array.isArray(raw.rungs) ? raw.rungs : [];
    rungs = list.map((r) => ({ price: posNum((r as Record<string, unknown>)?.price), weight: posNum((r as Record<string, unknown>)?.weight ?? 1) }));
    if (!rungs.length || rungs.some((r) => !(r.price > 0) || !(r.weight > 0))) {
      errs.push("rungs: a list of {price, weight}, each above 0");
      rungs = null;
    }
  }
  const low = rungs ? Math.min(...rungs.map((r) => r.price)) : posNum(raw.range_low);
  const high = rungs ? Math.max(...rungs.map((r) => r.price)) : posNum(raw.range_high);
  if (!(low > 0) || !(high > 0)) errs.push("range_low and range_high: prices above 0");
  else if (low > high) errs.push("range_low must be at or under range_high");
  const orders = rungs ? rungs.length : posNum(raw.orders ?? 1);
  if (!Number.isInteger(orders) || orders < 1) errs.push("orders: a whole number from 1");
  const stopRaw = raw.stop ?? raw.stop_loss;
  const stop = posNum(stopRaw);
  if (stopRaw == null || stopRaw === "") errs.push("stop: a stop loss is required on every entry");
  else if (!(stop > 0)) errs.push("stop: a price above 0");
  const usd = raw.total_risk_usd == null || raw.total_risk_usd === "" ? null : posNum(raw.total_risk_usd);
  const pct = raw.risk_pct == null || raw.risk_pct === "" ? null : posNum(raw.risk_pct);
  if (usd == null && pct == null) errs.push("total_risk_usd or risk_pct: how much the ladder may lose at the stop");
  if (usd != null && pct != null) errs.push("give total_risk_usd or risk_pct, not both");
  if (usd != null && !(usd > 0)) errs.push("total_risk_usd: above 0");
  if (pct != null && !(pct > 0)) errs.push("risk_pct: above 0");
  const targets = (Array.isArray(raw.targets) ? raw.targets : raw.targets == null ? [] : [raw.targets]).map(posNum);
  if (targets.some((t) => !(t > 0))) errs.push("targets: prices above 0");
  if (targets.length > 4) errs.push("targets: at most 4");
  const leverage = posNum(raw.leverage ?? 1);
  if (!(leverage >= 1)) errs.push("leverage: 1 or more");
  const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
  if (!reason) errs.push("reason: the thesis for the trade (it goes into the journal's trade review)");
  let dry = true;
  try {
    dry = parseDryRun(raw.dry_run);
  } catch (e) {
    errs.push((e as Error).message);
  }
  if (errs.length) throw new InputError(errs.join("; "));
  return { symbol, side: side!, range_low: low, range_high: high, orders, total_risk_usd: usd, risk_pct: pct, stop, targets, leverage, dry_run: dry, reason: reason.slice(0, 4000), ...(rungs ? { rungs } : {}) };
}

/** Stop beyond the far edge of the range: under range_low for a long, over range_high for a short. */
export function stopReasons(x: Pick<LadderInput, "side" | "range_low" | "range_high" | "stop">): string[] {
  if (x.side === "long" && !(x.stop < x.range_low)) return [`stop ${x.stop} must be under range_low ${x.range_low} for a long`];
  if (x.side === "short" && !(x.stop > x.range_high)) return [`stop ${x.stop} must be over range_high ${x.range_high} for a short`];
  return [];
}

export function targetReasons(x: Pick<LadderInput, "side" | "range_low" | "range_high" | "targets">): string[] {
  const bad = x.targets.filter((t) => (x.side === "long" ? !(t > x.range_high) : !(t < x.range_low)));
  return bad.length ? [`targets ${bad.join(", ")} must be ${x.side === "long" ? "over range_high" : "under range_low"}`] : [];
}

/** Rung prices spread evenly across the range, both ends included, rounded to Hyperliquid's price rules. */
export function rungPrices(low: number, high: number, n: number, szDecimals: number): number[] {
  if (n <= 1 || low === high) return [roundPx((low + high) / 2, szDecimals)];
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const p = roundPx(high - ((high - low) * i) / (n - 1), szDecimals);
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

/** Rungs given one by one, rounded to the tick, highest first like rungPrices; rungs that round to one price merge
 * and add their weights. */
export function givenRungs(rungs: Array<{ price: number; weight: number }>, szDecimals: number): { prices: number[]; weights: number[] } {
  const by = new Map<number, number>();
  for (const r of rungs) {
    const p = roundPx(r.price, szDecimals);
    by.set(p, (by.get(p) ?? 0) + r.weight);
  }
  const prices = [...by.keys()].sort((a, b) => b - a);
  return { prices, weights: prices.map((p) => by.get(p)!) };
}

/** The account as the guards see it. */
export type RiskAccount = {
  equity: number;
  balance: number;
  startingBalance: number;
  dayStartBalance: number;
  /** What open positions lose at their stops; Infinity when one has no stop. */
  openRiskUsd: number;
  /** What resting entries would add if all filled and stopped; Infinity when one has no stop. */
  pendingRiskUsd: number;
  /** Open positions and coins with an entry order resting: no second trade on either. */
  positions: Array<{ coin: string }>;
  working: string[];
};

export type RiskMarket = { mid: number | null; szDecimals: number; firmMaxLeverage: number };

export type LadderPlan = {
  symbol: string;
  side: Side;
  stop: number;
  targets: number[];
  rungs: Array<{ px: number; qty: number }>;
  qtyPerRung: number;
  qty: number;
  avgEntry: number;
  notionalUsd: number;
  /** Notional over equity if every rung fills. */
  leverage: number;
  /** Leverage to set on Propr for the coin. */
  setLeverage: number;
  riskBudgetUsd: number;
  /** Loss at the stop if every rung fills (from the rounded size). */
  riskUsd: number;
  riskPct: number;
  /** Risk with the stop slipping by the executor's factor (1.5x), plus fees both ways. */
  worstLossUsd: number;
  /** R:R to each target from the average entry and from the worst rung. Reported only. */
  rr: Array<{ target: number; fromAvg: number; fromWorst: number }>;
  /** Equity left above each floor if this ladder and everything else open stop out. */
  roomAfter: { dailyUsd: number; drawdownUsd: number };
};

const r2 = (v: number) => Math.round(v * 100) / 100;

export const dailyFloor = (a: RiskAccount, cfg: RiskConfig) => a.dayStartBalance * (1 - cfg.dailyLossPct / 100);
export const drawdownFloor = (a: RiskAccount, cfg: RiskConfig) => a.startingBalance * (1 - cfg.maxDrawdownPct / 100);

/** Room to each prop-rule floor right now and after `extraLoss`, against the buffer. */
export function ruleBufferReasons(a: RiskAccount, cfg: RiskConfig, extraLoss: number): { reasons: string[]; dailyUsd: number; drawdownUsd: number } {
  return floorRoom({
    equity: a.equity,
    dayStartBalance: a.dayStartBalance,
    startingBalance: a.startingBalance,
    dailyFloorUsd: dailyFloor(a, cfg),
    drawdownFloorUsd: drawdownFloor(a, cfg),
    openRiskUsd: a.openRiskUsd,
    pendingRiskUsd: a.pendingRiskUsd,
    worstUsd: extraLoss,
    dailyBufferPct: cfg.ruleBufferPct,
    floorBufferPct: cfg.ruleBufferPct,
  });
}

/** Size a ladder from its risk and run every per-trade guard. A plan comes back whenever the numbers can be worked
 * out, so a dry run can show it next to the reasons it would be refused. */
export function planLadder(x: LadderInput, a: RiskAccount, m: RiskMarket, cfg: RiskConfig): { plan: LadderPlan | null; reasons: string[] } {
  const reasons: string[] = [];
  const k = cfg.exec.risk;
  reasons.push(...stopReasons(x), ...targetReasons(x), ...sameCoinReasons(a, x.symbol));
  if (x.orders > cfg.maxOrders) reasons.push(`orders: at most ${cfg.maxOrders}`);

  const levCap = Math.min(cfg.maxLeverage, m.firmMaxLeverage);
  if (x.leverage > levCap) reasons.push(`leverage ${x.leverage}x is over the cap of ${levCap}x (server ${cfg.maxLeverage}x, Propr ${m.firmMaxLeverage}x for ${x.symbol})`);

  if (!(a.equity > 0)) return { plan: null, reasons: [...reasons, "account equity unreadable"] };
  // Like the executor: a risk % is a share of the lower of balance and equity.
  const base = riskBase(a);
  if (!(base > 0)) return { plan: null, reasons: [...reasons, "account balance unreadable"] };
  const budget = x.total_risk_usd ?? ((x.risk_pct ?? 0) / 100) * base;
  const maxBudget = (cfg.maxRiskPct / 100) * base;
  if (budget > maxBudget + 0.005) reasons.push(`risk $${r2(budget)} is over the per-trade cap of $${r2(maxBudget)} (${cfg.maxRiskPct}% of the lower of balance and equity)`);

  if (stopReasons(x).length) return { plan: null, reasons };

  const { prices, weights } = x.rungs?.length ? givenRungs(x.rungs.slice(0, cfg.maxOrders), m.szDecimals) : { prices: rungPrices(x.range_low, x.range_high, Math.min(x.orders, cfg.maxOrders), m.szDecimals), weights: undefined };
  if (prices.length < Math.min(x.orders, cfg.maxOrders)) reasons.push(`the range only fits ${prices.length} distinct price${prices.length === 1 ? "" : "s"} at this coin's tick size`);
  if (m.mid != null && m.mid > 0) {
    const crossing = prices.filter((p) => (x.side === "long" ? p >= m.mid! : p <= m.mid!));
    if (crossing.length) reasons.push(`limit-only entries: ${crossing.length} rung${crossing.length === 1 ? "" : "s"} (${crossing.join(", ")}) would cross the current price ${m.mid}; move the range ${x.side === "long" ? "under" : "over"} it`);
  }
  const stop = roundPx(x.stop, m.szDecimals);
  // The rung farthest from the stop: the executor measures its stop distance from there too (its first rung).
  const worstFill = x.side === "long" ? Math.max(...prices) : Math.min(...prices);
  reasons.push(...stopDistanceReasons(worstFill, stop, k));
  // Sized by the budget alone: a size over the leverage asked for is refused below, never shrunk.
  const sized = sizeRungs({ prices, stop, budgetUsd: budget, szDecimals: m.szDecimals, weights });
  const { each, notionalUsd: notional, riskUsd, smallestUsd: smallest } = sized;
  if (!(each > 0) || smallest < cfg.minOrderUsd) reasons.push(`each rung is ${each} ${x.symbol} ($${r2(smallest)}), under the $${cfg.minOrderUsd} minimum order: fewer orders or more risk`);
  const lev = notional / a.equity;
  if (lev > x.leverage + 1e-9) reasons.push(`the size needs ${r2(lev)}x, over the ${x.leverage}x asked for: a wider stop, less risk or more leverage (cap ${levCap}x)`);

  const worst = worstCaseLoss(riskUsd, notional, { stopSlipFactor: k.stopSlipFactor, feePct: cfg.feePct });
  const room = ruleBufferReasons(a, cfg, worst);
  reasons.push(...room.reasons);

  // Size-weighted (the same as the plain mean when every rung is the same size).
  const avg = sized.qty > 0 ? prices.reduce((s, p, i) => s + p * sized.qtys[i]!, 0) / sized.qtys.reduce((s, q) => s + q, 0) : prices.reduce((s, p) => s + p, 0) / prices.length;
  const targets = x.targets.map((t) => roundPx(t, m.szDecimals));
  const plan: LadderPlan = {
    symbol: x.symbol,
    side: x.side,
    stop,
    targets,
    rungs: prices.map((px, i) => ({ px, qty: sized.qtys[i]! })),
    qtyPerRung: each,
    qty: sized.qty,
    avgEntry: roundPx(avg, m.szDecimals),
    notionalUsd: r2(notional),
    leverage: r2(lev),
    setLeverage: Math.max(1, Math.min(Math.floor(levCap), Math.ceil(Math.max(x.leverage, lev)))),
    riskBudgetUsd: r2(budget),
    riskUsd: r2(riskUsd),
    riskPct: Math.round((riskUsd / a.equity) * 100 * 1000) / 1000,
    worstLossUsd: r2(worst),
    rr: targets.map((t) => ({ target: t, fromAvg: r2(Math.abs(t - avg) / Math.abs(avg - stop)), fromWorst: r2(Math.abs(t - worstFill) / Math.abs(worstFill - stop)) })),
    roomAfter: { dailyUsd: Math.round(room.dailyUsd), drawdownUsd: Math.round(room.drawdownUsd) },
  };
  return { plan, reasons: [...new Set(reasons)] };
}

/** Last line of defence before a request leaves: entries are post-only limits, and anything at market is reduce-only
 * (a stop, a take-profit or a close). */
export function orderTypeReasons(orders: Array<{ type: string; reduceOnly: boolean; timeInForce?: string }>): string[] {
  const r: string[] = [];
  for (const o of orders) {
    if (!o.reduceOnly && o.type !== "limit") r.push(`entry order of type ${o.type}: entries must be limit orders`);
    if (!o.reduceOnly && o.type === "limit" && o.timeInForce !== "GTX") r.push("entry limit orders must be post-only (GTX)");
    if (o.type === "market" && !o.reduceOnly) r.push("market orders only to close");
  }
  return [...new Set(r)];
}
