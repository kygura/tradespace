import { describe, expect, test } from 'bun:test'
import type { GoalView } from './api'
import { datesIn } from './num'
import { planLines, spread } from './planLines'

const D = 86_400_000
const now = 1000 * D + D / 2
const daily = Array.from({ length: 40 }, (_, i) => ({ t: (961 + i) * D, o: 100, h: 110 + i, l: 90 - i, c: 100, v: 1 }))
const step = (id: string, check: unknown, ran = false) => ({ id, title: id, status: ran ? 'met' : 'active', checks: check ? [{ id: 'c1', check }] : [], step: { do: { act: 'close' }, wait_days: 0, ...(ran ? { ran: {} } : {}) } })
const goal = (side: 'long' | 'short', positionId: string | null) =>
  ({
    plan: { coin: 'ETH', side, state: 'running', thesisNode: 'n1', positionId, entry: positionId ? 100 : null },
    nodes: [
      { id: 'n1', status: 'active', checks: [{ id: 'c1', check: { kind: 'price_vs_live', asset: 'ETH', op: '<', ref: '20d_low', close: '1d' } }] },
      step('n2', null, true),
      step('n3', { kind: 'since_entry', op: '>=', pct: 10 }),
      step('n4', { kind: 'since_entry', op: '>=', pct: 20 }),
    ],
  }) as unknown as GoalView

describe('a plan on its chart', () => {
  test('entry, stop, the next step, the later ones and what ends it, for a long and a short', () => {
    const of = (side: 'long' | 'short') => planLines(goal(side, 'p'), 95, daily, now).map((l) => [l.kind, l.label, Math.round(l.price)])
    // The 20 whole days before today: the lowest is yesterday's.
    expect(of('long')).toEqual([['entry', 'Entry', 100], ['stop', 'Stop', 95], ['next', 'Step 2', 110], ['later', 'Step 3', 120], ['ends', 'Ends', 52]])
    expect(of('short').slice(2, 4)).toEqual([['next', 'Step 2', 90], ['later', 'Step 3', 80]])
  })
  test('a stop at the entry is one line, and before the trade there is neither', () => {
    expect(planLines(goal('long', 'p'), 100, daily, now)[0]).toEqual({ kind: 'entry', label: 'Entry, stop', price: 100 })
    expect(planLines(goal('long', null), null, daily, now).map((l) => l.kind)).toEqual(['ends'])
  })
  test('without the candles a level has no line', () => expect(planLines(goal('long', null), null, daily.slice(-5), now)).toEqual([]))
  test('labels keep apart, in order and inside the box', () => {
    expect(spread([50, 52, 10], 14, 0, 100)).toEqual([50, 64, 10])
    expect(spread([98, 99], 14, 0, 100)).toEqual([86, 100])
  })
})

test('days inside a server sentence are written as everywhere else', () => {
  const at = Date.parse('2026-12-29T00:00:00Z')
  expect(datesIn('until 2027-02-27, from 2026-12-30', at)).toBe('until Feb 27, 2027, from Dec 30')
  expect(datesIn('stop 2976', at)).toBe('stop 2976')
})
