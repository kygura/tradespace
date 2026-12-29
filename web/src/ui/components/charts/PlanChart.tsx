import { useEffect, useRef, useState } from 'react'
import type { Bar } from '../../../lib/hl'
import type { GoalView } from '../../../lib/api'
import { usePainted } from '../../../lib/look'
import { dayText, px } from '../../../lib/num'
import { spread, type PlanLine } from '../../../lib/planLines'

// A plan over its candles: where it got in, what it did and when, and the prices it waits for. Levels start where they
// begin to count: the entry at the entry, the steps to come at the last candle.

const TOP = 14
const BOTTOM = 26
const RIGHT = 118
const GAP = 15
const INK: Record<PlanLine['kind'] | 'now', string> = { entry: 'entry', stop: 'red-text', next: 'text-primary', later: 'text-secondary', ends: 'amber', now: 'text-primary' }

export function PlanChart({ goal, bars, lines, mark }: { goal: GoalView; bars: readonly Bar[]; lines: readonly PlanLine[]; mark: number | null }) {
  const box = useRef<HTMLDivElement>(null)
  const [{ w, h }, setSize] = useState({ w: 0, h: 0 })
  usePainted()
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const hollow = getComputedStyle(document.documentElement).getPropertyValue('--candles-up').trim() === 'hollow'
  const plot = Math.max(60, w - RIGHT)
  // The plan's own days and two weeks before it, as many as fit at a width that still reads, and room ahead of the last.
  const fits = Math.floor(plot / 5)
  const begun = bars.findIndex((b) => b.t >= Date.parse(goal.plan!.startedAt))
  const wanted = begun < 0 ? 30 : bars.length - begun + 14
  const shown = bars.slice(-Math.max(20, Math.min(wanted, Math.floor(fits * 0.86))))
  const slots = Math.ceil(shown.length * 1.16)
  const slot = plot / slots
  const x = (i: number) => (i + 0.5) * slot
  const span = (shown[1]?.t ?? 1) - (shown[0]?.t ?? 0) || 1
  const col = (iso: string) => Math.max(0, Math.min(shown.length - 1, Math.floor((Date.parse(iso) - (shown[0]?.t ?? 0)) / span)))

  // A later step far away would flatten the candles, so it stays off the chart and in the list.
  const near = lines.filter((l) => l.kind !== 'later')
  const base = [...shown.flatMap((b) => [b.h, b.l]), ...near.map((l) => l.price), ...(mark ? [mark] : [])]
  const reach = Math.max(...base) - Math.min(...base)
  const drawn = lines.filter((l) => l.kind !== 'later' || (l.price < Math.max(...base) + reach * 0.25 && l.price > Math.min(...base) - reach * 0.25))
  const all = [...base, ...drawn.map((l) => l.price)]
  const [lo, hi] = [Math.min(...all), Math.max(...all)]
  const y = (v: number) => TOP + 6 + (1 - (v - lo) / (hi - lo || 1)) * Math.max(10, h - TOP - BOTTOM - 12)

  const steps = goal.nodes.filter((n) => n.step)
  const did = steps.flatMap((n, i) => (n.step!.ran && Date.parse(n.step!.ran.at) >= (shown[0]?.t ?? 0) ? [{ n: i + 1, i: col(n.step!.ran.at) }] : []))
  const first = did[0]?.i ?? 0
  const last = shown.length - 1
  const tags = [...drawn.map((l) => ({ kind: l.kind as PlanLine['kind'] | 'now', label: l.label, price: l.price })), ...(mark ? [{ kind: 'now' as const, label: 'Now', price: mark }] : [])]
  const at = spread(tags.map((t) => y(t.price)), GAP, TOP, h - BOTTOM - 4)
  const long = goal.plan!.side === 'long'
  const every = Math.max(1, Math.ceil(76 / slot))
  return (
    <div ref={box} className="plan-chart" role="img" aria-label={`${goal.plan!.coin} since ${dayText(goal.plan!.startedAt)}. ${tags.map((t) => `${t.label} ${px(t.price)}`).join(', ')}.`}>
      {w > 0 && shown.length > 1 && (
        <svg aria-hidden="true">
          {shown.map((b, i) =>
            (last - i) % every === 0 && x(i) > 20 ? (
              <text key={b.t} x={x(i)} y={h - 8} textAnchor="middle">
                {dayText(new Date(b.t).toISOString())}
              </text>
            ) : null,
          )}
          {drawn.map((l) => (
            <line key={`${l.kind}${l.label}${l.price}`} x1={l.kind === 'ends' ? 0 : l.kind === 'entry' || l.kind === 'stop' ? x(first) : x(last)} x2={plot} y1={y(l.price)} y2={y(l.price)} strokeWidth={l.kind === 'later' ? 1 : 1.4} strokeDasharray={l.kind === 'entry' || l.kind === 'stop' ? undefined : '4 4'} style={{ stroke: `var(--color-${INK[l.kind]})` }} />
          ))}
          {shown.map((b, i) => {
            const c = b.c >= b.o ? 'green' : 'red'
            const body = Math.max(2, slot * 0.62)
            const [t, d] = [y(Math.max(b.o, b.c)), y(Math.min(b.o, b.c))]
            return (
              <g key={b.t} className={`stroke-${c}`}>
                <line x1={x(i)} x2={x(i)} y1={y(b.h)} y2={y(b.l)} />
                <rect x={x(i) - body / 2} y={t} width={body} height={Math.max(1, d - t)} className={c === 'green' && hollow ? 'fill-panel' : `fill-${c}`} />
              </g>
            )
          })}
          {did.map((s, k) => {
            const b = shown[s.i]!
            const twice = did.slice(0, k).filter((o) => o.i === s.i).length
            const cy = (long ? y(b.l) + 14 : y(b.h) - 14) + (long ? 18 : -18) * twice
            return (
              <g key={s.n}>
                <circle cx={x(s.i)} cy={cy} r="8" className="fill-text-primary" />
                <text x={x(s.i)} y={cy + 4} textAnchor="middle" className="plan-chart-n">
                  {s.n}
                </text>
              </g>
            )
          })}
          {tags.map((t, i) => (
            <g key={`${t.kind}${t.label}${t.price}`} style={{ fill: `var(--color-${INK[t.kind]})` }}>
              {Math.abs(at[i]! - y(t.price)) > 2 && <line x1={plot} x2={plot + 8} y1={y(t.price)} y2={at[i]} style={{ stroke: `var(--color-${INK[t.kind]})` }} />}
              <text x={plot + 12} y={at[i]! + 4} className={`plan-chart-tag ${t.kind === 'now' ? 'font-semibold' : ''}`}>
                {t.label}
              </text>
              <text x={w - 2} y={at[i]! + 4} textAnchor="end" className={`plan-chart-tag ${t.kind === 'now' ? 'font-semibold' : ''}`}>
                {px(Number(t.price.toPrecision(5)))}
              </text>
            </g>
          ))}
        </svg>
      )}
    </div>
  )
}
