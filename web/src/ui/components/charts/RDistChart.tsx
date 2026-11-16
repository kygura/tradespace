import { Bar, BarChart, Cell, LabelList, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { RBucket } from '../../../lib/perf'
import { HowToRead, type Term } from '../HowToRead'

// R-multiple distribution: how many closed trades landed in each R range. Recharts, styled as hypertrade's
// equity and drawdown charts (token colours, 12px secondary ticks, panel tooltip).

const TERMS: readonly Term[] = [
  ['R', 'a trade’s result divided by what it risked at its stop. −1R is a full stop-out, +2R made twice the risk.'],
  ['Bars', 'the number of closed trades whose R fell in that range. Red ranges are losses, green are wins; the count is printed on each bar.'],
  ['< −2 and ≥ 3', 'the open-ended ranges: losses beyond two stops (a stop that slipped or was moved) and wins of three risks or more.'],
]

/** How to read the R distribution. The page renders it under the chart. */
export function RDistGuide({ className }: { className?: string }) {
  return (
    <HowToRead terms={TERMS} className={className}>
      Closed trades counted by their R multiple. Losses should pile up at −1 to 0, not beyond it; what the wins reach on the right is what pays
      for them. Trades logged without a stop have no R and are left out.
    </HowToRead>
  )
}

export function RDistChart({ buckets, height = 220 }: { buckets: RBucket[]; height?: number }) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={buckets} margin={{ top: 18, right: 8, left: 8, bottom: 4 }}>
        <XAxis dataKey="label" tick={{ fontSize: 12, fill: 'var(--color-text-secondary)' }} stroke="var(--color-border)" interval={0} />
        <YAxis allowDecimals={false} tick={{ fontSize: 12, fill: 'var(--color-text-secondary)' }} stroke="var(--color-border)" width={32} />
        <Tooltip
          cursor={{ fill: 'var(--color-hover)' }}
          formatter={(v: number) => [`${v} trade${v === 1 ? '' : 's'}`, 'Count']}
          labelFormatter={(l: string) => `${l} R`}
          contentStyle={{ background: 'var(--color-panel)', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-control)', fontSize: 13 }}
        />
        <Bar dataKey="count" isAnimationActive={false}>
          {buckets.map((b) => (
            <Cell key={b.label} fill={b.loss ? 'var(--color-red)' : 'var(--color-green)'} />
          ))}
          <LabelList dataKey="count" position="top" style={{ fontSize: 12, fill: 'var(--color-text-secondary)' }} />
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  )
}
