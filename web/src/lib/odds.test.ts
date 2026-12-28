import { describe, expect, test } from 'bun:test'
import { apart, fromLevels, toLevels } from './odds'
import { dayText, spaced } from './num'

describe('levels typed for path odds', () => {
  test('plain writing becomes what the server reads, and back', () => {
    expect(toLevels('btc 58500, 66000; ETH 1500')).toBe('BTC:58500,66000;ETH:1500')
    expect(fromLevels('BTC:58500,66000;ETH:1500')).toBe('BTC 58500, 66000; ETH 1500')
    expect(toLevels(fromLevels('BTC:58500,66000'))).toBe('BTC:58500,66000')
  })
  test('the old way of writing them still works, and thousands are one price', () => {
    expect(toLevels('BTC:58500,66000;ETH:1500')).toBe('BTC:58500,66000;ETH:1500')
    expect(toLevels('BTC 58,500, 66,000')).toBe('BTC:58500,66000')
  })
  test('a part with no coin or no price is left out', () => expect(toLevels('58500; ETH; ; SOL 0')).toBe(''))
})

describe('days and levels in words', () => {
  const NOW = Date.parse('2026-12-26T12:00:00Z')
  test('a day', () => {
    expect(dayText('2026-12-31', NOW)).toBe('Dec 31')
    expect(dayText('2027-01-05', NOW)).toBe('Jan 5, 2027')
    expect(dayText('Friday', NOW)).toBe('Friday')
    expect(dayText(null)).toBe('')
  })
  test('thousands apart, years and decimals left alone', () => {
    expect(spaced('~66560')).toBe('~66,560')
    expect(spaced('A close over 67840.5 in 2026')).toBe('A close over 67,840.5 in 2026')
    expect(spaced('66,560 and 0.209971')).toBe('66,560 and 0.209971')
  })
})

test('level names on the fan keep their order, a line apart, inside the drawing', () => {
  const ys = [150, 20, 22, 151, 199]
  const got = apart(ys, 13, 10, 200)
  const order = [1, 2, 0, 3, 4]
  for (let i = 1; i < order.length; i++) expect(got[order[i]!]! - got[order[i - 1]!]!).toBeGreaterThanOrEqual(13)
  expect(Math.min(...got)).toBeGreaterThanOrEqual(10)
  expect(Math.max(...got)).toBeLessThanOrEqual(200)
  expect(apart([50, 90], 13, 10, 200)).toEqual([50, 90])
})
