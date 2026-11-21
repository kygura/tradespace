// OKX v5 public endpoints: funding, OI history (Rubik, USD) and the public liquidation feed.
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
  // A blank or missing nextFundingTime reads as 0 and would give a huge negative interval (and an APR near zero).
  const gap = Math.round((Number(d.nextFundingTime) - Number(d.fundingTime)) / 3_600_000);
  const h = gap >= 1 && gap <= 24 ? gap : 8;
  return { venue: "okx", rate, intervalH: h, apr: (rate / h) * 24 * 365 * 100 };
}

/** Hourly OI converted to coins with the hour's close (Rubik reports USD), oldest first. */
export async function okxOiHistory(coin: string, bars: Bar[], fetchFn?: Fetch): Promise<OiPoint[]> {
  const rows = await okx<string[][]>(`/api/v5/rubik/stat/contracts/open-interest-volume?ccy=${coin.replace(/^k/, "")}&period=1H`, fetchFn);
  const closeAt = new Map(bars.map((b) => [b.t, b.c]));
  return rows
    .map((r) => {
      const t = Number(r[0]);
      const px = closeAt.get(t) ?? closeAt.get(t - 3_600_000);
      return { t, oi: px ? Number(r[1]) / px : NaN };
    })
    .filter((p) => p.oi > 0)
    .sort((a, b) => a.t - b.t);
}

let ctValCache: Map<string, number> | null = null;
async function contractValues(fetchFn?: Fetch): Promise<Map<string, number>> {
  if (ctValCache) return ctValCache;
  const rows = await okx<Array<{ instId: string; ctVal: string }>>(`/api/v5/public/instruments?instType=SWAP`, fetchFn);
  ctValCache = new Map(rows.map((r) => [r.instId, Number(r.ctVal)]));
  return ctValCache;
}

/** OKX answers at most this many fills per call, newest first. */
export const OKX_LIQ_PAGE = 100;

/** Filled liquidations OKX publishes for the coin's USDT swap, summed over the span the feed covers (capped at 24h). The
 * feed is one page of the newest fills, so on a busy coin it reaches back minutes, not hours: `full` and `oldest` say so. */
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
  let raw = 0;
  let oldestAny = now;
  for (const d of data) {
    for (const x of d.details) {
      const ts = Number(x.ts);
      raw++;
      if (Number.isFinite(ts)) oldestAny = Math.min(oldestAny, ts);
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
  return { venue: "okx", windowMin: Math.round((now - oldest) / 60_000), longUsd, shortUsd, count, events, oldest: oldestAny, full: raw >= OKX_LIQ_PAGE };
}
