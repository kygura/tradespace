import { useRef, useState, type PointerEvent } from 'react'
import { EasedNumber, EmptyBlock, ErrorBlock, SkeletonRows } from '..'
import type { ChartLevelsView } from '../../../lib/api'
import { onTheWay } from '../../../lib/chart-levels'
import { FIGURES, largeFrom, stepOf, useBook, useFigures, useSpread, useTrades, type Figures } from '../../../lib/depth'
import { isXyz, nameOf, tickerOf } from '../../../lib/markets'
import type { Loaded } from '../../../lib/hooks'
import { ago, clockSec, compact, fmt, pct, px, signClass, usdCompact } from '../../../lib/num'

const short = (x: number | null | undefined) => usdCompact(x).replace('.0', '')
const OLD_MS = 60 * 60_000

type Level = ChartLevelsView['levels'][number]

/** A finger held on a row this long asks about it instead of pressing it. */
const HOLD_MS = 400

/** Where positions get liquidated and stops rest, set out like an order book: shorts above the price in green, longs
 * below in red, the price between them. Pressing a row takes its price into the ticket; pointing at one, or holding it,
 * adds up what sits between it and the price. */
export function LevelsBook({ coin, view, mark, change, onPrice }: { coin: string; view: Loaded<ChartLevelsView>; mark: number | null; change: number | null; onPrice?: (price: number) => void }) {
  const [at0, setAt0] = useState<Level | null>(null)
  const hold = useRef<{ timer: ReturnType<typeof setTimeout>; done: boolean } | null>(null)
  const v = view.data?.coin === coin.toUpperCase() ? view.data : null
  if (!v) return view.loading ? <SkeletonRows rows={5} /> : <ErrorBlock message={view.error ?? 'The levels couldn’t be read.'} onRetry={view.refetch} />
  const all = v.levels.filter((l) => (l.kind === 'liq' || l.kind === 'stops') && l.price > 0).sort((a, b) => b.price - a.price)
  if (!all.length) return <EmptyBlock label={isXyz(coin) ? 'Liquidation levels: not measured for this market.' : `No liquidation or stop levels for ${coin} yet.`} />
  const shorts = all.filter((l) => l.side === 'short')
  const longs = all.filter((l) => l.side === 'long')
  const most = Math.max(...all.map((l) => l.sizeUsd ?? 0), 1)
  const at = v.liq?.at ?? v.stops?.at ?? null
  const old = at != null && Date.now() - Date.parse(at) > OLD_MS
  const sum = (rows: Level[]) => rows.reduce((t, l) => t + (l.kind === 'liq' ? (l.sizeUsd ?? 0) : 0), 0)
  const [s, l] = [sum(shorts), sum(longs)]
  const asked = at0 && all.includes(at0) ? at0 : null
  const way = asked && mark ? onTheWay(all, mark, asked) : null
  const leave = () => {
    if (hold.current) clearTimeout(hold.current.timer)
    setAt0(null)
  }
  const point = (r: Level) => ({
    onPointerEnter: (e: PointerEvent) => e.pointerType === 'mouse' && setAt0(r),
    onPointerLeave: leave,
    onPointerCancel: leave,
    onPointerDown: (e: PointerEvent) => {
      if (e.pointerType === 'mouse') return
      const h = { done: false, timer: setTimeout(() => ((h.done = true), setAt0(r)), HOLD_MS) }
      hold.current = h
    },
    onPointerUp: (e: PointerEvent) => e.pointerType !== 'mouse' && leave(),
    onContextMenu: (e: { preventDefault: () => void }) => hold.current?.done && e.preventDefault(),
  })
  const press = (r: Level) => {
    // Letting go after asking isn't a press.
    if (hold.current?.done) hold.current = null
    else onPrice?.(r.price)
  }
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
                <button type="button" {...row} {...point(r)} title="Take this price into the ticket" onFocus={(e) => e.currentTarget.matches(':focus-visible') && setAt0(r)} onBlur={() => setAt0(null)} onClick={() => press(r)}>
                  {inside}
                </button>
              ) : (
                <div {...row} {...point(r)}>
                  {inside}
                </div>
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
        <b>
          <EasedNumber value={mark} />
        </b>
        <span className={signClass(change)}>{pct(change)}</span>
      </div>
      {list(longs, `${coin} longs, below the price`)}
      {asked && way ? (
        <p className="book-way" role="status">
          {short(way.usd)} in {way.kind === 'liq' ? `${asked.side}s` : `${asked.side} stops`} on the way to {px(asked.price)}
        </p>
      ) : (
        s + l > 0 && (
        <div className="split">
          <span style={{ flex: Math.max(s, (s + l) * 0.3) }}>Shorts {fmt((s / (s + l)) * 100, 0)}%</span>
          <span style={{ flex: Math.max(l, (s + l) * 0.3) }}>Longs {fmt((l / (s + l)) * 100, 0)}%</span>
        </div>
        )
      )}
      {old && <p className="book-note text-amber">Read {ago(at)}, so it may have moved.</p>}
    </div>
  )
}

const DEPTH = 24
/** Sizes run from thousandths to millions, so the decimals follow the figure. */
const size = (n: number) => (n >= 10_000 ? compact(n) : fmt(n, n < 1 ? 4 : n < 100 ? 2 : 0))

export type SizeUnit = 'coin' | 'usd'
const inUnit = (sz: number, price: number, unit: SizeUnit) => (unit === 'usd' ? usdCompact(sz * price) : size(sz))

/** The head of the size column: pressing it changes between coins and dollars. */
function UnitButton({ coin, unit, onUnit }: { coin: string; unit: SizeUnit; onUnit: (u: SizeUnit) => void }) {
  return (
    <button type="button" className="head-btn" title={unit === 'usd' ? `Show sizes in ${tickerOf(coin)}` : 'Show sizes in dollars'} onClick={() => onUnit(unit === 'usd' ? 'coin' : 'usd')}>
      Size, {unit === 'usd' ? '$' : tickerOf(coin)}
    </button>
  )
}

/** Hyperliquid's order book for the coin, streamed. It shows as many rows a side as its tile has room for, the ones
 * nearest the price first, with the same price in the middle as the chart and the header. */
export function OrderBook({ coin, price, unit, onUnit, onPrice }: { coin: string; price: number | null; unit: SizeUnit; onUnit: (u: SizeUnit) => void; onPrice?: (price: number) => void }) {
  const [figures, setFigures] = useFigures(coin)
  const q = useBook(coin, figures)
  const best = useSpread(coin)
  if (!q.data) return q.loading ? <SkeletonRows rows={6} /> : <ErrorBlock message={q.error ?? 'Hyperliquid isn’t answering right now.'} onRetry={q.refetch} />
  const add = (side: { px: number; sz: number }[]) => {
    let total = 0
    return side.slice(0, DEPTH).map((l) => ({ ...l, total: (total += l.sz) }))
  }
  const bids = add(q.data.bids)
  const asks = add(q.data.asks)
  if (!bids.length || !asks.length) return <EmptyBlock label={`Hyperliquid has no order book for ${nameOf(coin)}.`} />
  // The bars compare the rows in sight, about a dozen a side.
  const near = (side: { total: number }[]) => side[Math.min(side.length, 12) - 1]!.total
  const most = Math.max(near(bids), near(asks))
  const bid = best?.bid ?? bids[0]!.px
  const gap = (best?.ask ?? asks[0]!.px) - bid
  const bought = bids[bids.length - 1]!.total
  const share = (bought / (bought + asks[asks.length - 1]!.total)) * 100
  const row = (l: { px: number; sz: number; total: number }, ask: boolean) => (
    <li key={l.px}>
      <button type="button" tabIndex={-1} className="book-row" data-side={ask ? 'down' : 'up'} onClick={() => onPrice?.(l.px)}>
        <i aria-hidden="true" style={{ width: `${Math.min(1, l.total / most) * 100}%` }} />
        <span>{px(l.px)}</span>
        <span>{inUnit(l.sz, l.px, unit)}</span>
        <span className="text-text-muted">{inUnit(l.total, l.px, unit)}</span>
      </button>
    </li>
  )
  return (
    <div className="depth tabular">
      <div className="book-head">
        <select className="head-btn" aria-label="Order book, price step" title="The step between prices" value={figures} onChange={(e) => setFigures(Number(e.target.value) as Figures)}>
          {FIGURES.map((n) => (
            <option key={n} value={n}>
              Book by {fmt(stepOf(price ?? bid, n), 8)}
            </option>
          ))}
        </select>
        <UnitButton coin={coin} unit={unit} onUnit={onUnit} />
        <span>Total</span>
      </div>
      <ul className="book depth-asks" aria-label="Asks">
        {[...asks].reverse().map((l) => row(l, true))}
      </ul>
      <div className="book-now book-now--share">
        <span>
          <EasedNumber value={price ?? bid + gap / 2} /> <span className="text-text-muted">Spread {px(Number(gap.toPrecision(3)))}</span>
        </span>
        <span className="text-text-muted" title="Share of the size on offer near the price: bids in green, asks in red">
          Bids {fmt(share, 0)}%
        </span>
        <i aria-hidden="true" style={{ width: `${share}%` }} />
      </div>
      <ul className="book" aria-label="Bids">
        {bids.map((l) => row(l, false))}
      </ul>
    </div>
  )
}

/** The last fifty trades on Hyperliquid, newest first. Large ones stand out in the stronger ink. */
export function TradesList({ coin, unit, onUnit }: { coin: string; unit: SizeUnit; onUnit: (u: SizeUnit) => void }) {
  const q = useTrades(coin)
  if (!q.data) return q.loading ? <SkeletonRows rows={8} /> : <ErrorBlock message={q.error ?? 'Hyperliquid isn’t answering right now.'} onRetry={q.refetch} />
  if (!q.data.length) return <EmptyBlock label={`No trades on ${nameOf(coin)} yet.`} />
  const large = largeFrom(q.data)
  return (
    <div className="tabular">
      <div className="book-head">
        <span>Time</span>
        <span>Price</span>
        <UnitButton coin={coin} unit={unit} onUnit={onUnit} />
      </div>
      <ul className="book trades" aria-label={`Last trades on ${nameOf(coin)}`}>
        {q.data.map((t) => (
          <li key={t.id}>
            <div className={`book-row ${t.px * t.sz >= large ? 'book-row--big' : ''}`}>
              <span>{clockSec(t.t)}</span>
              <span className={t.buy ? 'text-green-text' : 'text-red-text'}>
                <span className="sr-only">{t.buy ? 'Bought at ' : 'Sold at '}</span>
                {px(t.px)}
              </span>
              <span>{inUnit(t.sz, t.px, unit)}</span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}
