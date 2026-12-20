// Branch calendar (src/branches/calendar.ts): the calls, and the pure helpers that turn a run into a month table and
// a day grid.
import { api } from './api'
import type { BranchConfig, Pt, SimStats } from './sim'

export interface CalendarOption {
  id: string
  name: string
  source: 'backtest' | 'saved'
  startDate: string
  endDate: string | null
}

export interface CalendarRun {
  id: string
  name: string
  source: 'backtest' | 'saved'
  from: string
  to: string
  computed_at: string
  config: BranchConfig
  equity: Pt[]
  twr?: Pt[]
  btc: Pt[]
  monthly: { month: string; returnPct: number }[]
  moves: { step: number; date: string; valueUsd: number }[]
  stats: SimStats
  notes: string[]
}

export const listCalendar = () => api<CalendarOption[]>('/api/branches/calendar')
export const runCalendar = (id: string) => api<CalendarRun>('/api/branches/calendar', { body: { id } })

const ymd = (ts: number) => new Date(ts).toISOString().slice(0, 10)

export interface DayCell {
  date: string // YYYY-MM-DD
  /** Close-to-close change, percent. Absent on the first day of the run. */
  returnPct?: number
  valueUsd: number
}

/** One entry per replayed day. Returns come from the time-weighted curve when there is one, so cash moving in or out
 * doesn't show as a gain or a loss; the value is always the portfolio's own. */
export function dayCells(run: Pick<CalendarRun, 'equity' | 'twr'>): Map<string, DayCell> {
  const growth = run.twr && run.twr.length === run.equity.length ? run.twr : run.equity
  const out = new Map<string, DayCell>()
  run.equity.forEach((p, i) => {
    const prev = i > 0 ? growth[i - 1]!.value : 0
    const cell: DayCell = { date: ymd(p.ts), valueUsd: p.value }
    if (i > 0 && prev > 0) cell.returnPct = (growth[i]!.value / prev - 1) * 100
    out.set(cell.date, cell)
  })
  return out
}

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export interface YearRow {
  year: number
  /** Index 0 = January; undefined where the run has no such month. */
  months: (number | undefined)[]
  /** The months compounded; undefined when the year has none. */
  totalPct?: number
}

/** The month table: one row per year of the window, twelve months and the year compounded. */
export function yearRows(monthly: CalendarRun['monthly'], from: string, to: string): YearRow[] {
  const byMonth = new Map(monthly.map((m) => [m.month, m.returnPct]))
  const rows: YearRow[] = []
  for (let y = +from.slice(0, 4); y <= +to.slice(0, 4); y++) {
    const months = MONTHS.map((_, i) => byMonth.get(`${y}-${String(i + 1).padStart(2, '0')}`))
    const have = months.filter((m): m is number => m !== undefined)
    rows.push({ year: y, months, ...(have.length && { totalPct: (have.reduce((g, m) => g * (1 + m / 100), 1) - 1) * 100 }) })
  }
  return rows
}

/** The weeks of a month, Monday first; null pads the days outside it. */
export function monthWeeks(month: string): (string | null)[][] {
  const [y, m] = month.split('-').map(Number) as [number, number]
  const first = new Date(Date.UTC(y, m - 1, 1))
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const lead = (first.getUTCDay() + 6) % 7
  const cells: (string | null)[] = Array.from({ length: lead }, () => null)
  for (let d = 1; d <= days; d++) cells.push(`${month}-${String(d).padStart(2, '0')}`)
  while (cells.length % 7) cells.push(null)
  const weeks: (string | null)[][] = []
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7))
  return weeks
}

/** Every month of the window, oldest first. */
export function windowMonths(from: string, to: string): string[] {
  const out: string[] = []
  let y = +from.slice(0, 4)
  let m = +from.slice(5, 7)
  const endY = +to.slice(0, 4)
  const endM = +to.slice(5, 7)
  while (y < endY || (y === endY && m <= endM)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`)
    m === 12 ? ((m = 1), y++) : m++
  }
  return out
}

/** Cell tint for a return: green up, red down, stronger with size up to `full` percent. */
export function heat(returnPct: number | undefined, full: number): string | undefined {
  if (returnPct === undefined || returnPct === 0 || !Number.isFinite(returnPct)) return undefined
  const share = Math.min(1, Math.abs(returnPct) / full)
  const pctMix = Math.round(10 + share * 45)
  return `color-mix(in srgb, var(--color-${returnPct > 0 ? 'green' : 'red'}) ${pctMix}%, transparent)`
}

/** Where the branch ends up all in stablecoins: the date of the move that took it there, else null. */
export function flatFrom(run: Pick<CalendarRun, 'config' | 'moves'>): string | null {
  const steps = run.config.schedule ?? []
  const last = run.moves.at(-1)
  if (!last) return null
  const step = steps[last.step]
  return step && step.allocations.every((a) => a.coin === 'USDC' || a.coin === 'USDT') ? last.date : null
}
