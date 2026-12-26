// Where price sits between the stop (left) and the target (right), with a tick at the entry, coloured from the entry to
// the price. No dollars and no colour flashes: the marker eases to its new place when the price refreshes.
import { barPosition, rSoFar } from '../../../lib/position'
import { fmt, px, rMult } from '../../../lib/num'
import type { Side } from '../../../lib/types'

export function PositionBar({ side, entry, stop, target, mid, wide = false, waiting = false }: { /** Not filled yet: where the price is, with nothing won or lost. */ waiting?: boolean; side: Side; entry: number | null; stop: number | null; target: number | null; mid: number | null; /** The full width, with the two prices under it: a phone's row. */ wide?: boolean }) {
  const at = barPosition(side, stop, target, mid)
  const tick = barPosition(side, stop, target, entry)
  if (stop == null) return <span className="text-red-text">No stop</span>
  if (at == null) return <span className="text-text-secondary">{target == null ? `Stop ${px(stop)}, no target` : '—'}</span>
  const r = rSoFar(side, entry, stop, mid)
  const from = tick ?? at
  const bar = (
    <span
      className={`lean ${wide ? 'lean--wide' : ''}`}
      role="img"
      aria-label={`Price ${px(mid)} is ${fmt(at * 100, 0)}% of the way from the stop at ${px(stop)} to the target at ${px(target)}. ${waiting ? 'Not filled yet.' : r != null ? `${rMult(r, 1)} so far.` : ''}`}
    >
      {!waiting && <u data-down={at < from || undefined} style={{ left: `${Math.min(at, from) * 100}%`, width: `${Math.abs(at - from) * 100}%` }} />}
      {tick != null && <i style={{ left: `${tick * 100}%` }} />}
      <b style={{ left: `${at * 100}%` }} />
    </span>
  )
  if (!wide) return bar
  return (
    <span className="block">
      {bar}
      <span className="lean-ends">
        <span>Stop {px(stop)}</span>
        <span>Target {px(target)}</span>
      </span>
    </span>
  )
}
