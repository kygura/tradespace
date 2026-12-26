// Hyperliquid's public info API, straight from the browser (it answers cross-origin requests with
// access-control-allow-origin: *; no key). Modelled on src/sources/hyperliquid.ts and hypertrade's hl-client.ts.
// Read-only request types only: metaAndAssetCtxs, allMids, candleSnapshot, fundingHistory, l2Book, recentTrades, predictedFundings,
// perpsAtOpenInterestCap.
//
// Every answer is cached in memory for a short time and identical requests in flight are shared, so two charts of
// the same coin cost one call. The free limit is 1200 weight a minute per IP (an info call weighs about 20).

export const HL_INFO = 'https://api.hyperliquid.xyz/info'
export const HL_WS = 'wss://api.hyperliquid.xyz/ws'

export const INTERVALS = ['5m', '15m', '1h', '4h', '1d', '1w'] as const
export type Interval = (typeof INTERVALS)[number]
export const INTERVAL_MS: Record<Interval, number> = { '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000, '1w': 604_800_000 }

export interface Bar {
  /** Open time, ms. */
  t: number
  o: number
  h: number
  l: number
  c: number
  v: number
}

export interface Market {
  coin: string
  /** The one price every screen shows: halfway between the best bid and ask, or the mark when there is no book. */
  px: number
  /** What Hyperliquid works out margin and liquidations with. */
  mark: number
  oracle: number
  prevDayPx: number
  /** 24 h change in percent. */
  changePct: number
  /** Hourly funding rate as a fraction (0.0000125 = 0.00125% an hour). */
  funding: number
  /** Open interest in dollars (contracts × mark). */
  oiUsd: number
  /** 24 h notional volume in dollars. */
  volumeUsd: number
  maxLeverage: number
  /** Mark against oracle as Hyperliquid reports it (a fraction: 0.0004 = 4 bp); null when absent. */
  premium: number | null
}

export interface FundingPoint {
  t: number
  /** Hourly rate as a fraction. */
  rate: number
  /** The premium the hour's rate was set from (fundingHistory's `premium`, a fraction); null when absent. */
  premium: number | null
}

/** One venue's next funding for a coin, from Hyperliquid's predictedFundings. */
export interface PredictedFunding {
  /** As Hyperliquid names it: HlPerp, BinPerp, BybitPerp. */
  venue: string
  /** Rate per settlement interval, a fraction. */
  rate: number
  intervalHours: number
  nextFundingTime: number | null
}

export interface Book {
  bids: { px: number; sz: number }[]
  asks: { px: number; sz: number }[]
  time: number
}

type InfoBody =
  | { type: 'metaAndAssetCtxs' }
  | { type: 'allMids' }
  | { type: 'candleSnapshot'; req: { coin: string; interval: Interval; startTime: number; endTime: number } }
  | { type: 'fundingHistory'; coin: string; startTime: number; endTime?: number }
  | { type: 'l2Book'; coin: string; nSigFigs?: number }
  | { type: 'recentTrades'; coin: string }
  | { type: 'predictedFundings' }
  | { type: 'perpsAtOpenInterestCap' }

const TTL_MS: Record<InfoBody['type'], number> = { metaAndAssetCtxs: 4_000, allMids: 10_000, candleSnapshot: 30_000, fundingHistory: 5 * 60_000, l2Book: 2_000, recentTrades: 4_000, predictedFundings: 60_000, perpsAtOpenInterestCap: 60_000 }
const TIMEOUT_MS = 20_000
const CACHE_MAX = 200

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>
const cache = new Map<string, { at: number; value: unknown }>()
const inflight = new Map<string, Promise<unknown>>()

export function clearHlCache() {
  cache.clear()
  inflight.clear()
}

/** One info call: cached by its body for the type's TTL, shared while in flight, one retry on 429/5xx/network. */
export async function hlInfo<T>(body: InfoBody, opts: { fetchFn?: FetchFn; now?: () => number; fresh?: boolean } = {}): Promise<T> {
  const now = opts.now ?? Date.now
  const key = JSON.stringify(body)
  const hit = cache.get(key)
  if (hit && !opts.fresh && now() - hit.at < TTL_MS[body.type]) return hit.value as T
  const pending = inflight.get(key)
  if (pending) return pending as Promise<T>
  const f = opts.fetchFn ?? fetch
  const once = async (): Promise<T> => {
    const r = await f(HL_INFO, { method: 'POST', headers: { 'content-type': 'application/json' }, body: key, signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!r.ok) throw Object.assign(new Error(`Hyperliquid answered ${r.status}`), { status: r.status })
    return (await r.json()) as T
  }
  const run = (async () => {
    try {
      let value: T
      try {
        value = await once()
      } catch (e) {
        const status = (e as { status?: number }).status
        if (status != null && status !== 429 && status < 500) throw e
        await new Promise((res) => setTimeout(res, 600))
        value = await once().catch((again: unknown) => {
          // No status means no answer at all: a dropped connection or a timeout.
          if ((again as { status?: number }).status == null) throw new Error('Can’t reach Hyperliquid. Check your connection and try again.', { cause: again })
          throw again
        })
      }
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!)
      cache.set(key, { at: now(), value })
      return value
    } finally {
      inflight.delete(key)
    }
  })()
  inflight.set(key, run)
  return run
}

type RawMeta = [
  { universe: { name: string; maxLeverage: number; isDelisted?: boolean }[] },
  RawCtx[],
]

/** One market's figures, the same over REST and the websocket (activeAssetCtx sends numbers or strings). */
export interface RawCtx {
  markPx: string | number
  midPx?: string | number | null
  oraclePx: string | number
  funding: string | number
  openInterest: string | number
  dayNtlVlm: string | number
  prevDayPx: string | number
  premium?: string | number | null
}

/** A market's row from its figures; null when it has no price. Pure. */
export function marketOf(coin: string, maxLeverage: number, c: RawCtx): Market | null {
  const mark = Number(c.markPx)
  if (!(mark > 0)) return null
  const mid = Number(c.midPx)
  const px = mid > 0 ? mid : mark
  const prev = Number(c.prevDayPx)
  return {
    coin,
    px,
    mark,
    oracle: Number(c.oraclePx),
    prevDayPx: prev,
    changePct: prev > 0 ? (px / prev - 1) * 100 : 0,
    funding: Number(c.funding),
    oiUsd: Number(c.openInterest) * mark,
    volumeUsd: Number(c.dayNtlVlm),
    maxLeverage,
    premium: c.premium == null || c.premium === '' || !Number.isFinite(Number(c.premium)) ? null : Number(c.premium),
  }
}

/** Rows of the markets table from one metaAndAssetCtxs answer. Pure. */
export function parseMarkets(raw: RawMeta): Market[] {
  const [meta, ctxs] = raw
  return meta.universe.flatMap((u, i) => (ctxs[i] && !u.isDelisted ? (marketOf(u.name, u.maxLeverage, ctxs[i]!) ?? []) : []))
}

/** Hourly funding as a yearly percent: rate × 24 × 365 × 100. */
export const fundingAprPct = (hourly: number) => hourly * 24 * 365 * 100

export async function hlMarkets(opts?: { fetchFn?: FetchFn; fresh?: boolean }): Promise<Market[]> {
  return parseMarkets(await hlInfo<RawMeta>({ type: 'metaAndAssetCtxs' }, opts))
}

export async function hlMids(opts?: { fetchFn?: FetchFn; fresh?: boolean }): Promise<Record<string, number>> {
  const raw = await hlInfo<Record<string, string>>({ type: 'allMids' }, opts)
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw)) {
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) out[k] = n
  }
  return out
}

/** Start and end of a candle request, snapped to the interval so repeat requests share a cache entry. */
export function candleWindow(interval: Interval, bars: number, before: number | null, now: number): { startTime: number; endTime: number } {
  const step = INTERVAL_MS[interval]
  const endTime = before != null ? before - 1 : (Math.floor(now / step) + 1) * step
  return { startTime: Math.floor(endTime / step) * step - (bars - 1) * step, endTime }
}

/** `bars` candles ending now, or ending just before `before` (an open time) for an older page. Oldest first. */
export async function hlCandles(coin: string, interval: Interval, bars: number, before: number | null = null, opts?: { fetchFn?: FetchFn; now?: () => number; fresh?: boolean }): Promise<Bar[]> {
  const req = { coin, interval, ...candleWindow(interval, bars, before, (opts?.now ?? Date.now)()) }
  const rows = await hlInfo<{ t: number; o: string; h: string; l: string; c: string; v: string }[]>({ type: 'candleSnapshot', req }, opts)
  return rows.map((r) => ({ t: r.t, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +r.v })).sort((a, b) => a.t - b.t)
}

/** Hyperliquid returns at most 500 funding rows a call. */
const FUNDING_PAGE = 500

/** Hourly funding from `startTime` to now, oldest first; at most `maxPages` calls (500 hours each). */
export async function hlFunding(coin: string, startTime: number, maxPages = 3, opts?: { fetchFn?: FetchFn }): Promise<FundingPoint[]> {
  // Snapped to the hour so two charts asking a few seconds apart share the cache.
  let from = Math.floor(startTime / 3_600_000) * 3_600_000
  const out: FundingPoint[] = []
  for (let page = 0; page < maxPages; page++) {
    const rows = await hlInfo<{ fundingRate: string; premium?: string; time: number }[]>({ type: 'fundingHistory', coin, startTime: from }, opts)
    const pts = rows
      .map((r) => ({ t: r.time, rate: Number(r.fundingRate), premium: r.premium == null || !Number.isFinite(Number(r.premium)) ? null : Number(r.premium) }))
      .filter((p) => Number.isFinite(p.rate))
      .sort((a, b) => a.t - b.t)
    out.push(...pts)
    if (rows.length < FUNDING_PAGE || pts.length === 0) break
    from = pts[pts.length - 1]!.t + 1
  }
  return out
}

/** Mean hourly funding rate inside each bar; null where the history has no hour for it. Pure. */
export function fundingPerBar(bars: readonly Bar[], funding: readonly FundingPoint[], interval: Interval): (number | null)[] {
  return meanPerBar(bars, funding, interval, (p) => p.rate)
}

/** Mean hourly premium (mark against oracle, a fraction) inside each bar, from the same funding rows. Pure. */
export function premiumPerBar(bars: readonly Bar[], funding: readonly FundingPoint[], interval: Interval): (number | null)[] {
  return meanPerBar(bars, funding, interval, (p) => p.premium)
}

function meanPerBar(bars: readonly Bar[], funding: readonly FundingPoint[], interval: Interval, pick: (p: FundingPoint) => number | null): (number | null)[] {
  const step = INTERVAL_MS[interval]
  const hour = 3_600_000
  // Funding settles on the hour for the hour just ended; file each rate under the hour it covers.
  const byHour = new Map<number, number>()
  for (const p of funding) {
    const v = pick(p)
    if (v != null) byHour.set(Math.round(p.t / hour) * hour - hour, v)
  }
  return bars.map((b) => {
    let sum = 0
    let n = 0
    for (let h = Math.floor(b.t / hour) * hour; h < b.t + step; h += hour) {
      const r = byHour.get(h)
      if (r != null) {
        sum += r
        n++
      }
    }
    return n ? sum / n : null
  })
}

export interface RawBook {
  coin?: string
  time: number
  levels: [{ px: string; sz: string }[], { px: string; sz: string }[]]
}
export function parseBook(raw: RawBook): Book {
  const side = (l: { px: string; sz: string }[]) => l.map((x) => ({ px: Number(x.px), sz: Number(x.sz) }))
  return { bids: side(raw.levels[0]), asks: side(raw.levels[1]), time: raw.time }
}

/** The order book, 20 rows a side. `figures` (2 to 5) groups the prices to that many significant figures. */
export async function hlBook(coin: string, figures?: number, opts?: { fetchFn?: FetchFn }): Promise<Book> {
  return parseBook(await hlInfo<RawBook>({ type: 'l2Book', coin, ...(figures ? { nSigFigs: figures } : {}) }, opts))
}

export interface Trade {
  id: number
  t: number
  /** Whether the buyer took the price, which is what moved it up. */
  buy: boolean
  px: number
  sz: number
}
export interface RawTrade {
  coin: string
  side: string
  px: string
  sz: string
  time: number
  tid: number
}
export const parseTrades = (raw: readonly RawTrade[]): Trade[] => raw.map((r) => ({ id: r.tid, t: r.time, buy: r.side === 'B', px: Number(r.px), sz: Number(r.sz) }))

export async function hlTrades(coin: string, opts?: { fetchFn?: FetchFn }): Promise<Trade[]> {
  return parseTrades(await hlInfo<RawTrade[]>({ type: 'recentTrades', coin }, opts))
}

/** A venue's predicted rate scaled to a yearly percent: rate × (8,760 ÷ interval hours) × 100. */
export const predictedAprPct = (p: Pick<PredictedFunding, 'rate' | 'intervalHours'>) => p.rate * (8760 / p.intervalHours) * 100

type RawPredicted = [string, [string, { fundingRate: string; nextFundingTime?: number; fundingIntervalHours?: number } | null][]][]

/** One coin's predicted funding per venue from a predictedFundings answer; [] when the coin is absent. Pure. */
export function parsePredicted(raw: RawPredicted, coin: string): PredictedFunding[] {
  const row = Array.isArray(raw) ? raw.find((r) => Array.isArray(r) && r[0] === coin) : undefined
  if (!row || !Array.isArray(row[1])) return []
  const out: PredictedFunding[] = []
  for (const [venue, v] of row[1]) {
    const rate = v == null ? NaN : Number(v.fundingRate)
    if (!Number.isFinite(rate)) continue
    // Hyperliquid leaves out the interval on its own entry in older answers; it settles hourly.
    const intervalHours = v!.fundingIntervalHours ?? (venue === 'HlPerp' ? 1 : 8)
    out.push({ venue, rate, intervalHours, nextFundingTime: v!.nextFundingTime ?? null })
  }
  return out
}

export async function hlPredicted(coin: string, opts?: { fetchFn?: FetchFn }): Promise<PredictedFunding[]> {
  return parsePredicted(await hlInfo<RawPredicted>({ type: 'predictedFundings' }, opts), coin)
}

/** Perps at their open-interest cap (new positions can only reduce). */
export async function hlOiCapped(opts?: { fetchFn?: FetchFn }): Promise<string[]> {
  const raw = await hlInfo<string[] | null>({ type: 'perpsAtOpenInterestCap' }, opts)
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []
}
