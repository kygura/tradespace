// perps-relay: one small reply per coin, fetched by a function pinned to Frankfurt (Vercel fra1) so Binance and Bybit
// answer, plus Deribit's options board read down to a few numbers. BTC and ETH only (any other coin answers an error).
// Tradespace's US hosts (Vercel iad1, Ample, GitHub Actions) get 451 and 403 from Binance and Bybit directly, so the
// scan and intel read them through here when the direct call fails.
//
//   GET <PERPS_RELAY_URL>?ccy=BTC → { at, ccy, options: { exp, pain, call, put, pc, skew, atmIv, oi },
//                                    binance: { fund, oi: [[t, usd]...] hourly ~7d, taker: [[t, buyShare]...] hourly },
//                                    bybit: { fund, oi (usd) }, errors: [] }
import { getJson, type Fetch } from "../http.ts";
import type { FundingQuote, OiPoint } from "../types.ts";

type Env = Record<string, string | undefined>;

export const RELAY_DEFAULT = "https://perps-relay-projects-8bb1.vercel.app/api/desk";
export const RELAY_COINS = new Set(["BTC", "ETH"]);
/** Binance and Bybit settle BTC and ETH funding every 8h; the relay sends the per-interval rate without the interval. */
const RELAY_FUNDING_H = 8;

export const relayUrl = (env: Env = {}) => env.PERPS_RELAY_URL?.trim() || RELAY_DEFAULT;

/** Options levels for the largest Deribit expiry within 10 days. `skew`: 25-delta put IV minus call IV, vol points
 * (positive: puts richer). `atmIv` in vol points, `oi` in coins. */
export type RelayOptions = { exp: number; pain: number; call: number | null; put: number | null; pc: number | null; skew: number | null; atmIv: number | null; oi: number | null };

export type RelayReply = {
  at: number;
  ccy: string;
  options: RelayOptions | null;
  binance: { fund: number | null; oi: Array<[number, number]>; taker: Array<[number, number]> } | null;
  bybit: { fund: number | null; oi: number | null } | null;
  errors: string[];
};

const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : typeof x === "string" && x.trim() && Number.isFinite(Number(x)) ? Number(x) : null);
const pairs = (x: unknown): Array<[number, number]> =>
  Array.isArray(x) ? x.map((p) => (Array.isArray(p) ? [num(p[0]), num(p[1])] : [null, null])).filter((p): p is [number, number] => p[0] != null && p[1] != null).sort((a, b) => a[0] - b[0]) : [];

/** The reply checked field by field (anything malformed reads null). Pure. */
export function parseRelay(raw: unknown, coin: string): RelayReply {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (typeof r.error === "string") throw new Error(`relay: ${r.error}`);
  if (r.ccy !== coin) throw new Error(`relay: asked ${coin}, got ${String(r.ccy)}`);
  const o = r.options as Record<string, unknown> | null | undefined;
  const pain = num(o?.pain);
  const options: RelayOptions | null = o && pain != null ? { exp: num(o.exp) ?? 0, pain, call: num(o.call), put: num(o.put), pc: num(o.pc), skew: num(o.skew), atmIv: num(o.atmIv), oi: num(o.oi) } : null;
  const b = r.binance as Record<string, unknown> | null | undefined;
  const y = r.bybit as Record<string, unknown> | null | undefined;
  return {
    at: num(r.at) ?? 0,
    ccy: coin,
    options,
    binance: b ? { fund: num(b.fund), oi: pairs(b.oi), taker: pairs(b.taker) } : null,
    bybit: y ? { fund: num(y.fund), oi: num(y.oi) } : null,
    errors: Array.isArray(r.errors) ? r.errors.map(String) : [],
  };
}

export async function relayDesk(coin: string, fetchFn?: Fetch, env: Env = {}): Promise<RelayReply> {
  if (!RELAY_COINS.has(coin)) throw new Error(`relay: ${coin} not served`);
  return parseRelay(await getJson<unknown>(`${relayUrl(env)}?ccy=${coin}`, {}, fetchFn), coin);
}

/** The relay's Binance and Bybit funding as the scan's quotes (8h interval). */
export function relayFunding(r: RelayReply): FundingQuote[] {
  const q = (venue: "binance" | "bybit", rate: number | null | undefined): FundingQuote[] =>
    rate == null ? [] : [{ venue, rate, intervalH: RELAY_FUNDING_H, apr: (rate / RELAY_FUNDING_H) * 24 * 365 * 100 }];
  return [...q("binance", r.binance?.fund), ...q("bybit", r.bybit?.fund)];
}

/** Binance's hourly OI (USD) in coins at each hour's price; `closeAt(t)` gives the close of the bar open at t. */
export function relayOiCoins(r: RelayReply, closeAt: (t: number) => number | null): OiPoint[] {
  return (r.binance?.oi ?? [])
    .map(([t, usd]) => {
      const px = closeAt(t);
      return { t, oi: px ? usd / px : NaN };
    })
    .filter((p) => p.oi > 0);
}
