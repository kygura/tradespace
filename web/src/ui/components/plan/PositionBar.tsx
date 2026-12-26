// Where price sits between the stop (left) and the target (right), with a tick at the entry and R so far. No dollars
// and no colour flashes: the marker eases to its new place when the price refreshes.
import { barPosition, rSoFar } from '../../../lib/position'
import { fmt, px, rMult } from '../../../lib/num'
import type { Side } from '../../../lib/types'

const EASE = 'left 600ms cubic-bezier(0.22, 1, 0.36, 1)'

export function PositionBar({ side, entry, stop, target, mid, compact = false }: { side: Side; entry: number | null; stop: number | null; target: number | null; mid: number | null; /** For a table cell: the bar and the R beside it. */ compact?: boolean }) {
  const at = barPosition(side, stop, target, mid)
  const tick = barPosition(side, stop, target, entry)
  const r = rSoFar(side, entry, stop, mid)
  if (at == null && r == null) {
    if (compact) return <span className="text-text-secondary">{stop == null ? 'No stop' : '—'}</span>
    return <p className="m-0 text-sm text-text-secondary">{stop == null ? 'No stop on this trade, so there is no bar.' : 'Waiting for a price.'}</p>
  }
  const label =
    at != null
      ? `Price ${px(mid)} is ${fmt(at * 100, 0)}% of the way from the stop at ${px(stop)} to the target at ${px(target)}. ${r != null ? rMult(r, 1) + ' so far.' : ''}`
      : `${rMult(r, 1)} so far.`
  if (compact) {
    return (
      <span className="inline-flex items-center gap-2" role="img" aria-label={label}>
        <span className="relative h-1 w-20 rounded-full bg-active" aria-hidden>
          {tick != null && <span className="absolute -top-0.5 -bottom-0.5 w-px bg-text-secondary" style={{ left: `${tick * 100}%` }} />}
          {at != null && <span className="absolute top-1/2 h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-text-primary" style={{ left: `${at * 100}%`, transition: EASE }} />}
        </span>
        <span className="w-[5ch] text-right">{r != null ? rMult(r, 1) : '—'}</span>
      </span>
    )
  }
  return (
    <div className="flex flex-col gap-1" role="img" aria-label={label}>
      <div className="flex items-baseline justify-between gap-2 text-xs text-text-secondary tabular">
        <span>Stop {px(stop)}</span>
        <span className="text-sm text-text-primary">{r != null ? `${rMult(r, 1)} so far` : '—'}</span>
        <span>Target {px(target)}</span>
      </div>
      {at != null && (
        <div className="relative h-1.5 rounded-full bg-elevated border border-border-subtle">
          {tick != null && <span className="absolute -top-1 -bottom-1 w-px bg-text-secondary" style={{ left: `${tick * 100}%` }} aria-hidden />}
          <span
            className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-text-muted"
            style={{ left: `${at * 100}%`, transition: EASE }}
            aria-hidden
          />
        </div>
      )}
    </div>
  )
}
