import type { CSSProperties, ReactNode } from 'react'
import { usd } from '../../lib/num'

/** The account between the firm's floor and its profit target: where it started, and where closed trades have it now. */
export function Gauge({ floor, start, target, now, big = false, notes }: { floor: number; start: number; target: number | null; now: number; big?: boolean; notes?: { floor?: ReactNode; target?: ReactNode } }) {
  const top = target ?? start + (start - floor)
  const at = (x: number) => `${Math.max(0, Math.min(1, (x - floor) / (top - floor || 1))) * 100}%`
  return (
    <div className={big ? 'gauge--big' : undefined}>
      <div className="gauge" role="img" aria-label={`${usd(now)}, between the floor at ${usd(floor)} and ${target != null ? `the target at ${usd(target)}` : usd(top)}. It started at ${usd(start)}.`}>
        <i style={{ left: at(start) }} />
        <b style={{ left: at(now) }} />
      </div>
      <dl className="gauge-ends" style={{ '--start': `clamp(26%, ${at(start)}, 74%)` } as CSSProperties}>
        <div>
          <dt>Floor{notes?.floor}</dt>
          <dd>{usd(floor)}</dd>
        </div>
        <div>
          <dt>Start</dt>
          <dd>{usd(start)}</dd>
        </div>
        <div>
          <dt>{target != null ? <>Target{notes?.target}</> : 'No target'}</dt>
          <dd>{target != null ? usd(target) : '—'}</dd>
        </div>
      </dl>
    </div>
  )
}
