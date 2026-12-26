// The order book and the trades of one coin: streamed, and read over REST while the stream is silent (lib/live.ts has the
// same rule for prices).
import { useCallback, useRef, useState } from 'react'
import { hlBook, hlTrades, parseBook, parseTrades, type Book, type RawBook, type RawTrade, type Trade } from './hl'
import type { HlSub } from './hl-ws'
import { useHlSubscription } from './hlWs'
import { useVisiblePoll, type Loaded } from './hooks'
import { SILENT_MS } from './live'
import { readSaved, save } from './saved'

/** The last message, or the last read when the stream has been quiet for ten seconds. */
function useStreamed<T, M>(sub: HlSub, key: string, take: (before: T | null, message: M) => T, read: () => Promise<T>, messageKey?: (m: M) => unknown): Loaded<T> {
  const heard = useRef<{ key: string; at: number; data: T } | null>(null)
  const [, draw] = useState(0)
  useHlSubscription<M>(
    sub,
    (m) => {
      const h = heard.current
      heard.current = { key, at: Date.now(), data: take(h?.key === key ? h.data : null, m) }
      draw((n) => n + 1)
    },
    messageKey ? { keyOf: messageKey } : {},
  )
  const quiet = () => heard.current?.key !== key || Date.now() - heard.current.at >= SILENT_MS
  const q = useVisiblePoll(() => (quiet() ? read() : Promise.resolve(heard.current!.data)), 5_000, [key])
  const streamed = quiet() ? null : heard.current!.data
  return { ...q, data: streamed ?? q.data, loading: streamed == null && q.loading, error: streamed == null ? q.error : null }
}

export function useBook(coin: string, figures: Figures): Loaded<Book> {
  // Five figures is how Hyperliquid quotes, so nothing needs grouping.
  const n = figures === 5 ? undefined : figures
  return useStreamed<Book, RawBook>({ type: 'l2Book', coin, ...(n ? { nSigFigs: n } : {}) }, `${coin}|${figures}`, (_, m) => parseBook(m), () => hlBook(coin, n))
}

export const TRADES_SHOWN = 50
/** Newest first, each trade once. Pure. */
export function addTrades(before: readonly Trade[], more: readonly Trade[]): Trade[] {
  const by = new Map([...before, ...more].map((t) => [t.id, t]))
  return [...by.values()].sort((a, b) => b.t - a.t || b.id - a.id).slice(0, TRADES_SHOWN)
}
export function useTrades(coin: string): Loaded<Trade[]> {
  return useStreamed<Trade[], RawTrade[]>({ type: 'trades', coin }, coin, (before, m) => addTrades(before ?? [], parseTrades(m)), async () => addTrades([], await hlTrades(coin)), (m) => m)
}
/** The size, in dollars, from which a trade counts as a large one among those shown: five times the middle one. Pure. */
export function largeFrom(trades: readonly Trade[]): number {
  const usd = trades.map((t) => t.px * t.sz).sort((a, b) => a - b)
  return usd.length ? usd[usd.length >> 1]! * 5 : Infinity
}

/** Best bid and ask, for a spread that grouping can't widen. */
export function useSpread(coin: string): { bid: number; ask: number } | null {
  const [x, set] = useState<{ coin: string; bid: number; ask: number } | null>(null)
  useHlSubscription<{ bbo: [{ px: string } | null, { px: string } | null] }>({ type: 'bbo', coin }, (m) => {
    const [b, a] = m.bbo
    set(b && a ? { coin, bid: Number(b.px), ask: Number(a.px) } : null)
  })
  return x?.coin === coin ? x : null
}

/** Significant figures the book's prices are grouped to; 5 is every price. */
export const FIGURES = [5, 4, 3, 2] as const
export type Figures = (typeof FIGURES)[number]
/** The price step a grouping gives at this price: 64,000 in four figures goes by 10. Pure. */
export const stepOf = (price: number, figures: Figures): number => Number((10 ** (Math.floor(Math.log10(price)) - figures + 1)).toPrecision(1))

const KEY = 'book.step'
const isSteps = (v: unknown): v is Record<string, Figures> => typeof v === 'object' && v != null && !Array.isArray(v) && Object.values(v).every((x) => (FIGURES as readonly unknown[]).includes(x))
/** How this coin's book is grouped, kept in this browser. */
export function useFigures(coin: string): [Figures, (f: Figures) => void] {
  const [all, setAll] = useState(() => readSaved(KEY, isSteps) ?? {})
  const set = useCallback(
    (f: Figures) =>
      setAll((a) => {
        const next = { ...a, [coin]: f }
        save(KEY, next)
        return next
      }),
    [coin],
  )
  return [all[coin] ?? 5, set]
}

/** Minutes to the next hour, when Hyperliquid pays funding. Pure. */
export const fundingIn = (now: number): number => Math.max(1, Math.ceil((3_600_000 - (now % 3_600_000)) / 60_000))
