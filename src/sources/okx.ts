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

type LiqFill = { posSide: string; side: string; sz: string; bkPx: string; ts: string };
/** Fills OKX sends per page, newest first; `after` asks for the ones before a time. It keeps about a day. */
const LIQ_PAGE = 100;
const LIQ_KEPT_H = 24;

/** Filled liquidations OKX publishes for the coin's USDT swap, read back page by page until `reachH` (at most 24h) or
 * `maxPages`. One page of BTC is often under two hours, so `windowMin` says how far back the list is complete: all 24h
 * when OKX had no more to send, else to the oldest fill read. A page that fails ends the read there. */
export async function okxLiquidations(coin: string, mark: number, fetchFn?: Fetch, now = Date.now(), o: { reachH?: number; maxPages?: number } = {}): Promise<LiqSummary> {
  const inst = okxInst(coin);
  const since = now - LIQ_KEPT_H * 3_600_000;
  const reach = now - Math.min(LIQ_KEPT_H, o.reachH ?? LIQ_KEPT_H) * 3_600_000;
  const page = (after: number | null) =>
    okx<Array<{ details: LiqFill[] }>>(`/api/v5/public/liquidation-orders?instType=SWAP&uly=${inst.replace(/-SWAP$/, "")}&state=filled&limit=${LIQ_PAGE}${after == null ? "" : `&after=${after}`}`, fetchFn).then((d) => d.flatMap((x) => x.details));
  const [ct, first] = await Promise.all([contractValues(fetchFn), page(null)]);
  const data = [...first];
  let last = first, complete = false;
  for (let n = 1; ; n++) {
    const oldestTs = Math.min(...last.map((x) => Number(x.ts)));
    if (last.length < LIQ_PAGE || oldestTs <= since) { complete = true; break; }
    if (oldestTs <= reach || n >= (o.maxPages ?? 40)) break;
    // One past the oldest, so fills in that same millisecond on the next page are not lost; repeats are dropped below.
    const next = await page(oldestTs + 1).catch(() => null);
    if (!next) break;
    const seen = new Set(data.filter((x) => Number(x.ts) === oldestTs).map((x) => JSON.stringify(x)));
    const fresh = next.filter((x) => !seen.has(JSON.stringify(x)));
    if (!fresh.length) { complete = next.length < LIQ_PAGE; break; }
    data.push(...fresh);
    last = next;
  }
  const ctVal = ct.get(inst) ?? 0;
  let longUsd = 0,
    shortUsd = 0,
    count = 0,
    oldest = now;
  const events: NonNullable<LiqSummary["events"]> = [];
  for (const x of data) {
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
  return { venue: "okx", windowMin: complete ? LIQ_KEPT_H * 60 : Math.floor((now - oldest) / 60_000), longUsd, shortUsd, count, events };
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

// ---- The Perps Tape reads (src/tape/): OKX's own numbers, oldest first ----------------------------------------------

/** The swap's last price and the price 24h ago. */
export async function okxTicker(coin: string, fetchFn?: Fetch): Promise<{ last: number; open24h: number }> {
  const [t] = await okx<Array<{ last: string; open24h: string }>>(`/api/v5/market/ticker?instId=${okxInst(coin)}`, fetchFn);
  const last = Number(t?.last);
  if (!(last > 0)) throw new Error("okx: no ticker");
  return { last, open24h: Number(t!.open24h) || last };
}

/** Hourly OI on all of OKX's contracts for the coin, in USD as Rubik gives it: about 30 days (720 rows). */
export async function okxOiUsd1H(coin: string, fetchFn?: Fetch): Promise<Array<{ t: number; usd: number }>> {
  const rows = await okx<string[][]>(`/api/v5/rubik/stat/contracts/open-interest-volume?ccy=${ccy(coin)}&period=1H`, fetchFn);
  return rows.map((r) => ({ t: Number(r[0]), usd: Number(r[1]) })).filter((p) => p.t > 0 && p.usd > 0).sort((a, b) => a.t - b.t);
}

/** One 1h OHLC bar with its quote volume (USDT). */
export type OkxBar = { t: number; o: number; h: number; l: number; c: number; usd: number };

/** The last `limit` (300 at most) 1h bars of an OKX instrument (swap or spot), oldest first; with `before`, the last ones
 * that opened before that time (OKX calls it "after"). */
export async function okxBars1h(instId: string, limit = 170, fetchFn?: Fetch, before?: number): Promise<OkxBar[]> {
  const rows = await okx<string[][]>(`/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=1H&limit=${limit}${before ? `&after=${before}` : ""}`, fetchFn);
  return rows
    .map((r) => ({ t: Number(r[0]), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]), usd: Number(r[7]) }))
    .filter((b) => b.t > 0 && b.c > 0)
    .sort((a, b) => a.t - b.t);
}

/** The taker buy share (0–1) per hour on OKX's contracts, oldest first: about 3 days. */
export async function okxTakerShare1H(coin: string, fetchFn?: Fetch): Promise<Array<{ t: number; buy: number }>> {
  const rows = await okx<string[][]>(`/api/v5/rubik/stat/taker-volume?ccy=${ccy(coin)}&instType=CONTRACTS&period=1H`, fetchFn);
  return rows
    .map((r) => {
      const sell = Number(r[1]), buy = Number(r[2]);
      return { t: Number(r[0]), buy: buy + sell > 0 ? buy / (buy + sell) : NaN };
    })
    .filter((r) => r.t > 0 && Number.isFinite(r.buy))
    .sort((a, b) => a.t - b.t);
}

/** Every USDT swap's last, 24h open and 24h volume in coins, for the movers screen. */
export async function okxSwapTickers(fetchFn?: Fetch): Promise<Array<{ instId: string; last: number; open24h: number; volCcy24h: number }>> {
  const rows = await okx<Array<{ instId: string; last: string; open24h: string; volCcy24h: string }>>(`/api/v5/market/tickers?instType=SWAP`, fetchFn);
  return rows.map((r) => ({ instId: r.instId, last: Number(r.last), open24h: Number(r.open24h), volCcy24h: Number(r.volCcy24h) }));
}

/** Every swap's OI in USD, by instId. */
export async function okxSwapOiUsd(fetchFn?: Fetch): Promise<Map<string, number>> {
  const rows = await okx<Array<{ instId: string; oiUsd: string }>>(`/api/v5/public/open-interest?instType=SWAP`, fetchFn);
  return new Map(rows.map((r) => [r.instId, Number(r.oiUsd)]).filter(([, v]) => Number(v) > 0) as Array<[string, number]>);
}

/** OKX options: OI per expiry ([ts, "YYYYMMDD", callOi, putOi, ...]) and per strike for one expiry ([ts, strike, callOi, putOi, ...]). */
export async function okxOptionExpiries(coin: string, fetchFn?: Fetch): Promise<Array<{ exp: string; call: number; put: number }>> {
  const rows = await okx<string[][]>(`/api/v5/rubik/stat/option/open-interest-volume-expiry?ccy=${ccy(coin)}&period=8H`, fetchFn);
  return rows.map((r) => ({ exp: String(r[1]), call: Number(r[2]) || 0, put: Number(r[3]) || 0 }));
}
export async function okxOptionStrikes(coin: string, exp: string, fetchFn?: Fetch): Promise<Array<{ k: number; call: number; put: number }>> {
  const rows = await okx<string[][]>(`/api/v5/rubik/stat/option/open-interest-volume-strike?ccy=${ccy(coin)}&expTime=${exp}&period=8H`, fetchFn);
  return rows.map((r) => ({ k: Number(r[1]), call: Number(r[2]) || 0, put: Number(r[3]) || 0 })).filter((r) => r.k > 0);
}
