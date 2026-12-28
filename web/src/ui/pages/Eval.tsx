import { useEffect, useRef, useState } from 'react'
import { DataTable, EmptyBlock, ErrorBlock, HowToRead, Panel, PanelBody, PanelHeader, Segmented, SkeletonRows, type Column, type Term } from '../components'
import { errText, evalApi, type EvalFeed } from '../../lib/api'
import { MINUS, ago, dayText, fixed, level, signClass } from '../../lib/num'
import { apart, fromLevels, toLevels } from '../../lib/odds'
import type { AssetView } from '../../../../src/eval/service.ts'

// The eval (docs/eval.md): per asset, today's regime, the simulated path fan with the odds of touching each level the
// operator watches, and how the tracked specs did over the last year. Shown under the regime thesis. Read only.

const TERMS: readonly Term[] = [
  ['The fan', 'thousands of simulated 60-day paths built from history: shocks drawn from past stretches in the same regime, rescaled to today’s implied vol. Dark band: half the paths. Light band: nine in ten. Line: the median.'],
  ['The levels', 'last week’s and the 12-week high and low, highs and lows the price turned at more than once, its 200-day average and what recent buyers paid. Type your own to measure those instead.'],
  ['Touch', 'share of paths that reach the level at least once before the horizon.'],
  ['Close', 'share of paths that end the horizon beyond the level.'],
  ['Holds now', 'what the tracked rule would hold today, as a fraction of a full position. Information only.'],
  ['Return for its risk', 'the rule’s Sharpe ratio over the last year.'],
]

const pct = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? '–' : `${Math.round(x * 100)}%`.replace('-', MINUS))

/** Levels the operator watches, saved in the browser (lib/odds.ts). */
function useLevels(): [string, (s: string) => void] {
  const [v, setV] = useState(() => {
    try {
      return localStorage.getItem('eval.levels') ?? ''
    } catch {
      return ''
    }
  })
  return [
    v,
    (s) => {
      setV(s)
      try {
        localStorage.setItem('eval.levels', s)
      } catch {
        /* private mode */
      }
    },
  ]
}

function Fan({ a }: { a: AssetView }) {
  const r = a.paths
  // Drawn at the width it has, so its words keep the page's size.
  const box = useRef<HTMLDivElement>(null)
  const [W, setW] = useState(440)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setW(Math.max(260, el.clientWidth - 24)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const H = 220
  const pad = { l: 52, r: 88, t: 8, b: 20 }
  const lo = Math.min(...r.bands.map((b) => b.p5), ...r.levels.map((l) => l.level))
  const hi = Math.max(...r.bands.map((b) => b.p95), ...r.levels.map((l) => l.level))
  const x = (d: number) => pad.l + (d / r.horizon) * (W - pad.l - pad.r)
  const y = (v: number) => pad.t + (1 - (Math.log(v) - Math.log(lo)) / (Math.log(hi) - Math.log(lo) || 1)) * (H - pad.t - pad.b)
  const band = (a1: 'p5' | 'p25', b1: 'p95' | 'p75') =>
    r.bands.map((b, i) => `${i ? 'L' : 'M'}${x(b.day)},${y(b[a1])}`).join('') + [...r.bands].reverse().map((b) => `L${x(b.day)},${y(b[b1])}`).join('') + 'Z'
  const words = apart(r.levels.map((l) => y(l.level) + 4), 13, pad.t + 8, H - pad.b)
  const line = (pts: number[]) => pts.map((v, d) => `${d ? 'L' : 'M'}${x(d)},${y(v)}`).join('')
  return (
    <div ref={box} className="fan">
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className="block" role="img" aria-label={`${a.asset} simulated paths`}>
      <path d={band('p5', 'p95')} fill="var(--color-text-primary)" opacity={0.12} />
      <path d={band('p25', 'p75')} fill="var(--color-text-primary)" opacity={0.25} />
      {r.paths.slice(0, 10).map((p, i) => (
        <path key={i} d={line(p)} fill="none" stroke="var(--color-text-primary)" strokeWidth={0.6} opacity={0.3} />
      ))}
      <path d={line(r.bands.map((b) => b.p50))} fill="none" stroke="var(--color-text-primary)" strokeWidth={1.5} />
      {r.levels.map((l, i) => (
        <g key={l.level}>
          <line x1={pad.l} x2={W - pad.r} y1={y(l.level)} y2={y(l.level)} stroke="var(--color-amber)" strokeDasharray="4 4" strokeWidth={1} />
          <text x={W - pad.r + 4} y={words[i]} fontSize={12} fill="var(--color-text-secondary)">
            {level(l.level)}, {pct(l.touch)}
          </text>
        </g>
      ))}
      {[0, Math.round(r.horizon / 2), r.horizon].map((d) => (
        <text key={d} x={x(d)} y={H - 4} fontSize={12} textAnchor={d === r.horizon ? 'end' : 'middle'} fill="var(--color-text-secondary)">
          {d ? `${d} days` : 'Now'}
        </text>
      ))}
      {[lo, a.spot, hi].filter((v) => v === a.spot || Math.abs(y(v) - y(a.spot)) > 13).map((v) => (
        <text key={v} x={pad.l - 6} y={y(v) + 4} fontSize={12} textAnchor="end" fill="var(--color-text-secondary)">
          {level(v)}
        </text>
      ))}
    </svg>
    </div>
  )
}

type Level = AssetView['paths']['levels'][number]
type Rule = AssetView['champions'][number]
const LEVEL_COLS: Column<Level>[] = [
  { key: 'level', label: 'Level', priority: 1, render: (l) => <>{level(l.level)}{l.name && <span className="block text-xs text-text-secondary">{l.name}</span>}</> },
  { key: 'touch', label: 'Touch', priority: 1, align: 'right', render: (l) => pct(l.touch) },
  { key: 'close', label: 'Close', priority: 1, align: 'right', render: (l) => pct(l.close) },
  { key: 'day', label: 'Usual day', priority: 1, align: 'right', render: (l) => l.medianDay ?? '–' },
]
const RULE_COLS: Column<Rule>[] = [
  { key: 'name', label: 'Tracked rule', priority: 1, render: (c) => <span title={c.why}>{c.name}</span> },
  { key: 'now', label: 'Holds now', priority: 1, align: 'right', render: (c) => <span className={signClass(c.now)}>{c.now === 0 ? 'nothing' : fixed(c.now)}</span> },
  { key: 'sharpe', label: 'Return for its risk', priority: 1, align: 'right', render: (c) => fixed(c.lastYear.sharpe) },
  { key: 'dd', label: 'Deepest drop', priority: 1, align: 'right', render: (c) => pct(c.lastYear.maxDD) },
]

function AssetOdds({ a }: { a: AssetView }) {
  const last = a.paths.bands[a.paths.bands.length - 1]!
  return (
    <section aria-label={a.asset}>
      <h3>
        {a.asset} <span>{level(a.spot)}{a.live ? '' : ` at the ${dayText(a.asOf)} close`}, {a.regime}, moves {Math.round(a.paths.vol0)}% a year</span>
      </h3>
      <Fan a={a} />
      <p>
        In {a.paths.horizon} days half the paths end between {level(last.p25)} and {level(last.p75)}, nine in ten between {level(last.p5)} and {level(last.p95)}.
        {a.cost && a.cost.source !== 'average' ? ` Recent buyers paid ${level(a.cost.value)} on average, ${a.cost.at ? `measured ${dayText(a.cost.at)}` : 'estimated'}.` : ''}
        {a.paths.races.map((q) => ` ${level(q.lo)} comes before ${level(q.hi)} in ${pct(q.loFirst)}, after it in ${pct(q.hiFirst)}.`)}
      </p>
      {a.paths.levels.length > 0 && <DataTable columns={LEVEL_COLS} rows={a.paths.levels} rowKey={(l) => String(l.level)} />}
      {a.champions.length > 0 && <DataTable columns={RULE_COLS} rows={a.champions} rowKey={(c) => c.key} />}
    </section>
  )
}

export function EvalSection() {
  const [horizon, setHorizon] = useState('60')
  const [levels, setLevels] = useLevels()
  const [draft, setDraft] = useState(() => fromLevels(levels))
  const [feed, setFeed] = useState<EvalFeed | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = () => {
    setError(null)
    evalApi
      .get(Number(horizon), levels)
      .then(setFeed)
      .catch((e) => setError(errText(e)))
  }
  useEffect(() => {
    load()
    // The price moves, so an open page asks again.
    const t = setInterval(() => document.visibilityState === 'visible' && load(), 5 * 60_000)
    return () => clearInterval(t)
  }, [horizon, levels])
  const view = feed?.view
  const save = () => {
    const next = toLevels(draft)
    setLevels(next)
    setDraft(fromLevels(next))
  }
  return (
    <Panel>
      <PanelHeader title="Path odds">
        {view && <span className="text-sm text-text-secondary">{ago(view.generatedAt)}</span>}
        <Segmented label="How far ahead" value={horizon} onChange={setHorizon} options={['30', '60', '90'].map((h) => ({ value: h, label: `${h}D` }))} />
      </PanelHeader>
      <PanelBody>
        <HowToRead terms={TERMS}>
          Simulated paths are what history says is plausible from here, not a forecast. The tracked rules come from a research run scored on return, drawdown and tail loss; none beat staying flat on the data held back. They start at the live price; the regime, the size of the moves and the rules come from daily closes{view?.assets[0] ? ` to ${dayText(view.assets[0].asOf)}` : ''}.
        </HowToRead>
        {view && (
          <label className="odds-levels">
            <span className="label">My levels</span>
            <input placeholder="A coin and its prices; the next coin" value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === 'Enter' && save()} />
          </label>
        )}
        {error ? <ErrorBlock message={error} onRetry={load} /> : !feed ? <SkeletonRows /> : !view ? <EmptyBlock label="No odds yet. They fill in after the next scheduled scan." /> : null}
        {view && (
          <div className="odds">
            {view.assets.map((a) => (
              <AssetOdds key={a.asset} a={a} />
            ))}
          </div>
        )}
      </PanelBody>
    </Panel>
  )
}
