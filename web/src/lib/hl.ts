// Hyperliquid's public info API, straight from the browser (it answers cross-origin requests with
// access-control-allow-origin: *; no key). Modelled on src/sources/hyperliquid.ts and hypertrade's hl-client.ts.
// Read-only request types only: metaAndAssetCtxs, allMids, candleSnapshot, fundingHistory, l2Book.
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
}

export interface FundingPoint {
  t: number
  /** Hourly rate as a fraction. */
  rate: number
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
  | { type: 'l2Book'; coin: string }

const TTL_MS: Record<InfoBody['type'], number> = { metaAndAssetCtxs: 15_000, allMids: 10_000, candleSnapshot: 30_000, fundingHistory: 5 * 60_000, l2Book: 5_000 }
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
        value = await once()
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
  { markPx: string; oraclePx: string; funding: string; openInterest: string; dayNtlVlm: string; prevDayPx: string }[],
]

/** Rows of the markets table from one metaAndAssetCtxs answer. Pure. */
export function parseMarkets(raw: RawMeta): Market[] {
  const [meta, ctxs] = raw
  const out: Market[] = []
  meta.universe.forEach((u, i) => {
    const c = ctxs[i]
    if (!c || u.isDelisted) return
    const mark = Number(c.markPx)
    if (!(mark > 0)) return
    const prev = Number(c.prevDayPx)
    out.push({
      coin: u.name,
      mark,
      oracle: Number(c.oraclePx),
      prevDayPx: prev,
      changePct: prev > 0 ? (mark / prev - 1) * 100 : 0,
      funding: Number(c.funding),
      oiUsd: Number(c.openInterest) * mark,
      volumeUsd: Number(c.dayNtlVlm),
      maxLeverage: u.maxLeverage,
    })
  })
  return out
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
    const rows = await hlInfo<{ fundingRate: string; time: number }[]>({ type: 'fundingHistory', coin, startTime: from }, opts)
    const pts = rows.map((r) => ({ t: r.time, rate: Number(r.fundingRate) })).filter((p) => Number.isFinite(p.rate)).sort((a, b) => a.t - b.t)
    out.push(...pts)
    if (rows.length < FUNDING_PAGE || pts.length === 0) break
    from = pts[pts.length - 1]!.t + 1
  }
  return out
}

/** Mean hourly funding rate inside each bar; null where the history has no hour for it. Pure. */
export function fundingPerBar(bars: readonly Bar[], funding: readonly FundingPoint[], interval: Interval): (number | null)[] {
  const step = INTERVAL_MS[interval]
  const hour = 3_600_000
  // Funding settles on the hour for the hour just ended; file each rate under the hour it covers.
  const byHour = new Map<number, number>()
  for (const p of funding) byHour.set(Math.round(p.t / hour) * hour - hour, p.rate)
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

export async function hlBook(coin: string, opts?: { fetchFn?: FetchFn }): Promise<Book> {
  const raw = await hlInfo<{ time: number; levels: [{ px: string; sz: string }[], { px: string; sz: string }[]] }>({ type: 'l2Book', coin }, opts)
  const side = (l: { px: string; sz: string }[]) => l.map((x) => ({ px: Number(x.px), sz: Number(x.sz) }))
  return { bids: side(raw.levels[0]), asks: side(raw.levels[1]), time: raw.time }
}
