// The Today page's Radar signals panel: the unreviewed signals folded as the wake reads them (one row per coin per UTC
// day with its kinds as parts, the strongest up to the cap, the rest counted; src/watch/queue.ts foldByCoin), then the
// reviewed ones. Pure, so it is tested without a browser.
import type { RadarCoinRow, RadarSignal, RadarSignalsView } from './api'

export interface SignalRow {
  id: string
  ts: string
  coin: string
  severity: RadarSignal['severity']
  /** The kinds folded into the row, strongest first; one entry for a single signal. */
  kinds: string[]
  /** How many signals the row stands for (folded parts plus the repeats each replaced). */
  count: number
  text: string
  blocked: boolean
  reviewedAt: string | null
  verdict?: RadarSignal['verdict']
}

const RANK = { low: 0, medium: 1, high: 2 } as const

const single = (x: RadarSignal): SignalRow => ({
  id: x.id, ts: x.ts, coin: x.coin, severity: x.severity, kinds: [x.kind], count: 1 + (x.repeats ?? 0), text: x.text, blocked: x.blocked, reviewedAt: x.reviewedAt, verdict: x.verdict,
})

const folded = (r: RadarCoinRow): SignalRow => ({
  id: r.key, ts: r.lastAt, coin: r.coin, severity: r.severity, kinds: r.kinds, count: r.parts.reduce((n, x) => n + 1 + (x.repeats ?? 0), 0),
  text: r.parts[0]?.text ?? '', blocked: r.blocked, reviewedAt: null,
})

/** The table's rows: with a fold, its stand-alone items and coin rows by severity (stand-alone first at a tie), then
 * the reviewed items; from an older server without one, unreviewed then reviewed, each group as listed. */
export function signalRows(v: Pick<RadarSignalsView, 'items' | 'folded'> | null | undefined): SignalRow[] {
  const items = v?.items ?? []
  const reviewed = items.filter((x) => x.reviewedAt).map(single)
  if (!v?.folded) return [...items.filter((x) => !x.reviewedAt).map(single), ...reviewed]
  const open = [...v.folded.own.map(single), ...v.folded.rows.map(folded)].map((r, i) => ({ r, i }))
  open.sort((a, b) => RANK[b.r.severity] - RANK[a.r.severity] || a.i - b.i)
  return [...open.map((o) => o.r), ...reviewed]
}

/** `5 listed · 3 weaker over cap (ETH, SOL, DOGE)`; null without a fold or with nothing unreviewed. */
export function foldLine(v: Pick<RadarSignalsView, 'folded'> | null | undefined): string | null {
  const f = v?.folded
  if (!f || f.own.length + f.rows.length + f.overCap === 0) return null
  return f.overCap ? `${f.header} (${f.over.map((r) => r.coin).join(', ')})` : f.header
}
