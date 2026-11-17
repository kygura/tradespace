import { describe, expect, test } from 'bun:test'
import { barPosition, lockFor, openPnlUsd, rSoFar, sizeLadderToRisk, timeLeft } from './position'

describe('barPosition', () => {
  test('long: 0 at stop, 1 at target, clamped outside', () => {
    expect(barPosition('long', 90, 110, 90)).toBe(0)
    expect(barPosition('long', 90, 110, 100)).toBe(0.5)
    expect(barPosition('long', 90, 110, 110)).toBe(1)
    expect(barPosition('long', 90, 110, 80)).toBe(0)
    expect(barPosition('long', 90, 110, 130)).toBe(1)
  })
  test('short: stop above, target below', () => {
    expect(barPosition('short', 110, 90, 110)).toBe(0)
    expect(barPosition('short', 110, 90, 105)).toBe(0.25)
    expect(barPosition('short', 110, 90, 85)).toBe(1)
    expect(barPosition('short', 110, 90, 120)).toBe(0)
  })
  test('null without numbers or with stop and target on the wrong sides', () => {
    expect(barPosition('long', null, 110, 100)).toBeNull()
    expect(barPosition('long', 90, null, 100)).toBeNull()
    expect(barPosition('long', 90, 110, null)).toBeNull()
    expect(barPosition('long', 110, 90, 100)).toBeNull()
    expect(barPosition('short', 90, 110, 100)).toBeNull()
    expect(barPosition('long', 100, 100, 100)).toBeNull()
  })
})

describe('rSoFar', () => {
  test('long', () => {
    expect(rSoFar('long', 100, 95, 103)).toBeCloseTo(0.6)
    expect(rSoFar('long', 100, 95, 95)).toBeCloseTo(-1)
  })
  test('short', () => {
    expect(rSoFar('short', 100, 105, 97)).toBeCloseTo(0.6)
    expect(rSoFar('short', 100, 105, 110)).toBeCloseTo(-2)
  })
  test('null when the stop is on the wrong side or missing', () => {
    expect(rSoFar('long', 100, 105, 101)).toBeNull()
    expect(rSoFar('short', 100, 95, 101)).toBeNull()
    expect(rSoFar('long', 100, null, 101)).toBeNull()
    expect(rSoFar('long', 100, 100, 101)).toBeNull()
  })
})

describe('openPnlUsd', () => {
  test('side-aware', () => {
    expect(openPnlUsd('long', 100, 1000, 110)).toBeCloseTo(100)
    expect(openPnlUsd('short', 100, 1000, 110)).toBeCloseTo(-100)
    expect(openPnlUsd('long', null, 1000, 110)).toBeNull()
  })
})

describe('timeLeft', () => {
  const now = Date.parse('2026-11-17T10:00:00Z')
  test('minutes and hours, never seconds', () => {
    expect(timeLeft('2026-11-17T10:45:00Z', now)).toBe('45 min')
    expect(timeLeft('2026-11-17T10:00:20Z', now)).toBe('1 min')
    expect(timeLeft('2026-11-17T13:20:00Z', now)).toBe('3 h 20 min')
    expect(timeLeft('2026-11-17T14:00:00Z', now)).toBe('4 h')
  })
  test('null once passed or unreadable', () => {
    expect(timeLeft('2026-11-17T09:59:00Z', now)).toBeNull()
    expect(timeLeft('nope', now)).toBeNull()
    expect(timeLeft(null, now)).toBeNull()
  })
})

describe('lockFor', () => {
  const now = Date.parse('2026-11-17T10:00:00Z')
  const later = '2026-11-17T12:00:00Z'
  const past = '2026-11-17T09:00:00Z'
  test('coin lock matches the coin, case-insensitive', () => {
    const c = { coins: [{ pair: 'BTC', until: later, tradeId: 't1' }], day: null }
    expect(lockFor(c, 'btc', now)).toEqual({ kind: 'coin', until: later })
    expect(lockFor(c, 'ETH', now)).toBeNull()
  })
  test('day lock covers every coin; expired locks are ignored', () => {
    expect(lockFor({ coins: [], day: { until: later, tradeIds: ['a', 'b'] } }, 'ETH', now)).toEqual({ kind: 'day', until: later })
    expect(lockFor({ coins: [{ pair: 'BTC', until: past, tradeId: 't' }], day: { until: past, tradeIds: [] } }, 'BTC', now)).toBeNull()
    expect(lockFor(undefined, 'BTC', now)).toBeNull()
  })
})

describe('sizeLadderToRisk', () => {
  test('equal rungs when none has a size', () => {
    const s = sizeLadderToRisk('long', [{ price: 100, size: null }, { price: 98, size: null }], 95, 70)!
    // loss per unit pair = 5 + 3 = 8, so each rung gets 70 / 8.
    expect(s[0]).toBeCloseTo(8.75)
    expect(s[1]).toBeCloseTo(8.75)
  })
  test('keeps proportions, short side', () => {
    const s = sizeLadderToRisk('short', [{ price: 100, size: 1 }, { price: 102, size: 2 }], 105, 110)!
    // loss = 1×5 + 2×3 = 11 per unit of k.
    expect(s[0]).toBeCloseTo(10)
    expect(s[1]).toBeCloseTo(20)
  })
  test('null with the stop on the wrong side', () => {
    expect(sizeLadderToRisk('long', [{ price: 100, size: 1 }], 101, 50)).toBeNull()
    expect(sizeLadderToRisk('long', [{ price: 100, size: 1 }], null, 50)).toBeNull()
  })
})
