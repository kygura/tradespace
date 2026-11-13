// Binance USDⓈ-M futures public endpoints. Geo-blocked from some regions (US IPs answer 451); the scan carries on without it.
import { getJson, type Fetch } from "../http.ts";
import type { FundingQuote, OiPoint } from "../types.ts";
import { binanceSymbol } from "./symbols.ts";

const BASE = "https://fapi.binance.com";

/** Funding quotes for every symbol, keyed by symbol. */
export async function binanceFunding(fetchFn?: Fetch): Promise<Map<string, FundingQuote>> {
  const [prem, info] = await Promise.all([
    getJson<Array<{ symbol: string; lastFundingRate: string }>>(`${BASE}/fapi/v1/premiumIndex`, {}, fetchFn),
    getJson<Array<{ symbol: string; fundingIntervalHours: number }>>(`${BASE}/fapi/v1/fundingInfo`, {}, fetchFn).catch(() => []),
  ]);
  const interval = new Map(info.map((x) => [x.symbol, x.fundingIntervalHours]));
  const out = new Map<string, FundingQuote>();
  for (const p of prem) {
    const rate = Number(p.lastFundingRate);
    if (!Number.isFinite(rate)) continue;
    const h = interval.get(p.symbol) ?? 8;
    out.set(p.symbol, { venue: "binance", rate, intervalH: h, apr: (rate / h) * 24 * 365 * 100 });
  }
  return out;
}

/** Hourly OI in coins, oldest first. */
export async function binanceOiHistory(coin: string, limit = 168, fetchFn?: Fetch): Promise<OiPoint[]> {
  const rows = await getJson<Array<{ sumOpenInterest: string; timestamp: number }>>(
    `${BASE}/futures/data/openInterestHist?symbol=${binanceSymbol(coin)}&period=1h&limit=${limit}`,
    {},
    fetchFn,
  );
  return rows.map((r) => ({ t: r.timestamp, oi: Number(r.sumOpenInterest) })).filter((p) => p.oi > 0).sort((a, b) => a.t - b.t);
}
