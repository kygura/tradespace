// OKX v5 public endpoints: funding, OI history, taker volume and the account long/short ratio (Rubik), and the public
// liquidation feed. OKX answers from US addresses (Ample), so it is the radar watch's first fallback after Hyperliquid.
import { getJson, type Fetch } from "../http.ts";
import type { Bar, FundingQuote, LiqSummary, OiPoint } from "../types.ts";
import { okxInst } from "./symbols.ts";

const BASE = "https://www.okx.com";
type Wrap<T> = { code: string; msg: string; data: T };

async function okx<T>(path: string, fetchFn?: Fetch): Promise<T> {
  const r = await getJson<Wrap<T>>(`${BASE}${path}`, {}, fetchFn);
  if (r.code !== "0") throw new Error(`okx ${r.code} ${r.msg}`);
  return r.data;
}

export async function okxFunding(coin: string, fetchFn?: Fetch): Promise<FundingQuote> {
  const [d] = await okx<Array<{ fundingRate: string; fundingTime: string; nextFundingTime: string }>>(`/api/v5/public/funding-rate?instId=${okxInst(coin)}`, fetchFn);
  if (!d) throw new Error("okx: no funding");
  const rate = Number(d.fundingRate);
  const h = Math.round((Number(d.nextFundingTime) - Number(d.fundingTime)) / 3_600_000) || 8;
  return { venue: "okx", rate, intervalH: h, apr: (rate / h) * 24 * 365 * 100 };
}

const ccy = (coin: string) => coin.replace(/^k/, "");

/** The close of the last bar that opened at or before `t` (bars oldest first), null before the first. */
export function closeAtOrBefore(bars: Bar[], t: number): number | null {
  let lo = 0,
    hi = bars.length - 1,
    out: number | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid]!.t <= t) (out = bars[mid]!.c), (lo = mid + 1);
    else hi = mid - 1;
  }
  return out;
}

/** OI in coins, oldest first, converted from Rubik's USD with the price of the time: the hour's close for "1H" (as
 * before), for "5m" the close of the bar (any interval) that was open then. Aggregated over OKX's contracts. */
export async function okxOiHistory(coin: string, bars: Bar[], fetchFn?: Fetch, period: "5m" | "1H" = "1H"): Promise<OiPoint[]> {
  const rows = await okx<string[][]>(`/api/v5/rubik/stat/contracts/open-interest-volume?ccy=${ccy(coin)}&period=${period}`, fetchFn);
  const closeAt = new Map(bars.map((b) => [b.t, b.c]));
  return rows
    .map((r) => {
      const t = Number(r[0]);
      const px = period === "1H" ? (closeAt.get(t) ?? closeAt.get(t - 3_600_000)) : closeAtOrBefore(bars, t);
      return { t, oi: px ? Number(r[1]) / px : NaN };
    })
    .filter((p) => p.oi > 0)
    .sort((a, b) => a.t - b.t);
}

/** Taker buy and sell volume on OKX's contracts per 5m bucket, oldest first (rows are [ts, sellVol, buyVol]). The unit
 * is OKX's, not coins: read it as a buy share, never as a size. 5m data reaches back two days. */
export async function okxTakerFlow(coin: string, limit = 48, fetchFn?: Fetch): Promise<Array<{ t: number; buy: number; sell: number }>> {
  const rows = await okx<string[][]>(`/api/v5/rubik/stat/taker-volume?ccy=${ccy(coin)}&instType=CONTRACTS&period=5m`, fetchFn);
  return rows
    .map((r) => ({ t: Number(r[0]), sell: Number(r[1]), buy: Number(r[2]) }))
    .filter((r) => r.t > 0 && r.buy >= 0 && r.sell >= 0)
    .sort((a, b) => a.t - b.t)
    .slice(-limit);
}

/** The latest ratio of accounts net long to net short on OKX's contracts (5m), null when OKX has none. */
export async function okxLongShort(coin: string, fetchFn?: Fetch): Promise<number | null> {
  const rows = await okx<string[][]>(`/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy=${ccy(coin)}&period=5m`, fetchFn);
  const latest = rows.map((r) => ({ t: Number(r[0]), v: Number(r[1]) })).sort((a, b) => b.t - a.t)[0];
  return latest && Number.isFinite(latest.v) && latest.v > 0 ? latest.v : null;
}

let ctValCache: Map<string, number> | null = null;
async function contractValues(fetchFn?: Fetch): Promise<Map<string, number>> {
  if (ctValCache) return ctValCache;
  const rows = await okx<Array<{ instId: string; ctVal: string }>>(`/api/v5/public/instruments?instType=SWAP`, fetchFn);
  ctValCache = new Map(rows.map((r) => [r.instId, Number(r.ctVal)]));
  return ctValCache;
}

/** Filled liquidations OKX publishes for the coin's USDT swap, summed over the span the feed covers (capped at 24h). */
export async function okxLiquidations(coin: string, mark: number, fetchFn?: Fetch, now = Date.now()): Promise<LiqSummary> {
  const inst = okxInst(coin);
  const [ct, data] = await Promise.all([
    contractValues(fetchFn),
    okx<Array<{ details: Array<{ posSide: string; side: string; sz: string; bkPx: string; ts: string }> }>>(
      `/api/v5/public/liquidation-orders?instType=SWAP&uly=${inst.replace(/-SWAP$/, "")}&state=filled`,
      fetchFn,
    ),
  ]);
  const ctVal = ct.get(inst) ?? 0;
  const since = now - 24 * 3_600_000;
  let longUsd = 0,
    shortUsd = 0,
    count = 0,
    oldest = now;
  const events: NonNullable<LiqSummary["events"]> = [];
  for (const d of data) {
    for (const x of d.details) {
      const ts = Number(x.ts);
      if (ts < since) continue;
      const usd = Number(x.sz) * ctVal * (Number(x.bkPx) || mark);
      // A liquidated long is closed by a sell.
      const long = x.posSide === "long" || (x.posSide === "net" && x.side === "sell");
      if (long) longUsd += usd;
      else shortUsd += usd;
      events.push({ t: ts, side: long ? "long" : "short", usd });
      count++;
      oldest = Math.min(oldest, ts);
    }
  }
  return { venue: "okx", windowMin: Math.round((now - oldest) / 60_000), longUsd, shortUsd, count, events };
}

/** Current open interest on the USDT perp, in USD (OKX's own oiUsd). */
export async function okxOpenInterestUsd(coin: string, fetchFn?: Fetch): Promise<number | null> {
  const [d] = await okx<Array<{ oiUsd: string }>>(`/api/v5/public/open-interest?instType=SWAP&instId=${okxInst(coin)}`, fetchFn);
  const v = Number(d?.oiUsd);
  return Number.isFinite(v) && v > 0 ? Math.round(v) : null;
}

/** One 1h candle's traded volume in the quote currency (USDT), by open time. */
export type VolBar = { t: number; usd: number };

/** OKX's "Instrument ID does not exist": the market is not listed, which is not a failure. */
const notListed = (b: { code?: unknown; msg?: unknown } | null) => !!b && b.code !== "0" && (String(b.code) === "51001" || /does ?n[o']?t exist/i.test(String(b.msg ?? "")));

/** The last `limit` 1h candles of an OKX instrument (spot "BTC-USDT" or swap "BTC-USDT-SWAP"), oldest first, as quote
 * volume (volCcyQuote: USDT on both). Null when OKX does not list the instrument. Public, no key. */
export async function okxCandles1h(instId: string, fetchFn: Fetch = fetch, limit = 200): Promise<VolBar[] | null> {
  const url = `${BASE}/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=1H&limit=${limit}`;
  let r: Response;
  try {
    r = await fetchFn(url, { signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw new Error(`www.okx.com: ${err instanceof Error ? err.message : String(err)}`);
  }
  // OKX answers an unknown instrument with its error code in the body, on a 200 or a 400; read it either way.
  const body = (await r.json().catch(() => null)) as Wrap<string[][]> | null;
  if (notListed(body)) return null;
  if (!r.ok) throw new Error(`www.okx.com ${r.status}`);
  if (!body || body.code !== "0") throw new Error(`okx ${body?.code ?? "?"} ${body?.msg ?? "bad body"}`);
  if (!body.data.length) return null;
  return body.data
    .map((row) => ({ t: Number(row[0]), usd: Number(row[7]) }))
    .filter((b) => b.t > 0 && Number.isFinite(b.usd) && b.usd >= 0)
    .sort((a, b) => a.t - b.t);
}
