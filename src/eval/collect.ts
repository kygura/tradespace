// The eval dataset's collectors (docs/eval.md §2): daily history for BTC, ETH and HYPE from keyless sources. Each
// returns rows keyed by UTC day start; a failure is a note, never a failed refresh.
//   price, mvrv   Coin Metrics community (BTC, ETH: PriceUSD, CapMVRVCur); HYPE from Hyperliquid daily candles
//   iv            Deribit DVOL (BTC, ETH), daily closes
//   funding       Hyperliquid, the sum of each UTC day's hourly rates
//   fng           alternative.me Fear & Greed (market-wide)
//   sth           bitcoin-data.com STH realized price (BTC only; keyless quota is 15 calls a day, so weekly)
import { fetchBitcoinData, finite, toRows } from "../cycle/sources.ts";
import type { Row } from "../cycle/indicators.ts";
import { getJson, postJson, type Fetch } from "../http.ts";
import { hlUrl } from "../sources/hyperliquid.ts";

export const DAY = 86_400_000;
export const dayOf = (ms: number) => Math.floor(ms / DAY) * DAY;
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

export type Col = "price" | "iv" | "funding" | "fng" | "mvrv" | "sth";

const CM_BASE = "https://community-api.coinmetrics.io/v4/timeseries/asset-metrics";

/** Coin Metrics close and MVRV from `from` (ms) on. Pages are only followed back to the same API. */
export async function cmHistory(asset: "BTC" | "ETH", from: number, f: Fetch = fetch): Promise<{ price: Row[]; mvrv: Row[] }> {
  const price: [number, number][] = [];
  const mvrv: [number, number][] = [];
  let url: string | null =
    `${CM_BASE}?assets=${asset.toLowerCase()}&frequency=1d&page_size=10000&metrics=PriceUSD,CapMVRVCur&start_time=${new Date(from).toISOString().slice(0, 10)}`;
  for (let i = 0; url && i < 10; i++) {
    const j: unknown = await getJson<unknown>(url, {}, f);
    if (!isRecord(j) || !Array.isArray(j.data)) throw new Error("coinmetrics: unexpected response");
    for (const r of j.data) {
      if (!isRecord(r) || typeof r.time !== "string") continue;
      const t = Date.parse(r.time);
      const p = finite(r.PriceUSD);
      const m = finite(r.CapMVRVCur);
      if (p != null && p > 0) price.push([t, p]);
      if (m != null && m > 0) mvrv.push([t, m]);
    }
    const next = typeof j.next_page_url === "string" ? j.next_page_url : null;
    if (next != null && !next.startsWith(`${CM_BASE}?`)) throw new Error("coinmetrics: refusing next_page_url outside the API base");
    url = next;
  }
  return { price: toRows(price), mvrv: toRows(mvrv) };
}

/** Hyperliquid daily closes from `from` (ms) on; the open day is left out. */
export async function hlDaily(coin: string, from: number, now: number, f: Fetch = fetch): Promise<Row[]> {
  const rows = await postJson<Array<{ t: number; c: string }>>(hlUrl(), { type: "candleSnapshot", req: { coin, interval: "1d", startTime: from, endTime: now } }, f);
  const today = dayOf(now);
  return toRows(rows.map((r) => [r.t, Number(r.c)] as [number, number]).filter(([t, c]) => t < today && Number.isFinite(c) && c > 0));
}

/** Deribit DVOL daily closes from `from` on, walking back with the continuation token. */
export async function dvolHistory(asset: "BTC" | "ETH", from: number, now: number, f: Fetch = fetch): Promise<Row[]> {
  const out: [number, number][] = [];
  let end = now;
  for (let i = 0; i < 12 && end > from; i++) {
    const j = await getJson<{ result?: { data?: [number, number, number, number, number][]; continuation?: number | null } }>(
      `https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=${asset}&start_timestamp=${from}&end_timestamp=${end}&resolution=1D`,
      {},
      f,
    );
    const data = j.result?.data ?? [];
    for (const d of data) if (Number.isFinite(d[4])) out.push([d[0], d[4]]);
    const cont = j.result?.continuation;
    if (!cont || !data.length || cont >= end) break;
    end = cont;
  }
  const today = dayOf(now);
  return toRows(out.filter(([t]) => t < today));
}

/** Hyperliquid funding summed per UTC day, from `from` on. `maxCalls` × 500 hours bounds one run. */
export async function hlDailyFunding(coin: string, from: number, now: number, f: Fetch = fetch, maxCalls = 8): Promise<Row[]> {
  const byDay = new Map<number, { s: number; n: number }>();
  let start = from;
  for (let i = 0; i < maxCalls && start < now; i++) {
    const rows = await postJson<Array<{ fundingRate: string; time: number }>>(hlUrl(), { type: "fundingHistory", coin, startTime: start, endTime: now }, f);
    if (!rows.length) break;
    for (const r of rows) {
      const v = Number(r.fundingRate);
      if (!Number.isFinite(v)) continue;
      const d = dayOf(r.time);
      const e = byDay.get(d) ?? { s: 0, n: 0 };
      e.s += v;
      e.n++;
      byDay.set(d, e);
    }
    const last = Math.max(...rows.map((r) => r.time));
    if (rows.length < 500 || last <= start) break;
    start = last + 1;
  }
  const today = dayOf(now);
  // A day with under 20 of its 24 hourly prints is partial (the first and last of a window): left out.
  return [...byDay.entries()].filter(([d, e]) => d < today && e.n >= 20).map(([t, e]) => ({ t, v: e.s })).sort((a, b) => a.t - b.t);
}

/** Fear & Greed for the last `days` (0 = all). */
export async function fngHistory(days: number, f: Fetch = fetch): Promise<Row[]> {
  const j = await getJson<{ data?: Array<{ value: string; timestamp: string }> }>(`https://api.alternative.me/fng/?limit=${days}`, {}, f);
  return toRows((j.data ?? []).map((d) => [Number(d.timestamp) * 1000, Number(d.value)] as [number, number]).filter(([t, v]) => Number.isFinite(t) && Number.isFinite(v)));
}

export async function sthHistory(f: Fetch = fetch, token?: string): Promise<Row[]> {
  const r = await fetchBitcoinData(f, token, ["sth-realized-price"]);
  if (r.errors.length) throw new Error(r.errors.join("; "));
  return r.series["sth-realized-price"] ?? [];
}
