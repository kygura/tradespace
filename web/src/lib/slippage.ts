// What a limit order that crosses the price would fill at, from the live order book. Pure.
import type { Book } from './hl'
import type { Side } from './types'

export interface Taken {
  /** Of the size asked for, what fills right away within the limits. */
  size: number
  avg: number
  /** Against the best price on that side, percent. */
  pct: number
  usd: number
  /** The book shown ends before the size does, so the rest fills at a worse price than this. */
  thin: boolean
}

/** The orders that cross the price: a long above the best ask, a short under the best bid. */
export const crossing = (side: Side, rungs: readonly { price: number; size: number }[], best: number | null) =>
  best == null ? [] : rungs.filter((r) => r.price > 0 && (side === 'long' ? r.price >= best : r.price <= best))

export function take(side: Side, rungs: readonly { price: number; size: number }[], book: Pick<Book, 'bids' | 'asks'>): Taken | null {
  const rows = side === 'long' ? book.asks : book.bids
  const best = rows[0]?.px
  if (best == null) return null
  const left = rows.map((r) => ({ ...r }))
  let size = 0
  let paid = 0
  let thin = false
  const far = rows[rows.length - 1]!.px
  for (const r of crossing(side, rungs, best)) {
    let want = r.size
    for (const l of left) {
      if (want <= 0 || (side === 'long' ? l.px > r.price : l.px < r.price)) break
      const got = Math.min(want, l.sz)
      l.sz -= got
      want -= got
      size += got
      paid += got * l.px
    }
    if (want > 1e-9 && (side === 'long' ? r.price > far : r.price < far)) thin = true
  }
  if (!(size > 0)) return null
  const avg = paid / size
  const off = Math.max(0, side === 'long' ? avg - best : best - avg)
  return { size, avg, pct: (off / best) * 100, usd: off * size, thin }
}
