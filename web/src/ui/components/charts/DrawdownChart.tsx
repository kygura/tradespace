import { Area, AreaChart, ReferenceDot, ResponsiveContainer, XAxis, YAxis } from 'recharts'
import { drawdown, type Point } from '../../../lib/perf'
import { fmtChartDate } from './theme'

// Ported from hypertrade (src/ui/components/branches/DrawdownChart.tsx); the
// drawdown series comes from lib/perf.ts.

// Drawdown panel chart — docs/design/README.md §9.2. Values <= 0, 0 sits naturally at
// the top since it's the greatest value on the axis. Worst point gets a
// small square ReferenceDot; the header's "MAX DD −x%" line is drawn by
// the caller from the branch's own stats.maxDrawdownPct, not recomputed here.

export function DrawdownChart({ equity, height = 120 }: { equity: Point[]; height?: number }) {
  const data = drawdown(equity)
  if (data.length === 0) return null

  let worst = 0
  for (let i = 1; i < data.length; i++) if (data[i]!.value < data[worst]!.value) worst = i

  return (
    <ResponsiveContainer width="100%" height={height}>
      <AreaChart data={data} margin={{ top: 4, right: 8, left: 8, bottom: 4 }}>
        <XAxis
          dataKey="ts"
          type="number"
          domain={['dataMin', 'dataMax']}
          scale="time"
          tickFormatter={fmtChartDate}
          tick={{ fontSize: 12, fill: 'var(--color-text-secondary)' }}
          stroke="var(--color-border)"
        />
        <YAxis
          domain={['dataMin', 0]}
          tickFormatter={(v: number) => `${v.toFixed(1)}%`}
          tick={{ fontSize: 12, fill: 'var(--color-text-secondary)' }}
          stroke="var(--color-border)"
          width={64}
        />
        <Area
          dataKey="value"
          type="stepAfter"
          stroke="var(--color-drawdown-line)"
          strokeWidth={1}
          fill="var(--color-drawdown-fill)"
          dot={false}
          isAnimationActive={false}
        />
        <ReferenceDot
          x={data[worst]!.ts}
          y={data[worst]!.value}
          r={2}
          shape={(props: { cx?: number; cy?: number }) => (
            <rect x={(props.cx ?? 0) - 1} y={(props.cy ?? 0) - 1} width={2} height={2} fill="var(--color-drawdown-line)" />
          )}
        />
      </AreaChart>
    </ResponsiveContainer>
  )
}
