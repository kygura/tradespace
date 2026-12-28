// The Market Compass, ported from hl-cycles (backend/src/model/compass.ts, MODEL section 8.2): each lens is the mean of
// its inputs' four-year percentiles, 0 to 100. The first four lenses make the headline; the rest stand alone.
// Not the same as there: the Derivatives lens is left out (three of its five inputs have no kept history here, and a
// lens with under half its inputs reads nothing), and Rotation reads one input, the share of large coins beating
// Bitcoin. Context for the reader: nothing that scores, sizes or places reads it. Pure functions.
import { carry, change, onSpine, pct, rollMean, sma, zip, type Row, type Series } from "./indicators.ts";
import { CARRY_DAYS, type Ctx } from "./vector.ts";

/** Percentile window (four years) and the fewest values it needs. */
export const PCT_WINDOW = 1460;
export const PCT_MIN = 365;
/** Rotation reads nothing with fewer coins than this. */
export const BREADTH_MIN = 5;

export type Unit = "pct" | "pp" | "ratio" | "btc" | "index";
export type LensInput = { key: string; label: string; unit: Unit; /** 1: a high value scores high. -1: it scores low. */ polarity: 1 | -1; values: Series; asOf: number | null; /** Already a 0-100 share: scored as it is. */ raw?: boolean };
export type LensSpec = { key: string; label: string; headline: boolean; bands: readonly string[]; inputs: LensInput[] };
export type LensOut = LensSpec & { score: Series; pcts: Series[] };

export const HEADLINE_BANDS = ["Risk-off", "Defensive", "Neutral", "Constructive", "Risk-on"] as const;

/** One of five bands from a 0-100 score, 20 points each. */
export const bandOf = (score: number | null, bands: readonly string[]): string | null => (score == null ? null : bands[Math.min(4, Math.floor(score / 20))]!);

/** 0-100 percentile of each day from `from` on in its trailing window; null before. Same rank as indicators.percentileRank. */
export function percentiles(x: Series, from: number): Series {
  return x.map((v, i) => {
    if (i < from || v == null) return null;
    let lt = 0;
    let eq = 0;
    let n = 0;
    for (let j = Math.max(0, i - PCT_WINDOW + 1); j <= i; j++) {
      const y = x[j];
      if (y == null) continue;
      n++;
      if (y < v) lt++;
      else if (y === v) eq++;
    }
    return n < PCT_MIN ? null : (100 * (lt + 0.5 * eq)) / n;
  });
}

/** The mean of the parts a day has, or null when under half of them have one. */
export function meanIfHalf(parts: Series[], n: number): Series {
  return Array.from({ length: n }, (_, i) => {
    const have = parts.map((p) => p[i]).filter((v): v is number => v != null);
    return have.length === 0 || have.length * 2 < parts.length ? null : have.reduce((a, b) => a + b, 0) / have.length;
  });
}

/** Scores from day index `from` on (older days are not shown, and ranking them all costs seconds). */
export function computeCompass(lenses: LensSpec[], n: number, from: number): { lenses: LensOut[]; headline: Series } {
  const out = lenses.map((l) => {
    const pcts = l.inputs.map((x) => (x.raw ? x.values : percentiles(x.values, from)));
    return { ...l, pcts, score: meanIfHalf(pcts.map((p, j) => (l.inputs[j]!.polarity > 0 ? p : p.map((v) => (v == null ? null : 100 - v)))), n) };
  });
  return { lenses: out, headline: meanIfHalf(out.filter((l) => l.headline).map((l) => l.score), n) };
}

/** Share of `alts` whose 30-day return beats Bitcoin's, 0-100. */
export function beatingBtc(alts: Row[][], spine: number[], btc: number[]): Series {
  const b = change(btc, 30);
  const rets = alts.map((rows) => change(carry(onSpine(rows, spine), CARRY_DAYS), 30));
  return spine.map((_, i) => {
    const have = rets.map((r) => r[i]).filter((v): v is number => v != null);
    return b[i] == null || have.length < BREADTH_MIN ? null : (100 * have.filter((v) => v > b[i]!).length) / have.length;
  });
}

export function buildLenses(c: Ctx, heat: Series, alts: Row[][]): LensSpec[] {
  const { s: S, asOf, spine } = c;
  const price: Series = c.price;
  const inp = (key: string, label: string, unit: Unit, polarity: 1 | -1, values: Series, at: number | null, raw?: boolean): LensInput => ({ key, label, unit, polarity, values, asOf: at, ...(raw ? { raw } : {}) });
  const monthOnYear = (name: string) => zip(rollMean(S(name), 30), rollMean(S(name), 365), (a, b) => (b === 0 ? null : a / b));
  // The dollar against its average over 200 prints, not 200 days.
  const d = c.rows("DTWEXBGS");
  const avg = sma(d.map((r) => r.v), 200);
  const dollar = d.flatMap((r, i) => (avg[i] == null ? [] : [{ t: r.t, v: (r.v / avg[i]! - 1) * 100 }]));
  const etf = carry(rollMean(onSpine(c.rows("etf-flow-btc"), spine, true), 30).map((m) => (m == null ? null : m * 30)), CARRY_DAYS);
  const last = (rows: Row[]) => rows.at(-1)?.t ?? null;
  return [
    { key: "macro", label: "Macro", headline: true, bands: ["Tightening", "Restrictive", "Neutral", "Accommodative", "Expansionary"], inputs: [
      inp("dollar_vs_200d", "Dollar against its 200-day average", "pct", -1, carry(onSpine(dollar, spine), CARRY_DAYS), asOf("DTWEXBGS")),
      inp("us10y_chg90d", "US 10-year yield, change over 90 days", "pp", -1, S("DGS10").map((v, i, a) => (i >= 90 && v != null && a[i - 90] != null ? v - a[i - 90]! : null)), asOf("DGS10")),
      inp("curve_10y2y", "US 10-year less 2-year yield", "pp", 1, S("T10Y2Y"), asOf("T10Y2Y")),
      inp("policy_gap", "US 2-year yield less the Fed’s upper rate", "pp", -1, zip(S("DGS2"), S("DFEDTARU"), (a, b) => a - b), asOf("DGS2")),
      inp("btc_vs_spx_30d", "Bitcoin against the S&P 500, 30 days", "pp", 1, pct(zip(change(price, 30), change(S("SP500"), 30), (a, b) => a - b)), asOf("SP500")),
    ] },
    { key: "flows", label: "Capital flows", headline: true, bands: ["Drained", "Light", "Neutral", "Healthy", "Flush"], inputs: [
      inp("stables_roc30", "Stablecoin supply, 30-day change", "pct", 1, pct(change(S("totalStablecoinMcapUSD"), 30)), asOf("totalStablecoinMcapUSD")),
      inp("realized_cap_chg30", "Realized cap, 30-day change", "pct", 1, pct(change(S("RealizedCapUSD"), 30)), asOf("RealizedCapUSD")),
      inp("etf_flow_30d", "ETF flows, 30-day sum", "btc", 1, etf, asOf("etf-flow-btc")),
      inp("exchange_supply_chg30", "Bitcoin on exchanges, 30-day change", "pct", -1, pct(change(S("SplyExNtv"), 30)), asOf("SplyExNtv")),
    ] },
    { key: "behaviour", label: "Investor behaviour", headline: true, bands: ["Distributing", "Soft", "Neutral", "Firm", "Accumulating"], inputs: [
      inp("sth_sopr_30d", "Recent buyers’ profit when they sell, 30-day mean", "ratio", 1, rollMean(S("sth-sopr"), 30), asOf("sth-sopr")),
      inp("price_vs_sth", "Price against recent buyers’ cost", "ratio", 1, zip(price, S("sth-realized-price"), (p, b) => p / b), asOf("sth-realized-price")),
      inp("exchange_inflow_ratio", "Moved to exchanges, 30 days against a year", "ratio", -1, monthOnYear("FlowInExNtv"), asOf("FlowInExNtv")),
      inp("fear_greed", "Fear and Greed (fear scores high)", "index", -1, S("fearGreed"), asOf("fearGreed")),
    ] },
    { key: "fundamentals", label: "On-chain activity", headline: true, bands: ["Contracting", "Soft", "Neutral", "Expanding", "Hot"], inputs: [
      inp("active_addresses", "Active addresses, 30 days against a year", "ratio", 1, monthOnYear("AdrActCnt"), asOf("AdrActCnt")),
      inp("tx_count", "Transactions, 30 days against a year", "ratio", 1, monthOnYear("TxCnt"), asOf("TxCnt")),
      inp("fees_btc", "Fees in BTC, 30 days against a year", "ratio", 1, monthOnYear("FeeTotNtv"), asOf("FeeTotNtv")),
      inp("hashrate", "Hashrate, 30 days against a year", "ratio", 1, monthOnYear("HashRate"), asOf("HashRate")),
    ] },
    { key: "cycle", label: "Cycle position", headline: false, bands: ["Capitulation", "Cold", "Neutral", "Warm", "Euphoria"], inputs: [
      inp("mvrv", "Price against realized price (MVRV)", "ratio", 1, S("CapMVRVCur"), asOf("CapMVRVCur")),
      inp("nupl", "Holders’ unrealized profit (NUPL)", "ratio", 1, S("nupl"), asOf("nupl")),
      inp("supply_in_profit", "Supply in profit", "pct", 1, pct(zip(S("supply_in_profit"), S("supply"), (a, b) => a / b)), asOf("supply_in_profit")),
      inp("htf_heat", "Heat of the daily price", "ratio", 1, heat, spine.at(-1) ?? null),
    ] },
    { key: "rotation", label: "Rotation", headline: false, bands: ["Bitcoin season", "Bitcoin-led", "Mixed", "Alt-led", "Alt season"], inputs: [
      inp("alts_beating_btc", "Large coins beating Bitcoin over 30 days", "pct", 1, beatingBtc(alts, spine, c.price), alts.length ? Math.min(...alts.map((a) => last(a) ?? 0)) || null : null, true),
    ] },
  ];
}
