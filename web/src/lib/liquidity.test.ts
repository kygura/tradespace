import { expect, test } from 'bun:test'
import { EXAMPLE, money, moneyList, toInput } from './liquidity'

test('sizes read as typed: k, M, thousands separators, lists', () => {
  expect(money('$1.5M')).toBe(1_500_000)
  expect(money('2,000,000')).toBe(2_000_000)
  expect(money('abc')).toBeNaN()
  expect(moneyList('50k, 100k')).toEqual([50_000, 100_000])
  expect(moneyList('50,000, 100,000')).toEqual([50_000, 100_000])
  expect(moneyList('50000,100000')).toEqual([50_000, 100_000])
  expect(moneyList('1,3,5')).toEqual([1, 3, 5])
})

test('the example form is a valid request; a bad field is named', () => {
  expect(toInput(EXAMPLE)).toEqual({ coin: 'VVV', accountUsd: 2_000_000, positionsUsd: [50_000, 100_000], leverages: [1, 3, 5], sizeIs: 'margin', startDate: '2025-12-01', sharePct: 10, slippageX: 1 })
  expect(toInput({ ...EXAMPLE, leverages: '1x, 3x' })).toMatchObject({ leverages: [1, 3] })
  expect(toInput({ ...EXAMPLE, positions: 'lots' })).toContain('Position sizes')
})
