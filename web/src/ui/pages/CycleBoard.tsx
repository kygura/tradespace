import { useEffect, useRef, useState } from 'react'
import { DataTable, FoldPanel, HowToRead, Panel, PanelBody, PanelHeader, Segmented, type Column, type Term } from '../components'
import { fallText } from '../../lib/cycle'
import { inputText, SIGNS, signedNum, spans, stateRule, STATE_WORD } from '../../lib/cycle-board'
import { compact, dayText, fmt } from '../../lib/num'
import type { CycleBoard, Gauge, Lens, Level } from '../../../../src/cycle/board.ts'
import type { HtfPhase } from '../../../../src/cycle/htf.ts'
import type { RegimeState } from '../../../../src/cycle/vector.ts'

// Bitcoin's regime under the cycle section (docs/cycle.md), from the owner's hl-cycles. The state and its four gauges
// stay open with the price; the rest is folded, each fold's header saying its answer. Daily and slower only: the 1h and
// 4h charts stay on Trade. Facts only, and nothing here changes a score, a size or an order.

const TERMS: readonly Term[] = [
  ['Risk-on, risk-off', 'one of four states from the stress signs, momentum and money coming in. A state counts once it has held for three daily closes.'],
  ['Stress', 'the share of the six stress signs that are on, from 0 to 100.'],
  ['Momentum', 'price against 20, 50 and 200 days ago, from −100 to 100.'],
  ['On-chain, Money flows', 'two of the Compass’s lenses, from 0 to 100.'],
  ['The mark, the ring, the line', 'today, a week ago and the average of the last year.'],
]

const PHASES: readonly (readonly [HtfPhase, string])[] = [
  ['euphoria', 'trend up and the price very stretched.'],
  ['expansion', 'trend up, not very stretched.'],
  ['distribution', 'the price still high for its history while the trend weakens.'],
  ['markdown', 'trend down.'],
  ['accumulation', 'the price low for its history, with no new low for a month, or no clear trend.'],
  ['capitulation', 'the price very low for its history with a new low in the last month, or a 30% fall in 30 days deep in a decline.'],
]
const STATES: readonly RegimeState[] = ['strong_risk_on', 'mild_risk_on', 'mild_risk_off', 'strong_risk_off']
const STATUS = { holding: 'above', lost: 'below', contested: 'just crossed' } as const

const INK = 'var(--color-text-primary)'
const SOFT = 'var(--color-text-secondary)'
const day = (iso: string) => dayText(iso, 0)
const dollars = (x: number) => '$' + fmt(x, 0)
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1)
const num0 = (v: number | null) => (v == null ? '–' : signedNum(v).replace('+', ''))

/** The width a drawing has, so its words keep the page's size. */
function useWidth() {
  const box = useRef<HTMLDivElement>(null)
  const [W, setW] = useState(600)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setW(Math.max(260, el.clientWidth - 24)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [box, W] as const
}

function Dial({ label, g, min = 0, max = 100, word }: { label: string; g: Gauge; min?: number; max?: number; word: string }) {
  const at = (v: number) => 4 + ((v - min) / (max - min)) * 92
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <span>{label}</span>
        <span className="tabular">
          <b className="font-semibold text-text-primary">{num0(g.now)}</b> <span className="text-text-secondary">{word}</span>
        </span>
      </div>
      <svg width="100%" height={16} className="block" role="img" aria-label={`${label}: ${num0(g.now)} now, ${num0(g.week)} a week ago, ${num0(g.year)} on average over a year`}>
        <line x1="4%" x2="96%" y1={8} y2={8} stroke="var(--color-border-strong)" strokeWidth={2} />
        {g.year != null && <line x1={`${at(g.year)}%`} x2={`${at(g.year)}%`} y1={2} y2={14} stroke={SOFT} strokeWidth={1.5} />}
        {g.week != null && <circle cx={`${at(g.week)}%`} cy={8} r={4} fill="var(--color-panel)" stroke={SOFT} strokeWidth={1.5} />}
        {g.now != null && <circle cx={`${at(g.now)}%`} cy={8} r={4.5} fill={INK} />}
      </svg>
    </div>
  )
}

function Regime({ b }: { b: CycleBoard }) {
  const r = b.regime
  const on = r.signs.filter((s) => s.on).length
  const band = (k: string) => b.compass.lenses.find((l) => l.key === k)?.band?.toLowerCase() ?? ''
  return (
    <Panel>
      <PanelHeader title="Bitcoin regime" />
      <PanelBody>
        <HowToRead terms={TERMS}>A fixed rule’s name for the weeks behind, from daily closes and on-chain data. It is the same read the desk already uses, and it forecasts nothing.</HowToRead>
        <div className="flex flex-col gap-4 p-[var(--panel-pad)] text-sm">
          <div>
            <p className="m-0 text-base font-medium text-text-primary">
              {r.state ? STATE_WORD[r.state] : 'Not enough data for a state'}
              {r.since && `, ${r.days} ${r.days === 1 ? 'day' : 'days'} since ${dayText(r.since)}`}
            </p>
            {r.state && <p className="m-0 mt-1 text-text-secondary">{stateRule(r.state)}</p>}
            {b.stale && <p className="m-0 mt-1 text-text-secondary">One source is more than ten days behind, so its last figure is carried forward.</p>}
          </div>
          <div className="grid gap-x-8 gap-y-3 md:grid-cols-2">
            <Dial label="Stress" g={b.gauges.stress} word={`${on} of ${r.signs.length} signs`} />
            <Dial label="Momentum" g={b.gauges.momentum} min={-100} word={b.gauges.momentum.now == null ? '' : b.gauges.momentum.now > 0 ? 'above zero' : 'below zero'} />
            <Dial label="On-chain" g={b.gauges.fundamentals} word={band('fundamentals')} />
            <Dial label="Money flows" g={b.gauges.flows} word={band('flows')} />
          </div>
          <p className="m-0 text-xs text-text-secondary">Dot: now. Ring: a week ago. Line: the year’s average.</p>
        </div>
      </PanelBody>
    </Panel>
  )
}

type View = 'state' | 'phase'

/** The price on a log scale, and under it one row per state or phase with the days it held. */
function PriceChart({ b, view }: { b: CycleBoard; view: View }) {
  const [box, W] = useWidth()
  const c = b.chart
  const runs: readonly (readonly [string, string])[] = view === 'state' ? c.states : c.phases
  const rows: readonly (readonly [string, string])[] = view === 'state' ? STATES.map((s) => [s, STATE_WORD[s]]) : PHASES.map(([p]) => [p, cap(p)])
  const t0 = Date.parse(runs[0]?.[0] ?? c.points[0]![0])
  const t1 = Date.parse(b.asOf)
  const pts = c.points.filter(([d]) => Date.parse(d) >= t0)
  const H = 190
  const pad = { l: 98, r: 12, t: 12 }
  const ROW = 18
  const lo = Math.log(Math.min(...pts.map((p) => p[1])))
  const hi = Math.log(Math.max(...pts.map((p) => p[1])))
  const x = (t: number) => pad.l + ((t - t0) / (t1 - t0 || 1)) * (W - pad.l - pad.r)
  const y = (v: number) => pad.t + (1 - (Math.log(v) - lo) / (hi - lo || 1)) * (H - pad.t - 8)
  const line = (k: 1 | 2) =>
    pts
      .filter((p) => p[k] != null)
      .map((p, i) => `${i ? 'L' : 'M'}${x(Date.parse(p[0])).toFixed(1)},${y(p[k]!).toFixed(1)}`)
      .join('')
  const bottom = H + rows.length * ROW
  const years = Array.from({ length: new Date(t1).getUTCFullYear() - new Date(t0).getUTCFullYear() }, (_, i) => new Date(t0).getUTCFullYear() + 1 + i)
  const every = Math.ceil(years.length / Math.max(2, Math.floor((W - pad.l) / 60)))
  const marks = [Math.exp(lo), Math.exp((lo + hi) / 2), Math.exp(hi)]
  return (
    <div ref={box} className="fan">
      <svg viewBox={`0 0 ${W} ${bottom + 20}`} width={W} height={bottom + 20} className="block" role="img" aria-label={`Bitcoin’s price since ${day(new Date(t0).toISOString())}, with the days each ${view} held`}>
        {marks.map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} stroke="var(--color-border)" strokeWidth={1} />
            <text x={pad.l - 6} y={y(v) + 4} fontSize={12} textAnchor="end" fill={SOFT}>
              {'$' + compact(v)}
            </text>
          </g>
        ))}
        {view === 'phase' &&
          c.halvings.filter((d) => Date.parse(d) >= t0).map((d) => <line key={d} x1={x(Date.parse(d))} x2={x(Date.parse(d))} y1={pad.t} y2={bottom} stroke={SOFT} strokeDasharray="2 3" strokeWidth={1} />)}
        <path d={line(2)} fill="none" stroke={SOFT} strokeDasharray="4 3" strokeWidth={1} />
        <path d={line(1)} fill="none" stroke={INK} strokeWidth={1.5} />
        {view === 'state' &&
          c.flips.map((f) => <circle key={f.date} cx={x(Date.parse(f.date))} cy={y(f.price)} r={3.5} strokeWidth={1.5} stroke={INK} fill={f.to === 'strong_risk_on' ? INK : 'var(--color-panel)'} />)}
        {rows.map(([key, label], i) => (
          <g key={key}>
            <text x={pad.l - 6} y={H + i * ROW + 12} fontSize={12} textAnchor="end" fill={SOFT}>
              {label}
            </text>
            <line x1={pad.l} x2={W - pad.r} y1={H + i * ROW + 8} y2={H + i * ROW + 8} stroke="var(--color-border)" strokeWidth={1} />
            {spans(runs, t0, t1)
              .filter((s) => s.key === key)
              .map((s) => (
                <rect key={s.from} x={x(s.from)} y={H + i * ROW + 3} width={Math.max(1, x(s.to) - x(s.from))} height={10} fill={INK} opacity={0.65} />
              ))}
          </g>
        ))}
        {years.map((yr, i) =>
          i % every ? null : (
            <text key={yr} x={x(Date.UTC(yr, 0, 1))} y={bottom + 15} fontSize={12} textAnchor="middle" fill={SOFT}>
              {yr}
            </text>
          ),
        )}
      </svg>
    </div>
  )
}

function PricePanel({ b }: { b: CycleBoard }) {
  const [view, setView] = useState<View>(b.chart.states.length ? 'state' : 'phase')
  return (
    <Panel>
      <PanelHeader title="Price by regime">
        <Segmented
          label="What the rows show"
          value={view}
          onChange={setView}
          options={[
            { value: 'state', label: 'Regime' },
            { value: 'phase', label: 'Phase' },
          ]}
        />
      </PanelHeader>
      <PanelBody>
        <HowToRead terms={PHASES.map(([p, text]): Term => [cap(p), text])}>
          The regime reads stress and money flows, and starts when its data does. The phase reads only the price’s trend and how stretched it is, so it goes back further. The two can disagree.
        </HowToRead>
        <div className="pt-[var(--panel-pad)]">
          <PriceChart b={b} view={view} />
          <p className="m-0 p-[var(--panel-pad)] text-xs text-text-secondary">
            Dashed line: 200-day average. {view === 'state' ? 'Filled dot: turned strong risk-on. Open dot: turned strong risk-off.' : 'Dotted uprights: halvings, from the block count.'}
          </p>
        </div>
      </PanelBody>
    </Panel>
  )
}

const LEVEL_COLS: Column<Level>[] = [
  { key: 'label', label: 'Level', priority: 1, render: (l) => l.label },
  { key: 'value', label: 'At', priority: 1, align: 'right', render: (l) => dollars(l.value) },
  { key: 'gap', label: 'Price is', priority: 1, align: 'right', render: (l) => fallText(l.gap / 100) },
  { key: 'status', label: 'Now', priority: 1, align: 'right', render: (l) => (l.status ? `${STATUS[l.status]}, ${l.closes} ${l.closes === 1 ? 'close' : 'closes'}` : '–') },
]
// On a phone the name and price share a line, the rest goes under it.
const LEVELS: Column<Level>[] = LEVEL_COLS.map((c) => (c.key === 'value' ? { ...c, list: 'end' as const } : c))

function CompassTable({ b }: { b: CycleBoard }) {
  const cols: Column<Lens>[] = [
    { key: 'label', label: 'Lens', priority: 1, render: (l) => <>{l.label}{!l.headline && <span className="text-text-secondary"> (not in the score)</span>}</> },
    { key: 'score', label: 'Score', priority: 1, align: 'right', list: 'end', render: (l) => (l.score == null ? '–' : fmt(l.score, 0)) },
    { key: 'band', label: 'Reads', priority: 1, render: (l) => l.band?.toLowerCase() ?? 'too little data' },
    { key: 'd30', label: '30 days', priority: 1, align: 'right', render: (l) => (l.d30 == null ? '–' : signedNum(l.d30)) },
  ]
  return (
    <DataTable
      columns={cols}
      rows={b.compass.lenses}
      rowKey={(l) => l.key}
      openLabel={(l) => l.label}
      renderOpen={(l) => (
        <ul className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
          {l.inputs.map((i) => (
            <li key={i.key} className="flex justify-between gap-3">
              <span>{i.label}</span>
              <span className="tabular whitespace-nowrap text-right text-text-secondary">
                {inputText(i.value, i.unit)}
                {i.pct != null && l.key !== 'rotation' && `, higher than ${fmt(i.pct, 0)}%`}
              </span>
            </li>
          ))}
          <li className="text-text-secondary">“Higher than” is the share of the last four years’ days. Oldest figure: {dayText([...l.inputs.map((i) => i.asOf ?? '')].filter(Boolean).sort()[0] ?? null)}.</li>
        </ul>
      )}
    />
  )
}

/** Trend across, heat up: the last 90 days as a path that darkens towards today. */
function Heat({ b }: { b: CycleBoard }) {
  const [box, W] = useWidth()
  const S = Math.min(W, 360)
  const p = 22
  const x = (v: number) => p + ((v + 1) / 2) * (S - 2 * p)
  const y = (v: number) => p + ((1 - v) / 2) * (S - 2 * p)
  const now = b.path.at(-1)!
  return (
    <div ref={box} className="fan">
      <svg viewBox={`0 0 ${S} ${S}`} width={S} height={S} className="block mx-auto" role="img" aria-label={`Trend ${fmt(now[0], 2)}, heat ${fmt(now[1], 2)}`}>
        <rect x={p} y={p} width={S - 2 * p} height={S - 2 * p} fill="none" stroke="var(--color-border)" />
        <line x1={x(0)} x2={x(0)} y1={p} y2={S - p} stroke="var(--color-border-strong)" />
        <line x1={p} x2={S - p} y1={y(0)} y2={y(0)} stroke="var(--color-border-strong)" />
        {b.path.slice(1).map((q, i) => {
          const a = b.path[i]!
          return <line key={i} x1={x(a[0])} y1={y(a[1])} x2={x(q[0])} y2={y(q[1])} stroke={INK} strokeWidth={1.75} opacity={0.15 + (0.85 * i) / b.path.length} />
        })}
        <circle cx={x(now[0])} cy={y(now[1])} r={5} fill={INK} />
        <g fontSize={12} fill={SOFT}>
          <text x={S / 2} y={14} textAnchor="middle">Stretched high</text>
          <text x={S / 2} y={S - 6} textAnchor="middle">Stretched low</text>
          <text x={p} y={S - 6}>Trend down</text>
          <text x={S - p} y={S - 6} textAnchor="end">Trend up</text>
        </g>
      </svg>
    </div>
  )
}

function Changes({ b }: { b: CycleBoard }) {
  const flips = new Set(b.chart.flips.map((f) => f.date))
  const rows = [
    ...b.chart.states.map(([d, s]) => ({ d, kind: 'Regime', text: STATE_WORD[s], flip: flips.has(d) })),
    ...b.chart.phases.map(([d, s]) => ({ d, kind: 'Phase', text: cap(s), flip: false })),
  ]
    .sort((x, y) => (x.d < y.d ? 1 : -1))
    .slice(0, 12)
  return (
    <ol className="rows">
      {rows.map((r) => (
        <li key={r.kind + r.d}>
          <span className="flex flex-wrap items-baseline justify-between gap-x-3">
            <span>
              {r.kind}: <b>{r.text}</b>
              {r.flip && ' (a flip)'}
            </span>
            <small>{day(r.d)}</small>
          </span>
        </li>
      ))}
    </ol>
  )
}

const aside = (text: string) => <span className="text-sm text-text-secondary">{text}</span>

export function CycleBoardView({ b }: { b: CycleBoard }) {
  const m = b.macro
  const above = b.levels.filter((l) => l.gap > 0).length
  const now = b.path.at(-1)
  const macro: [string, string][] = (
    [
      ['Dollar against its 200-day average', m.dollar, (v) => `${signedNum(v, 1)}%`],
      ['US 10-year yield', m.us10y, (v) => `${fmt(v, 2)}%`],
      ['US 2-year yield', m.us2y, (v) => `${fmt(v, 2)}%`],
      ['Fed’s upper rate', m.fed, (v) => `${fmt(v, 2)}%`],
      ['10-year less 2-year', m.curve, (v) => `${signedNum(v, 2)} points`],
      ['Moves with the S&P 500 (30 days, 1 is in step)', m.corr, (v) => signedNum(v, 2)],
    ] as [string, number | null, (v: number) => string][]
  ).flatMap(([k, v, f]) => (v == null ? [] : [[k, f(v)] as [string, string]]))
  return (
    <>
      <div className="cols">
        <div>
          <Regime b={b} />
        </div>
        <div>
          <PricePanel b={b} />
        </div>
      </div>
      <div className="cols">
        <div>
      <FoldPanel title="Stress signs" aside={aside(`${b.regime.signs.filter((s) => s.on).length} of ${b.regime.signs.length} on`)}>
        <PanelBody>
          <ol className="rows">
            {b.regime.signs.map((s) => (
              <li key={s.key}>
                <span className="flex items-baseline justify-between gap-3">
                  <span className={s.on ? 'text-text-primary' : 'text-text-secondary'}>{SIGNS[s.key]?.label ?? s.key}</span>
                  <b>{s.on ? 'On' : 'Off'}</b>
                </span>
                <p>
                  {s.value != null && SIGNS[s.key]?.value(s.value)}
                  {s.asOf && `, ${dayText(s.asOf)}`}
                </p>
              </li>
            ))}
          </ol>
        </PanelBody>
      </FoldPanel>
      {b.levels.length > 0 && (
        <FoldPanel title="Key levels" aside={aside(`above ${above} of ${b.levels.length}`)}>
          <PanelBody>
            <HowToRead
              terms={[
                ['Recent buyers’ cost', 'what coins held under about five months were bought for, on average.'],
                ['Long-term holders’ cost', 'the same for coins held longer.'],
                ['Realized price', 'what all coins last moved at, on average.'],
                ['True market mean', 'the same, for coins that still trade.'],
                ['Realized price at its mean multiple', 'the realized price times the average of price over realized price since 2010.'],
                ['ETF buyers’ cost, estimated', 'the closes on days money came into the US ETFs, weighted by how much. Money leaving is not counted.'],
              ]}
            >
              Average costs and one average price, highest first, against the last close of {dollars(b.price)}. “Just crossed” means the last two closes were on different sides.
            </HowToRead>
            <DataTable columns={LEVELS} rows={b.levels} rowKey={(l) => l.key} />
          </PanelBody>
        </FoldPanel>
      )}
        </div>
        <div>
      <FoldPanel title="Compass" aside={aside(b.compass.score == null ? 'too little data' : `${fmt(b.compass.score, 0)}, ${b.compass.band!.toLowerCase()}`)}>
        <PanelBody>
          <HowToRead>Each lens is the average of where its figures stand among the last four years’ days, from 0 to 100. The score is the average of the first four. Open a lens for its figures.</HowToRead>
          <CompassTable b={b} />
        </PanelBody>
      </FoldPanel>
      {now && (
        <FoldPanel title="Trend and heat" aside={aside('90 days')}>
          <PanelBody>
            <HowToRead>Across: whether the price is over or under its long averages, and which way they point. Up: how stretched the price is for its own history. The path is the last 90 days and the dot is now.</HowToRead>
            <div className="py-[var(--panel-pad)]">
              <Heat b={b} />
            </div>
          </PanelBody>
        </FoldPanel>
      )}
      {macro.length > 0 && (
        <FoldPanel title="Macro figures" aside={m.asOf ? aside(`to ${dayText(m.asOf)}`) : undefined}>
          <PanelBody>
            <ol className="rows">
              {macro.map(([k, v]) => (
                <li key={k}>
                  <span className="flex items-baseline justify-between gap-3">
                    <span>{k}</span>
                    <b className="tabular whitespace-nowrap">{v}</b>
                  </span>
                </li>
              ))}
            </ol>
          </PanelBody>
        </FoldPanel>
      )}
      <FoldPanel title="What changed">
        <PanelBody>
          <HowToRead>The last changes of regime and phase, newest first. A flip is the regime going from one strong state to the other.</HowToRead>
          <Changes b={b} />
          <p className="m-0 p-[var(--panel-pad)] text-xs text-text-secondary">
            Daily data to {dayText(b.asOf)}, from CoinMetrics, bitcoin-data, Bitview, DefiLlama, FRED, alternative.me and Hyperliquid.
            {b.errors.length > 0 && ` Missing today: ${[...new Set(b.errors.map((e) => e.split(':')[0]))].join(', ')}.`}
          </p>
        </PanelBody>
      </FoldPanel>
        </div>
      </div>
    </>
  )
}
