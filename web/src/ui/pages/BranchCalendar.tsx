import { useEffect, useMemo, useState } from 'react'
import { EmptyBlock, ErrorBlock, Panel, PanelBody, PanelHeader, SkeletonRows, StatCell } from '../components'
import { errText } from '../../lib/api'
import { dayText, fmt, pct, signClass, usd, usdCompact } from '../../lib/num'
import { dayCells, flatFrom, heat, listCalendar, MONTHS, monthWeeks, runCalendar, windowMonths, yearRows, type CalendarOption, type CalendarRun } from '../../lib/calendar'

// Branch calendar: one branch replayed January 2025 to today (src/branches/calendar.ts), laid out as a month
// table (years down, months across, the year compounded at the end) and, under it, the days of the month picked in it.

const pct1 = (n: number) => pct(n, 1)
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const monthName = (m: string) => `${MONTHS[+m.slice(5, 7) - 1]} ${m.slice(0, 4)}`

function MonthTable({ run, month, onPick }: { run: CalendarRun; month: string; onPick: (m: string) => void }) {
  const rows = yearRows(run.monthly, run.from, run.to)
  return (
    <div className="@container flex flex-col gap-3 tabular">
      {rows.map((r) => (
        <div key={r.year} className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between text-sm">
            <h3 className="m-0 text-sm font-medium text-text-primary">{r.year}</h3>
            <span>
              <span className="text-text-secondary">Year </span>
              <span className={signClass(r.totalPct)}>{r.totalPct === undefined ? '—' : pct1(r.totalPct)}</span>
            </span>
          </div>
          <div className="grid grid-cols-4 @[840px]:grid-cols-12 gap-px bg-border border border-border">
            {r.months.map((v, i) => {
              const key = `${r.year}-${String(i + 1).padStart(2, '0')}`
              const picked = key === month
              return (
                <div key={key} className="bg-panel">
                  <button
                    type="button"
                    disabled={v === undefined}
                    aria-pressed={picked}
                    onClick={() => onPick(key)}
                    className={`w-full min-h-[52px] px-2 py-1 flex flex-col items-start text-xs ${v === undefined ? 'text-text-disabled' : 'text-text-primary'} ${picked ? 'outline outline-2 outline-text-primary -outline-offset-2' : ''}`}
                    style={{ background: heat(v, 30) }}
                  >
                    <span className={v === undefined ? '' : 'text-text-muted'}>{MONTHS[i]}</span>
                    <span>{v === undefined ? '—' : pct1(v)}</span>
                  </button>
                </div>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}

function DayGrid({ run, month }: { run: CalendarRun; month: string }) {
  const days = useMemo(() => dayCells(run), [run])
  const moves = useMemo(() => new Map(run.moves.map((m) => [m.date, run.config.schedule?.[m.step]?.note ?? 'Move'])), [run])
  const weeks = monthWeeks(month)
  return (
    <div className="grid grid-cols-7 gap-px bg-border border border-border text-xs tabular">
      {WEEKDAYS.map((d) => (
        <div key={d} className="bg-panel px-2 py-1 text-text-secondary">
          {d}
        </div>
      ))}
      {weeks.flat().map((date, i) => {
        const c = date ? days.get(date) : undefined
        const move = date ? moves.get(date) : undefined
        return (
          <div key={date ?? `pad-${i}`} className="bg-panel min-h-[58px] min-w-0 px-1 sm:px-2 py-1 flex flex-col gap-1" style={{ backgroundImage: c ? `linear-gradient(${heat(c.returnPct, 8)}, ${heat(c.returnPct, 8)})` : undefined }} title={move}>
            {date && (
              <>
                <div className="flex items-center justify-between">
                  <span className={c ? 'text-text-muted' : 'text-text-disabled'}>{+date.slice(8)}</span>
                  {move && <span className="h-2 w-2 rounded-full bg-text-primary" />}
                </div>
                {c && (
                  <>
                    <span className="text-text-primary">{c.returnPct === undefined ? 'start' : pct1(c.returnPct)}</span>
                    <span className="text-text-muted hidden sm:block">{usdCompact(c.valueUsd)}</span>
                  </>
                )}
              </>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function BranchCalendar() {
  const [options, setOptions] = useState<CalendarOption[] | null>(null)
  const [id, setId] = useState<string>('')
  const [run, setRun] = useState<CalendarRun | null>(null)
  const [month, setMonth] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    listCalendar()
      .then((o) => {
        setOptions(o)
        setId((cur) => cur || o[0]?.id || '')
      })
      .catch((e) => setError(errText(e)))
  }, [])

  useEffect(() => {
    if (!id) return
    let live = true
    setLoading(true)
    setError(null)
    runCalendar(id)
      .then((r) => {
        if (!live) return
        setRun(r)
        // Open on the last month the run reached.
        const reached = r.equity.length ? new Date(r.equity.at(-1)!.ts).toISOString().slice(0, 7) : r.from.slice(0, 7)
        setMonth(reached)
      })
      .catch((e) => live && setError(errText(e)))
      .finally(() => live && setLoading(false))
    return () => {
      live = false
    }
  }, [id, attempt])

  const months = run ? windowMonths(run.from, run.to) : []
  const reached = run?.equity.length ? new Date(run.equity.at(-1)!.ts).toISOString().slice(0, 10) : null
  const flat = run ? flatFrom(run) : null
  const btcPct = run && run.btc.length > 1 ? (run.btc.at(-1)!.value / run.btc[0]!.value - 1) * 100 : undefined
  const totalPct = run ? (run.stats.twrPct ?? (run.stats.finalValue / run.config.initialCapitalUsd - 1) * 100) : undefined
  const at = months.indexOf(month)

  return (
    <Panel>
      <PanelHeader title="Calendar">
        {options && options.length > 0 && (
          <select className="min-w-0 max-w-full" value={id} onChange={(e) => setId(e.target.value)} aria-label="Branch" disabled={loading}>
            {(['backtest', 'saved'] as const).map((s) => {
              const group = options.filter((o) => o.source === s)
              return group.length ? (
                <optgroup key={s} label={s === 'backtest' ? '2025 backtest' : 'Saved'}>
                  {group.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </optgroup>
              ) : null
            })}
          </select>
        )}
      </PanelHeader>
      <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-3">
        {error && <ErrorBlock message={error} onRetry={id ? () => setAttempt((n) => n + 1) : undefined} />}
        {options && options.length === 0 && <EmptyBlock label="No branches to show." />}
        {(loading || (!run && !error && options?.length !== 0)) && <SkeletonRows rows={5} />}
        {run && !loading && (
          <>
            <div className="text-xs text-text-secondary">
              {monthName(run.from)} to {monthName(run.to)}{reached && reached < run.to ? `, replayed to ${dayText(reached)}` : ''}. Starts {dayText(run.config.startDate)} with {usd(run.config.initialCapitalUsd)}
              {flat && `. All in USDC from ${dayText(flat)}, flat after that`}
            </div>
            <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
              <StatCell label="Final">{usd(run.stats.finalValue)}</StatCell>
              <StatCell label="Return">
                <span className={signClass(totalPct)}>{totalPct === undefined ? '—' : pct1(totalPct)}</span>
              </StatCell>
              <StatCell label="Deepest drop">{pct1(-run.stats.maxDrawdownPct)}</StatCell>
              <StatCell label="BTC held">
                <span className={signClass(btcPct)}>{btcPct === undefined ? '—' : pct1(btcPct)}</span>
              </StatCell>
              <StatCell label="Longest below a high">{fmt(run.stats.longestDrawdownDays, 0)} days</StatCell>
            </div>
            <MonthTable run={run} month={month} onPick={setMonth} />
            {month && (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between text-sm">
                  <button type="button" className="w-11 h-11 inline-flex items-center justify-center text-lg text-text-secondary hover:text-text-primary disabled:opacity-30" disabled={at <= 0} onClick={() => setMonth(months[at - 1]!)} aria-label="Previous month">
                    ‹
                  </button>
                  <h3 className="m-0 text-sm font-medium text-text-primary" aria-live="polite">{monthName(month)}</h3>
                  <button type="button" className="w-11 h-11 inline-flex items-center justify-center text-lg text-text-secondary hover:text-text-primary disabled:opacity-30" disabled={at < 0 || at >= months.length - 1} onClick={() => setMonth(months[at + 1]!)} aria-label="Next month">
                    ›
                  </button>
                </div>
                <DayGrid run={run} month={month} />
                {run.moves.some((m) => m.date.startsWith(month)) && (
                  <ul className="flex flex-col gap-1 text-xs text-text-secondary">
                    {run.moves
                      .filter((m) => m.date.startsWith(month))
                      .map((m) => (
                        <li key={m.step}>
                          <span className="tabular text-text-primary">{dayText(m.date)}</span> {run.config.schedule?.[m.step]?.note ?? 'Move'}, {usd(m.valueUsd)}
                        </li>
                      ))}
                  </ul>
                )}
              </div>
            )}
            {run.notes.length > 0 && (
              <ul className="flex flex-col gap-1 text-xs text-text-secondary list-disc pl-4">
                {run.notes.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
            )}
          </>
        )}
      </PanelBody>
    </Panel>
  )
}
