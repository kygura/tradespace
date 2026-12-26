import { useEffect, useId, useRef, useState } from 'react'
import { ticks, type Point } from '../../../lib/perf'

// Curve: one line over time against a base, green above it and red below, with dashed marks such as a limit. The cursor,
// a finger or the arrow keys read a point.

export interface Mark {
  value: number
  label: string
  tone: 'warn' | 'down' | 'up'
}
const TONE = { warn: 'amber', down: 'red-text', up: 'green-text' } as const
const TOP = 12
const BOTTOM = 26

export function Curve({ points, base = 0, format, marks = [], label, tall = false }: { points: readonly Point[]; base?: number; format: (n: number) => string; marks?: readonly Mark[]; label: string; tall?: boolean }) {
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [at, setAt] = useState<number | null>(null)
  const id = useId()
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const { w, h } = size
  const values = [...points.map((p) => p.value), base, ...marks.map((m) => m.value)]
  const lo0 = Math.min(...values)
  const hi0 = Math.max(...values)
  const pad = (hi0 - lo0 || Math.abs(base) * 0.01 || 1) * 0.06
  const [lo, hi] = [lo0 - pad, hi0 + pad]
  const steps = ticks(lo, hi, Math.max(3, Math.min(8, Math.floor(h / 46))))
  // Room at the right for the longest figure on the scale.
  const RIGHT = Math.max(58, ...steps.map((t) => format(t).length * 7 + 14))
  const from = points[0]?.ts ?? 0
  const span = (points[points.length - 1]?.ts ?? 1) - from || 1
  const plot = Math.max(10, w - 12 - RIGHT)
  const x = (ts: number) => 12 + ((ts - from) / span) * plot
  const y = (v: number) => TOP + (1 - (v - lo) / (hi - lo)) * Math.max(10, h - TOP - BOTTOM)
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(p.ts).toFixed(1)} ${y(p.value).toFixed(1)}`).join('')
  const area = points.length ? `${line}L${x(points[points.length - 1]!.ts).toFixed(1)} ${y(base).toFixed(1)}L12 ${y(base).toFixed(1)}Z` : ''
  const day = (ts: number) => new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
  const count = Math.max(2, Math.min(6, Math.floor(plot / 110)))
  const dates = Array.from({ length: count }, (_, i) => from + (span * (i + 0.5)) / count)
  const p = at != null ? points[at] : null

  const nearest = (clientX: number) => {
    const left = box.current!.getBoundingClientRect().left
    const ts = from + ((clientX - left - 12) / plot) * span
    let best = 0
    points.forEach((q, i) => {
      if (Math.abs(q.ts - ts) < Math.abs(points[best]!.ts - ts)) best = i
    })
    setAt(best)
  }
  return (
    <div
      ref={box}
      className="curve"
      style={tall ? { minHeight: 300 } : undefined}
      tabIndex={0}
      role="slider"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={points.length - 1}
      aria-valuenow={at ?? points.length - 1}
      aria-valuetext={points.length ? `${day((p ?? points[points.length - 1]!).ts)}: ${format((p ?? points[points.length - 1]!).value)}` : undefined}
      onPointerMove={(e) => nearest(e.clientX)}
      onPointerDown={(e) => nearest(e.clientX)}
      onPointerLeave={() => setAt(null)}
      onBlur={() => setAt(null)}
      onKeyDown={(e) => {
        const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
        if (!step) return
        e.preventDefault()
        setAt((i) => Math.max(0, Math.min(points.length - 1, (i ?? points.length - 1) + step)))
      }}
    >
      {w > 0 && (
        <svg aria-hidden="true">
          <defs>
            <clipPath id={`${id}u`}>
              <rect x="0" y="0" width={w} height={Math.max(0, y(base))} />
            </clipPath>
            <clipPath id={`${id}d`}>
              <rect x="0" y={y(base)} width={w} height={Math.max(0, h - y(base))} />
            </clipPath>
          </defs>
          {steps.map((t) => (
            <g key={t}>
              <line x1="12" x2={12 + plot} y1={y(t)} y2={y(t)} className="stroke-border" />
              <text x={w - RIGHT + 8} y={y(t) + 4}>
                {format(t)}
              </text>
            </g>
          ))}
          {dates.map((d) => (
            <text key={d} x={x(d)} y={h - 8} textAnchor="middle">
              {day(d)}
            </text>
          ))}
          {(['u', 'd'] as const).map((k) => (
            <g key={k} clipPath={`url(#${id}${k})`}>
              <path d={area} className={k === 'u' ? 'fill-green-wash' : 'fill-red-wash'} />
              <path d={line} fill="none" strokeWidth="1.6" strokeLinejoin="round" className={k === 'u' ? 'stroke-green-text' : 'stroke-red-text'} />
            </g>
          ))}
          {marks.map((m) => (
            <g key={m.label}>
              <line x1="12" x2={12 + plot} y1={y(m.value)} y2={y(m.value)} strokeDasharray="4 4" style={{ stroke: `var(--color-${TONE[m.tone]})` }} />
              <text x="20" y={y(m.value) - 6} style={{ fill: `var(--color-${TONE[m.tone]})`, fontWeight: 600 }}>
                {m.label}
              </text>
            </g>
          ))}
          {p && (
            <>
              <line x1={x(p.ts)} x2={x(p.ts)} y1={TOP} y2={h - BOTTOM} className="stroke-border-strong" />
              <circle cx={x(p.ts)} cy={y(p.value)} r="3.5" className="fill-text-primary" />
            </>
          )}
        </svg>
      )}
      {p && (
        <div className="curve-read" style={x(p.ts) > w / 2 ? { left: 20 } : { right: RIGHT + 8 }}>
          <span className="text-text-secondary">{day(p.ts)}</span> <b className="font-semibold">{format(p.value)}</b>
        </div>
      )}
    </div>
  )
}
