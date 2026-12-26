// The account strip's figures. All of them come from closed trades and from what the open stops would lose, never from
// an open trade's running result, so nothing on the strip moves with the price (docs/calm-desk-spec.md §1). Pure.
import type { AccountMode } from './api'
import type { AcctId, DeskState } from './types'

export interface AccountLine {
  size: number
  /** What can still be lost today if every open stop fills: the tighter of his own daily stop and the firm's. */
  leftToday: number
  /** The same at the start of the day with nothing open: his own daily stop in dollars. */
  dayLimit: number
  /** Dollars above the firm's floor if every open stop fills. */
  aboveFloor: number
  /** What the open trades lose at their stops. */
  atRisk: number
  /** Profit from closed trades against the profit the plan asks for, 0 to 1; null when there is no target. */
  target: number | null
  /** Coins open without a stop: then the figures above can't be worked out. */
  noStop: string[]
}

export function accountLine(state: DeskState, id: AcctId): AccountLine {
  const s = state.stats[id]
  const atRisk = (s.open_risk / 100) * s.size
  const own = (s.own_day_room / 100) * s.size
  const live = id === 'propr' && s.source === 'propr' ? state.propr.live : null
  // Balance, not equity: the balance moves when a trade closes, equity with every tick.
  const firm = live ? live.balance - live.dayStartBalance * (1 - (live.dailyPct ?? s.daily) / 100) - atRisk : s.daily_room_usd
  const floor = live?.floorUsd ?? s.floor_usd
  return {
    size: s.size,
    leftToday: Math.max(0, Math.min(own, firm)),
    dayLimit: (state.limits.dayLossPct / 100) * s.size,
    aboveFloor: Math.max(0, s.balance_usd - floor - atRisk),
    atRisk,
    target: s.target_usd > 0 ? Math.max(0, Math.min(1, s.progress_usd / s.target_usd)) : null,
    noStop: s.unprotected,
  }
}

const MODE: Record<AccountMode, string> = { dry: 'Practice', approve: 'Asks first', auto: 'Automatic' }

/** The mode of a firm's desk accounts in a word; "Mixed" when they differ, null when the desk lists none. */
export function modeWord(state: DeskState, id: AcctId, modes: Record<string, AccountMode> | undefined): string | null {
  const mine = (state.desk?.accounts ?? []).filter((a) => a.platform === id && a.enabled)
  if (!modes || !mine.length) return null
  const all = new Set(mine.map((a) => modes[a.id] ?? 'dry'))
  return all.size === 1 ? MODE[[...all][0]!] : 'Mixed modes'
}
