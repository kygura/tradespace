// The edges between chart, levels and dock on a wide screen. Where he leaves one is kept in this browser; a double
// click puts it back where the theme has it.
import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import { fits, STEP, type Sizes } from '../../../lib/edges'
import { readSaved, save } from '../../../lib/saved'

const isSizes = (v: unknown): v is Sizes => typeof v === 'object' && v != null && Object.values(v).every((x) => typeof x === 'number' && x > 0)
const EDGES = [
  { id: 'side', area: '.trade-side', label: 'Width of the levels' },
  { id: 'dock', area: '.trade-dock', label: 'Height of the positions' },
] as const
type Edge = (typeof EDGES)[number]

export function useEdges() {
  const [sizes, setSizes] = useState<Sizes>(() => readSaved('trade.edges', isSizes) ?? {})
  const now = useRef(sizes)
  const drag = useRef<{ from: number; size: number } | null>(null)
  const sizeOf = (e: Edge) => {
    const r = document.querySelector(e.area)?.getBoundingClientRect()
    return r ? (e.id === 'side' ? r.width : r.height) : 0
  }
  const set = (e: Edge, to: number | null, keep: boolean) => {
    const box = document.querySelector('.trade')?.getBoundingClientRect()
    if (!box) return
    const { [e.id]: _, ...rest } = now.current
    now.current = to == null ? rest : { ...rest, [e.id]: fits(e.id, to, box) }
    setSizes(now.current)
    if (keep) save('trade.edges', Object.keys(now.current).length ? now.current : null)
  }
  const at = (ev: PointerEvent, e: Edge) => (e.id === 'side' ? ev.clientX : ev.clientY)

  const handles = EDGES.map((e) => (
    <div
      key={e.id}
      className={`edge edge--${e.id}`}
      role="separator"
      tabIndex={0}
      aria-label={e.label}
      aria-orientation={e.id === 'side' ? 'vertical' : 'horizontal'}
      aria-valuenow={sizes[e.id]}
      title="Drag to resize. Double click puts it back."
      onPointerDown={(ev) => {
        ev.currentTarget.setPointerCapture(ev.pointerId)
        drag.current = { from: at(ev, e), size: sizeOf(e) }
      }}
      onPointerMove={(ev) => drag.current && set(e, drag.current.size + drag.current.from - at(ev, e), false)}
      onLostPointerCapture={() => {
        drag.current = null
        save('trade.edges', Object.keys(now.current).length ? now.current : null)
      }}
      onDoubleClick={() => set(e, null, true)}
      onKeyDown={(ev: KeyboardEvent) => {
        const by = { ArrowLeft: 1, ArrowUp: 1, ArrowRight: -1, ArrowDown: -1 }[ev.key]
        if (!by) return
        ev.preventDefault()
        set(e, sizeOf(e) + by * STEP, true)
      }}
    />
  ))
  const style = { ...(sizes.side ? { '--side-w': `min(${sizes.side}px, 40vw)` } : {}), ...(sizes.dock ? { '--dock-h': `min(${sizes.dock}px, 60dvh)` } : {}) } as CSSProperties
  return { handles, style }
}
