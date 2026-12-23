// The on-chain collector (docs/chain.md): reads the data Glassnode's weekly report is built on from free sources, every
// CHAIN_EVERY (a timeframe, default 4h), and stores one document, `desk:chain`, with every value's source, the time its
// data is as of, and who wrote it. The desk's server runs it (the "chain" loop, on whenever the desk loop is); a GitHub
// Action (.github/workflows/chain.yml) collects only when that document is missing or older than CHAIN_FALLBACK_AFTER.
//
// Primary source Bitview. Second sources: CoinMetrics for the realized price and exchange flows, bitcoin-data (once a
// UTC day, its keyless quota is small) for the LTH and STH cost basis, and the CEX feed's hourly OI for leverage.
// Each level carries both readings and how far apart they are; signals.ts turns the readings into states.
import { settle, type Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { src } from "../provenance.ts";
import { tfEnv } from "../timeframe.ts";
import { CEX_FEED_1H_KEY, isCexFeedHourly } from "../watch/cexfeed.ts";
import type { SourceDoc } from "../desk/frames.ts";
import { etfWeek } from "../flow-calendar.ts";
import { BITVIEW, bitcoinDataLast, bitviewBulk, coinMetricsDays, CM_URL, BG_URL, type Points } from "./sources.ts";
import { chainSignals, glassnodeCheck, LEVEL_IDS, LEVEL_LABEL, median, realizedVol, RULES, type FlowId, type Level, type LevelId, type Reading, type Signal } from "./signals.ts";

type Env = Record<string, string | undefined>;

export const CHAIN_KEY = "desk:chain";
export const CHAIN_EVERY_DEFAULT_MIN = 240;
export const CHAIN_FALLBACK_AFTER_DEFAULT_MIN = 300;

export const chainEveryMin = (env: Env) => tfEnv(env, ["CHAIN_EVERY"], CHAIN_EVERY_DEFAULT_MIN, 60, 1440);
export const fallbackAfterMin = (env: Env) => tfEnv(env, ["CHAIN_FALLBACK_AFTER"], CHAIN_FALLBACK_AFTER_DEFAULT_MIN, 60, 2880);
/** The chain loop runs with the desk loop unless CHAIN=off, or alone with SERVER_LOOPS=chain. */
export const chainOn = (env: Env, loops: { has(x: string): boolean }) => env.CHAIN?.trim().toLowerCase() !== "off" && (loops.has("chain") || loops.has("desk"));

export interface ChainDoc {
  v: 1;
  /** When it was collected, ISO. */
  at: string;
  /** Who collected it: "server:<host>" or "action". */
  by: string;
  price: Reading | null;
  levels: Level[];
  flows: Partial<Record<FlowId, Reading>>;
  signals: Signal[];
  /** More holder cost levels, for the conjecture's zones (src/desk/conjecture.ts): true market mean, active price, the
   * median cost basis and the 25th percentile of short-term holders'. Absent on documents from before they were read. */
  more?: Partial<Record<MoreLevelId, Reading>>;
  /** ETH: what is free is its realized price (CoinMetrics price over MVRV) and its exchange flows. */
  eth?: { realized: Reading | null; exNet3d: Reading | null };
  /** US spot ETF net flow over the last five trading days, USD m (Farside). */
  etf?: Partial<Record<"BTC" | "ETH", Reading>>;
  /** bitcoin-data is read once a UTC day: the day it was last read and what it said. */
  bg?: { day: string; lth?: Reading; sth?: Reading };
  /** One line per read that failed or was skipped. */
  errors: string[];
}

export const isChainDoc = (x: unknown): x is ChainDoc => !!x && typeof x === "object" && (x as ChainDoc).v === 1 && typeof (x as ChainDoc).at === "string" && Array.isArray((x as ChainDoc).signals);

// Bitview series, by what they feed.
const DAY_LEVELS = ["price_close", "realized_price", "lth_realized_price", "sth_realized_price", "balanced_price", "realized_cap", "realized_loss_sum_1w", "lth_supply", "exposed_address_supply"] as const;
export const MORE_LEVELS = { true_mean: "true_market_mean", active: "active_price", median: "cost_basis_by_coin_median", sth_p25: "sth_cost_basis_by_coin_p25" } as const;
export type MoreLevelId = keyof typeof MORE_LEVELS;
const LEVEL_SERIES: Record<LevelId, string> = { realized: "realized_price", lth: "lth_realized_price", sth: "sth_realized_price", balanced: "balanced_price" };
export const SMALL_BANDS = ["1_to_10_sats", "10_to_100_sats", "100_to_1k_sats", "1k_to_10k_sats", "10k_to_100k_sats", "100k_to_1m_sats", "1m_to_10m_sats", "10m_to_100m_sats"].map((b) => `balance_${b}_supply_delta_1w`);
export const OLD_AGES = ["5y_to_6y", "6y_to_7y", "7y_to_8y", "8y_to_10y", "10y_to_12y", "12y_to_15y", "over_15y"].map((a) => `age_${a}_transfer_volume_sum_1w`);
const BG_SERIES: Partial<Record<LevelId, string>> = { lth: "lth-realized-price", sth: "sth-realized-price" };

const iso = (t: number) => new Date(t).toISOString();
const day = (t: number) => iso(t).slice(0, 10);
const bv = (id: string, index: string): string => `${BITVIEW}/${id}/${index}`;
const read = (value: number, t: number, source: string, venue: string): Reading => ({ value, asOf: iso(t), src: src(source, venue, t, value) });
const lastOf = (p: Points | undefined) => p?.at(-1) ?? null;
const onDay = (p: Points | undefined, t: number) => p?.find((x) => day(x.t) === day(t)) ?? null;

export interface CollectOpts {
  now: number;
  by: string;
  prev?: ChainDoc | null;
  kv?: Kv | null;
  f?: Fetch;
  /** Optional bitcoin-data key (BGEOMETRICS_TOKEN): never logged or stored. */
  bgToken?: string;
}

/** Read every source once and build the document. A source that fails leaves its values out and adds an error line. */
export async function collectChain(o: CollectOpts): Promise<ChainDoc> {
  const f = o.f ?? fetch;
  const errors: string[] = [];
  const [a, b, h, cm, feed, m, cmEth, etfRows] = await Promise.all([
    settle(bitviewBulk(DAY_LEVELS, "day1", 12, f)),
    settle(bitviewBulk([...SMALL_BANDS, ...OLD_AGES], "day1", 29, f)),
    settle(bitviewBulk(["price_close"], "hour4", 43, f)),
    settle(coinMetricsDays(6, f)),
    o.kv ? settle(o.kv.get(CEX_FEED_1H_KEY)) : Promise.resolve({ ok: false as const, error: "no store" }),
    settle(bitviewBulk(Object.values(MORE_LEVELS), "day1", 6, f)),
    settle(coinMetricsDays(6, f, "eth")),
    settle(etfWeek(f)),
  ]);
  if (!a.ok) errors.push(`bitview levels: ${a.error}`);
  if (!b.ok) errors.push(`bitview bands and ages: ${b.error}`);
  if (!h.ok) errors.push(`bitview 4h price: ${h.error}`);
  if (!cm.ok) errors.push(`coinmetrics: ${cm.error}`);
  const D: Record<string, Points> = a.ok ? a.value : {};
  const W: Record<string, Points> = b.ok ? b.value : {};
  const H = h.ok ? h.value.price_close : undefined;

  // bitcoin-data: once a UTC day, one call per metric, stopping at the first failure (its quota is shared).
  const today = day(o.now);
  let bg: ChainDoc["bg"] = o.prev?.bg && o.prev.bg.day === today ? o.prev.bg : undefined;
  if (!bg) {
    bg = { day: today };
    for (const [id, metric] of Object.entries(BG_SERIES) as Array<[LevelId, string]>) {
      const r = await settle(bitcoinDataLast(metric, f, o.bgToken));
      if (!r.ok) {
        errors.push(`bitcoin-data ${metric}: ${r.error.replace(/token=[^&\s]+/g, "token=…")}`);
        break;
      }
      bg[id as "lth" | "sth"] = read(r.value.v, r.value.t, `${BG_URL}/${metric}/last`, "bitcoin-data");
    }
  }

  // Price: the newest 4h close, else the day's.
  const h4 = lastOf(H);
  const d1 = lastOf(D.price_close);
  const price = h4 ? read(h4.v, h4.t, bv("price_close", "hour4"), "bitview") : d1 ? read(d1.v, d1.t, bv("price_close", "day1"), "bitview") : null;

  const cmRows = cm.ok ? cm.value : [];
  const cmReal = [...cmRows].reverse().find((r) => r.price != null && r.mvrv != null && r.mvrv > 0);
  const levels: Level[] = LEVEL_IDS.map((id) => {
    const series = D[LEVEL_SERIES[id]];
    const p = lastOf(series);
    const primary = p ? read(p.v, p.t, bv(LEVEL_SERIES[id], "day1"), "bitview") : null;
    let second: Reading | null = null;
    if (id === "realized" && cmReal) second = read(cmReal.price! / cmReal.mvrv!, cmReal.t, `${CM_URL} PriceUSD / CapMVRVCur`, "coinmetrics");
    if (id === "lth" || id === "sth") second = bg?.[id] ?? null;
    const same = second ? onDay(series, Date.parse(second.asOf)) : null;
    const diffPct = second && same ? Math.round(((same.v / second.value - 1) * 100) * 100) / 100 : null;
    if (second && !same) errors.push(`${LEVEL_LABEL[id]}: bitview has no ${second.asOf.slice(0, 10)} value to set beside ${second.src.venue}`);
    return { id, primary, second, diffPct };
  });

  const flows: Partial<Record<FlowId, Reading>> = {};
  const put = (k: FlowId, value: number | null, t: number, source: string, venue: string) => {
    if (value != null && Number.isFinite(value)) flows[k] = read(value, t, source, venue);
  };
  const lastD = (id: string) => lastOf(D[id]);
  const loss = lastD("realized_loss_sum_1w");
  const rcap = lastD("realized_cap");
  if (loss) put("realizedLoss1w", loss.v, loss.t, bv("realized_loss_sum_1w", "day1"), "bitview");
  if (rcap) put("realizedCap", rcap.v, rcap.t, bv("realized_cap", "day1"), "bitview");
  const lth = D.lth_supply;
  if (lth && lth.length >= 6) {
    const now = lth.at(-1)!;
    put("lthSupply", now.v, now.t, bv("lth_supply", "day1"), "bitview");
    put("lthSupply5d", now.v - lth.at(-6)!.v, now.t, `${bv("lth_supply", "day1")} last minus 5 days before`, "bitview");
  }
  const ex = D.exposed_address_supply;
  if (ex && ex.length >= 8) put("exposed1w", ex.at(-1)!.v - ex.at(-8)!.v, ex.at(-1)!.t, `${bv("exposed_address_supply", "day1")} last minus 7 days before`, "bitview");
  const bands = SMALL_BANDS.map((id) => lastOf(W[id]));
  if (bands.every(Boolean)) put("small1w", bands.reduce((s, x) => s + x!.v, 0), bands[0]!.t, `${BITVIEW} sum of ${SMALL_BANDS.length} balance bands under 1 BTC, supply_delta_1w`, "bitview");
  else if (b.ok) errors.push("bitview: a balance band under 1 BTC did not answer");
  const ages = OLD_AGES.map((id) => W[id]);
  if (ages.every((p) => p && p.length >= 29)) {
    const at = (k: number) => ages.reduce((s, p) => s + p!.at(-1 - k)!.v, 0);
    const t = ages[0]!.at(-1)!.t;
    put("old5y1w", at(0), t, `${BITVIEW} sum of ${OLD_AGES.length} age bands 5y and older, transfer_volume_sum_1w`, "bitview");
    put("old5yMedian4w", median([7, 14, 21, 28].map(at)), t, "the same sum 7, 14, 21 and 28 days before, median", "bitview");
  } else if (b.ok) errors.push("bitview: an age band 5y and older did not answer 29 days");
  if (H && H.length >= 25) {
    const v = realizedVol(H.map((x) => x.v), 4);
    const t = H.at(-1)!.t;
    if (v != null) put("vol1w", v, t, `${bv("price_close", "hour4")} last ${H.length} closes, log returns, annualised`, "bitview");
    put("price4dPct", (H.at(-1)!.v / H.at(-25)!.v - 1) * 100, t, `${bv("price_close", "hour4")} last against 24 bars before`, "bitview");
  }
  if (cmRows.length >= 3) {
    const last3 = cmRows.slice(-3);
    if (last3.every((r) => r.flowIn != null && r.flowOut != null)) {
      const t = last3.at(-1)!.t;
      const sIn = last3.reduce((s, r) => s + r.flowIn!, 0);
      const sOut = last3.reduce((s, r) => s + r.flowOut!, 0);
      put("exIn3d", sIn, t, `${CM_URL} FlowInExNtv, sum of ${last3.map((r) => day(r.t)).join(", ")}`, "coinmetrics");
      put("exOut3d", sOut, t, `${CM_URL} FlowOutExNtv, the same days`, "coinmetrics");
      put("exNet3d", sIn - sOut, t, `${CM_URL} FlowInExNtv minus FlowOutExNtv, the same days`, "coinmetrics");
    } else errors.push("coinmetrics: exchange flows missing for one of the last 3 days");
  }
  // Futures OI in BTC: the CEX feed's hourly series (Binance or Bybit, coins), 96 hours back.
  if (feed.ok && isCexFeedHourly(feed.value)) {
    const s = feed.value.coins.BTC;
    const pts = (s?.points ?? []).map((p) => ({ t: p.t < 1e12 ? p.t * 1000 : p.t, v: p.oi })).filter((p) => p.v > 0).sort((x, y) => x.t - y.t);
    const end = pts.at(-1);
    const start = end ? [...pts].reverse().find((p) => p.t <= end.t - 96 * 3_600_000) : undefined;
    if (end && start && end.t - start.t <= 100 * 3_600_000) put("oiBtc4dPct", (end.v / start.v - 1) * 100, end.t, `${CEX_FEED_1H_KEY} BTC open interest in coins, last against 96h before`, s!.venue);
    else errors.push("futures OI: the CEX feed's hourly BTC series does not reach 4 days back");
  } else if (o.kv) errors.push(`futures OI: ${feed.ok ? "no CEX feed hourly series in the store" : feed.error}`);

  const more: NonNullable<ChainDoc["more"]> = {};
  if (m.ok) for (const [k, series] of Object.entries(MORE_LEVELS) as Array<[MoreLevelId, string]>) {
    const p = lastOf(m.value[series]);
    if (p) more[k] = read(p.v, p.t, bv(series, "day1"), "bitview");
    else errors.push(`bitview ${series}: no value`);
  } else errors.push(`bitview cost basis: ${m.error}`);

  const eth: NonNullable<ChainDoc["eth"]> = { realized: null, exNet3d: null };
  if (cmEth.ok) {
    const last = [...cmEth.value].reverse().find((x) => x.price != null && x.mvrv != null && x.mvrv > 0);
    if (last) eth.realized = read(last.price! / last.mvrv!, last.t, `${CM_URL} eth PriceUSD / CapMVRVCur`, "coinmetrics");
    const l3 = cmEth.value.slice(-3);
    if (l3.length === 3 && l3.every((x) => x.flowIn != null && x.flowOut != null)) eth.exNet3d = read(l3.reduce((s, x) => s + x.flowIn! - x.flowOut!, 0), l3.at(-1)!.t, `${CM_URL} eth FlowInExNtv minus FlowOutExNtv, 3 days`, "coinmetrics");
  } else errors.push(`coinmetrics eth: ${cmEth.error}`);

  const etf: NonNullable<ChainDoc["etf"]> = {};
  if (etfRows.ok) {
    for (const [asset, w] of Object.entries(etfRows.value.week) as Array<["BTC" | "ETH", { usdM: number; t: number }]>) etf[asset] = read(w.usdM, w.t, "Farside US spot ETF net flow, sum of the last 5 trading days, USD m", "farside");
    errors.push(...etfRows.value.errors);
  } else errors.push(`farside: ${etfRows.error}`);

  const signals = chainSignals(price, levels, flows);
  return { v: 1, at: iso(o.now), by: o.by, price, levels, flows, signals, more, eth, etf, bg, errors };
}

export async function readChain(kv: Kv): Promise<ChainDoc | null> {
  const v = await kv.get(CHAIN_KEY);
  return isChainDoc(v) ? v : null;
}

/** Minutes since the document was collected; null when there is none. */
export const chainAgeMin = (doc: ChainDoc | null, now: number) => (doc ? Math.max(0, Math.round((now - Date.parse(doc.at)) / 60_000)) : null);

/** A document with no price and no level holds nothing: it is not written over a good one. */
const empty = (d: ChainDoc) => !d.price && !d.levels.some((l) => l.primary);

export type TickResult = { wrote: false; doc: ChainDoc | null; note: string } | { wrote: true; doc: ChainDoc; note: string };

/** Collect and store when the stored document is older than `afterMin`; otherwise leave it. Throws when every source failed. */
export async function chainTick(kv: Kv, o: Omit<CollectOpts, "prev" | "kv"> & { afterMin: number }): Promise<TickResult> {
  const prev = await readChain(kv).catch(() => null);
  const age = chainAgeMin(prev, o.now);
  if (prev && age != null && age < o.afterMin) return { wrote: false, doc: prev, note: `fresh: ${age}m old, by ${prev.by}` };
  const doc = await collectChain({ ...o, prev, kv });
  if (empty(doc)) throw new Error(`every source failed: ${doc.errors.join("; ")}`);
  await kv.set(CHAIN_KEY, doc);
  return { wrote: true, doc, note: `${doc.signals.length} signal(s)${doc.errors.length ? `, ${doc.errors.length} error(s)` : ""}` };
}

const n0 = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: 0 });
const signed = (x: number, unit: string) => `${x > 0 ? "+" : ""}${unit === "%" ? x.toFixed(1) : n0(x)}${unit === "%" ? "%" : ` ${unit}`}`;

/** The document for a wake's snapshot: provenance, levels with their second source, the signals, Glassnode's levels beside ours. */
export function chainText(doc: ChainDoc | null, now: number, everyMin: number, report?: SourceDoc | null, max = 1400): string {
  if (!doc) return "on-chain (desk:chain): not collected yet";
  const age = chainAgeMin(doc, now)!;
  const stale = age > 2 * everyMin;
  const venues = [...new Set([doc.price?.src.venue, ...doc.levels.flatMap((l) => [l.primary?.src.venue, l.second?.src.venue]), ...Object.values(doc.flows).map((r) => r?.src.venue)].filter(Boolean))];
  const head = `on-chain (desk:chain from ${venues.join(", ") || "no source"}; collected ${doc.at.slice(0, 16)}Z by ${doc.by}, ${Math.round(age / 6) / 10}h ago${stale ? ", STALE" : ""})`;
  const lv = doc.levels
    .filter((l) => l.primary)
    .map((l) => {
      const two = l.second && l.diffPct != null ? `, ${l.second.src.venue} ${n0(l.second.value)} on ${l.second.asOf.slice(5, 10)} ${Math.abs(l.diffPct) <= RULES.crossPct ? "agrees" : "DISAGREES"} (${l.diffPct > 0 ? "+" : ""}${l.diffPct}%)` : l.id === "balanced" ? ", one source" : "";
      return `${LEVEL_LABEL[l.id]} ${n0(l.primary!.value)}${two}`;
    })
    .join("; ");
  const price = doc.price ? `price ${n0(doc.price.value)} (${doc.price.asOf.slice(5, 16)}Z)` : "price missing";
  const sig = doc.signals.filter((s) => !s.id.startsWith("price_vs_")).map((s) => `${s.label}: ${s.state} (${signed(s.value, s.unit)})`).join("; ");
  const vs = doc.signals.filter((s) => s.id.startsWith("price_vs_")).map((s) => `${s.state} ${s.id.slice(9)} ${signed(s.value, "%")}`).join(", ");
  const gl = glassnodeCheck(doc.levels, report);
  const glLine = gl.length ? `glassnode ${report!.week} beside ours: ${gl.map((g) => `${LEVEL_LABEL[g.id]} ${n0(g.theirs)} vs ${n0(g.ours)} ${g.agree ? "agrees" : "DISAGREES"} (${g.diffPct > 0 ? "+" : ""}${g.diffPct}%)`).join("; ")}` : "";
  const errs = doc.errors.length ? `missing: ${doc.errors.join("; ")}` : "";
  const body = [`${price}; ${vs}`, `levels: ${lv}`, `signals: ${sig}`, glLine, errs].filter(Boolean).join("\n");
  return `${head}\n${body.length > max ? body.slice(0, max - 1) + "…" : body}`;
}
