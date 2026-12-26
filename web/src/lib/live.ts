// The one price. Every screen reads its markets from here, so the header, the chart's tag, the levels, the book, the
// ticket and the bottom line can't show different prices. The coins on screen stream (activeAssetCtx) and everything else
// comes from the markets table. Figures change on a shared beat, never per message. When the stream has said nothing for
// ten seconds the table is read more often instead, and `slow` says so.
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { PRICE_CADENCE_MS } from './ease'
import { errText } from './errors'
import { hlMarkets, marketOf, type Market, type RawCtx } from './hl'
import type { HlSub } from './hl-ws'
import { hlSocket } from './hlWs'
import type { Loaded } from './hooks'
import { findMarket } from './markets'

/** No message for this long and the stream counts as silent. */
export const SILENT_MS = 10_000
/** How often the whole table is read: with the stream talking, and without it. */
const TABLE_MS = 30_000
const FALLBACK_MS = 5_000

export interface LiveView {
  rows: Market[] | null
  loading: boolean
  error: string | null
  status: number | null
  readAt: number | null
  /** The stream is silent, so the prices are read every few seconds. */
  slow: boolean
}

export interface LiveDeps {
  subscribe: (sub: HlSub, on: (data: unknown) => void) => () => void
  read: () => Promise<Market[]>
  now?: () => number
}

export class LiveMarkets {
  private view: LiveView = { rows: null, loading: true, error: null, status: null, readAt: null, slow: false }
  private listeners = new Set<() => void>()
  private watched = new Map<string, { n: number; off: () => void }>()
  private ctx = new Map<string, RawCtx>()
  /** Coins that spoke since the last beat. */
  private fresh = new Set<string>()
  private heardAt = 0
  private askedAt = -Infinity
  private reading = false
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly now: () => number

  constructor(private readonly deps: LiveDeps) {
    this.now = deps.now ?? Date.now
  }

  get = () => this.view

  listen = (cb: () => void) => {
    this.listeners.add(cb)
    if (this.listeners.size === 1) this.start()
    return () => {
      this.listeners.delete(cb)
      if (this.listeners.size === 0) this.stop()
    }
  }

  /** Stream a coin while somebody shows it. */
  watch(coin: string): () => void {
    const have = this.watched.get(coin)
    if (have) have.n++
    else {
      if (this.watched.size === 0) this.heardAt = this.now()
      this.watched.set(coin, { n: 1, off: this.deps.subscribe({ type: 'activeAssetCtx', coin }, (d) => this.hear(coin, d)) })
    }
    return () => {
      const w = this.watched.get(coin)
      if (!w || --w.n > 0) return
      w.off()
      this.watched.delete(coin)
      this.ctx.delete(coin)
      this.fresh.delete(coin)
    }
  }

  start() {
    if (this.timer != null) return
    // A tab just opened or shown again: the stream gets its ten seconds from here.
    this.heardAt = this.now()
    this.timer = setInterval(() => this.beat(), PRICE_CADENCE_MS)
    this.beat()
  }

  stop() {
    if (this.timer != null) clearInterval(this.timer)
    this.timer = null
  }

  /** The tab was shown again. */
  wake() {
    if (this.listeners.size) this.start()
  }

  refetch = () => void this.read()

  private hear(coin: string, data: unknown) {
    const c = (data as { ctx?: RawCtx } | null)?.ctx
    if (!c || !(Number(c.markPx) > 0)) return
    this.ctx.set(coin, c)
    this.fresh.add(coin)
    this.heardAt = this.now()
  }

  /** One repaint: everything that came in since the last one, at once. */
  beat() {
    const slow = this.watched.size > 0 && this.now() - this.heardAt >= SILENT_MS
    // What the silent stream last said is older than the table by now.
    if (slow) this.ctx.clear()
    const rows = this.view.rows
    if (rows && this.fresh.size && !slow) this.publish({ rows: this.fold(rows, this.fresh), slow })
    else if (slow !== this.view.slow) this.publish({ slow })
    if (rows) this.fresh.clear()
    if (this.now() - this.askedAt >= (slow || this.view.error ? FALLBACK_MS : TABLE_MS)) void this.read()
  }

  private fold(rows: Market[], coins: Iterable<string>): Market[] {
    const by = new Set(coins)
    return rows.map((m) => (by.has(m.coin) && this.ctx.has(m.coin) ? (marketOf(m.coin, m.maxLeverage, this.ctx.get(m.coin)!) ?? m) : m))
  }

  private async read() {
    if (this.reading) return
    this.reading = true
    this.askedAt = this.now()
    try {
      const rows = await this.deps.read()
      this.publish({ rows: this.fold(rows, this.ctx.keys()), loading: false, error: null, status: null, readAt: this.now() })
    } catch (e) {
      const status = (e as { status?: unknown } | null)?.status
      this.publish({ loading: false, error: errText(e), status: typeof status === 'number' ? status : null })
    } finally {
      this.reading = false
    }
  }

  private publish(part: Partial<LiveView>) {
    this.view = { ...this.view, ...part }
    this.listeners.forEach((l) => l())
  }
}

export const live = new LiveMarkets({ subscribe: (sub, on) => hlSocket.subscribe(sub, on), read: () => hlMarkets() })

if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => (document.visibilityState === 'hidden' ? live.stop() : live.wake()))

export interface Markets extends Loaded<Market[]> {
  slow: boolean
}

/** Every Hyperliquid perp with its price and figures. The coins in `watch` stream while the component is up. */
export function useMarkets(watch: readonly string[] = []): Markets {
  const v = useSyncExternalStore(live.listen, live.get)
  const key = watch.join('|')
  useEffect(() => {
    const offs = key ? key.split('|').map((c) => live.watch(c)) : []
    return () => offs.forEach((off) => off())
  }, [key])
  return { data: v.rows, loading: v.loading, error: v.error, status: v.status, readAt: v.readAt, refetch: live.refetch, slow: v.slow }
}

/** The same, streaming the markets that `names` mean, as the journal or the desk writes them. */
export function useMarketsOf(names: readonly string[]): Markets {
  const all = useMarkets()
  return useMarkets(names.flatMap((n) => findMarket(all.data, n)?.coin ?? []))
}

/** One coin's row; it draws again only when that row changes. */
export function useMarket(coin: string): Market | null {
  const read = useCallback(() => live.get().rows?.find((m) => m.coin === coin) ?? null, [coin])
  return useSyncExternalStore(live.listen, read)
}
