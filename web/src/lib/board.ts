// The Plans page's rows (docs/setups.md): every kind of setup as one row, under its coin and the view it follows. Pure.
import type { AssetInfo, Board, DraftView, PlanRow, WaitingRow } from '../../../src/desk/board.ts'
import { FRAMES, type Frame } from '../../../src/desk/frames.ts'
import { viewOfChart } from '../../../src/desk/views.ts'
import type { Timeframe } from '../../../src/timeframe.ts'
import { px } from './num'
import { PLANS } from './places'
import { toCome } from './planLines'
import { isLive, standing, waitsFor, type ManualSetup, type Standing } from './plans'
import type { SetupRow } from './setups'

export type { AssetInfo, Board, DraftView, PlanRow, WaitingRow }

export const CHART_NAME: Record<Timeframe, string> = { '1w': 'Weekly', '1d': 'Daily', '4h': '4 hours', '1h': '1 hour', '15m': '15 minutes' }
export const VIEW_NAME: Record<Frame, string> = { htf: 'HTF view', ltf: 'LTF view' }
const SLOWEST: readonly Timeframe[] = ['1w', '1d', '4h', '1h', '15m']

/** Needs the owner, in the trade, waiting, suggested, over: the order on the page. */
type Rank = 0 | 1 | 2 | 3 | 4
export interface Row {
  key: string
  coin: string
  side: 'long' | 'short'
  /** Its own name. The coin is the panel's. */
  title: string
  chart: Timeframe | null
  stands: Pick<Standing, 'text' | 'tone'>
  /** What happens next, and what it waits for. */
  next: string
  /** What holds its first step back: the coin's trade is another one's. */
  held?: string
  /** The narratives it says it comes from, by title. */
  from: string[]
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

const heldBy = (t: NonNullable<AssetInfo['trade']>) => (t.plan ? `Waits for “${t.plan.title}” to be out of its trade.` : `Waits for the ${t.side} that is open on paper to close.`)
/** The titles of the narratives named; one the desk can't read any more keeps its slug. */
export const storyNames = (on: AssetInfo | undefined, slugs: readonly string[] | undefined) => (slugs ?? []).map((x) => on?.narratives.find((n) => n.slug === x)?.title ?? x.replaceAll('-', ' '))

/** What on a plan only the owner can answer, or null. */
function asks(g: PlanRow): string | null {
  const o = g.nodes.find((n) => n.id === g.plan!.thesisNode)?.options.find((x) => !x.chosen)
  if (o) return `Claude suggests: ${o.text}`
  const b = g.nodes.find((n) => n.step && n.status === 'blocked')
  return b ? `Stopped at “${b.title}”: ${stepText(g, b)}` : null
}

function planRow(g: PlanRow, on?: AssetInfo): Row {
  const p = g.plan!
  const steps = g.nodes.filter((n) => n.step)
  const next = toCome(g as Parameters<typeof toCome>[0])[0]
  const live = p.state === 'running' || p.state === 'paused'
  const ask = live ? asks(g) : null
  const held = !!p.positionId
  const other = live && !held && next?.step?.do.act === 'open' ? on?.trade : null
  return {
    key: g.goal.id, coin: p.coin, side: p.side, title: g.goal.title, from: storyNames(on, p.narratives), chart: chart(p.timeframe), to: `${PLANS}/${g.goal.id}`, at: p.startedAt, waiting: [],
    stands: !live ? { text: p.state === 'ended' ? 'Over' : 'Ending', tone: 'gray' } : ask ? { text: 'Waits for you', tone: 'amber' } : p.state === 'paused' ? { text: 'Paused', tone: 'gray' } : held ? { text: 'In the trade', tone: 'green' } : { text: 'Waiting', tone: 'gray' },
    next: !live ? (p.why ?? 'It ended.') : ask ?? (next ? stepText(g, next) : 'Every step is done. It runs until its stop, or until the plan ends.'),
    ...(other ? { held: heldBy(other) } : {}),
    ...(live && next ? { step: `Step ${steps.indexOf(next) + 1} of ${steps.length}` } : {}),
    rank: !live ? 4 : ask ? 0 : held ? 1 : 2,
  }
}

const draftRow = (d: DraftView, on?: AssetInfo): Row => ({ ...planRow(d.goal, on), key: d.id, at: d.at, to: `${PLANS}/${d.id}`, stands: { text: 'Suggested', tone: 'gray' }, ...(on?.trade ? { held: heldBy(on.trade).replace('Waits', 'Would wait') } : {}), step: `${d.goal.nodes.filter((n) => n.step).length} steps`, rank: 3 })

/** What has to happen first: a rule code watches as "Waits for ...", its writer's own sentence as it is. */
const first = (s: ManualSetup) => (s.plan?.condition && !s.plan.waits ? `${s.plan.condition.replace(/\.$/, '')}. ` : `Waits for ${waitsFor(s)}. `)

function setupRow(s: ManualSetup, on?: AssetInfo): Row {
  const x = standing(s)
  const open = s.state === 'open'
  const live = isLive(s) || open
  return {
    key: s.id, coin: s.coin, side: s.side, title: cap((s.tags?.[0] ?? '').replaceAll('_', ' ')) || 'Plan', from: storyNames(on, s.narratives), chart: chart(s.timeframe), to: `${PLANS}/${s.id}`, at: s.createdAt, waiting: [], stands: { text: x.text, tone: x.tone },
    next: !live ? x.why : x.tone === 'amber' && s.check ? `The checker says drop it. ${s.check.objection}` : `${open ? '' : first(s)}Stop ${px(s.stop)}, ${s.targets.length ? `target ${s.targets.map((t) => px(t)).join(', ')}` : 'the exit is yours'}.`,
    rank: !live ? 4 : x.tone === 'amber' ? 0 : open ? 1 : 2,
  }
}

/** One the scan sized for the accounts. It is taken on Trade, so that is where it opens. */
const sizedRow = (s: SetupRow): Row => ({
  key: s.id, coin: s.coin, side: s.side, title: cap((s.setup ?? '').replaceAll('_', ' ')) || 'Plan', from: [], chart: chart(s.timeframe), to: `/trade/${s.coin}`, at: s.at, waiting: [], stands: { text: 'Sized by the scan', tone: 'gray' },
  next: `Entry ${s.entry == null ? 'at market' : px(s.entry)}, stop ${px(s.stop)}${s.targets.length ? `, target ${s.targets.map((t) => px(t)).join(', ')}` : ''}. ${cap(s.trigger ?? '')}`.trim(), rank: 2,
})

const order = (a: Row, b: Row) => a.rank - b.rank || SLOWEST.indexOf(a.chart ?? '15m') - SLOWEST.indexOf(b.chart ?? '15m') || (a.at < b.at ? 1 : -1)

const TREND = { up: 'Up', down: 'Down', sideways: 'Sideways' } as const
const spot = (at: number) => (at >= 80 ? 'near the top of' : at >= 60 ? 'in the upper half of' : at > 40 ? 'in the middle of' : at > 20 ? 'in the lower half of' : 'near the bottom of')
/** The Glassnode read in words: what it says, its age, and since when its page couldn't be read. */
export function glassnodeWords(g: NonNullable<Board['glassnode']>, day: (iso: string) => string, ago: (iso: string) => string): { read: string; note: string | null } {
  const cant = g.unread && `The Notion page couldn’t be read, starting ${ago(g.unread.since)}.`
  if (!g.doc) return { read: 'No report read yet.', note: cant }
  return { read: g.doc.call, note: [`${g.doc.week.split(',')[0]}, ${day(g.doc.dataAsOf)}.`, g.stale && 'The next report is due.', cant, cant && 'This is the last copy.'].filter(Boolean).join(' ') }
}

/** What the last run measured on a coin, in words: price, trend, funding and open interest, and where each side is forced out. */
export function dataWords(d: NonNullable<AssetInfo['data']>): string {
  const { px: now, range: r, trend: t, forced: f } = d
  const month = now != null && r ? (now - r.month.lo) / (r.month.hi - r.month.lo || 1) : null
  const out = [f?.longs != null && `longs near ${px(f.longs)}`, f?.shorts != null && `shorts near ${px(f.shorts)}`].filter(Boolean).join(', ')
  return [
    now != null && `Price ${px(now)}${month == null ? '' : `, ${spot(month * 100)} its 30-day range`}.`,
    t && (t['1d'] === t['4h'] ? `${TREND[t['1d']]} on the daily and the 4h.` : `${TREND[t['1d']]} on the daily, ${t['4h']} on the 4h.`),
    d.funding != null && (Math.abs(d.funding) < 0.05 ? 'Funding is flat.' : `${d.funding > 0 ? 'Longs' : 'Shorts'} pay ${Math.abs(d.funding).toFixed(1)}% a year.`),
    d.oiDay != null && (Math.abs(d.oiDay) < 0.05 ? 'Open positions are unchanged in a day.' : `Open positions ${d.oiDay > 0 ? 'up' : 'down'} ${Math.abs(d.oiDay).toFixed(1)}% in a day.`),
    out && `Estimated liquidations: ${out}.`,
  ].filter(Boolean).join(' ')
}

export interface Asset {
  coin: string
  info?: AssetInfo
  /** Both views, also when nothing follows from one. */
  views: { frame: Frame; rows: Row[] }[]
  /** Setups with no chart, so no view. */
  loose: Row[]
  /** Waiting instructions whose trade no plan here holds. */
  alone: WaitingRow[]
}
export interface Sorted {
  /** The coins with something live: Bitcoin, then the ones that need the owner. */
  assets: Asset[]
  /** The coins the desk only has a narrative or a thesis on. */
  quiet: AssetInfo[]
  over: Row[]
}

/** `sized`: the live setups log. A setup from the inbox is in it again once sized, so that copy is left out. */
export function sortBoard(b: Board, sized: readonly SetupRow[] = []): Sorted {
  const infos = new Map(b.assets.map((a) => [a.coin, a]))
  const plans = b.plans.map((g) => ({ ...planRow(g, infos.get(g.plan!.coin)), waiting: g.plan!.positionId ? b.waiting.filter((w) => w.positionId === g.plan!.positionId) : [] }))
  const rows = [...plans, ...b.drafts.map((d) => draftRow(d, infos.get(d.goal.plan!.coin))), ...b.setups.map((s) => setupRow(s, infos.get(s.coin))), ...sized.filter((s) => !s.setup?.startsWith('inbox_')).map(sizedRow)].sort(order)
  const live = rows.filter((r) => r.rank < 4)
  const taken = new Set(plans.filter((r) => r.rank < 4).flatMap((r) => r.waiting.map((w) => w.id)))
  const alone = b.waiting.filter((w) => !taken.has(w.id))
  // Bitcoin first, since every other coin is read beside it. Then `live` is in the page's order: a coin comes where its first row does.
  const first = (a: string, c: string) => Number(c === 'BTC') - Number(a === 'BTC')
  const coins = [...new Set([...live.map((r) => r.coin), ...alone.map((w) => w.coin)])].sort(first)
  return {
    assets: coins.map((coin) => ({
      coin, info: infos.get(coin),
      views: FRAMES.map((frame) => ({ frame, rows: live.filter((r) => r.coin === coin && viewOfChart(r.chart) === frame) })),
      loose: live.filter((r) => r.coin === coin && !r.chart),
      alone: alone.filter((w) => w.coin === coin),
    })),
    quiet: b.assets.filter((a) => !coins.includes(a.coin)).sort((x, y) => first(x.coin, y.coin)),
    over: rows.filter((r) => r.rank === 4).sort((x, y) => (x.at < y.at ? 1 : -1)),
  }
}
