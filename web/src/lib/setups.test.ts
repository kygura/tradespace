import { expect, test } from 'bun:test'
import { accountsOf, riskOf, setupRows } from './setups'

const now = Date.parse('2026-01-06T12:00:00Z')
const row = (id: string, over: object = {}) => ({ id, at: '2026-01-06T10:00:00Z', expiresAt: null, accountLabel: 'Demo One', riskUsd: 20, ...over }) as never

test('a server from before the states: sorted by time alone, and live ones marked unchecked', () => {
  const items = [row('new'), row('old', { at: '2026-01-04T10:00:00Z' }), row('over', { expiresAt: '2026-01-06T11:00:00Z' })]
  expect(setupRows(items, 'live', now).map((x) => [x.id, x.unchecked])).toEqual([['new', true]])
  expect(setupRows(items, 'ended', now).map((x) => [x.id, x.ended])).toEqual([['old', 'lapsed'], ['over', 'lapsed']])
  expect(setupRows(items, 'refused', now)).toHaveLength(3)
})
test('a row from the new server is left as it is, and its accounts add up', () => {
  const x = row('a', { sizes: [{ accountLabel: 'Demo One', riskUsd: 20 }, { accountLabel: 'Demo Two', riskUsd: 15 }] })
  expect(setupRows([x], 'live', now)[0]).toBe(x)
  expect([riskOf(x), accountsOf(x)]).toEqual([35, '2 accounts'])
  expect(riskOf(row('b', { sizes: [{ accountLabel: null, riskUsd: null }] }))).toBeNull()
})
