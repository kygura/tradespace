// The draft's entry, stop and targets as lines he can take hold of: by mouse anywhere along the line, by finger on its
// name, from the keyboard with the arrows. Moving one writes its price in the ticket and nothing else.
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react'
import type { IChartApi, ISeriesApi } from 'lightweight-charts'
import type { PriceLevel } from '../../../lib/chart-levels'
import { px } from '../../../lib/num'
import { onTick, type Box } from '../../../lib/ticket'
import { spread, type TradeLayer } from './tradeLayer'

/** What the chart may do to the ticket's draft. */
export interface Hands {
  /** Remembers the draft as it stands, for `back`. */
  grab: () => void
  move: (box: Box, price: string) => void
  /** Moves a price by whole steps, from where the draft has it now. */
  step: (box: Box, steps: number) => void
  back: () => void
  /** A line was let go where it is now. */
  drop?: () => void
}
export interface OnChart {
  chart: IChartApi
  candle: ISeriesApi<'Candlestick'>
  layer: TradeLayer
}

const STEP = 10
const BIG_STEP = 100
/** How far a press may wander and still be a press. */
const SLACK = 3
const GAP = 24

export function PlanLines({ lines, on, hands, onHold }: { lines: readonly PriceLevel[]; on: RefObject<OnChart | null>; hands: RefObject<Hands | null>; /** While one is held the price scale stands still. */ onHold: (held: boolean) => void }) {
  const box = useRef<HTMLDivElement>(null)
  const linesRef = useRef(lines)
  linesRef.current = lines
  const drag = useRef<{ box: Box; pointer: number; from: number; off: number; moving: boolean } | null>(null)
  const [held, setHeld] = useState<Box | null>(null)
  /** The line the keyboard has moved since it came to it: Escape puts that one back. */
  const keyed = useRef(false)

  // The chart moves its scale without telling anyone but what it draws, so the lines are placed with every drawing.
  useLayoutEffect(() => {
    const place = () => {
      const c = on.current
      const el = box.current
      if (!c || !el) return
      const { height, width } = c.chart.paneSize()
      el.style.width = `${width}px`
      el.style.height = `${height}px`
      const at = linesRef.current.map((l) => c.candle.priceToCoordinate(l.price) as number | null)
      const ys = at.map((y) => Math.max(0, Math.min(height, y ?? -1)))
      // Clear of the candle's figures at the top, where they are shown.
      const top = width > 420 ? 34 : 12
      const names = spread(ys, GAP)
      Array.from(el.children).forEach((row, i) => {
        const y = at[i]
        if (!(row instanceof HTMLElement) || ys[i] == null) return
        row.hidden = y == null
        row.style.transform = `translateY(${ys[i]}px)`
        row.style.setProperty('--name', `${Math.max(top, Math.min(height - 12, names[i]!)) - ys[i]!}px`)
        row.dataset.off = y == null ? '' : y < 0 ? 'up' : y > height ? 'down' : ''
      })
    }
    const layer = on.current?.layer
    if (layer) layer.onDraw = place
    place()
    return () => {
      if (layer) layer.onDraw = null
    }
  })

  const end = (keep: boolean) => {
    const d = drag.current
    if (!d) return
    drag.current = null
    setHeld(null)
    onHold(false)
    if (!keep) hands.current?.back()
    else if (d.moving) hands.current?.drop?.()
  }
  const down = (e: PointerEvent<HTMLElement>, l: PriceLevel) => {
    const c = on.current
    if (e.button !== 0 || !c || drag.current) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    e.currentTarget.parentElement!.querySelector('button')!.focus({ preventScroll: true })
    const y = Math.max(0, Math.min(c.chart.paneSize().height, c.candle.priceToCoordinate(l.price) ?? 0))
    drag.current = { box: l.box!, pointer: e.pointerId, from: e.clientY, off: e.clientY - y, moving: false }
    hands.current?.grab()
    keyed.current = false
    setHeld(l.box!)
    onHold(true)
  }
  const move = (e: PointerEvent) => {
    const d = drag.current
    const c = on.current
    if (!d || !c || e.pointerId !== d.pointer) return
    if (!d.moving && Math.abs(e.clientY - d.from) < SLACK) return
    d.moving = true
    const price = c.candle.coordinateToPrice(Math.max(0, Math.min(c.chart.paneSize().height, e.clientY - d.off)))
    if (price != null && price > 0) hands.current?.move(d.box, onTick(price))
  }
  const key = (e: KeyboardEvent, l: PriceLevel) => {
    if (e.key === 'Escape') {
      if (!drag.current && !keyed.current) return
      e.stopPropagation()
      if (drag.current) end(false)
      else hands.current?.back()
      keyed.current = false
      return
    }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
    e.preventDefault()
    if (drag.current) return
    if (!keyed.current) hands.current?.grab()
    keyed.current = true
    hands.current?.step(l.box!, (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? BIG_STEP : STEP))
    hands.current?.drop?.()
  }

  return (
    <div ref={box} className="plan-lines">
      {lines.map((l) => {
        const grip = {
          onPointerDown: (e: PointerEvent<HTMLElement>) => down(e, l),
          onPointerMove: move,
          onPointerUp: () => end(true),
          onPointerCancel: () => end(false),
          onLostPointerCapture: () => end(true),
        }
        const more = l.tag?.slice(l.name?.length ?? 0).trim()
        return (
          <div key={l.box} data-kind={l.kind} data-held={held === l.box || undefined}>
            <span className="plan-grip" {...grip} onWheel={(e) => on.current?.chart.chartElement().dispatchEvent(new WheelEvent('wheel', e.nativeEvent))} />
            <button
              type="button"
              role="slider"
              aria-orientation="vertical"
              aria-label={l.label}
              aria-valuemin={0}
              aria-valuemax={l.price * 2}
              aria-valuenow={l.price}
              aria-valuetext={`${px(l.price)}${more ? `, ${more}` : ''}`}
              title="Drag it, or use the arrow keys"
              {...grip}
              onKeyDown={(e) => key(e, l)}
              onBlur={() => (keyed.current = false)}
            >
              {l.name}
              {held === l.box && <b>{px(l.price)}</b>}
              {more && <span>{more}</span>}
            </button>
          </div>
        )
      })}
    </div>
  )
}
