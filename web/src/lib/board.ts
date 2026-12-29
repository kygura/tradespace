// The Setups page's rows (docs/setups.md): every kind of setup as one row, under the view it follows. Pure.
import type { Board, DraftView, PlanRow, WaitingRow } from '../../../src/desk/board.ts'
import type { Frame, FrameView } from '../../../src/desk/frames.ts'
import { viewOfChart } from '../../../src/desk/views.ts'
import type { Timeframe } from '../../../src/timeframe.ts'
import { px } from './num'
import { SETUPS } from './places'
import { toCome } from './planLines'
import { isLive, standing, waitsFor, type ManualSetup, type Standing } from './plans'
import type { SetupRow } from './setups'

export type { Board, DraftView, PlanRow, WaitingRow }

export const CHART_NAME: Record<Timeframe, string> = { '1w': 'Weekly', '1d': 'Daily', '4h': '4 hours', '1h': '1 hour', '15m': '15 minutes' }
export const VIEW_NAME: Record<Frame, string> = { htf: 'HTF view', ltf: 'LTF view' }
const SLOWEST: readonly Timeframe[] = ['1w', '1d', '4h', '1h', '15m']

/** Needs the owner, in the trade, waiting, suggested, over: the order on the page. */
type Rank = 0 | 1 | 2 | 3 | 4
export interface Row {
  key: string
  coin: string
  side: 'long' | 'short'
  chart: Timeframe | null
  stands: Pick<Standing, 'text' | 'tone'>
  /** What happens next, and what it waits for. */
  next: string
  /** "Step 2 of 4", on one with several. */
  step?: string
  to: string
  rank: Rank
  at: string
  /** Waiting instructions given for its trade. */
  waiting: WaitingRow[]
}

const chart = (tf: string | null | undefined) => SLOWEST.find((t) => t === tf) ?? null
const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s)

/** What a step does and what it waits for, in the server's words. */
export function stepText(g: Pick<PlanRow, 'nodes' | 'plan' | 'plain'>, n: PlanRow['nodes'][number]): string {
  const waits = [...(n.step!.wait_days ? [`${n.step!.wait_days} day${n.step!.wait_days === 1 ? '' : 's'} after the step before`] : []), ...n.checks.map((c) => g.plain?.checks[`${n.id}.${c.id}`] ?? c.text)]
  return `${g.plain?.does[n.id] ?? n.title}${waits.length ? `, when ${waits.join(' and ')}` : ''}.`
}

/** What on a plan only the owner can answer, or null. */
function asks(g: PlanRow): string | null {
  const o = g.nodes.find((n) => n.id === g.plan!.thesisNode)?.options.find((x) => !x.chosen)
  if (o) return `Claude suggests: ${o.text}`
  const b = g.nodes.find((n) => n.step && n.status === 'blocked')
  return b ? `Stopped at “${b.title}”: ${stepText(g, b)}` : null
}

function planRow(g: PlanRow): Row {
  const p = g.plan!
  const steps = g.nodes.filter((n) => n.step)
  const next = toCome(g as Parameters<typeof toCome>[0])[0]
  const live = p.state === 'running' || p.state === 'paused'
  const ask = live ? asks(g) : null
  const held = !!p.positionId
  return {
    key: g.goal.id, coin: p.coin, side: p.side, chart: chart(p.timeframe), to: `${SETUPS}/${g.goal.id}`, at: p.startedAt, waiting: [],
    stands: !live ? { text: p.state === 'ended' ? 'Over' : 'Ending', tone: 'gray' } : ask ? { text: 'Waits for you', tone: 'amber' } : p.state === 'paused' ? { text: 'Paused', tone: 'gray' } : held ? { text: 'In the trade', tone: 'green' } : { text: 'Waiting', tone: 'gray' },
    next: !live ? (p.why ?? 'It ended.') : ask ?? (next ? stepText(g, next) : 'Every step is done. It runs until its stop, or until the plan ends.'),
    ...(live && next ? { step: `Step ${steps.indexOf(next) + 1} of ${steps.length}` } : {}),
    rank: !live ? 4 : ask ? 0 : held ? 1 : 2,
  }
}

const draftRow = (d: DraftView): Row => ({ ...planRow(d.goal), key: d.id, at: d.at, to: `${SETUPS}/${d.id}`, stands: { text: 'Suggested', tone: 'gray' }, step: `${d.goal.nodes.filter((n) => n.step).length} steps`, rank: 3 })

/** What has to happen first: a rule code watches as "Waits for ...", its writer's own sentence as it is. */
const first = (s: ManualSetup) => (s.plan?.condition && !s.plan.waits ? `${s.plan.condition.replace(/\.$/, '')}. ` : `Waits for ${waitsFor(s)}. `)

function setupRow(s: ManualSetup): Row {
  const x = standing(s)
  const open = s.state === 'open'
  const live = isLive(s) || open
  return {
    key: s.id, coin: s.coin, side: s.side, chart: chart(s.timeframe), to: `${SETUPS}/${s.id}`, at: s.createdAt, waiting: [], stands: { text: x.text, tone: x.tone },
    next: !live ? x.why : x.tone === 'amber' && s.check ? `The checker says drop it. ${s.check.objection}` : `${open ? '' : first(s)}Stop ${px(s.stop)}, ${s.targets.length ? `target ${s.targets.map((t) => px(t)).join(', ')}` : 'the exit is yours'}.`,
    rank: !live ? 4 : x.tone === 'amber' ? 0 : open ? 1 : 2,
  }
}

/** One the scan sized for the accounts. It is taken on Trade, so that is where it opens. */
const sizedRow = (s: SetupRow): Row => ({
  key: s.id, coin: s.coin, side: s.side, chart: chart(s.timeframe), to: `/trade/${s.coin}`, at: s.at, waiting: [], stands: { text: 'Sized by the scan', tone: 'gray' },
  next: `Entry ${s.entry == null ? 'at market' : px(s.entry)}, stop ${px(s.stop)}${s.targets.length ? `, target ${s.targets.map((t) => px(t)).join(', ')}` : ''}. ${cap(s.trigger ?? '')}`.trim(), rank: 2,
})

const order = (a: Row, b: Row) => a.rank - b.rank || SLOWEST.indexOf(a.chart ?? '15m') - SLOWEST.indexOf(b.chart ?? '15m') || (a.at < b.at ? 1 : -1)

export interface Sorted {
  views: { view: FrameView; rows: Row[] }[]
  /** Setups with no chart, so no view. */
  loose: Row[]
  /** Waiting instructions whose trade no plan here holds. */
  alone: WaitingRow[]
  over: Row[]
}

/** `sized`: the live setups log. A setup from the inbox is in it again once sized, so that copy is left out. */
export function sortBoard(b: Board, sized: readonly SetupRow[] = []): Sorted {
  const plans = b.plans.map((g) => ({ ...planRow(g), waiting: g.plan!.positionId ? b.waiting.filter((w) => w.positionId === g.plan!.positionId) : [] }))
  const rows = [...plans, ...b.drafts.map(draftRow), ...b.setups.map(setupRow), ...sized.filter((s) => !s.setup?.startsWith('inbox_')).map(sizedRow)].sort(order)
  const live = rows.filter((r) => r.rank < 4)
  const taken = new Set(plans.filter((r) => r.rank < 4).flatMap((r) => r.waiting.map((w) => w.id)))
  return {
    views: b.views.map((view) => ({ view, rows: live.filter((r) => viewOfChart(r.chart) === view.frame) })),
    loose: live.filter((r) => !r.chart),
    alone: b.waiting.filter((w) => !taken.has(w.id)),
    over: rows.filter((r) => r.rank === 4).sort((x, y) => (x.at < y.at ? 1 : -1)),
  }
}
