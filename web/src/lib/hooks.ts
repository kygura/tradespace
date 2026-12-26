// React hooks over the Hyperliquid client: markets, mids, candles with funding. Polling runs only while the tab is
// visible, and never asks for more than the charts on screen need.
import { useCallback, useEffect, useRef, useState } from 'react'
import { errText } from './errors'
import { fundingPerBar, premiumPerBar, hlCandles, hlFunding, hlMarkets, hlMids, INTERVAL_MS, INTERVALS, type Bar, type Interval, type Market } from './hl'

const statusOf = (e: unknown) => (typeof (e as { status?: unknown } | null)?.status === 'number' ? (e as { status: number }).status : null)

export interface Loaded<T> {
  data: T | null
  loading: boolean
  error: string | null
  /** The failed request's status, when it had one: 404 means there is nothing there. */
  status: number | null
  refetch: () => void
}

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
    if (intervalMs == null) return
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
      stop()
      document.removeEventListener('visibilitychange', onVis)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run, intervalMs, ...deps])

  return { ...state, refetch: run }
}

/** Every Hyperliquid perp with its mark, funding, open interest and volume; refreshed every 30 s. */
export function useMarkets(): Loaded<Market[]> {
  return useVisiblePoll(() => hlMarkets(), 30_000)
}

/** Live mids for every perp, refreshed every 15 s while the tab is visible. */
export function useMids(enabled = true): Record<string, number> | null {
  const r = useVisiblePoll(() => (enabled ? hlMids() : Promise.resolve(null)), enabled ? 15_000 : null, [enabled])
  return r.data
}

export interface ChartBar extends Bar {
  /** Mean hourly funding rate during the bar; null when not loaded. */
  f: number | null
  /** Mean hourly premium (mark against oracle, a fraction) during the bar, from the same funding rows; null when not loaded. */
  p: number | null
}

export interface Candles {
  bars: ChartBar[]
  /** Bumped on every replace (not on append/prepend) so the chart can refit. */
  generation: number
  loading: boolean
  loadingOlder: boolean
  hasMore: boolean
  error: string | null
  /** Open time of the oldest bar that has funding; null when none. */
  fundingFrom: number | null
}

const PAGE = 500
const HEAD_REFRESH = 60
const EMPTY: Candles = { bars: [], generation: 0, loading: true, loadingOlder: false, hasMore: false, error: null, fundingFrom: null }

function merge(bars: ChartBar[], incoming: ChartBar[]): ChartBar[] {
  if (incoming.length === 0) return bars
  const byT = new Map(bars.map((b) => [b.t, b]))
  for (const b of incoming) byT.set(b.t, { ...b, f: b.f ?? byT.get(b.t)?.f ?? null, p: b.p ?? byT.get(b.t)?.p ?? null })
  return [...byT.values()].sort((a, b) => a.t - b.t)
}

/**
 * Paged candles for one coin and interval, from candleSnapshot. The first page is the latest 500 bars; `loadOlder`
 * fetches the page before the oldest bar held, `refreshHead` re-reads the newest bars, `applyLive` folds a streamed
 * candle into the last bar. With `withFunding`, hourly funding (up to 1500 hours back) is folded into the bars.
 */
export function useCandles(coin: string, interval: Interval, withFunding: boolean) {
  const [state, setState] = useState<Candles>(EMPTY)
  const key = `${coin}|${interval}|${withFunding}`
  const keyRef = useRef(key)
  keyRef.current = key
  const olderInFlight = useRef(false)

  const loadLatest = useCallback(() => {
    const k = key
    setState((s) => ({ ...EMPTY, generation: s.generation }))
    hlCandles(coin, interval, PAGE)
      .then(async (raw) => {
        if (keyRef.current !== k) return
        const bars: ChartBar[] = raw.map((b) => ({ ...b, f: null, p: null }))
        setState((s) => ({ ...EMPTY, bars, generation: s.generation + 1, loading: false, hasMore: raw.length >= PAGE - 2 }))
        if (!withFunding || raw.length === 0) return
        const from = Math.max(raw[0]!.t, Date.now() - 1500 * 3_600_000)
        const funding = await hlFunding(coin, from).catch(() => [])
        if (keyRef.current !== k || funding.length === 0) return
        setState((s) => {
          const fs = fundingPerBar(s.bars, funding, interval)
          const ps = premiumPerBar(s.bars, funding, interval)
          const next = s.bars.map((b, i) => (fs[i] == null && ps[i] == null ? b : { ...b, f: fs[i] ?? b.f, p: ps[i] ?? b.p }))
          return { ...s, bars: next, fundingFrom: next.find((b) => b.f != null)?.t ?? null }
        })
      })
      .catch((e: unknown) => {
        if (keyRef.current !== k) return
        setState((s) => ({ ...s, loading: false, error: errText(e) }))
      })
  }, [coin, interval, withFunding, key])

  useEffect(() => {
    loadLatest()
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
        setState((s) => ({ ...s, bars: merge(raw.map((b) => ({ ...b, f: null, p: null })), s.bars), loadingOlder: false, hasMore: raw.length >= PAGE - 2 }))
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
        setState((s) => ({ ...s, bars: merge(s.bars, raw.map((b) => ({ ...b, f: null, p: null }))) }))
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

const TF_KEY = 'tradespace.chart.tf'

/** The chart timeframe, remembered per browser so every chart opens on the one he last picked. */
export function useStoredTf(): [Interval, (tf: Interval) => void] {
  const [tf, setTf] = useState<Interval>(() => {
    try {
      const v = localStorage.getItem(TF_KEY)
      return (INTERVALS as readonly string[]).includes(v ?? '') ? (v as Interval) : '1h'
    } catch {
      return '1h'
    }
  })
  const set = useCallback((next: Interval) => {
    setTf(next)
    try {
      localStorage.setItem(TF_KEY, next)
    } catch {
      // blocked storage: the choice lasts for this visit
    }
  }, [])
  return [tf, set]
}
