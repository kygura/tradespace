import { EmptyBlock, ErrorBlock, SkeletonRows } from '..'
import type { ChartLevelsView } from '../../../lib/api'
import { hlBook } from '../../../lib/hl'
import { useVisiblePoll, type Loaded } from '../../../lib/hooks'
import { ago, compact, fmt, pct, px, signClass, usdCompact } from '../../../lib/num'

const short = (x: number | null | undefined) => usdCompact(x).replace('.0', '')
const OLD_MS = 60 * 60_000

type Level = ChartLevelsView['levels'][number]

/** Where positions get liquidated and stops rest, set out like an order book: shorts above the price in green, longs
 * below in red, the price between them. Pressing a row takes its price into the ticket. */
export function LevelsBook({ coin, view, mark, change, onPrice }: { coin: string; view: Loaded<ChartLevelsView>; mark: number | null; change: number | null; onPrice?: (price: number) => void }) {
  const v = view.data?.coin === coin.toUpperCase() ? view.data : null
  if (!v) return view.loading ? <SkeletonRows rows={5} /> : <ErrorBlock message={view.error ?? 'The levels couldn’t be read.'} onRetry={view.refetch} />
  const all = v.levels.filter((l) => (l.kind === 'liq' || l.kind === 'stops') && l.price > 0).sort((a, b) => b.price - a.price)
  if (!all.length) return <EmptyBlock label={`No liquidation or stop levels for ${coin} yet.`} />
  const shorts = all.filter((l) => l.side === 'short')
  const longs = all.filter((l) => l.side === 'long')
  const most = Math.max(...all.map((l) => l.sizeUsd ?? 0), 1)
  const at = v.liq?.at ?? v.stops?.at ?? null
  const old = at != null && Date.now() - Date.parse(at) > OLD_MS
  const sum = (rows: Level[]) => rows.reduce((t, l) => t + (l.kind === 'liq' ? (l.sizeUsd ?? 0) : 0), 0)
  const [s, l] = [sum(shorts), sum(longs)]
  const top = (rows: Level[]) => rows.reduce<Level | null>((a, b) => ((b.sizeUsd ?? 0) > (a?.sizeUsd ?? 0) ? b : a), null)

  const list = (rows: Level[], label: string) => {
    const big = top(rows)
    return (
      <ul className="book book--four" aria-label={label}>
        {rows.map((r, i) => {
          const inside = (
            <>
              <i aria-hidden="true" style={{ width: `${((r.sizeUsd ?? 0) / most) * 100}%` }} />
              <span>{px(r.price)}</span>
              <span>{r.kind === 'liq' ? `${r.tag === 'estimated' ? '~' : ''}${short(r.sizeUsd)}` : ''}</span>
              <span>{r.kind === 'stops' ? short(r.sizeUsd) : ''}</span>
              <span className="text-text-secondary">{mark ? pct((r.price / mark - 1) * 100, 1) : '—'}</span>
            </>
          )
          const row = { className: `book-row ${r === big ? 'book-row--big' : ''}`, 'data-side': r.side === 'short' ? 'up' : 'down' }
          return (
            <li key={`${r.kind} ${r.price} ${i}`}>
              {onPrice ? (
                <button type="button" {...row} title="Take this price into the ticket" onClick={() => onPrice(r.price)}>
                  {inside}
                </button>
              ) : (
                <div {...row}>{inside}</div>
              )}
            </li>
          )
        })}
      </ul>
    )
  }
  return (
    <div className="ladder tabular">
      <div className="book-head book--four" aria-hidden="true">
        <span>Price</span>
        <span>Liquidations</span>
        <span>Stops</span>
        <span>Away</span>
      </div>
      {list(shorts, `${coin} shorts, above the price`)}
      <div className="book-now">
        <b>{px(mark)}</b>
        <span className={signClass(change)}>{pct(change)}</span>
      </div>
      {list(longs, `${coin} longs, below the price`)}
      {s + l > 0 && (
        <div className="split">
          <span style={{ flex: Math.max(s, (s + l) * 0.3) }}>Shorts {fmt((s / (s + l)) * 100, 0)}%</span>
          <span style={{ flex: Math.max(l, (s + l) * 0.3) }}>Longs {fmt((l / (s + l)) * 100, 0)}%</span>
        </div>
      )}
      {old && <p className="book-note text-amber">Read {ago(at)}, so it may have moved.</p>}
    </div>
  )
}

const DEPTH = 24
/** Sizes run from thousandths to millions, so the decimals follow the figure. */
const size = (n: number) => (n >= 10_000 ? compact(n) : fmt(n, n < 1 ? 4 : n < 100 ? 2 : 0))

/** Hyperliquid's order book for the coin, read every five seconds while it is in sight. It shows as many rows a side as
 * its tile has room for, the ones nearest the price first. */
export function OrderBook({ coin, onPrice }: { coin: string; onPrice?: (price: number) => void }) {
  const q = useVisiblePoll(() => hlBook(coin), 5_000, [coin])
  if (!q.data) return q.loading ? <SkeletonRows rows={6} /> : <ErrorBlock message={q.error ?? 'Hyperliquid isn’t answering right now.'} onRetry={q.refetch} />
  const add = (side: { px: number; sz: number }[]) => {
    let total = 0
    return side.slice(0, DEPTH).map((l) => ({ ...l, total: (total += l.sz) }))
  }
  const bids = add(q.data.bids)
  const asks = add(q.data.asks)
  if (!bids.length || !asks.length) return <EmptyBlock label={`Hyperliquid has no order book for ${coin}.`} />
  // The bars compare the rows in sight, about a dozen a side.
  const near = (side: { total: number }[]) => side[Math.min(side.length, 12) - 1]!.total
  const most = Math.max(near(bids), near(asks))
  const gap = asks[0]!.px - bids[0]!.px
  const row = (l: { px: number; sz: number; total: number }, ask: boolean) => (
    <li key={l.px}>
      <button type="button" tabIndex={-1} className="book-row" data-side={ask ? 'down' : 'up'} onClick={() => onPrice?.(l.px)}>
        <i aria-hidden="true" style={{ width: `${Math.min(1, l.total / most) * 100}%` }} />
        <span>{px(l.px)}</span>
        <span>{size(l.sz)}</span>
        <span className="text-text-muted">{size(l.total)}</span>
      </button>
    </li>
  )
  return (
    <div className="depth tabular">
      <div className="book-head">
        <span>Order book</span>
        <span>Size</span>
        <span>Total</span>
      </div>
      <ul className="book depth-asks" aria-label="Asks">
        {[...asks].reverse().map((l) => row(l, true))}
      </ul>
      <div className="book-now">
        <span className="text-text-muted">Spread</span>
        <span>
          {px(gap)} <span className="text-text-muted">{pct((gap / bids[0]!.px) * 100, 3).replace('+', '')}</span>
        </span>
      </div>
      <ul className="book" aria-label="Bids">
        {bids.map((l) => row(l, false))}
      </ul>
    </div>
  )
}
