import { ComposedChart, Line, ReferenceArea, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { usd, usdCompact } from '../../../lib/num'
import { gapRows, type LiquidityRun } from '../../../lib/liquidity'
import { fmtChartDate } from './EquityChart'

// The account marked to market against the account that traded through real volume. The shaded spans are the days the
// entry and the exit took.

export function GapChart({ run, height = 240 }: { run: LiquidityRun; height?: number }) {
  const spans = [run.real?.entry, run.real?.exit].filter((s) => !!s)
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-4 text-xs text-text-secondary mb-1.5">
        <span className="flex items-center gap-1">
          <span style={{ color: 'var(--color-bench-btc)' }}>┄</span> On paper
        </span>
        <span className="flex items-center gap-1">
          <span style={{ color: 'var(--color-equity)' }}>—</span> Through real volume
        </span>
        <span>Shaded: getting in and out</span>
      </div>
      <ResponsiveContainer width="100%" height={height}>
        <ComposedChart data={gapRows(run)} margin={{ top: 4, right: 8, left: 8, bottom: 4 }}>
          <XAxis
            dataKey="ts"
            type="number"
            domain={['dataMin', 'dataMax']}
            scale="time"
            tickFormatter={fmtChartDate}
            tick={{ fontSize: 13, fill: 'var(--color-text-secondary)' }}
            stroke="var(--color-border)"
          />
          <YAxis domain={['auto', 'auto']} tickFormatter={usdCompact} tick={{ fontSize: 13, fill: 'var(--color-text-secondary)' }} stroke="var(--color-border)" width={64} />
          <Tooltip
            labelFormatter={(ts) => new Date(Number(ts)).toISOString().slice(0, 10)}
            formatter={(v: number, name: string) => [usd(v), name === 'paper' ? 'On paper' : 'Through real volume']}
            contentStyle={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', fontSize: 12 }}
          />
          {spans.map((s) => (
            <ReferenceArea key={s.from} x1={Date.parse(s.from)} x2={Date.parse(s.to)} fill="var(--color-text-secondary)" fillOpacity={0.12} />
          ))}
          <Line dataKey="paper" stroke="var(--color-bench-btc)" strokeDasharray="4 3" strokeWidth={1} dot={false} isAnimationActive={false} />
          <Line dataKey="real" stroke="var(--color-equity)" strokeWidth={1.5} dot={false} isAnimationActive={false} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  )
}
