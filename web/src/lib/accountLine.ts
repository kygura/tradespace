// The account strip's figures. All of them come from closed trades and from what the open stops would lose, never from
// an open trade's running result, so nothing on the strip moves with the price (docs/calm-desk-spec.md §1). Pure.
import { RESET_OFFSET } from '../../../src/journal/firms.ts'
import type { AccountMode } from './api'
import { compact } from './num'
import type { AcctId, DeskState } from './types'

export interface AccountLine {
  size: number
  /** From closed trades. */
  balance: number
  /** What can still be lost today if every open stop fills: the tighter of his own daily stop and the firm's. */
  leftToday: number
  /** The same at the start of the day with nothing open: his own daily stop in dollars. */
  dayLimit: number
  /** Dollars above the firm's floor if every open stop fills. */
  aboveFloor: number
  /** What the open trades lose at their stops. */
  atRisk: number
  riskPct: number
  /** From the starting size down to the floor. */
  floorRoom: number
  /** Profit still to make before the target, and the whole of it. */
  toTarget: number
  targetUsd: number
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
    balance: s.balance_usd,
    riskPct: s.open_risk,
    floorRoom: s.size - floor,
    toTarget: Math.max(0, s.target_usd - s.progress_usd),
    targetUsd: s.target_usd,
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

const FIRM: Record<AcctId, string> = { propr: 'Propr', breakout: 'Breakout' }
/** The account as he calls it: "Propr 25K". */
export const accountName = (state: DeskState, id: AcctId) => `${FIRM[id]} ${compact(state.stats[id].size).replace('.0K', 'K')}`

/** The moment the firm's day starts again. */
export function resetAt(id: AcctId, now: number): number {
  const day = 86_400_000
  return Math.ceil((now - RESET_OFFSET[id]) / day) * day + RESET_OFFSET[id]
}
/** The same, in this device's time: "01:00". */
export const nextReset = (id: AcctId, now: number) => new Date(resetAt(id, now)).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
