// Performance maths, all from the journal's closed rows (state.rows). Pure: rows in, numbers out.
//
// R is each trade's realized R multiple. Equity is in dollars: the accounts' starting sizes plus each closed trade's
// P&L, in closing order. A row with no P&L (closed with no exit or result) is left out of the dollar figures and a
// row with no R (no stop) out of the R figures; the counts say so.
import { sessionEdges, VENUES } from '../../../src/intel/sessions.ts'
import type { AcctId, Row } from './types'

export type Scope = 'all' | AcctId

export interface Point {
  ts: number
  value: number
}

const num = (x: number | null | undefined): x is number => x != null && Number.isFinite(x)

/** Closed rows of the scope, oldest close first. */
export function closedRows(rows: readonly Row[], scope: Scope = 'all'): Row[] {
  return rows
    .filter((r) => r.status === 'closed' && r.closed != null && Number.isFinite(Date.parse(r.closed)) && (scope === 'all' || r.account === scope))
    .sort((a, b) => Date.parse(a.closed!) - Date.parse(b.closed!))
}

/** Account value after each closed trade, starting at `start` just before the first one. */
export function equityCurve(rows: readonly Row[], start: number, scope: Scope = 'all'): Point[] {
  const closed = closedRows(rows, scope).filter((r) => num(r.pnl_usd))
  if (closed.length === 0) return []
  let v = start
  const out: Point[] = [{ ts: Date.parse(closed[0]!.opened ?? closed[0]!.closed!) || Date.parse(closed[0]!.closed!), value: start }]
  for (const r of closed) {
    v += r.pnl_usd!
    const ts = Date.parse(r.closed!)
    // Two closes in the same millisecond keep the later value.
    if (out[out.length - 1]!.ts >= ts) out.push({ ts: out[out.length - 1]!.ts + 1, value: v })
    else out.push({ ts, value: v })
  }
  return out
}

/** Percent below the running high at each point; 0 at a new high, never above 0. */
export function drawdown(equity: readonly Point[]): Point[] {
  let peak = -Infinity
  return equity.map((p) => {
    if (p.value > peak) peak = p.value
    return { ts: p.ts, value: peak > 0 ? ((p.value - peak) / peak) * 100 : 0 }
  })
}

/** Under this many closed trades a rate or an average says nothing yet, so the pages say so instead of a figure. */
export const ENOUGH_TRADES = 10

export interface RBucket {
  /** Printed on the axis: "< −2", "−1 to 0", "≥ 3". */
  label: string
  /** Inclusive lower edge, exclusive upper edge. */
  lo: number
  hi: number
  count: number
  /** Losing bucket (upper edge at or below zero). */
  loss: boolean
}

const R_EDGES = [-2, -1, 0, 1, 2, 3]
const edge = (x: number) => (x < 0 ? '−' + Math.abs(x) : String(x))

/** Trades per R range: under −2, then one R wide up to 3, then 3 and over. A trade at exactly 0R counts as 0 to 1. */
export function rBuckets(rs: readonly number[]): RBucket[] {
  const out: RBucket[] = []
  out.push({ label: `< ${edge(R_EDGES[0]!)}`, lo: -Infinity, hi: R_EDGES[0]!, count: 0, loss: true })
  for (let i = 0; i < R_EDGES.length - 1; i++) {
    const lo = R_EDGES[i]!
    const hi = R_EDGES[i + 1]!
    out.push({ label: `${edge(lo)} to ${edge(hi)}`, lo, hi, count: 0, loss: hi <= 0 })
  }
  out.push({ label: `≥ ${R_EDGES[R_EDGES.length - 1]}`, lo: R_EDGES[R_EDGES.length - 1]!, hi: Infinity, count: 0, loss: false })
  for (const r of rs) {
    if (!Number.isFinite(r)) continue
    const b = out.find((x) => r >= x.lo && r < x.hi)
    if (b) b.count++
  }
  return out
}

export interface PerfStats {
  closed: number
  /** Closed trades with an R (they had a stop). */
  withR: number
  wins: number
  losses: number
  /** Percent of closed trades with a result above zero; null with none. */
  winRate: number | null
  avgR: number | null
  totalR: number | null
  avgWinR: number | null
  avgLossR: number | null
  /** Average R per trade: win rate × average win + loss rate × average loss. Equals avgR; kept under its usual name. */
  expectancyR: number | null
  /** Gross profit over gross loss, in dollars; null with no losses or no profit data. */
  profitFactor: number | null
  pnlUsd: number
  best: Row | null
  worst: Row | null
  longestLosingStreak: number
}

/** The result used to call a trade a win or a loss: dollars when known, else R. */
const outcome = (r: Row): number | null => (num(r.pnl_usd) ? r.pnl_usd : num(r.realized_r) ? r.realized_r : null)

export function perfStats(rows: readonly Row[], scope: Scope = 'all'): PerfStats {
  const closed = closedRows(rows, scope)
  const rs = closed.map((r) => r.realized_r).filter(num)
  const judged = closed.map((r) => ({ r, o: outcome(r) })).filter((x): x is { r: Row; o: number } => x.o != null)
  const wins = judged.filter((x) => x.o > 0)
  const losses = judged.filter((x) => x.o < 0)
  const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null)
  const winR = rs.filter((x) => x > 0)
  const lossR = rs.filter((x) => x < 0)
  const usdRows = closed.filter((r) => num(r.pnl_usd))
  const grossWin = usdRows.filter((r) => r.pnl_usd! > 0).reduce((t, r) => t + r.pnl_usd!, 0)
  const grossLoss = usdRows.filter((r) => r.pnl_usd! < 0).reduce((t, r) => t - r.pnl_usd!, 0)
  let streak = 0
  let longest = 0
  for (const x of judged) {
    streak = x.o < 0 ? streak + 1 : 0
    if (streak > longest) longest = streak
  }
  const byUsd = [...usdRows].sort((a, b) => a.pnl_usd! - b.pnl_usd!)
  const avgR = mean(rs)
  return {
    closed: closed.length,
    withR: rs.length,
    wins: wins.length,
    losses: losses.length,
    winRate: judged.length ? (wins.length / judged.length) * 100 : null,
    avgR,
    totalR: rs.length ? rs.reduce((x, y) => x + y, 0) : null,
    avgWinR: mean(winR),
    avgLossR: mean(lossR),
    expectancyR: avgR,
    profitFactor: grossLoss > 0 && usdRows.length ? grossWin / grossLoss : null,
    pnlUsd: usdRows.reduce((t, r) => t + r.pnl_usd!, 0),
    best: byUsd.length ? byUsd[byUsd.length - 1]! : null,
    worst: byUsd.length ? byUsd[0]! : null,
    longestLosingStreak: longest,
  }
}

export interface Group {
  key: string
  trades: number
  wins: number
  pnlUsd: number
  totalR: number
}

function groupBy(rows: Row[], keyOf: (r: Row) => string): Map<string, Group> {
  const m = new Map<string, Group>()
  for (const r of rows) {
    const key = keyOf(r)
    const g = m.get(key) ?? { key, trades: 0, wins: 0, pnlUsd: 0, totalR: 0 }
    g.trades++
    if ((outcome(r) ?? 0) > 0) g.wins++
    if (num(r.pnl_usd)) g.pnlUsd += r.pnl_usd
    if (num(r.realized_r)) g.totalR += r.realized_r
    m.set(key, g)
  }
  return m
}

/** P&L per coin, biggest absolute P&L first. */
export function byCoin(rows: readonly Row[], scope: Scope = 'all'): Group[] {
  return [...groupBy(closedRows(rows, scope), (r) => r.pair).values()].sort((a, b) => Math.abs(b.pnlUsd) - Math.abs(a.pnlUsd) || a.key.localeCompare(b.key))
}

/** Closed trades by something written down about them; the ones with nothing written come last, under `none`. */
export function byNote(rows: readonly Row[], noteOf: (r: Row) => string | null | undefined, none = 'Not written down'): Group[] {
  const all = [...groupBy(closedRows(rows), (r) => noteOf(r) ?? none).values()]
  return [...all.filter((g) => g.key !== none).sort((a, b) => b.totalR - a.totalR || a.key.localeCompare(b.key)), ...all.filter((g) => g.key === none)]
}

export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const

/** P&L per weekday of the close (UTC), Monday first; all seven days, empty ones at zero. */
export function byWeekday(rows: readonly Row[], scope: Scope = 'all'): Group[] {
  const m = groupBy(closedRows(rows, scope), (r) => WEEKDAYS[(new Date(r.closed!).getUTCDay() + 6) % 7]!)
  return WEEKDAYS.map((d) => m.get(d) ?? { key: d, trades: 0, wins: 0, pnlUsd: 0, totalR: 0 })
}

/** Groups in a fixed order, the empty ones left out. */
function inOrder(rows: readonly Row[], keys: readonly string[], keyOf: (r: Row) => string): Group[] {
  const m = groupBy(closedRows(rows), keyOf)
  return keys.flatMap((k) => m.get(k) ?? [])
}

const NO_ENTRY_TIME = 'No entry time'

export const bySide = (rows: readonly Row[]): Group[] => inOrder(rows, ['Long', 'Short'], (r) => (r.side === 'long' ? 'Long' : 'Short'))

const HOLDS = [
  ['Under 1 h', 1],
  ['1 to 4 h', 4],
  ['4 to 24 h', 24],
  ['1 to 3 days', 72],
  ['Over 3 days', Infinity],
] as const

/** By the time from entry to close. A time on an edge counts as the longer one. */
export function byHold(rows: readonly Row[]): Group[] {
  return inOrder(rows, [...HOLDS.map(([k]) => k), NO_ENTRY_TIME], (r) => {
    const h = (Date.parse(r.closed!) - Date.parse(r.opened ?? '')) / 3_600_000
    return h >= 0 ? HOLDS.find(([, under]) => h < under)![0] : NO_ENTRY_TIME
  })
}

const CASH = VENUES.filter((v) => v.id !== 'cme')
const SESSIONS = [['us', 'US'], ['europe', 'Europe'], ['asia', 'Asia']] as const
const SHUT = 'Markets shut'

/** The stock market in session at an entry, on the desk's own session clock. Where two overlap it is the one that opened last. */
function sessionOf(opened: string | null): string {
  const t = Date.parse(opened ?? '')
  if (!Number.isFinite(t)) return NO_ENTRY_TIME
  const last = new Map(sessionEdges(t - 86_400_000, t, CASH).map((e) => [e.venue, e]))
  const open = new Set([...last.values()].flatMap((e) => (e.edge === 'open' ? [e.region] : [])))
  return SESSIONS.find(([region]) => open.has(region))?.[1] ?? SHUT
}

export const bySession = (rows: readonly Row[]): Group[] => inOrder(rows, ['Asia', 'Europe', 'US', SHUT, NO_ENTRY_TIME], (r) => sessionOf(r.opened))

// ---- the Journal's own pictures: everything in R, by closing time ----

/** The running total in R after each closed trade that had a stop, starting at 0 just before the first. */
export function rCurve(rows: readonly Row[], scope: Scope = 'all'): Point[] {
  const closed = closedRows(rows, scope).filter((r) => num(r.realized_r))
  if (!closed.length) return []
  let v = 0
  const out: Point[] = [{ ts: Date.parse(closed[0]!.opened ?? closed[0]!.closed!) || Date.parse(closed[0]!.closed!), value: 0 }]
  for (const r of closed) out.push({ ts: Math.max(out[out.length - 1]!.ts + 1, Date.parse(r.closed!)), value: (v += r.realized_r!) })
  return out
}

/** How far each point sits under the highest before it, in the curve's own unit. */
export function belowPeak(points: readonly Point[]): Point[] {
  let peak = -Infinity
  return points.map((p) => ({ ts: p.ts, value: p.value - (peak = Math.max(peak, p.value)) }))
}

/** The last `days` of a curve, keeping the point before so the line starts at the window's edge. */
export function lastDays(points: readonly Point[], days: number | null, now: number): Point[] {
  if (days == null) return [...points]
  const from = now - days * 86_400_000
  const i = points.findIndex((p) => p.ts >= from)
  if (i < 0) return points.length ? [{ ts: from, value: points[points.length - 1]!.value }, { ts: now, value: points[points.length - 1]!.value }] : []
  return i > 0 ? [{ ts: from, value: points[i - 1]!.value }, ...points.slice(i)] : points.slice(i)
}

/** What each day closed, keyed YYYY-MM-DD (UTC, as the firms count days). */
export function byDay(rows: readonly Row[], pick: (r: Row) => number | null | undefined, scope: Scope = 'all'): Map<string, number> {
  const out = new Map<string, number>()
  for (const r of closedRows(rows, scope)) {
    const v = pick(r)
    if (!num(v)) continue
    const day = new Date(r.closed!).toISOString().slice(0, 10)
    out.set(day, (out.get(day) ?? 0) + v)
  }
  return out
}

/** A month as rows of seven from Monday; null pads the days outside it. */
export function monthDays(year: number, month: number): (string | null)[] {
  const first = new Date(Date.UTC(year, month, 1))
  const pad = (first.getUTCDay() + 6) % 7
  const n = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  return [...Array<null>(pad).fill(null), ...Array.from({ length: n }, (_, i) => new Date(Date.UTC(year, month, i + 1)).toISOString().slice(0, 10))]
}

/** Round steps for an axis that covers lo..hi in about `n` lines. */
export function ticks(lo: number, hi: number, n = 6): number[] {
  if (!(hi > lo)) return [lo]
  const raw = (hi - lo) / n
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= raw)!
  const out: number[] = []
  for (let i = Math.ceil(lo / step); i * step <= hi + step * 1e-9; i++) out.push(Number((i * step).toPrecision(12)) + 0)
  return out
}
