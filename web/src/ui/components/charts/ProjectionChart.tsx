import { Area, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { usd, usdCompact } from '../../../lib/num'
import { fanRows, type SimResult } from '../../../lib/sim'
import { fmtChartDate } from './EquityChart'

// The forward projection as a fan (hypertrade's FanChart, trimmed): the p10–p90 band, the p25–p75 band and the median,
// from the end of the replay. The dashed line is what has been put in by the horizon.

export function ProjectionChart({ mc, height = 200 }: { mc: NonNullable<SimResult['montecarlo']>; height?: number }) {
  const rows = fanRows(mc)
  return (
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
          formatter={(v: number | [number, number], name: string) =>
            Array.isArray(v) ? [`${usd(v[0])} – ${usd(v[1])}`, name === 'outer' ? 'p10–p90' : 'p25–p75'] : [usd(v), 'Median']
          }
          contentStyle={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', fontSize: 12 }}
        />
        {mc.summary && <ReferenceLine y={mc.summary.investedUsd} stroke="var(--color-bench-usdc)" strokeDasharray="4 3" />}
        <Area dataKey="outer" stroke="none" fill="var(--color-equity)" fillOpacity={0.08} isAnimationActive={false} />
        <Area dataKey="inner" stroke="none" fill="var(--color-equity)" fillOpacity={0.14} isAnimationActive={false} />
        <Line dataKey="median" stroke="var(--color-equity)" strokeWidth={1.5} dot={false} isAnimationActive={false} />
      </ComposedChart>
    </ResponsiveContainer>
  )
}
