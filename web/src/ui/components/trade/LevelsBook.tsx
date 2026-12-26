import { Fragment } from 'react'
import { EmptyBlock, ErrorBlock, SkeletonRows } from '..'
import type { ChartLevelsView } from '../../../lib/api'
import { hlBook } from '../../../lib/hl'
import { useVisiblePoll, type Loaded } from '../../../lib/hooks'
import { ago, compact, fmt, pct, px, usdCompact } from '../../../lib/num'

const OLD_MS = 60 * 60_000

/** Liquidation and stop clusters set out like an order book: price down the left, the size as a bar behind the row. */
export function LevelsBook({ coin, view, mark }: { coin: string; view: Loaded<ChartLevelsView>; mark: number | null }) {
  const v = view.data?.coin === coin.toUpperCase() ? view.data : null
  if (!v) return view.loading ? <SkeletonRows rows={5} /> : <ErrorBlock message={view.error ?? 'The levels couldn’t be read.'} onRetry={view.refetch} />
  const rows = v.levels.filter((l) => (l.kind === 'liq' || l.kind === 'stops') && l.price > 0).sort((a, b) => b.price - a.price)
  if (!rows.length) return <EmptyBlock label={`No liquidation or stop levels for ${coin} yet.`} />
  const top = Math.max(...rows.map((l) => l.sizeUsd ?? 0), 1)
  const at = v.liq?.at ?? v.stops?.at ?? null
  const old = at != null && Date.now() - Date.parse(at) > OLD_MS
  const nowAt = mark == null ? -1 : rows.findIndex((l) => l.price < mark)
  const here = (
    <li className="book-now">
      <span>{px(mark)}</span>
      <span className="col-span-3 font-normal text-text-secondary">Price now</span>
    </li>
  )
  return (
    <>
      <ul className="book tabular">
        <li className="book-head">
          <span>Price</span>
          <span>What</span>
          <span>Size</span>
          <span>Away</span>
        </li>
        {rows.map((l, i) => (
          <Fragment key={`${l.kind} ${l.price} ${i}`}>
            {i === nowAt && here}
            <li>
              <i aria-hidden="true" className={l.kind === 'liq' ? 'bg-amber-bg' : 'bg-elevated'} style={{ width: `${((l.sizeUsd ?? 0) / top) * 100}%` }} />
              <span className="text-text-primary">{px(l.price)}</span>
              <span className={l.kind === 'liq' ? 'text-amber' : 'text-text-muted'} title={`${l.side}s, ${l.tag}`}>
                {l.kind === 'liq' ? 'Liq' : 'Stops'} {l.side === 'long' ? 'L' : 'S'}
              </span>
              <span>
                {l.tag === 'estimated' ? '~' : ''}
                {usdCompact(l.sizeUsd)}
              </span>
              <span className="text-text-secondary">{mark ? pct((l.price / mark - 1) * 100, 1) : '—'}</span>
            </li>
          </Fragment>
        ))}
        {mark != null && nowAt === -1 && here}
      </ul>
      <p className={`m-0 px-[var(--panel-pad)] py-1.5 text-xs ${old ? 'text-amber' : 'text-text-secondary'}`}>
        L is longs, S is shorts.{at ? ` Read ${ago(at)}.` : ''}
      </p>
    </>
  )
}

const DEPTH = 12
/** Sizes run from thousandths to millions, so the decimals follow the figure. */
const size = (n: number) => (n >= 10_000 ? compact(n) : fmt(n, n < 1 ? 4 : n < 100 ? 2 : 0))

/** Hyperliquid's order book for the coin, read every five seconds while its tab is up. */
export function OrderBook({ coin }: { coin: string }) {
  const q = useVisiblePoll(() => hlBook(coin), 5_000, [coin])
  if (!q.data) return q.loading ? <SkeletonRows rows={6} /> : <ErrorBlock message={q.error ?? 'Hyperliquid isn’t answering right now.'} onRetry={q.refetch} />
  const add = (side: { px: number; sz: number }[]) => {
    let total = 0
    return side.slice(0, DEPTH).map((l) => ({ ...l, total: (total += l.sz) }))
  }
  const bids = add(q.data.bids)
  const asks = add(q.data.asks)
  if (!bids.length || !asks.length) return <EmptyBlock label={`Hyperliquid has no order book for ${coin}.`} />
  const top = Math.max(bids[bids.length - 1]!.total, asks[asks.length - 1]!.total)
  const gap = asks[0]!.px - bids[0]!.px
  const row = (l: { px: number; sz: number; total: number }, ask: boolean) => (
    <li key={l.px}>
      <i aria-hidden="true" className={ask ? 'bg-red-bg' : 'bg-green-bg'} style={{ width: `${(l.total / top) * 100}%` }} />
      <span className={ask ? 'text-red-text' : 'text-green-text'}>{px(l.px)}</span>
      <span>{size(l.sz)}</span>
      <span>{size(l.total)}</span>
    </li>
  )
  return (
    <div className="depth tabular">
      <div className="book book--three">
        <div className="book-head">
          <span>Price</span>
          <span>Size, {coin}</span>
          <span>Total</span>
        </div>
      </div>
      <ul className="book book--three depth-asks" aria-label="Asks">
        {[...asks].reverse().map((l) => row(l, true))}
      </ul>
      <div className="book book--three">
        <div className="book-now">
          <span>{px((asks[0]!.px + bids[0]!.px) / 2)}</span>
          <span className="font-normal text-text-secondary">Spread {px(gap)}</span>
          <span className="font-normal text-text-secondary">{pct((gap / bids[0]!.px) * 100, 3)}</span>
        </div>
      </div>
      <ul className="book book--three" aria-label="Bids">
        {bids.map((l) => row(l, false))}
      </ul>
    </div>
  )
}
