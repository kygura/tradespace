import { describe, expect, test } from 'bun:test'
import { accountLine, modeWord } from './accountLine'
import type { DeskState } from './types'

const state = (over: { propr?: object; live?: object | null; accounts?: object[] } = {}) =>
  ({
    limits: { dayLossPct: 1.5 },
    propr: { live: over.live ?? null },
    desk: { accounts: over.accounts ?? [] },
    stats: {
      propr: { source: 'journal', size: 10_000, open_risk: 0.4, own_day_room: 1.1, daily: 3, daily_room_usd: 260, balance_usd: 10_180, floor_usd: 9_400, target_usd: 1_000, progress_usd: 180, unprotected: [], ...over.propr },
    },
  }) as unknown as DeskState

describe('the account strip', () => {
  test('counts every open stop as if it filled', () => {
    const a = accountLine(state(), 'propr')
    expect(a.atRisk).toBeCloseTo(40)
    expect(a.leftToday).toBeCloseTo(110)
    expect(a.dayLimit).toBeCloseTo(150)
    expect(a.aboveFloor).toBeCloseTo(740)
    expect(a.target).toBeCloseTo(0.18)
  })
  test('does not move with an open trade’s running result', () => {
    const live = (equity: number) => ({ balance: 10_180, equity, dayStartBalance: 10_180, dailyPct: 3, floorUsd: 9_400 })
    const at = (equity: number) => accountLine(state({ propr: { source: 'propr' }, live: live(equity) }), 'propr')
    expect(at(10_300)).toEqual(at(9_900))
  })
  test('takes the firm’s daily room when it is the tighter one, and never goes under zero', () => {
    expect(accountLine(state({ propr: { daily_room_usd: 60 } }), 'propr').leftToday).toBe(60)
    expect(accountLine(state({ propr: { daily_room_usd: -60, balance_usd: 9_300, progress_usd: -700 } }), 'propr')).toMatchObject({ leftToday: 0, aboveFloor: 0, target: 0 })
  })
  test('has no target once there is none', () => {
    expect(accountLine(state({ propr: { target_usd: 0 } }), 'propr').target).toBeNull()
  })
  test('names the mode, and says when the desk’s accounts differ', () => {
    const s = state({ accounts: [{ id: 'a', platform: 'propr', enabled: true }, { id: 'b', platform: 'propr', enabled: true }, { id: 'c', platform: 'propr', enabled: false }] })
    expect(modeWord(s, 'propr', { a: 'approve', b: 'approve', c: 'auto' })).toBe('Asks first')
    expect(modeWord(s, 'propr', { a: 'approve' })).toBe('Mixed modes')
    expect(modeWord(s, 'propr', undefined)).toBeNull()
  })
})
