import { useEffect, useRef, useState } from 'react'
import { DataTable, EmptyBlock, ErrorBlock, HowToRead, Panel, PanelBody, PanelHeader, SkeletonRows, type Column, type Term } from '../components'
import { cycleApi, errText, type CycleFeed } from '../../lib/api'
import { CycleBoardView } from './CycleBoard'
import { fallText, labelRows, yearVol } from '../../lib/cycle'
import { dayText, fmt } from '../../lib/num'
import type { Cycle, CycleHistory } from '../../../../src/cycle/history.ts'

// Bitcoin's cycle on the Regime page (docs/cycle.md): where this fall is, beside each past one with its own figures.
// Facts only: no odds, and nothing here changes a score, a size or an order.

const TERMS: readonly Term[] = [
  ['Cycle high', 'an all-time high, by daily close, that stood for a year or more. The latest high counts as the current cycle however old it is.'],
  ['Low', 'the lowest daily close between that high and the next all-time high. For the current cycle it is only the lowest so far.'],
  ['Near the low', 'how many days closed within 25% above the low, and how many days after the low the last of them came.'],
  ['Volatility', 'how much the price moved over 30 days, as a yearly rate: 90 days before the low, on the day of the low, and 90 days after it.'],
  ['Phase', 'a fixed rule’s name for the trend and how stretched the price is, from daily closes. It describes the past weeks and forecasts nothing.'],
]

type Row = Cycle & { current: boolean }

function Two({ a, b }: { a: string; b: string }) {
  return (
    <>
      {a} <span className="text-text-secondary">{b}</span>
    </>
  )
}

/** Cents only where they matter: the first cycles traded at a few dollars. */
const dollars = (x: number) => '$' + fmt(x, x >= 1000 ? 0 : 2)
/** Always with its year: these days are years apart. */
const day = (iso: string) => dayText(iso, 0)

const COLS: Column<Row>[] = [
  { key: 'high', label: 'Cycle high', priority: 1, render: (c) => <Two a={day(c.high.date)} b={dollars(c.high.price)} /> },
  { key: 'fall', label: 'Fall', priority: 1, align: 'right', list: 'end', render: (c) => fallText(c.fall) },
  { key: 'low', label: 'Low', priority: 1, render: (c) => <Two a={day(c.low.date)} b={`${dollars(c.low.price)}${c.current ? ' so far' : ''}`} /> },
  { key: 'down', label: 'High to low', priority: 1, align: 'right', render: (c) => `${c.highToLow} days` },
  { key: 'near', label: 'Near the low', priority: 1, align: 'right', render: (c) => <Two a={`${c.nearLow.closes} days`} b={c.current ? 'so far' : `last on day ${c.nearLow.lastAfter}`} /> },
  { key: 'vol', label: 'Volatility before, at, after', priority: 1, align: 'right', render: (c) => [c.vol.before, c.vol.at, c.vol.after].map(yearVol).join(', ') },
  { key: 'back', label: 'Low to new high', priority: 1, align: 'right', render: (c) => (c.lowToNewHigh == null ? 'not yet' : `${c.lowToNewHigh} days`) },
]

/** Every fall from its high, laid over each other by days since the high. */
function Falls({ h }: { h: CycleHistory }) {
  // Drawn at the width it has, so its words keep the page's size.
  const box = useRef<HTMLDivElement>(null)
  const [W, setW] = useState(600)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setW(Math.max(260, el.clientWidth - 24)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const H = 240
  const pad = { l: 44, r: 20, t: 36, b: 20 }
  const endDay = (c: Cycle) => c.line[c.line.length - 1]![0]
  const days = Math.max(1, ...[...h.past, h.now].map(endDay))
  const x = (d: number) => pad.l + (d / days) * (W - pad.l - pad.r)
  const y = (f: number) => pad.t - f * (H - pad.t - pad.b)
  const path = (c: Cycle) => c.line.map(([d, f], i) => `${i ? 'L' : 'M'}${x(d).toFixed(1)},${y(f).toFixed(1)}`).join('')
  const rows = labelRows(h.past.map((c) => x(endDay(c))))
  const [nowDay, nowFall] = h.now.line[h.now.line.length - 1]!
  return (
    <div ref={box} className="fan">
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className="block" role="img" aria-label="Fall from each cycle high, by days since that high">
        {[0, -0.5, -1].map((f) => (
          <g key={f}>
            <line x1={pad.l} x2={W - pad.r} y1={y(f)} y2={y(f)} stroke="var(--color-border)" strokeWidth={1} />
            <text x={pad.l - 6} y={y(f) + 4} fontSize={12} textAnchor="end" fill="var(--color-text-secondary)">
              {f === 0 ? 'High' : fallText(f)}
            </text>
          </g>
        ))}
        {h.past.map((c, i) => (
          <g key={c.high.date}>
            <path d={path(c)} fill="none" stroke="var(--color-text-secondary)" strokeWidth={1} opacity={0.55} />
            <text x={x(endDay(c))} y={pad.t - 6 - rows[i]! * 14} fontSize={12} textAnchor="middle" fill="var(--color-text-secondary)">
              {c.high.date.slice(0, 4)}
            </text>
          </g>
        ))}
        <path d={path(h.now)} fill="none" stroke="var(--color-text-primary)" strokeWidth={2.25} />
        <circle cx={x(nowDay)} cy={y(nowFall)} r={3.5} fill="var(--color-text-primary)" />
        <text x={x(nowDay) + 8} y={y(nowFall) + 4} fontSize={12} fontWeight={600} fill="var(--color-text-primary)" stroke="var(--color-panel)" strokeWidth={4} paintOrder="stroke">
          Now
        </text>
        {[0, Math.round(days / 2), days].map((d) => (
          <text key={d} x={x(d)} y={H - 4} fontSize={12} textAnchor={d === days ? 'end' : d ? 'middle' : 'start'} fill="var(--color-text-secondary)">
            {d ? `${d} days` : 'Day 0'}
          </text>
        ))}
      </svg>
    </div>
  )
}

function View({ h }: { h: CycleHistory }) {
  const c = h.now
  const rows: Row[] = [{ ...c, current: true }, ...[...h.past].reverse().map((p) => ({ ...p, current: false }))]
  return (
    <div className="flex flex-col gap-4 pt-[var(--panel-pad)] text-sm">
      <div className="px-[var(--panel-pad)]">
        <p className="m-0 text-base font-medium text-text-primary">
          {c.daysSinceHigh === 0 ? `At a new all-time high, ${dollars(c.high.price)}` : `${fallText(c.fallNow)} from the high, ${c.daysSinceHigh} days on`}
        </p>
        <p className="m-0 mt-1 text-text-secondary">
          {c.daysSinceHigh > 0 && `Lowest close so far: ${dollars(c.low.price)} on ${dayText(c.low.date)}, ${c.daysSinceLow} days ago. `}
          {c.phase && c.phaseSince && `Phase: ${c.phase} since ${dayText(c.phaseSince)}.`}
        </p>
      </div>
      {h.past.length > 0 && <Falls h={h} />}
      <div className="border-t border-border-subtle">
        <DataTable columns={COLS} rows={rows} rowKey={(r) => r.high.date} isSelected={(r) => r.current} />
      </div>
      <p className="m-0 px-[var(--panel-pad)] pb-[var(--panel-pad)] text-xs text-text-secondary">
        {h.past.length} past {h.past.length === 1 ? 'cycle' : 'cycles'} since {h.since.slice(0, 4)}, too few to give odds. Daily closes from CoinMetrics, to {dayText(h.asOf)}.
      </p>
    </div>
  )
}

export function CycleSection() {
  const [feed, setFeed] = useState<CycleFeed | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = () => {
    setError(null)
    cycleApi
      .get()
      .then(setFeed)
      .catch((e) => setError(errText(e)))
  }
  useEffect(load, [])
  return (
    <>
      <Panel>
      <PanelHeader title="Bitcoin cycle" />
      <PanelBody>
        <HowToRead terms={TERMS}>This fall beside each past one, from daily closes. Every high and low is found in the price history on each read, so the figures move as new days come in.</HowToRead>
        {error ? <ErrorBlock message={error} onRetry={load} /> : !feed ? <SkeletonRows /> : feed.history ? <View h={feed.history} /> : <EmptyBlock label="Nothing yet. It fills in after the next daily price read." />}
      </PanelBody>
      </Panel>
      {feed?.board && <CycleBoardView b={feed.board} />}
    </>
  )
}
