// The three public sources the cycle model reads, ported from hl-cycles (backend/src/sources/{bgeometrics,defillama,
// coinmetrics,daily}.ts) with hand-written validation. Each parser takes parsed JSON and returns daily rows keyed by
// UTC day start, ascending.
import type { Fetch } from "../http.ts";
import { DAY, type Row } from "./indicators.ts";

export type SeriesMap = Record<string, Row[]>;
/** Partial results are allowed (bitcoin-data stops at its rate limit): `series` holds what arrived, `errors` names what did not. */
export type SourceResult = { series: SeriesMap; errors: string[] };

const TIMEOUT_MS = 30_000;

const dayStart = (ms: number) => Math.floor(ms / DAY) * DAY;
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** A finite number from a number or a decimal string. Blanks are rejected: Number("") is 0, which looks like a value. */
export function finite(x: unknown): number | null {
  if (typeof x === "number") return Number.isFinite(x) ? x : null;
  if (typeof x !== "string" || x.trim() === "") return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

/** Dedup by UTC day (last write wins), ascending. */
export function toRows(pairs: Iterable<[number, number]>): Row[] {
  const byDay = new Map<number, number>();
  for (const [t, v] of pairs) byDay.set(dayStart(t), v);
  return [...byDay.entries()].map(([t, v]) => ({ t, v })).sort((a, b) => a.t - b.t);
}

type HttpError = Error & { status: number };

/** GET with a timeout. A non-2xx answer throws an HttpError. The label, not the URL, goes in the message: a URL can carry a token. */
async function getRes(url: string, f: Fetch, label: string): Promise<Response> {
  const res = await f(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw Object.assign(new Error(`${label}: HTTP ${res.status}`), { status: res.status });
  return res;
}

/** Error text with any `token=` value masked, in case a network error echoes the URL. */
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\btoken=[^&\s"']*/gi, "token=***");

// ---------- bitcoin-data.com ----------

// Keyless quota is 10 requests an hour and 15 a day (X-RateLimit-* headers); the last ~7 days are marked delayed.
// One history call per metric, never retried. On a 429 or an exhausted hourly quota the remaining metrics are skipped.
const BG_BASE = "https://bitcoin-data.com/v1";
export const BG_METRICS = ["sth-realized-price", "true-market-mean", "sth-sopr", "etf-flow-btc"] as const;
const BG_META_KEYS = new Set(["d", "unixTs", "delayed", "time"]);

/** An array of {d, unixTs, <metricKey>: "<decimal>"} where the value key differs per metric: take the one key that is not metadata. */
export function parseBgSeries(json: unknown): Row[] {
  if (!Array.isArray(json)) throw new Error("bitcoin-data: expected an array");
  const pairs: [number, number][] = [];
  for (const row of json) {
    if (!isRecord(row)) continue;
    const sec = finite(row.unixTs);
    const t = sec != null ? sec * 1000 : typeof row.d === "string" ? Date.parse(`${row.d}T00:00:00Z`) : NaN;
    const valueKeys = Object.keys(row).filter((k) => !BG_META_KEYS.has(k));
    if (!Number.isFinite(t) || valueKeys.length !== 1) continue;
    const v = finite(row[valueKeys[0]!]);
    if (v != null) pairs.push([t, v]);
  }
  return toRows(pairs);
}

/** `metrics` defaults to the cycle model's four; the regime thesis (src/intel/collect.ts) asks for its own. */
export async function fetchBitcoinData(f: Fetch, token?: string, metrics: readonly string[] = BG_METRICS): Promise<SourceResult> {
  const series: SeriesMap = {};
  const errors: string[] = [];
  for (let i = 0; i < metrics.length; i++) {
    const metric = metrics[i]!;
    try {
      const res = await getRes(`${BG_BASE}/${metric}${token ? `?token=${encodeURIComponent(token)}` : ""}`, f, metric);
      const rows = parseBgSeries(await res.json());
      if (rows.length === 0) throw new Error(`${metric}: no rows`);
      series[metric] = rows;
      if (res.headers.get("X-RateLimit-Remaining-Hour") === "0" && i < metrics.length - 1) {
        errors.push(`bitcoin-data hourly quota exhausted; missing ${metrics.slice(i + 1).join(", ")}`);
        break;
      }
    } catch (err) {
      if ((err as HttpError).status === 429) {
        errors.push(`bitcoin-data rate limited; missing ${metrics.slice(i).join(", ")}`);
        break;
      }
      errors.push(errText(err));
    }
  }
  return { series, errors };
}

// ---------- DefiLlama ----------

export const STABLES_URL = "https://stablecoins.llama.fi/stablecoincharts/all";

/** An array of {date: "<unix seconds>", totalCirculatingUSD: {peggedUSD, peggedEUR, ...}}; the total sums every peg's USD value. */
export function parseStablecoins(json: unknown): SeriesMap {
  if (!Array.isArray(json)) throw new Error("defillama: expected an array");
  const pairs: [number, number][] = [];
  for (const row of json) {
    if (!isRecord(row) || !isRecord(row.totalCirculatingUSD)) continue;
    const sec = finite(row.date);
    // A non-numeric peg is left out of the sum, not zero-filled.
    const total = Object.values(row.totalCirculatingUSD).reduce<number>((a, v) => a + (finite(v) ?? 0), 0);
    if (sec != null && total > 0) pairs.push([sec * 1000, total]);
  }
  return { totalStablecoinMcapUSD: toRows(pairs) };
}

export async function fetchStablecoins(f: Fetch): Promise<SourceResult> {
  try {
    const series = parseStablecoins(await (await getRes(STABLES_URL, f, "defillama")).json());
    if (!series.totalStablecoinMcapUSD?.length) throw new Error("defillama: no rows");
    return { series, errors: [] };
  } catch (err) {
    return { series: {}, errors: [errText(err)] };
  }
}

// ---------- CoinMetrics community API ----------

// Values are decimal strings, `time` is an ISO day start, a missing metric is absent from its row. Realized cap is
// derived (CapRealUSD is not on the community tier): CapMrktCurUSD / CapMVRVCur.
const CM_BASE = "https://community-api.coinmetrics.io/v4/timeseries/asset-metrics";
export const CM_METRICS = ["PriceUSD", "CapMrktCurUSD", "CapMVRVCur"] as const;
const CM_MAX_PAGES = 20; // full history is one page at page_size 10000; this only stops a runaway loop

type Pairs = Record<string, [number, number][]>;

function collect(pairs: Pairs, json: unknown): string | null {
  if (!isRecord(json) || !Array.isArray(json.data)) throw new Error("coinmetrics: unexpected response");
  for (const row of json.data) {
    if (!isRecord(row)) continue;
    const t = typeof row.time === "string" ? Date.parse(row.time) : NaN;
    if (!Number.isFinite(t)) continue;
    const vals: Record<string, number> = {};
    for (const m of CM_METRICS) {
      const v = finite(row[m]);
      if (v != null) vals[m] = v;
    }
    if (vals.PriceUSD != null && vals.PriceUSD > 0) (pairs.PriceUSD ??= []).push([t, vals.PriceUSD]);
    const { CapMrktCurUSD: mcap, CapMVRVCur: mvrv } = vals;
    if (mcap != null && mvrv != null && mvrv > 0) (pairs.RealizedCapUSD ??= []).push([t, mcap / mvrv]);
  }
  const next = typeof json.next_page_url === "string" ? json.next_page_url : null;
  // The next URL comes from the response body: only ever follow it back to the same API.
  if (next != null && !next.startsWith(`${CM_BASE}?`)) throw new Error("coinmetrics: refusing next_page_url outside the API base");
  return next;
}

export function parseCoinMetricsPages(pages: unknown[]): SeriesMap {
  const pairs: Pairs = {};
  for (const p of pages) collect(pairs, p);
  return Object.fromEntries(Object.entries(pairs).map(([k, v]) => [k, toRows(v)]));
}

export async function fetchCoinMetrics(f: Fetch): Promise<SourceResult> {
  try {
    let url: string | null = `${CM_BASE}?assets=btc&frequency=1d&page_size=10000&metrics=${CM_METRICS.join(",")}`;
    const pairs: Pairs = {};
    for (let i = 0; url && i < CM_MAX_PAGES; i++) url = collect(pairs, await (await getRes(url, f, "coinmetrics")).json());
    const series = Object.fromEntries(Object.entries(pairs).map(([k, v]) => [k, toRows(v)]));
    if (!series.PriceUSD?.length) throw new Error("coinmetrics: no price rows");
    return { series, errors: [] };
  } catch (err) {
    return { series: {}, errors: [errText(err)] };
  }
}
