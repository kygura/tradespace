// The Journal's pictures of the closed trades: six figures, the running result, the month by day and what made it.
import { useMemo, useState } from 'react'
import { EmptyBlock, Meter, Panel, PanelBody, PanelHeader, Segmented, Tabs } from '..'
import { fmt, rMult, signClass } from '../../../lib/num'
import { belowPeak, byCoin, byDay, byWeekday, closedRows, lastDays, monthDays, perfStats, rCurve, type Group } from '../../../lib/perf'
import { oneOf, useSaved } from '../../../lib/saved'
import type { DeskState } from '../../../lib/types'
import { Curve } from '../charts/Curve'

const RANGES = ['7', '30', 'all'] as const
type Range = (typeof RANGES)[number]
export const RANGE_OPTIONS = [
  { value: '7' as const, label: '7D', title: 'Last 7 days' },
  { value: '30' as const, label: '30D', title: 'Last 30 days' },
  { value: 'all' as const, label: 'All', title: 'Everything' },
]
export const useRange = (key: string) => useSaved<Range>(key, '30', oneOf(RANGES))
export const daysOf = (r: Range) => (r === 'all' ? null : Number(r))

const Kpi = ({ name, value, tone, note, bar }: { name: string; value: string; tone?: string; note: string; bar?: number | null }) => (
  <div className="panel">
    <dt>{name}</dt>
    <dd>
      <b className={tone}>{value}</b>
      <small>{note}</small>
      {bar != null && <Meter tone="up" value={bar} label={name} />}
    </dd>
  </div>
)

export function Kpis({ state }: { state: DeskState }) {
  const closed = useMemo(() => closedRows(state.rows), [state.rows])
  const s = useMemo(() => perfStats(state.rows), [state.rows])
  const rs = closed.flatMap((r) => (r.realized_r != null ? [r.realized_r] : []))
  const kept = closed.filter((r) => !r.flags.length && !r.gate?.override).length
  return (
    <dl className="kpis">
      <Kpi name="Net result" value={rMult(s.totalR, 1)} tone={signClass(s.totalR)} note={`${s.closed} closed trades`} />
      <Kpi name="Win rate" value={s.winRate != null ? `${fmt(s.winRate, 0)}%` : '—'} note={`${s.wins} won, ${s.losses} lost`} bar={(s.winRate ?? 0) / 100} />
      <Kpi name="Average win" value={rMult(s.avgWinR, 1)} tone={signClass(s.avgWinR)} note={rs.length ? `best ${rMult(Math.max(...rs), 1)}` : 'no trade yet'} />
      <Kpi name="Average loss" value={rMult(s.avgLossR, 1)} tone={signClass(s.avgLossR)} note={rs.length ? `worst ${rMult(Math.min(...rs), 1)}` : 'no trade yet'} />
      <Kpi name="Profit factor" value={fmt(s.profitFactor, 1)} note="won for each 1 lost" />
      <Kpi name="Rules kept" value={s.closed ? `${fmt((kept / s.closed) * 100, 0)}%` : '—'} note={`${kept} of ${s.closed} trades`} bar={s.closed ? kept / s.closed : 0} />
    </dl>
  )
}

export function ResultCurve({ state, now }: { state: DeskState; now: number }) {
  const [what, setWhat] = useState<'r' | 'dd'>('r')
  const [range, setRange] = useRange('journal.range')
  const all = useMemo(() => rCurve(state.rows), [state.rows])
  const shown = lastDays(what === 'r' ? all : belowPeak(all), daysOf(range), now)
  const body = () => (shown.length > 1 ? <Curve points={shown} format={(n) => rMult(n, 1)} label={what === 'r' ? 'Result in R' : 'Drawdown in R'} /> : <EmptyBlock label="No closed trade with a stop yet." />)
  return (
    <Panel className="flex flex-col">
      <Tabs
        label="Result"
        value={what}
        onChange={setWhat}
        end={<Segmented label="Range" options={RANGE_OPTIONS} value={range} onChange={setRange} />}
        fill
        tabs={[
          { id: 'r', label: 'Result in R', body },
          { id: 'dd', label: 'Drawdown', body },
        ]}
      />
    </Panel>
  )
}

export function MonthPanel({ state, now }: { state: DeskState; now: number }) {
  const [back, setBack] = useState(0)
  const [by, setBy] = useState<'coin' | 'day'>('coin')
  const days = useMemo(() => byDay(state.rows, (r) => r.realized_r), [state.rows])
  const today = new Date(now)
  const month = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - back, 1))
  const cells = monthDays(month.getUTCFullYear(), month.getUTCMonth())
  const total = cells.reduce((t, d) => t + (d ? (days.get(d) ?? 0) : 0), 0)
  const first = [...days.keys()].sort()[0]
  const name = month.toLocaleDateString('en-US', { month: 'long', ...(back > 11 ? { year: 'numeric' } : {}), timeZone: 'UTC' })
  const bars = (groups: Group[], order?: boolean) => () => <Bars groups={groups} order={order} />
  return (
    <Panel className="flex flex-col">
      <PanelHeader title={name}>
        <span className={`font-semibold ${signClass(total)}`}>{rMult(total, 1)}</span>
        <span className="flex">
          <button type="button" className="step" aria-label="The month before" disabled={!first || first >= month.toISOString().slice(0, 10)} onClick={() => setBack((b) => b + 1)}>
            <span className="chev chev--left" aria-hidden="true" />
          </button>
          <button type="button" className="step" aria-label="The month after" disabled={back === 0} onClick={() => setBack((b) => b - 1)}>
            <span className="chev chev--right" aria-hidden="true" />
          </button>
        </span>
      </PanelHeader>
      <PanelBody className="p-[var(--panel-pad)]">
        <div className="cal" role="group" aria-label={`${name}, result by day`}>
          {cells.map((d, i) => {
            if (!d) return <span key={i} aria-hidden="true" />
            const r = days.get(d)
            return (
              <span key={d} data-day={d} data-r={r == null || r === 0 ? undefined : r > 0 ? 'up' : 'down'} title={r != null ? `${d}: ${rMult(r)}` : d}>
                {r != null ? rMult(r, 1).replace('R', '') : Number(d.slice(8))}
              </span>
            )
          })}
        </div>
      </PanelBody>
      <div className="border-t border-border">
        <Tabs
          label="What made it"
          value={by}
          onChange={setBy}
          tabs={[
            { id: 'coin', label: 'By coin', body: bars(byCoin(state.rows)) },
            { id: 'day', label: 'By weekday', body: bars(byWeekday(state.rows), true) },
          ]}
        />
      </div>
    </Panel>
  )
}

/** Best first, or in the order given when the order says something, as with weekdays. */
function Bars({ groups, order = false }: { groups: Group[]; order?: boolean }) {
  const list = groups.filter((g) => g.trades).sort((a, b) => (order ? 0 : b.totalR - a.totalR)).slice(0, 7)
  if (!list.length) return <EmptyBlock label="No closed trades yet." />
  const most = Math.max(...list.map((g) => Math.abs(g.totalR)), 0.01)
  return (
    <dl className="bars">
      {list.map((g) => (
        <div key={g.key}>
          <dt>{g.key}</dt>
          <dd>
            <span>
              <i data-down={g.totalR < 0 || undefined} style={{ width: `${(Math.abs(g.totalR) / most) * 100}%` }} />
            </span>
            <b className={signClass(g.totalR)}>{rMult(g.totalR, 1)}</b>
          </dd>
        </div>
      ))}
    </dl>
  )
}
