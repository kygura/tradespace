// A year of daily readings behind what a conjecture may cite (docs/conjecture.md): exchange flows, ETF flows, realized
// profit and loss, long-term holder supply, and price against what coins cost their holders. Stored as one document,
// `desk:chain:history`, so code can judge a reading against its own past instead of a number typed into code. Nothing
// here says which side a reading favours. The desk:chain document and its signals are untouched.
import { parseFarside } from "../flow-calendar.ts";
import { settle, type Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { BITVIEW, bitviewBulk, CM_URL, coinMetricsDays, type CmDay, type Points } from "./sources.ts";

export const HISTORY_KEY = "desk:chain:history";
/** Days kept: a year to compare against and the longest window before it. */
export const HISTORY_DAYS = 420;
const D = 86_400_000;

/** flow: daily amounts, summed over a window. stock: a balance, its % change over a window. gap: price against a cost
 * level in %, averaged over a window. */
export type SeriesKind = "flow" | "stock" | "gap";
/** Daily points as [UTC day number, value], oldest first. */
export type DayPoint = [number, number];
export interface FactSeries { id: string; label: string; kind: SeriesKind; unit: string; source: string; venue: string; points: DayPoint[] }
export interface CoinHistory { facts: FactSeries[]; /** holder cost levels by id, the newest day only */ levels: Array<{ id: string; px: number; t: number; source: string; venue: string }> }
export interface ChainHistory { v: 1; at: string; coins: Partial<Record<"BTC" | "ETH", CoinHistory>>; errors: string[] }

export const isChainHistory = (x: unknown): x is ChainHistory => !!x && typeof x === "object" && (x as ChainHistory).v === 1 && typeof (x as ChainHistory).coins === "object";

const COST = { realized: "realized_price", sth: "sth_realized_price", lth: "lth_realized_price", balanced: "balanced_price", true_mean: "true_market_mean", active: "active_price", median: "cost_basis_by_coin_median", sth_p25: "sth_cost_basis_by_coin_p25" } as const;
const COST_LABEL: Record<string, string> = { realized: "what all coins cost their holders", sth: "what recent buyers paid", lth: "what long-term holders paid", true_mean: "the true market mean" };
export const HISTORY_SERIES = ["price_close", ...Object.values(COST), "realized_cap", "realized_loss_sum_24h", "realized_profit_sum_24h", "lth_supply"] as const;

const sig = (x: number) => Number(x.toPrecision(6));
const days = (p: Array<{ t: number; v: number | null }>): DayPoint[] => p.filter((x): x is { t: number; v: number } => x.v != null && Number.isFinite(x.v)).map((x) => [Math.floor(x.t / D), sig(x.v)]);
/** a over b on the days both have. */
const ratio = (a: Points, b: Points, f: (x: number, y: number) => number) => {
  const m = new Map(b.map((x) => [x.t, x.v]));
  return days(a.map((x) => { const y = m.get(x.t); return { t: x.t, v: y ? f(x.v, y) : null }; }));
};
const pct = (x: number, y: number) => (x / y - 1) * 100;

export function btcHistory(b: Record<string, Points>): CoinHistory {
  const s = (id: string) => b[id] ?? [];
  const bv = (id: string) => ({ source: `${BITVIEW}/${id}/day1`, venue: "bitview" });
  const facts: FactSeries[] = [
    { id: "realized_loss", label: "losses holders realized, % of the realized cap", kind: "flow", unit: "%", ...bv("realized_loss_sum_24h"), points: ratio(s("realized_loss_sum_24h"), s("realized_cap"), (x, y) => (x / y) * 100) },
    { id: "realized_profit", label: "profits holders realized, % of the realized cap", kind: "flow", unit: "%", ...bv("realized_profit_sum_24h"), points: ratio(s("realized_profit_sum_24h"), s("realized_cap"), (x, y) => (x / y) * 100) },
    { id: "lth_supply", label: "coins held by long-term holders, change", kind: "stock", unit: "%", ...bv("lth_supply"), points: days(s("lth_supply")) },
    ...(["realized", "sth", "lth", "true_mean"] as const).map((k): FactSeries => ({ id: `price_vs_${k}`, label: `price against ${COST_LABEL[k]}`, kind: "gap", unit: "%", ...bv(COST[k]), points: ratio(s("price_close"), s(COST[k]), pct) })),
  ];
  const levels = Object.entries(COST).flatMap(([id, k]) => { const p = s(k).at(-1); return p ? [{ id, px: p.v, t: p.t, ...bv(k) }] : []; });
  return { facts: facts.filter((f) => f.points.length), levels };
}

/** What CoinMetrics' free rows carry for either coin: exchange flows, and for ETH its only free cost level. */
export function cmHistory(rows: CmDay[], coin: "BTC" | "ETH"): CoinHistory {
  const at = (what: string) => ({ source: `${CM_URL} ${coin.toLowerCase()} ${what}`, venue: "coinmetrics" });
  const facts: FactSeries[] = [{ id: "exchange_net", label: "net flow into exchanges", kind: "flow", unit: coin, ...at("FlowInExNtv minus FlowOutExNtv"), points: days(rows.map((x) => ({ t: x.t, v: x.flowIn != null && x.flowOut != null ? x.flowIn - x.flowOut : null }))) }];
  const levels: CoinHistory["levels"] = [];
  if (coin === "ETH") {
    // Price over what coins cost is MVRV itself.
    facts.push({ id: "price_vs_realized", label: `price against ${COST_LABEL.realized}`, kind: "gap", unit: "%", ...at("CapMVRVCur"), points: days(rows.map((x) => ({ t: x.t, v: x.mvrv ? (x.mvrv - 1) * 100 : null }))) });
    const l = rows.filter((x) => x.price != null && !!x.mvrv).at(-1);
    if (l) levels.push({ id: "realized", px: l.price! / l.mvrv!, t: l.t, ...at("PriceUSD / CapMVRVCur") });
  }
  return { facts: facts.filter((f) => f.points.length), levels };
}

const FARSIDE = { BTC: "https://farside.co.uk/bitcoin-etf-flow-all-data/", ETH: "https://farside.co.uk/ethereum-etf-flow-all-data/" } as const;
export const etfSeries = (points: DayPoint[], source: string, venue: string, unit = "USD m"): FactSeries => ({ id: "etf_flow", label: "US spot ETF net flow", kind: "flow", unit, source, venue, points });

async function farside(coin: "BTC" | "ETH", f: Fetch): Promise<FactSeries> {
  const r = await f(FARSIDE[coin], { headers: { "user-agent": "Mozilla/5.0", accept: "text/html" }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  // A holiday, or a session not out yet, prints as "-": no reading, not a zero.
  const rows = parseFarside(await r.text()).filter((x) => x.usdM !== 0).slice(-HISTORY_DAYS);
  if (!rows.length) throw new Error("no rows");
  return etfSeries(days(rows.map((x) => ({ t: x.day, v: x.usdM }))), FARSIDE[coin], "farside");
}

/** Read every source once. One that fails keeps what was stored: its date shows its age. */
export async function collectHistory(o: { now: number; prev?: ChainHistory | null; f?: Fetch }): Promise<ChainHistory> {
  const f = o.f ?? fetch;
  const [bv, cb, ce, eb, ee] = await Promise.all([
    settle(bitviewBulk(HISTORY_SERIES, "day1", HISTORY_DAYS, f)), settle(coinMetricsDays(HISTORY_DAYS, f)), settle(coinMetricsDays(HISTORY_DAYS, f, "eth")), settle(farside("BTC", f)), settle(farside("ETH", f)),
  ]);
  const errors: string[] = [];
  const got = (name: string, r: { ok: true; value: unknown } | { ok: false; error: string }) => { if (!r.ok) errors.push(`${name}: ${r.error}`); };
  got("bitview", bv); got("coinmetrics btc", cb); got("coinmetrics eth", ce); got("farside BTC", eb); got("farside ETH", ee);
  const merge = (coin: "BTC" | "ETH", parts: CoinHistory[]): CoinHistory => {
    const by = <T extends { id: string }>(old: T[], now: T[]) => [...new Map([...old, ...now].map((x) => [x.id, x])).values()];
    const prev = o.prev?.coins[coin];
    // Today is not over: its flows are a part of a day, so they wait until tomorrow.
    const closed = parts.flatMap((p) => p.facts).map((s) => ({ ...s, points: s.points.filter(([t]) => (t + 1) * D <= o.now) })).filter((s) => s.points.length);
    return { facts: by(prev?.facts ?? [], closed), levels: by(prev?.levels ?? [], parts.flatMap((p) => p.levels)) };
  };
  const only = (s: FactSeries): CoinHistory => ({ facts: [s], levels: [] });
  return {
    v: 1, at: new Date(o.now).toISOString(), errors,
    coins: {
      BTC: merge("BTC", [...(bv.ok ? [btcHistory(bv.value)] : []), ...(cb.ok ? [cmHistory(cb.value, "BTC")] : []), ...(eb.ok ? [only(eb.value)] : [])]),
      ETH: merge("ETH", [...(ce.ok ? [cmHistory(ce.value, "ETH")] : []), ...(ee.ok ? [only(ee.value)] : [])]),
    },
  };
}

export async function readHistory(kv: Kv): Promise<ChainHistory | null> {
  const v = await kv.get(HISTORY_KEY);
  return isChainHistory(v) ? v : null;
}

// ------------------------------------------------------------------------------------------- a reading and its rank

/** A reading counts as unusual in the outer fifth of its own past. A statistical cut, the same for every fact and side. */
export const UNUSUAL = 0.2;
/** Fewer separate windows than this in the past is no past to compare with. */
export const MIN_WINDOWS = 10;
/** A daily figure is dated by its day's start and comes out within a day of that day's end. */
export const PUBLISH_LAG_H = 48;

export interface Reading { value: number; /** share of its own past at or under it, 0 to 1 */ rank: number; windowD: number; lookbackD: number; asOf: string; maxAgeH: number }

/** How far back a reading is compared: 20 horizons, between a quarter and a year. */
export const lookbackOf = (horizonH: number) => Math.min(365, Math.max(90, Math.ceil((20 * horizonH) / 24)));

/** One fact over a window, and where that sits in its own past. Pure. */
export function readSeries(s: FactSeries, windowD: number, horizonH: number, now: number): Reading | { error: string } {
  const p = s.points, last = p.at(-1), first = p[0];
  if (!last || !first) return { error: `${s.id}: no data` };
  const lookbackD = lookbackOf(horizonH);
  const at = (i: number): number | null => {
    const from = p[i]![0] - windowD;
    if (from < first[0] - (s.kind === "stock" ? 0 : 1)) return null;
    if (s.kind === "stock") { let k = i; while (k >= 0 && p[k]![0] > from) k--; const a = p[k]; return a?.[1] ? pct(p[i]![1], a[1]) : null; }
    let sum = 0, n = 0;
    for (let k = i; k >= 0 && p[k]![0] > from; k--) { sum += p[k]![1]; n++; }
    return s.kind === "gap" ? sum / n : sum;
  };
  const past: number[] = [];
  let gap = 1, from = last[0];
  for (let i = p.length - 2; i >= 0 && p[i]![0] >= last[0] - lookbackD; i--) {
    gap = Math.max(gap, p[i + 1]![0] - p[i]![0]);
    const v = at(i);
    if (v != null) { past.push(v); from = p[i]![0]; }
  }
  const value = at(p.length - 1);
  if (value == null || last[0] - from < MIN_WINDOWS * windowD) return { error: `${s.id}: ${Math.floor((last[0] - from) / windowD)} separate ${windowD}-day windows of history, needs ${MIN_WINDOWS}` };
  // Fresh: no older than the longest pause this series normally takes (a holiday weekend for ETFs), nor than the horizon.
  const maxAgeH = Math.min(Math.min(gap, 5) * 24, Math.max(24, horizonH)) + PUBLISH_LAG_H;
  const asOf = new Date(last[0] * D).toISOString();
  if (now - last[0] * D > maxAgeH * 3_600_000) return { error: `${s.id} is from ${asOf.slice(0, 10)}, older than ${maxAgeH}h` };
  const under = past.filter((v) => v < value).length, same = past.filter((v) => v === value).length;
  return { value: sig(value), rank: (under + same / 2) / past.length, windowD, lookbackD, asOf, maxAgeH };
}
