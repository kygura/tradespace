// Funding and open interest from the perp venues beyond Hyperliquid, OKX, Binance and Bybit: one per-symbol reading per
// venue per tick (no bulk tickers: those run to megabytes). Every venue here answered from Ample's US address when added
// (Dec 8 2026); one that later refuses it is parked by the watch's VenueGate like any other.
//
// A reading is the venue's current funding rate with its own interval (annualized here, so venues on 1h, 4h and 8h
// compare) and its open interest in USD from the venue's own contract size and mark. USD keeps 1000x contracts and
// inverse perps comparable. A coin the venue doesn't list returns null and is not asked again for NOT_LISTED_TTL.
import type { Fetch } from "../http.ts";

export type VenueQuote = {
  venue: string;
  /** Funding rate per interval as the venue reports it, and the interval in hours. */
  rate: number | null;
  intervalH: number | null;
  /** Annualized %, rate / intervalH × 24 × 365 × 100. */
  apr: number | null;
  /** Open interest in USD at the venue's mark. */
  oiUsd: number | null;
};

export type VenueAdapter = { venue: string; quote(coin: string, f: Fetch): Promise<VenueQuote | null> };

const TIMEOUT_MS = 12_000;
const H = 3_600_000;
/** How long a coin a venue doesn't list is skipped before asking again. */
export const NOT_LISTED_TTL_MS = 6 * H;

/** Status and parsed body (null when not JSON). Throws "<host> <status>" on 429/5xx after one retry, and on network
 * errors, so the gate can read geo-blocks (403/451) the same way as for every other venue. */
async function call(url: string, f: Fetch, attempt = 0): Promise<{ status: number; body: any }> {
  let r: Response;
  try {
    r = await f(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    if (attempt === 0) return call(url, f, 1);
    throw new Error(`${new URL(url).host}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if ((r.status === 429 || r.status >= 500) && attempt === 0) {
    await new Promise((res) => setTimeout(res, 800));
    return call(url, f, 1);
  }
  if (r.status === 403 || r.status === 451 || r.status === 429 || r.status >= 500) throw new Error(`${new URL(url).host} ${r.status}`);
  let body: any = null;
  try {
    body = await r.json();
  } catch {
    body = null;
  }
  return { status: r.status, body };
}

const num = (x: unknown): number | null => {
  const n = typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" ? Number(x) : NaN;
  return Number.isFinite(n) ? n : null;
};
/** Hyperliquid's 1000x names (kPEPE) are plain bases elsewhere; each venue's contract size makes the USD right. */
export const plainBase = (coin: string) => (/^k[A-Z0-9]+$/.test(coin) ? coin.slice(1) : coin);
const aprOf = (rate: number | null, intervalH: number | null) => (rate != null && intervalH ? round2((rate / intervalH) * 24 * 365 * 100) : null);
const round2 = (x: number) => Math.round(x * 100) / 100;
const usd = (x: number | null) => (x != null && x > 0 ? Math.round(x) : null);
const quote = (venue: string, rate: number | null, intervalH: number | null, oiUsd: number | null): VenueQuote => ({ venue, rate, intervalH, apr: aprOf(rate, intervalH), oiUsd: usd(oiUsd) });
const unexpected = (venue: string, status: number, body: unknown) => new Error(`${venue} ${status} ${JSON.stringify(body).slice(0, 120)}`);

const bitget: VenueAdapter = {
  venue: "bitget",
  async quote(coin, f) {
    const sym = `${plainBase(coin)}USDT`;
    const base = "https://api.bitget.com/api/v2/mix/market";
    const [t, fr] = await Promise.all([call(`${base}/ticker?symbol=${sym}&productType=USDT-FUTURES`, f), call(`${base}/current-fund-rate?symbol=${sym}&productType=USDT-FUTURES`, f)]);
    if (t.body?.code === "40034") return null;
    const d = t.body?.data?.[0];
    if (t.body?.code !== "00000" || !d) throw unexpected("bitget", t.status, t.body);
    const iv = num(fr.body?.data?.[0]?.fundingRateInterval);
    const mark = num(d.markPrice);
    const oi = num(d.holdingAmount);
    return quote("bitget", num(d.fundingRate), iv, oi != null && mark != null ? oi * mark : null);
  },
};

const gate: VenueAdapter = {
  venue: "gate",
  async quote(coin, f) {
    const c = `${plainBase(coin)}_USDT`;
    const r = await call(`https://api.gateio.ws/api/v4/futures/usdt/contracts/${c}`, f);
    if (r.body?.label === "CONTRACT_NOT_FOUND") return null;
    const d = r.body;
    if (r.status !== 200 || !d?.name) throw unexpected("gate", r.status, d);
    const iv = num(d.funding_interval);
    const size = num(d.position_size);
    const mult = num(d.quanto_multiplier);
    const mark = num(d.mark_price);
    return quote("gate", num(d.funding_rate), iv ? iv / 3600 : null, size != null && mult != null && mark != null ? size * mult * mark : null);
  },
};

const kucoinSym = (coin: string) => `${plainBase(coin) === "BTC" ? "XBT" : plainBase(coin)}USDTM`;
const kucoin: VenueAdapter = {
  venue: "kucoin",
  async quote(coin, f) {
    const r = await call(`https://api-futures.kucoin.com/api/v1/contracts/${kucoinSym(coin)}`, f);
    if (r.body?.code === "404000") return null;
    const d = r.body?.data;
    if (r.body?.code !== "200000" || !d) throw unexpected("kucoin", r.status, r.body);
    const g = num(d.fundingRateGranularity);
    const oi = num(d.openInterest);
    const mult = num(d.multiplier);
    const mark = num(d.markPrice);
    return quote("kucoin", num(d.fundingFeeRate), g ? g / H : null, oi != null && mult != null && mark != null ? oi * mult * mark : null);
  },
};

/** MEXC's contract size never changes for a contract: asked once per process. */
const mexcSize = new Map<string, number>();
const mexc: VenueAdapter = {
  venue: "mexc",
  async quote(coin, f) {
    const sym = `${plainBase(coin)}_USDT`;
    const base = "https://contract.mexc.com/api/v1/contract";
    const fr = await call(`${base}/funding_rate/${sym}`, f);
    if (fr.body?.code === 1001) return null;
    if (!fr.body?.success || !fr.body.data) throw unexpected("mexc", fr.status, fr.body);
    if (!mexcSize.has(sym)) {
      const d = await call(`${base}/detail?symbol=${sym}`, f);
      const cs = num(d.body?.data?.contractSize);
      if (cs) mexcSize.set(sym, cs);
    }
    const t = await call(`${base}/ticker?symbol=${sym}`, f);
    const hold = num(t.body?.data?.holdVol);
    const fair = num(t.body?.data?.fairPrice);
    const cs = mexcSize.get(sym) ?? null;
    return quote("mexc", num(fr.body.data.fundingRate), num(fr.body.data.collectCycle), hold != null && cs != null && fair != null ? hold * cs * fair : null);
  },
};

const bingx: VenueAdapter = {
  venue: "bingx",
  async quote(coin, f) {
    const sym = `${plainBase(coin)}-USDT`;
    const base = "https://open-api.bingx.com/openApi/swap/v2/quote";
    const p = await call(`${base}/premiumIndex?symbol=${sym}`, f);
    if (p.body?.code === 109425 || p.body?.code === 109418) return null; // not listed, or delisted ("offline")
    const d = p.body?.data;
    if (p.body?.code !== 0 || !d) throw unexpected("bingx", p.status, p.body);
    const o = await call(`${base}/openInterest?symbol=${sym}`, f);
    // openInterest is quoted in USDT.
    return quote("bingx", num(d.lastFundingRate), num(d.fundingIntervalHours), o.body?.code === 0 ? num(o.body.data?.openInterest) : null);
  },
};

const krakenSym = (coin: string) => `PF_${plainBase(coin) === "BTC" ? "XBT" : plainBase(coin)}USD`;
const kraken: VenueAdapter = {
  venue: "kraken",
  async quote(coin, f) {
    const r = await call(`https://futures.kraken.com/derivatives/api/v3/tickers/${krakenSym(coin)}`, f);
    const d = r.body?.ticker;
    if (r.body?.result === "success" && !d) return null;
    if (r.body?.result !== "success") {
      if (/not.?found|invalid.?symbol/i.test(JSON.stringify(r.body ?? ""))) return null;
      throw unexpected("kraken", r.status, r.body);
    }
    if (d.suspended) return null;
    // relativeFundingRate is the hourly rate (Kraken settles every hour); fundingRate is absolute (USD per coin).
    const oi = num(d.openInterest);
    const mark = num(d.markPrice);
    return quote("kraken", num(d.relativeFundingRate), 1, oi != null && mark != null ? oi * mark : null);
  },
};

const dydx: VenueAdapter = {
  venue: "dydx",
  async quote(coin, f) {
    const t = `${plainBase(coin)}-USD`;
    const r = await call(`https://indexer.dydx.trade/v4/perpetualMarkets?ticker=${t}`, f);
    const d = r.body?.markets?.[t];
    if (r.status === 400 || (r.status === 200 && r.body?.markets && !d)) return null;
    if (!d) throw unexpected("dydx", r.status, r.body);
    if (d.status !== "ACTIVE") return null;
    // nextFundingRate is the hourly rate; openInterest is in the base coin.
    const oi = num(d.openInterest);
    const px = num(d.oraclePrice);
    return quote("dydx", num(d.nextFundingRate), 1, oi != null && px != null ? oi * px : null);
  },
};

const htx: VenueAdapter = {
  venue: "htx",
  async quote(coin, f) {
    const c = `${plainBase(coin)}-USDT`;
    const base = "https://api.hbdm.com/linear-swap-api/v1";
    const o = await call(`${base}/swap_open_interest?contract_code=${c}&business_type=swap`, f);
    if (o.body?.err_code === 1014) return null;
    if (o.body?.status !== "ok") throw unexpected("htx", o.status, o.body);
    // The last settled rate, and the interval from the gap between the last two settlements.
    const h = await call(`${base}/swap_historical_funding_rate?contract_code=${c}&page_size=2`, f);
    const rows: any[] = h.body?.data?.data ?? [];
    const t0 = num(rows[0]?.funding_time);
    const t1 = num(rows[1]?.funding_time);
    const iv = t0 != null && t1 != null && t0 > t1 ? Math.round((t0 - t1) / H) : null;
    return quote("htx", num(rows[0]?.funding_rate), iv, num(o.body.data?.[0]?.value));
  },
};

/** Deribit's public open interest is this old by its own rule, on every future and option, since 10 Nov 2026 (its API changelog). */
export const DERIBIT_OI_DELAY_MS = 8 * H;

/** Deribit: BTC and ETH on their inverse perps (OI in USD), the rest on <BASE>_USDC-PERPETUAL (OI in coins). */
const deribit: VenueAdapter = {
  venue: "deribit",
  async quote(coin, f) {
    const b = plainBase(coin);
    const inverse = b === "BTC" || b === "ETH";
    const inst = inverse ? `${b}-PERPETUAL` : `${b}_USDC-PERPETUAL`;
    const r = await call(`https://www.deribit.com/api/v2/public/ticker?instrument_name=${inst}`, f);
    const d = r.body?.result;
    if (!d) {
      if (r.body?.error) return null; // instrument_not_found and the like
      throw unexpected("deribit", r.status, r.body);
    }
    if (d.state !== "open") return null;
    const oi = num(d.open_interest);
    const mark = num(d.mark_price);
    return quote("deribit", num(d.funding_8h), 8, oi == null ? null : inverse ? oi : mark != null ? oi * mark : null);
  },
};

/** Every extra venue, in the order the venues line lists them. */
export const EXTRA_VENUES: VenueAdapter[] = [bitget, gate, kucoin, mexc, bingx, kraken, dydx, htx, deribit];

/** Coins a venue doesn't list, by "venue:coin", until when to skip them. */
export class NotListed {
  private until = new Map<string, number>();
  skip(venue: string, coin: string, now: number) {
    return (this.until.get(`${venue}:${coin}`) ?? 0) > now;
  }
  mark(venue: string, coin: string, now: number, ttlMs = NOT_LISTED_TTL_MS) {
    this.until.set(`${venue}:${coin}`, now + ttlMs);
  }
}
