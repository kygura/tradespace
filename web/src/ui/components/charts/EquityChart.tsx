import { ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { Point } from '../../../lib/perf'
import { usd, usdCompact } from '../../../lib/num'
import { HowToRead, type Term } from '../HowToRead'

// Ported from hypertrade (src/ui/components/charts/EquityChart.tsx).
// Equity curve — docs/design/README.md §9.1. One ComposedChart. Trimmed for
// the desk: no benchmarks and no forward fan; the dashed line is the
// starting balance, so the curve reads as above or below where it began.

const EQUITY_TERMS: readonly Term[] = [
  ['Solid line', 'the account value in USD after each closed trade: the starting size plus every closed trade’s P&L, in the order they closed.'],
  ['Dashed line', 'the starting size. Above it the closed trades have made money in total, below it they have lost.'],
  ['Vertical axis', 'value in USD.'],
  ['Horizontal axis', 'date of the close, as month/day (UTC).'],
]

/** How to read the equity chart. The page renders it under the chart. */
export function EquityGuide({ className }: { className?: string }) {
  return (
    <HowToRead terms={EQUITY_TERMS} className={className}>
      The account’s value after each closed trade, from the journal. Open trades and payouts are not in it, and a trade closed with no exit or
      result has no P&L to add.
    </HowToRead>
  )
}

export function fmtChartDate(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`
}

export function EquityChart({ equity, start, height = 300 }: { equity: Point[]; start: number; height?: number }) {
  return (
    <div>
      <div className="flex items-center gap-4 text-xs text-text-secondary mb-1.5">
        <span className="flex items-center gap-1">
          <span style={{ color: 'var(--color-equity)' }}>—</span> Equity
        </span>
        <span className="flex items-center gap-1">
          <span style={{ color: 'var(--color-bench-usdc)' }}>┄</span> Starting size
        </span>
      </div>
      <ResponsiveContainer width="100%" height={height}>
        <ComposedChart data={equity} margin={{ top: 4, right: 8, left: 8, bottom: 4 }}>
          <XAxis
            dataKey="ts"
            type="number"
            domain={['dataMin', 'dataMax']}
            scale="time"
            tickFormatter={fmtChartDate}
            tick={{ fontSize: 13, fill: 'var(--color-text-secondary)' }}
            stroke="var(--color-border)"
          />
          <YAxis
            domain={['auto', 'auto']}
            tickFormatter={usdCompact}
            tick={{ fontSize: 13, fill: 'var(--color-text-secondary)' }}
            stroke="var(--color-border)"
            width={64}
          />
          <Tooltip
            labelFormatter={(ts: number) => new Date(ts).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'}
            formatter={(v: number) => [usd(v), 'Equity']}
            contentStyle={{
              background: 'var(--color-panel)',
              border: '1px solid var(--color-border)',
              borderRadius: 'var(--radius-control)',
              fontSize: 14,
            }}
          />
          <ReferenceLine y={start} stroke="var(--color-bench-usdc)" strokeDasharray="4 3" />
          <Line dataKey="value" type="stepAfter" stroke="var(--color-equity)" strokeWidth={1.5} dot={false} isAnimationActive={false} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  )
}
