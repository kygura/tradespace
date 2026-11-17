import { ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { usd, usdCompact } from '../../../lib/num'
import { curveRows, type SimResult } from '../../../lib/sim'
import { fmtChartDate } from './EquityChart'

// A simulated path against holding BTC and holding USDC from the same start (hypertrade's EquityChart with its
// benchmarks, without the fan). Dotted verticals mark the scheduled moves.

export function PathChart({ result, height = 240 }: { result: SimResult; height?: number }) {
  const rows = curveRows(result)
  return (
    <div>
      <div className="flex items-center gap-4 text-xs text-text-secondary mb-1.5">
        <span className="flex items-center gap-1">
          <span style={{ color: 'var(--color-equity)' }}>—</span> Path
        </span>
        <span className="flex items-center gap-1">
          <span style={{ color: 'var(--color-bench-btc)' }}>—</span> Hold BTC
        </span>
        <span className="flex items-center gap-1">
          <span style={{ color: 'var(--color-bench-usdc)' }}>┄</span> Hold USDC
        </span>
      </div>
      <ResponsiveContainer width="100%" height={height}>
        <ComposedChart data={rows} margin={{ top: 4, right: 8, left: 8, bottom: 4 }}>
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
            formatter={(v: number, name: string) => [usd(v), name === 'value' ? 'Path' : name === 'btc' ? 'Hold BTC' : 'Hold USDC']}
            contentStyle={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', fontSize: 12 }}
          />
          {(result.moves ?? []).map((m) => (
            <ReferenceLine key={m.step} x={Date.parse(m.date)} stroke="var(--color-border-strong, var(--color-border))" strokeDasharray="2 3" />
          ))}
          <Line dataKey="usdc" stroke="var(--color-bench-usdc)" strokeDasharray="4 3" strokeWidth={1} dot={false} isAnimationActive={false} />
          <Line dataKey="btc" stroke="var(--color-bench-btc)" strokeWidth={1} dot={false} isAnimationActive={false} />
          <Line dataKey="value" stroke="var(--color-equity)" strokeWidth={1.5} dot={false} isAnimationActive={false} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  )
}
