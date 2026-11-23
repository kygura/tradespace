// Bybit v5 public market endpoints (linear perps).
import { getJson, type Fetch } from "../http.ts";
import type { FundingQuote, OiPoint } from "../types.ts";
import { bybitSymbol } from "./symbols.ts";

const BASE = "https://api.bybit.com";
type Wrap<T> = { retCode: number; retMsg: string; result: T };

async function bybit<T>(path: string, fetchFn?: Fetch): Promise<T> {
  const r = await getJson<Wrap<T>>(`${BASE}${path}`, {}, fetchFn);
  if (r.retCode !== 0) throw new Error(`bybit ${r.retCode} ${r.retMsg}`);
  return r.result;
}

export async function bybitFunding(fetchFn?: Fetch): Promise<Map<string, FundingQuote>> {
  const [tickers, instr] = await Promise.all([
    bybit<{ list: Array<{ symbol: string; fundingRate: string }> }>(`/v5/market/tickers?category=linear`, fetchFn),
    bybit<{ list: Array<{ symbol: string; fundingInterval: number }> }>(`/v5/market/instruments-info?category=linear&limit=1000`, fetchFn).catch(() => ({ list: [] })),
  ]);
  const interval = new Map(instr.list.map((x) => [x.symbol, Number(x.fundingInterval) / 60]));
  const out = new Map<string, FundingQuote>();
  for (const t of tickers.list) {
    const rate = Number(t.fundingRate);
    if (!t.fundingRate || !Number.isFinite(rate)) continue;
    const h = interval.get(t.symbol) || 8;
    out.set(t.symbol, { venue: "bybit", rate, intervalH: h, apr: (rate / h) * 24 * 365 * 100 });
  }
  return out;
}

/** OI in coins, oldest first (Bybit caps the page at 200). Hourly by default; the radar watch reads 15min. */
export async function bybitOiHistory(coin: string, limit = 168, fetchFn?: Fetch, interval: "5min" | "15min" | "1h" = "1h"): Promise<OiPoint[]> {
  const r = await bybit<{ list: Array<{ openInterest: string; timestamp: string }> }>(
    `/v5/market/open-interest?category=linear&symbol=${bybitSymbol(coin)}&intervalTime=${interval}&limit=${Math.min(200, limit)}`,
    fetchFn,
  );
  return r.list.map((x) => ({ t: Number(x.timestamp), oi: Number(x.openInterest) })).filter((p) => p.oi > 0).sort((a, b) => a.t - b.t);
}

/** Latest buy/sell account ratio (long/short), or null. */
export async function bybitLongShort(coin: string, fetchFn?: Fetch): Promise<number | null> {
  const r = await bybit<{ list: Array<{ buyRatio: string; sellRatio: string }> }>(`/v5/market/account-ratio?category=linear&symbol=${bybitSymbol(coin)}&period=5min&limit=1`, fetchFn);
  const x = r.list[0];
  const b = Number(x?.buyRatio), s = Number(x?.sellRatio);
  return b > 0 && s > 0 ? b / s : null;
}
