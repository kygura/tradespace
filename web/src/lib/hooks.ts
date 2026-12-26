// React hooks over the Hyperliquid client: candles with funding (the markets are in lib/live.ts). Polling runs only while the tab is
// visible, and never asks for more than the charts on screen need.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { errText } from './errors'
import { oneOf, useSaved } from './saved'
import { hlCandles, INTERVAL_MS, INTERVALS, type Bar, type Interval } from './hl'

export const statusOf = (e: unknown) => (typeof (e as { status?: unknown } | null)?.status === 'number' ? (e as { status: number }).status : null)

export interface Loaded<T> {
  data: T | null
  loading: boolean
  error: string | null
  /** The failed request's status, when it had one: 404 means there is nothing there. */
  status: number | null
  /** When `data` was read; null before the first good read. */
  readAt: number | null
  refetch: () => void
}

/** Whether a media query holds now. */
export function useMedia(query: string): boolean {
  const listen = useCallback((cb: () => void) => {
    const m = window.matchMedia(query)
    m.addEventListener('change', cb)
    return () => m.removeEventListener('change', cb)
  }, [query])
  return useSyncExternalStore(listen, () => window.matchMedia(query).matches)
}

const AGAIN = 'desk-read-again'
/** Reads again whatever is on the page, for the one button a page has when nothing answered. */
export const readAgain = () => window.dispatchEvent(new Event(AGAIN))

/** Runs `load` now and every `intervalMs` while the tab is visible; keeps the last data through a failed refresh. */
export function useVisiblePoll<T>(load: () => Promise<T>, intervalMs: number | null, deps: unknown[] = []): Loaded<T> {
  const [state, setState] = useState<{ data: T | null; loading: boolean; error: string | null; status: number | null }>({ data: null, loading: true, error: null, status: null })
  const loadRef = useRef(load)
  loadRef.current = load
  const seq = useRef(0)
  const lastOk = useRef(0)

  const run = useCallback(() => {
    const n = ++seq.current
    loadRef.current().then(
      (data) => {
        if (n !== seq.current) return
        lastOk.current = Date.now()
        setState({ data, loading: false, error: null, status: null })
      },
      (e: unknown) => {
        if (n !== seq.current) return
        setState((s) => ({ ...s, loading: false, error: errText(e), status: statusOf(e) }))
      },
    )
  }, [])

  useEffect(() => {
    setState({ data: null, loading: true, error: null, status: null })
    run()
    window.addEventListener(AGAIN, run)
    const off = () => window.removeEventListener(AGAIN, run)
    if (intervalMs == null) return off
    let timer: ReturnType<typeof setInterval> | null = null
    const start = () => {
      if (timer == null) timer = setInterval(run, intervalMs)
    }
    const stop = () => {
      if (timer != null) clearInterval(timer)
      timer = null
    }
    const onVis = () => {
      if (document.visibilityState === 'hidden') return stop()
      if (Date.now() - lastOk.current >= intervalMs) run()
      start()
    }
    if (document.visibilityState !== 'hidden') start()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      seq.current++
      off()
      stop()
      document.removeEventListener('visibilitychange', onVis)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run, intervalMs, ...deps])

  return { ...state, readAt: state.data == null ? null : lastOk.current, refetch: run }
}

export interface Candles {
  bars: Bar[]
  /** Bumped on every replace (not on append/prepend) so the chart can refit. */
  generation: number
  loading: boolean
  loadingOlder: boolean
  hasMore: boolean
  error: string | null
}

const PAGE = 500
const HEAD_REFRESH = 60
const EMPTY: Candles = { bars: [], generation: 0, loading: true, loadingOlder: false, hasMore: false, error: null }

function merge(bars: Bar[], incoming: Bar[]): Bar[] {
  if (incoming.length === 0) return bars
  const byT = new Map(bars.map((b) => [b.t, b]))
  for (const b of incoming) byT.set(b.t, b)
  return [...byT.values()].sort((a, b) => a.t - b.t)
}

/** The bars with the running one ending at the live price, so the last candle and the price on the scale are one figure. Pure. */
export function endAt(bars: Bar[], price: number | null, interval: Interval, now = Date.now()): Bar[] {
  const last = bars[bars.length - 1]
  if (!last || !price || price === last.c || now >= last.t + INTERVAL_MS[interval]) return bars
  return [...bars.slice(0, -1), { ...last, c: price, h: Math.max(last.h, price), l: Math.min(last.l, price) }]
}

/**
 * Paged candles for one coin and interval, from candleSnapshot. The first page is the latest 500 bars; `loadOlder`
 * fetches the page before the oldest bar held, `refreshHead` re-reads the newest bars, `applyLive` folds a streamed
 * candle into the last bar.
 */
export function useCandles(coin: string, interval: Interval) {
  const [state, setState] = useState<Candles>(EMPTY)
  const key = `${coin}|${interval}`
  const keyRef = useRef(key)
  keyRef.current = key
  const olderInFlight = useRef(false)

  const loadLatest = useCallback(() => {
    const k = key
    setState((s) => ({ ...EMPTY, generation: s.generation }))
    hlCandles(coin, interval, PAGE)
      .then((raw) => {
        if (keyRef.current !== k) return
        setState((s) => ({ ...EMPTY, bars: raw, generation: s.generation + 1, loading: false, hasMore: raw.length >= PAGE - 2 }))
      })
      .catch((e: unknown) => {
        if (keyRef.current !== k) return
        setState((s) => ({ ...s, loading: false, error: errText(e) }))
      })
  }, [coin, interval, key])

  useEffect(() => {
    loadLatest()
    window.addEventListener(AGAIN, loadLatest)
    return () => window.removeEventListener(AGAIN, loadLatest)
  }, [loadLatest])

  const loadOlder = useCallback(() => {
    const oldest = state.bars[0]
    if (!oldest || !state.hasMore || olderInFlight.current) return
    olderInFlight.current = true
    const k = key
    setState((s) => ({ ...s, loadingOlder: true }))
    hlCandles(coin, interval, PAGE, oldest.t)
      .then((raw) => {
        if (keyRef.current !== k) return
        setState((s) => ({ ...s, bars: merge(raw, s.bars), loadingOlder: false, hasMore: raw.length >= PAGE - 2 }))
      })
      .catch(() => {
        if (keyRef.current !== k) return
        setState((s) => ({ ...s, loadingOlder: false, hasMore: false }))
      })
      .finally(() => {
        olderInFlight.current = false
      })
  }, [coin, interval, key, state.bars, state.hasMore])

  const refreshHead = useCallback(() => {
    const k = key
    hlCandles(coin, interval, HEAD_REFRESH, null, { fresh: true })
      .then((raw) => {
        if (keyRef.current !== k) return
        setState((s) => ({ ...s, bars: merge(s.bars, raw) }))
      })
      .catch(() => {})
  }, [coin, interval, key])

  const applyLive = useCallback((bar: Bar) => {
    setState((s) => {
      const last = s.bars[s.bars.length - 1]
      if (!last || bar.t < last.t) return s
      if (bar.t === last.t) {
        const bars = s.bars.slice()
        bars[bars.length - 1] = { ...last, ...bar }
        return { ...s, bars }
      }
      // A gap of more than one step means bars were missed (the tab slept): leave it to refreshHead.
      if (bar.t - last.t > INTERVAL_MS[interval]) return s
      return { ...s, bars: [...s.bars, { ...bar, f: null, p: null }] }
    })
  }, [interval])

  return { ...state, reload: loadLatest, loadOlder, refreshHead, applyLive }
}

/** The chart timeframe, remembered per browser so every chart opens on the one last picked. */
export function useStoredTf(): [Interval, (tf: Interval) => void] {
  return useSaved<Interval>('chart.tf', '1h', oneOf(INTERVALS))
}
