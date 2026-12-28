// Vector regime and Wall-of-Cost phase, ported from hl-cycles (backend/src/model/vector.ts, MODEL section 8).
// The six stress conditions, momentum, flows, the committed state, its start day and its flips. The key levels are in
// board.ts and the Compass in compass.ts. Not ported: the % of BTC to hold per state, which is a view on size. Pure.
import { carry, change, commitWithHysteresis, DAY, onSpine, pct, rollMean, zip, type Row, type Series } from "./indicators.ts";

// Regime constants (MODEL 8.3).
export const ON_MAX = 0.25; // mild_risk_on needs riskOff <= this
export const OFF_MIN = 0.5; // strong_risk_off needs riskOff >= this
export const COMMIT_CLOSES = 3;
export const MOM_LOOKBACKS = [20, 50, 200] as const;
export const MOM_SIGMA = 0.035; // daily log-return scale; lookback k is normalised by MOM_SIGMA * sqrt(k)
const MOM_MAX_LOOKBACK = Math.max(...MOM_LOOKBACKS);
export const ETF_START = Date.UTC(2024, 0, 11); // US spot ETF launch: the ETF condition is exempt before it
export const DSV_MEDIAN_DAYS = 365;
/** A source gap is carried forward at most this many days. */
export const CARRY_DAYS = 10;

export type RegimeState = "strong_risk_on" | "mild_risk_on" | "mild_risk_off" | "strong_risk_off";

/** MODEL 8.3 raw state. flows null counts as not > 0. */
export function rawState(riskOff: number | null, momentum: number | null, flows: number | null): RegimeState | null {
  if (riskOff == null || momentum == null) return null;
  if (riskOff === 0 && momentum > 0 && flows != null && flows > 0) return "strong_risk_on";
  if (riskOff <= ON_MAX && momentum > 0) return "mild_risk_on";
  if (riskOff >= OFF_MIN && momentum < 0) return "strong_risk_off";
  return "mild_risk_off";
}

/** A new state commits only after holding COMMIT_CLOSES consecutive daily closes. */
export function commitRegime(raw: (RegimeState | null)[]): (RegimeState | null)[] {
  return commitWithHysteresis(raw, () => COMMIT_CLOSES) as (RegimeState | null)[];
}

/** momentum = 100 * mean_k tanh(ln(c[i]/c[i-k]) / (MOM_SIGMA * sqrt(k))), k in 20/50/200. In [-100, 100]. */
export function momentumScore(c: number[]): Series {
  return c.map((x, i) => {
    if (i < MOM_MAX_LOOKBACK) return null;
    let s = 0;
    for (const k of MOM_LOOKBACKS) s += Math.tanh(Math.log(x / c[i - k]!) / (MOM_SIGMA * Math.sqrt(k)));
    return (100 * s) / MOM_LOOKBACKS.length;
  });
}

/** 30d downside semivolatility: sqrt(mean(min(lr, 0)^2)) over 30 daily log returns, times sqrt(365). */
export function downsideSemivol(c: number[], k = 30): Series {
  return c.map((_, i) => {
    if (i < k) return null;
    let s = 0;
    for (let j = i - k + 1; j <= i; j++) s += Math.min(0, Math.log(c[j]! / c[j - 1]!)) ** 2;
    return Math.sqrt((s / k) * 365);
  });
}

/** Trailing median of x[i-k+1..i]; null unless all k values are present. */
export function rollMedian(x: Series, k: number): Series {
  return x.map((_, i) => {
    if (i < k - 1) return null;
    const w = x.slice(i - k + 1, i + 1);
    if (w.some((v) => v == null)) return null;
    const s = (w as number[]).sort((a, b) => a - b);
    return k % 2 ? s[(k - 1) / 2]! : (s[k / 2 - 1]! + s[k / 2]!) / 2;
  });
}

/** Share of conditions that are true; a null (missing beyond carry-forward) counts as not stressed. Never renormalised. */
export function riskOffShare(conds: (boolean | null)[]): number {
  return conds.filter((c) => c === true).length / conds.length;
}

export type WocPhase = "strong_uptrend" | "capitulation" | "bear" | "transition";

/** Wall-of-Cost phase from price against the short-term holder cost basis and the True Market Mean. */
export function wocPhase(price: number, sth: number | null, tmm: number | null): WocPhase | null {
  if (sth == null || tmm == null) return null;
  if (price > tmm && price > sth) return "strong_uptrend";
  if (price < tmm && price < sth) return sth < tmm ? "capitulation" : "bear";
  return "transition";
}

/** First day of the current committed state's run (null when the last day has no state). */
export function stateSince(t: number[], committed: (RegimeState | null)[]): number | null {
  let i = committed.length - 1;
  if (i < 0 || committed[i] == null) return null;
  while (i > 0 && committed[i - 1] === committed[i]) i--;
  return t[i]!;
}

export type Flip = { t: number; from: RegimeState; to: RegimeState; price: number };

/** The state reaching the opposite extreme (strong risk-on after strong risk-off, or the reverse). Mild states are steps, not flips. */
export function flipsOf(t: number[], committed: (RegimeState | null)[], price: number[]): Flip[] {
  const out: Flip[] = [];
  let last: RegimeState | null = null;
  committed.forEach((s, i) => {
    if (s !== "strong_risk_on" && s !== "strong_risk_off") return;
    if (last != null && s !== last) out.push({ t: t[i]!, from: committed[i - 1]!, to: s, price: price[i]! });
    last = s;
  });
  return out;
}

/** What the regime reads: the daily spine and its closes, plus the source series by name. */
export type Ctx = {
  spine: number[];
  price: number[];
  /** Daily value on the spine, carried forward at most CARRY_DAYS. */
  s: (name: string) => Series;
  rows: (name: string) => Row[];
  /** `t` of the source's last row. */
  asOf: (name: string) => number | null;
};

export function makeCtx(spine: number[], price: number[], series: Record<string, Row[]>): Ctx {
  const rows = (name: string) => series[name] ?? [];
  const memo = new Map<string, Series>();
  return {
    spine,
    price,
    rows,
    s: (name) => {
      if (!memo.has(name)) memo.set(name, carry(onSpine(rows(name), spine), CARRY_DAYS));
      return memo.get(name)!;
    },
    asOf: (name) => {
      const r = rows(name);
      return r.length ? r[r.length - 1]!.t : null;
    },
  };
}

type CondDef = {
  key: string;
  /** Series whose last row dates the condition; null = price-derived (as fresh as the spine). */
  src: string | null;
  /** The figure the condition is about: a price, a ratio, a percent or BTC. */
  value: Series;
  on: (i: number) => boolean | null;
  /** Before this day the condition reads false and its staleness is not checked. */
  exemptBefore?: number;
};
const condOn = (c: CondDef, spine: number[], i: number) => (c.exemptBefore != null && spine[i]! < c.exemptBefore ? false : c.on(i));

/** Regime (MODEL 8.3): six stress conditions, momentum, flows and the committed state. */
export function computeRegime(c: Ctx) {
  const { spine, price } = c;
  const n = spine.length;
  const L = n - 1;
  const tLast = n ? spine[L]! : null;
  const sth = c.s("sth-realized-price");
  const tmm = c.s("true-market-mean");
  const sopr7 = rollMean(c.s("sth-sopr"), 7);
  const dsv = downsideSemivol(price);
  const dsvMed = rollMedian(dsv, DSV_MEDIAN_DAYS);
  const stab30 = change(c.s("totalStablecoinMcapUSD"), 30);
  const etf7 = carry(rollMean(onSpine(c.rows("etf-flow-btc"), spine, true), 7).map((m) => (m == null ? null : m * 7)), CARRY_DAYS);
  const momentum = momentumScore(price);
  const flows = pct(change(c.s("RealizedCapUSD"), 30));
  const lt = (a: number | null, b: number | null) => (a == null || b == null ? null : a < b);
  const conds: CondDef[] = [
    { key: "price_below_sth", src: "sth-realized-price", value: sth, on: (i) => lt(price[i]!, sth[i]!) },
    { key: "sth_sopr_below_1", src: "sth-sopr", value: sopr7, on: (i) => lt(sopr7[i]!, 1) },
    { key: "price_below_tmm", src: "true-market-mean", value: tmm, on: (i) => lt(price[i]!, tmm[i]!) },
    { key: "downside_vol_high", src: null, value: zip(dsv, dsvMed, (a, b) => a / b), on: (i) => lt(dsvMed[i]!, dsv[i]!) },
    { key: "stables_contracting", src: "totalStablecoinMcapUSD", value: pct(stab30), on: (i) => lt(stab30[i]!, 0) },
    { key: "etf_outflow_7d", src: "etf-flow-btc", value: etf7, on: (i) => lt(etf7[i]!, 0), exemptBefore: ETF_START },
  ];
  // The regime starts once every cost-basis input exists; no proxies before.
  const ready = (i: number) => sth[i] != null && tmm[i] != null && sopr7[i] != null && dsvMed[i] != null && stab30[i] != null && momentum[i] != null;
  let start = -1;
  for (let i = 0; i < n && start < 0; i++) if (ready(i)) start = i;
  const riskOff: Series = spine.map((_, i) => (start < 0 || i < start ? null : riskOffShare(conds.map((d) => condOn(d, spine, i)))));
  const state = commitRegime(spine.map((_, i) => rawState(riskOff[i]!, momentum[i]!, flows[i]!)));
  const srcAsOf = conds.map((d) => (d.src == null || (d.exemptBefore != null && tLast != null && tLast < d.exemptBefore) ? tLast : c.asOf(d.src)));
  const oldest = srcAsOf.filter((a): a is number => a != null);
  return {
    sth,
    tmm,
    momentum,
    flows,
    riskOff,
    state,
    cur: n ? state[L]! : null,
    since: stateSince(spine, state),
    flips: flipsOf(spine, state, price),
    /** True when a condition source is missing or its last row is more than CARRY_DAYS before the last spine day. */
    stale: tLast == null || srcAsOf.some((a) => a == null || tLast - a > CARRY_DAYS * DAY),
    oldestInputAsOf: oldest.length ? Math.min(...oldest) : null,
    conditions: conds.map((d, j) => ({ key: d.key, on: n && start >= 0 ? condOn(d, spine, L) === true : false, value: n ? (d.value[L] ?? null) : null, asOf: srcAsOf[j] ?? null })),
  };
}
