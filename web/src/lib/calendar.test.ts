import { describe, expect, test } from 'bun:test'
import { dayCells, flatFrom, monthWeeks, windowMonths, yearRows } from './calendar'

const DAY = 86_400_000
const t0 = Date.parse('2025-01-01')

describe('calendar helpers', () => {
  test('day returns come from the time-weighted curve when there is one', () => {
    const equity = [1000, 1100, 2200].map((value, i) => ({ ts: t0 + i * DAY, value }))
    const twr = [1000, 1100, 1210].map((value, i) => ({ ts: t0 + i * DAY, value }))
    const plain = dayCells({ equity })
    expect(plain.get('2025-01-01')!.returnPct).toBeUndefined()
    expect(plain.get('2025-01-03')!.returnPct).toBeCloseTo(100)
    const withFlows = dayCells({ equity, twr })
    expect(withFlows.get('2025-01-03')!.returnPct).toBeCloseTo(10)
    expect(withFlows.get('2025-01-03')!.valueUsd).toBe(2200)
  })

  test('year rows compound the months; a year with no months has no total', () => {
    const rows = yearRows([{ month: '2025-01', returnPct: 10 }, { month: '2025-03', returnPct: -10 }], '2025-01-01', '2026-12-31')
    expect(rows.map((r) => r.year)).toEqual([2025, 2026])
    expect(rows[0]!.months[1]).toBeUndefined()
    expect(rows[0]!.totalPct).toBeCloseTo(-1)
    expect(rows[1]!.totalPct).toBeUndefined()
  })

  test('month weeks start on Monday; Jan 2025 opens on a Wednesday', () => {
    const w = monthWeeks('2025-01')
    expect(w[0]).toEqual([null, null, '2025-01-01', '2025-01-02', '2025-01-03', '2025-01-04', '2025-01-05'])
    expect(w.flat().filter(Boolean)).toHaveLength(31)
    expect(w.every((x) => x.length === 7)).toBe(true)
  })

  test('window months and the flat date', () => {
    expect(windowMonths('2025-01-01', '2026-12-31')).toHaveLength(24)
    const config = { startDate: '2025-01-02', initialCapitalUsd: 1, allocations: [], rebalance: 'none' as const, schedule: [{ date: '2025-09-30', allocations: [{ coin: 'USDC', weightPct: 100 }] }] }
    expect(flatFrom({ config, moves: [{ step: 0, date: '2025-09-30', valueUsd: 1 }] })).toBe('2025-09-30')
    expect(flatFrom({ config, moves: [] })).toBeNull()
  })
})
