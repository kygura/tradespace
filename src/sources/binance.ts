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

/** OI in coins, oldest first. Hourly by default; the radar watch reads 15m. */
export async function binanceOiHistory(coin: string, limit = 168, fetchFn?: Fetch, period: "5m" | "15m" | "1h" = "1h"): Promise<OiPoint[]> {
  const rows = await getJson<Array<{ sumOpenInterest: string; timestamp: number }>>(
    `${BASE}/futures/data/openInterestHist?symbol=${binanceSymbol(coin)}&period=${period}&limit=${limit}`,
    {},
    fetchFn,
  );
  return rows.map((r) => ({ t: r.timestamp, oi: Number(r.sumOpenInterest) })).filter((p) => p.oi > 0).sort((a, b) => a.t - b.t);
}

/** Latest long/short ratios: all accounts and top traders by position. Null where Binance has no figure. */
export async function binanceLongShort(coin: string, fetchFn?: Fetch): Promise<{ accounts: number | null; topPositions: number | null }> {
  const q = `symbol=${binanceSymbol(coin)}&period=5m&limit=1`;
  const last = (rows: Array<{ longShortRatio: string }>) => {
    const v = Number(rows.at(-1)?.longShortRatio);
    return Number.isFinite(v) && v > 0 ? v : null;
  };
  const [acc, top] = await Promise.all([
    getJson<Array<{ longShortRatio: string }>>(`${BASE}/futures/data/globalLongShortAccountRatio?${q}`, {}, fetchFn),
    getJson<Array<{ longShortRatio: string }>>(`${BASE}/futures/data/topLongShortPositionRatio?${q}`, {}, fetchFn).catch(() => []),
  ]);
  return { accounts: last(acc), topPositions: last(top) };
}

/** Taker buy and sell volume (coins) per 5m bucket, oldest first: 48 buckets = the last 4h. */
export async function binanceTakerFlow(coin: string, limit = 48, fetchFn?: Fetch): Promise<Array<{ t: number; buy: number; sell: number }>> {
  const rows = await getJson<Array<{ buyVol: string; sellVol: string; timestamp: number }>>(
    `${BASE}/futures/data/takerlongshortRatio?symbol=${binanceSymbol(coin)}&period=5m&limit=${limit}`,
    {},
    fetchFn,
  );
  return rows.map((r) => ({ t: r.timestamp, buy: Number(r.buyVol), sell: Number(r.sellVol) })).filter((r) => r.buy >= 0 && r.sell >= 0).sort((a, b) => a.t - b.t);
}
