// The account strip's figures. All of them come from closed trades and from what the open stops would lose, never from
// an open trade's running result, so nothing on the strip moves with the price (docs/calm-desk-spec.md §1). Pure.
import { RESET_OFFSET } from '../../../src/journal/firms.ts'
import type { AccountMode } from './api'
import { shortPropr } from './accounts'
import { clock, compact } from './num'
import type { AcctId, DeskState, Row } from './types'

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
  /** When the firm was last read, once that is over an hour ago: then only the balance is shown, as it was. */
  old: string | null
  /** The room figures can be worked out: a fresh read, and a stop on every open trade. */
  known: boolean
  /** Coins open without a stop: then the figures above can't be worked out. */
  noStop: string[]
}

/** A read of the firm older than this is no longer today's news. */
export const OLD_READ_MS = 3_600_000

/** When the account was last read, once that is over an hour ago; null while it is fresh, and for an account no firm
 * reports on (Breakout), whose figures are the journal's own. `proprAccount`: one of several, as a row names it. */
export function oldRead(state: Pick<DeskState, 'propr'>, id: AcctId, now = Date.now(), proprAccount?: string | null): string | null {
  if (id !== 'propr' || !state.propr.enabled) return null
  const one = proprAccount ? state.propr.accounts?.find((a) => a.accountId === proprAccount)?.live : null
  const at = one?.readAt ?? state.propr.readAt
  return at && now - Date.parse(at) > OLD_READ_MS ? at : null
}

export function accountLine(state: DeskState, id: AcctId, now = Date.now()): AccountLine {
  const s = state.stats[id]
  const old = oldRead(state, id, now)
  if (old && state.propr.live) return lastSeen(state, id, old)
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
    old,
    known: !old && s.unprotected.length === 0,
  }
}

/** The account as the firm last showed it. What was left to lose that day says nothing about today, so it isn't given. */
function lastSeen(state: DeskState, id: AcctId, old: string): AccountLine {
  const s = state.stats[id]
  const live = state.propr.live!
  const size = live.startingBalance
  const floor = live.floorUsd ?? size * (1 - s.dd / 100)
  const targetUsd = (s.tgt / 100) * size
  const made = live.balance - size
  return {
    size, balance: live.balance, riskPct: 0, floorRoom: size - floor, targetUsd,
    toTarget: Math.max(0, targetUsd - made),
    leftToday: 0, dayLimit: (state.limits.dayLossPct / 100) * size,
    aboveFloor: Math.max(0, live.balance - floor), atRisk: 0,
    target: targetUsd > 0 ? Math.max(0, Math.min(1, made / targetUsd)) : null,
    noStop: [], old, known: false,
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
const IDS: AcctId[] = ['propr', 'breakout']

/** The desk account a firm's figures stand on: the one its reads come from, else the first the server lists. */
function deskAccount(state: DeskState, id: AcctId) {
  const mine = (state.desk?.accounts ?? []).filter((a) => a.platform === id)
  const main = id === 'propr' && state.propr.live ? `propr-${shortPropr(state.propr.live.accountId)}` : null
  return mine.find((a) => a.id === main) ?? mine[0] ?? null
}

const clean = (label: string | undefined) => label?.replace(/\s*\([\w-]+\)\s*$/, '').trim()

/** The account's name from the server's list ("Propr 25K Turbo"), without its id. */
export function accountName(state: DeskState, id: AcctId): string {
  const own = clean(deskAccount(state, id)?.label)
  if (own) return own
  // Not on the list: the size the firm itself last gave, and no size at all rather than a default.
  const size = id === 'propr' ? state.propr.live?.startingBalance : null
  return size ? `${FIRM[id]} ${compact(size).replace('.0K', 'K')}` : FIRM[id]
}

/** The account a trade is on, by the same name the header gives it. One of several Propr accounts the list doesn't name goes
 * by the end of its id. */
export function rowAccount(r: Pick<Row, 'account' | 'propr_account'>, state: DeskState): string {
  if (r.account !== 'propr' || !r.propr_account || r.propr_account === state.propr.live?.accountId) return accountName(state, r.account)
  const id = shortPropr(r.propr_account)
  const own = clean(state.desk?.accounts.find((a) => a.id === `propr-${id}`)?.label)
  return own || ((state.propr.accounts?.length ?? 0) > 1 ? `Propr, ending ${id.slice(-4)}` : accountName(state, 'propr'))
}

/** The accounts to choose from: a firm the server lists no active account for any more is left out, and never all of them. */
export function openAccounts(state: Pick<DeskState, 'desk'>): AcctId[] {
  const open = IDS.filter((id) => !state.desk?.closed?.includes(id))
  return open.length ? open : IDS
}

/** The moment the firm's day starts again. */
export function resetAt(id: AcctId, now: number): number {
  const day = 86_400_000
  return Math.ceil((now - RESET_OFFSET[id]) / day) * day + RESET_OFFSET[id]
}
/** The same, in this device's time: "01:00". */
export const nextReset = (id: AcctId, now: number) => clock(resetAt(id, now))
