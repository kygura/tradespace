// The on-chain collector's reads (docs/chain.md): Bitview for the levels and flows, with a second source wherever a free
// one exists. No keys anywhere. Each reader returns plain numbers with the time the data is as of; collect.ts wraps
// them in provenance (src/provenance.ts).
//
//   Bitview      https://bitview.space/api/series/bulk?series=a,b&index=day1&start=-N   no key, CORS open
//                Each series answers {index, type, start, end, data[]}: data[k] is index start + k (end is exclusive).
//                An index counts steps from 2009-01-01 00:00 UTC (day1: days, hour4: four-hour bars).
//   CoinMetrics  community API, daily, no key: PriceUSD, CapMVRVCur (realized price = price / MVRV), FlowInExNtv, FlowOutExNtv
//   bitcoin-data https://bitcoin-data.com/v1/<metric>/last   keyless: 10 calls an hour, 15 a day, newest 7 days withheld
import { getJson, type Fetch } from "../http.ts";

export const BITVIEW = "https://bitview.space/api/series";
export const CM_URL = "https://community-api.coinmetrics.io/v4/timeseries/asset-metrics";
export const BG_URL = "https://bitcoin-data.com/v1";

/** Index 0 of every Bitview index. */
export const BITVIEW_EPOCH = Date.UTC(2009, 0, 1);
export const STEP_MS = { day1: 86_400_000, hour4: 4 * 3_600_000 } as const;
export type BvIndex = keyof typeof STEP_MS;

/** One series: its values oldest first, each with the time its bar starts. */
export type Points = Array<{ t: number; v: number }>;

/** A Bitview answer → points. Null values (a price not defined that day) are dropped. Throws on a malformed answer. */
export function parseBitview(json: unknown, index: BvIndex): Points {
  const o = json as { index?: unknown; start?: unknown; data?: unknown };
  if (!o || typeof o !== "object" || o.index !== index || typeof o.start !== "number" || !Array.isArray(o.data)) throw new Error(`bitview: unexpected answer for ${index}`);
  const start = o.start;
  const out: Points = [];
  o.data.forEach((v, k) => {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
    if (Number.isFinite(n)) out.push({ t: BITVIEW_EPOCH + (start + k) * STEP_MS[index], v: n });
  });
  return out;
}

/** Several series in one call, by id. A series Bitview does not answer for is missing from the map. */
export async function bitviewBulk(ids: readonly string[], index: BvIndex, last: number, f: Fetch = fetch): Promise<Record<string, Points>> {
  const url = `${BITVIEW}/bulk?series=${ids.join(",")}&index=${index}&start=-${last}`;
  const json = await getJson<unknown[]>(url, {}, f);
  if (!Array.isArray(json) || json.length !== ids.length) throw new Error(`bitview: asked for ${ids.length} series, got ${Array.isArray(json) ? json.length : "no list"}`);
  return Object.fromEntries(ids.map((id, i) => [id, parseBitview(json[i], index)]));
}

export interface CmDay {
  t: number;
  price: number | null;
  mvrv: number | null;
  flowIn: number | null;
  flowOut: number | null;
}

const num = (x: unknown) => {
  const n = typeof x === "string" ? Number(x) : typeof x === "number" ? x : NaN;
  return Number.isFinite(n) ? n : null;
};

export function parseCoinMetrics(json: unknown): CmDay[] {
  const rows = (json as { data?: unknown })?.data;
  if (!Array.isArray(rows)) throw new Error("coinmetrics: unexpected answer");
  return rows
    .map((r): CmDay | null => {
      const o = r as Record<string, unknown>;
      const t = typeof o.time === "string" ? Date.parse(o.time) : NaN;
      return Number.isFinite(t) ? { t, price: num(o.PriceUSD), mvrv: num(o.CapMVRVCur), flowIn: num(o.FlowInExNtv), flowOut: num(o.FlowOutExNtv) } : null;
    })
    .filter((x): x is CmDay => !!x)
    .sort((a, b) => a.t - b.t);
}

/** The newest `days` daily rows. */
export async function coinMetricsDays(days: number, f: Fetch = fetch, asset: "btc" | "eth" = "btc"): Promise<CmDay[]> {
  const url = `${CM_URL}?assets=${asset}&frequency=1d&metrics=PriceUSD,CapMVRVCur,FlowInExNtv,FlowOutExNtv&page_size=${days}&paging_from=end`;
  return parseCoinMetrics(await getJson<unknown>(url, {}, f));
}

/** bitcoin-data's newest public row: {d, unixTs, <valueKey>: "<decimal>"}. */
export function parseBgLast(json: unknown): { t: number; v: number } {
  const o = json as Record<string, unknown>;
  if (!o || typeof o !== "object") throw new Error("bitcoin-data: unexpected answer");
  const sec = num(o.unixTs);
  const t = sec != null ? sec * 1000 : typeof o.d === "string" ? Date.parse(`${o.d}T00:00:00Z`) : NaN;
  const keys = Object.keys(o).filter((k) => !["d", "unixTs", "delayed", "message", "time"].includes(k));
  const v = keys.length === 1 ? num(o[keys[0]!]) : null;
  if (!Number.isFinite(t) || v == null) throw new Error("bitcoin-data: no value in the answer");
  return { t, v };
}

export async function bitcoinDataLast(metric: string, f: Fetch = fetch, token?: string): Promise<{ t: number; v: number }> {
  return parseBgLast(await getJson<unknown>(`${BG_URL}/${metric}/last${token ? `?token=${encodeURIComponent(token)}` : ""}`, {}, f));
}
