// The timing layer on the desk (docs/timing-spec.md section 5): the trapped-side map per coin, each setup's timing state
// with its checks, the calibration report and each verdict's call against what happened. Pure helpers; the panels are
// in ui/components/TimingPanels.tsx.
import type { ForcedFlow, Pressure } from '../../../src/watch/forced.ts'
import type { ManualSetup } from '../../../src/desk/inbox.ts'
import type { CalGroup, CalibrationReport } from '../../../src/verdicts/calibration.ts'
import { level } from './num'
import type { VerdictRow } from '../../../src/verdicts/read.ts'

export type { ForcedFlow, Pressure, ManualSetup, CalGroup, CalibrationReport, VerdictRow }
export type ForcedView = { at: string | null; coins: Record<string, ForcedFlow> }

/** The three nearest pressure items with a distance, then the rest (funding cost, expiry) to fill three. */
export function topPressure(f: Pick<ForcedFlow, 'pressure'>, n = 3): Pressure[] {
  const near = f.pressure.filter((p) => p.distanceAtr != null).sort((a, b) => Math.abs(a.distanceAtr!) - Math.abs(b.distanceAtr!))
  const rest = f.pressure.filter((p) => p.distanceAtr == null)
  return [...near, ...rest].slice(0, n)
}

/** Coins with a trapped side first (breaking before not), then by crowding. */
export function forcedRows(v: ForcedView | null): ForcedFlow[] {
  if (!v) return []
  return Object.values(v.coins).sort(
    (a, b) => Number(b.trappedSide !== 'none') - Number(a.trappedSide !== 'none') || Number(b.breaking) - Number(a.breaking) || b.crowding - a.crowding || (a.coin < b.coin ? -1 : 1),
  )
}

const KIND: Record<string, string> = { liq_cluster: 'liquidations', stop_pool: 'stop pool', funding_cost: 'funding cost', oi_build_at_level: 'OI build', expiry: 'expiry', unlock: 'unlock' }

/** One pressure item as a line: "stop pool 105.2 (0.8 ATR), longs out". */
export function pressureLine(p: Pressure): string {
  const at = p.level != null ? ` ${level(p.level)}` : ''
  const d = p.distanceAtr != null ? ` (${Math.abs(p.distanceAtr).toFixed(1)} ATR)` : ''
  return `${KIND[p.kind] ?? p.kind}${at}${d}, ${p.side === 'long' ? 'longs' : 'shorts'} out`
}

/** Setups that carry timing, live ones first, newest first. */
export function timedSetups(items: readonly ManualSetup[]): ManualSetup[] {
  const live = (s: ManualSetup) => (s.state === 'logged' || s.state === 'armed' || s.state === 'held' ? 1 : 0)
  return items.filter((s) => s.timing && (s.timing.checks.length || s.timing.forced)).sort((a, b) => live(b) - live(a) || (a.createdAt < b.createdAt ? 1 : -1))
}

/** The read's lines whose numbers had no source on the server, in a sentence; null when none or not checked. */
export function unbackedLine(s: Pick<ManualSetup, 'read'>): string | null {
  const u = s.read?.unbacked
  if (!u?.length) return null
  return `No source for: ${u.map((x) => `${x.line} (${x.numbers.join(', ')})`).join('; ')}`
}

/** The outcome of a graded verdict, as the calibration counts it. */
export function verdictOutcome(v: Pick<VerdictRow, 'grade' | 'kill'>): 'target' | 'kill' | 'open' | 'neither' | 'not graded' | 'no kill' {
  if (v.kill == null) return 'no kill'
  const t = v.grade?.touch
  if (!t) return 'not graded'
  return t.first === 'none' ? 'neither' : t.first
}

/** Take and watch verdicts, newest first: the ones that carry a call. */
export function verdictCalls(rows: readonly VerdictRow[] | undefined, limit = 30): VerdictRow[] {
  return (rows ?? []).filter((v) => v.verdict !== 'pass').sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, limit)
}

/** The rows the desk shows: the scale window's groups with data, setup-and-side first. */
export function calibrationRows(r: CalibrationReport | null, days = 90): CalGroup[] {
  const w = r?.windows.find((x) => x.days === days)
  if (!w) return []
  const order = ['setup_side', 'against_consensus', 'forced', 'coin_group', 'side', 'setup']
  return [...w.groups].filter((g) => g.n > 0).sort((a, b) => order.indexOf(a.by) - order.indexOf(b.by) || b.n - a.n)
}

const BY: Record<string, string> = { setup_side: 'setup', against_consensus: 'against the crowd', forced: 'forced trigger', coin_group: 'coins', side: 'side', setup: 'kind' }
export const calLabel = (g: Pick<CalGroup, 'by' | 'group'>) =>
  g.by === 'against_consensus' ? `${BY[g.by]}: ${g.group === 'true' ? 'yes' : 'no'}` : g.by === 'setup_side' ? g.group.replace(/_/g, ' ') : `${BY[g.by] ?? g.by}: ${g.group}`
