import { describe, expect, test } from 'bun:test'
import { fallText, labelRows, yearVol } from './cycle'

describe('the Bitcoin cycle section', () => {
  test('a fall', () => {
    expect([-0.7667, -0.5, 0, -0.0001].map(fallText)).toEqual(['−76.7%', '−50%', '0%', '0%'])
  })
  test('a volatility, or no such day yet', () => {
    expect([0.7451, null].map(yearVol)).toEqual(['75%', '–'])
  })
  test('year labels that would touch stand on different rows', () => {
    expect(labelRows([100, 300, 280, 200])).toEqual([0, 1, 0, 0])
    expect(labelRows([])).toEqual([])
  })
})
