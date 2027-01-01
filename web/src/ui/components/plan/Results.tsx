// The Journal's pictures of the closed trades: six figures, the running result, the month by day, what made it and the
// figures behind them.
import { useMemo, useState } from 'react'
import { casesApi } from '../../../lib/api'
import { useVisiblePoll } from '../../../lib/hooks'
import { AsyncBody, EmptyBlock, Meter, Panel, PanelBody, PanelHeader, Segmented, Tabs } from '..'
import { dayText, fmt, rMult, signClass, usdSigned } from '../../../lib/num'
import { belowPeak, byCoin, byDay, byHold, byNote, bySession, bySide, byWeekday, closedRows, ENOUGH_TRADES, lastDays, monthDays, perfStats, rBuckets, rCurve, type Group } from '../../../lib/perf'
import { oneOf, useSaved } from '../../../lib/saved'
import type { DeskState, Row } from '../../../lib/types'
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
  const few = s.closed < ENOUGH_TRADES
  const rate = (name: string, value: string, note: string, bar?: number) => (few ? <Kpi name={name} value="Needs more trades" tone="kpi-few" note={`${s.closed} of ${ENOUGH_TRADES}`} /> : <Kpi name={name} value={value} note={note} bar={bar} />)
  return (
    <dl className="kpis">
      <Kpi name="Net result" value={rMult(s.totalR, 1)} tone={signClass(s.totalR)} note={`${s.closed} closed ${s.closed === 1 ? 'trade' : 'trades'}`} />
      {rate('Win rate', `${fmt(s.winRate, 0)}%`, `${s.wins} won, ${s.losses} lost`, (s.winRate ?? 0) / 100)}
      <Kpi name="Average win" value={rMult(s.avgWinR, 1)} tone={signClass(s.avgWinR)} note={s.avgWinR != null ? `best ${rMult(Math.max(...rs), 1)}` : 'no win yet'} />
      <Kpi name="Average loss" value={rMult(s.avgLossR, 1)} tone={signClass(s.avgLossR)} note={s.avgLossR != null ? `worst ${rMult(Math.min(...rs), 1)}` : 'no loss yet'} />
      {rate('Profit factor', s.profitFactor == null ? 'No loss yet' : fmt(s.profitFactor, 1), 'won for each 1 lost')}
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
  const [by, setBy] = useState<'coin' | 'setup' | 'tf' | 'day' | 'side' | 'hold' | 'session'>('coin')
  const written = useWritten()
  const days = useMemo(() => byDay(state.rows, (r) => r.realized_r), [state.rows])
  const today = new Date(now)
  const month = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - back, 1))
  const cells = monthDays(month.getUTCFullYear(), month.getUTCMonth())
  const total = cells.reduce((t, d) => t + (d ? (days.get(d) ?? 0) : 0), 0)
  const first = [...days.keys()].sort()[0]
  const name = month.toLocaleDateString('en-US', { month: 'long', ...(back > 11 ? { year: 'numeric' } : {}), timeZone: 'UTC' })
  const bars = (groups: () => Group[], order?: boolean) => () => <Bars key={by} groups={groups()} order={order} />
  const noted = (of: (w: Written) => Group[]) => () => (
    <AsyncBody loading={written.loading} data={written.data} error={written.error} onRetry={written.refetch} rows={3}>
      {(w) => <Bars key={by} groups={of(w)} order />}
    </AsyncBody>
  )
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
              <span key={d} data-day={d} data-r={r == null || r === 0 ? undefined : r > 0 ? 'up' : 'down'} {...(r != null ? { role: 'img', 'aria-label': `${dayText(d, now)}: ${rMult(r)}`, title: `${dayText(d, now)}: ${rMult(r)}` } : { title: dayText(d, now) })}>
                <span>{Number(d.slice(8))}</span>
                {r != null && <b>{rMult(r, 1).replace('R', '')}</b>}
              </span>
            )
          })}
        </div>
      </PanelBody>
      <div className="made border-t border-border">
        <Tabs
          label="What made it"
          value={by}
          onChange={setBy}
          tabs={[
            { id: 'coin', label: 'Coin', body: bars(() => byCoin(state.rows)) },
            { id: 'setup', label: 'Setup', body: noted((w) => byNote(state.rows, w.setup)) },
            { id: 'tf', label: 'Time frame', body: noted((w) => byNote(state.rows, w.tf)) },
            { id: 'day', label: 'Weekday', body: bars(() => byWeekday(state.rows), true) },
            { id: 'side', label: 'Side', body: bars(() => bySide(state.rows), true) },
            { id: 'hold', label: 'Hold time', body: bars(() => byHold(state.rows), true) },
            { id: 'session', label: 'Session', body: bars(() => bySession(state.rows), true) },
          ]}
        />
      </div>
    </Panel>
  )
}

type Written = { setup: (r: Row) => string | null; tf: (r: Row) => string | null | undefined }

/** The setup and the time frame of a trade, from the trade record: the desk writes them down with the idea, he never does. */
function useWritten() {
  const q = useVisiblePoll(() => casesApi.list({ taken: 'real', limit: 200 }), 300_000)
  const data = useMemo((): Written | null => {
    if (!q.data) return null
    const of = new Map(q.data.items.flatMap((c) => c.real.map((t) => [t.tradeId, c.inputs] as const)))
    const words = (x: string | null | undefined) => (x ? x.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) : null)
    return { setup: (r: Row) => words(of.get(r.id)?.setup), tf: (r: Row) => of.get(r.id)?.timeframe }
  }, [q.data])
  return { ...q, data }
}

/** The rest of the figures, and how many trades landed in each range of R. */
export function Figures({ state }: { state: DeskState }) {
  const s = useMemo(() => perfStats(state.rows), [state.rows])
  const buckets = useMemo(() => rBuckets(closedRows(state.rows).flatMap((r) => (r.realized_r != null ? [r.realized_r] : []))), [state.rows])
  const dip = useMemo(() => Math.min(0, ...belowPeak(rCurve(state.rows)).map((p) => p.value)), [state.rows])
  const most = Math.max(1, ...buckets.map((b) => b.count))
  const few = s.closed < ENOUGH_TRADES
  const trade = (r: Row | null) => (r ? `${r.pair} ${r.side}, ${r.realized_r != null ? rMult(r.realized_r, 1) : usdSigned(r.pnl_usd)}` : 'None')
  const rows: [string, string, string?][] = [
    ['Average for each trade', few ? 'Needs more trades' : rMult(s.expectancyR), few ? undefined : signClass(s.expectancyR)],
    ['Result in dollars', usdSigned(s.pnlUsd), signClass(s.pnlUsd)],
    ['Deepest drop from a high', rMult(dip, 1)],
    ['Most losses in a row', String(s.longestLosingStreak)],
    ['Best trade', trade(s.best)],
    ['Worst trade', trade(s.worst)],
    ...(s.withR < s.closed ? [['No stop, so no R', `${s.closed - s.withR} of ${s.closed}`] as [string, string]] : []),
  ]
  return (
    <div className="figures">
      <dl className="kv p-[var(--panel-pad)]">
        {rows.map(([k, v, tone]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd className={tone}>{v}</dd>
          </div>
        ))}
      </dl>
      <dl className="bars" aria-label="Trades by result">
        {buckets.map((b) => (
          <div key={b.label}>
            <dt>{b.label}R</dt>
            <dd>
              <span>{b.count > 0 && <i data-down={b.loss || undefined} style={{ width: `${(b.count / most) * 100}%` }} />}</span>
              <b>{b.count}</b>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

/** More groups than this fold: the best and the worst stay, the middle waits behind a button. */
const FOLD = 8

/** Best first, or in the order given when the order says something, as with weekdays. */
function Bars({ groups, order = false }: { groups: Group[]; order?: boolean }) {
  const list = groups.filter((g) => g.trades).sort((a, b) => (order ? 0 : b.totalR - a.totalR))
  const [all, setAll] = useState(false)
  if (!list.length) return <EmptyBlock label="No closed trades yet." />
  const most = Math.max(...list.map((g) => Math.abs(g.totalR)), 0.01)
  const shown = all || list.length <= FOLD ? list : [...list.slice(0, FOLD / 2), ...list.slice(-FOLD / 2)]
  return (
    <>
      <dl className="bars bars--made">
        {shown.map((g) => (
          <div key={g.key}>
            <dt>{g.key}</dt>
            <dd>
              <span>
                <i data-down={g.totalR < 0 || undefined} style={{ width: `${(Math.abs(g.totalR) / most) * 100}%` }} />
              </span>
              <small>{g.trades === 1 ? '1 trade' : `${g.trades} trades`}</small>
              <b className={signClass(g.totalR)}>{rMult(g.totalR, 1)}</b>
            </dd>
          </div>
        ))}
      </dl>
      {list.length > FOLD && (
        <div className="px-3 pb-3">
          <button type="button" className="link-btn text-sm" aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? 'Show best and worst' : `Show all ${list.length}`}
          </button>
        </div>
      )}
    </>
  )
}
