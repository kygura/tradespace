import { describe, expect, test } from 'bun:test'
import { mergeLevels, railModel } from './rail'

const L = (price: number, usd: number) => ({ price, usd })
const clear = (ys: number[]) => ys.every((y, i) => i === 0 || y - ys[i - 1]! >= 0.0599)

describe('rail', () => {
  test('neighbours within 1.5% of the range become one, with the sum, at the larger one’s price', () => {
    expect(mergeLevels([L(100, 2), L(101, 5), L(150, 1)], 100)).toEqual([L(101, 7), L(150, 1)])
  })
  test('at most five a side, the largest kept, high prices at the top', () => {
    const levels = Array.from({ length: 8 }, (_, i) => [L(110 + i * 10, i + 1), L(90 - i * 10, i + 1)]).flat()
    const { rows, nowY } = railModel(levels, 100)
    expect(rows.length).toBe(10)
    expect(rows.map((r) => r.price)).toEqual([...rows.map((r) => r.price)].sort((a, b) => b - a))
    expect(rows.filter((r) => r.price > 100).every((r) => r.y < nowY)).toBe(true)
    expect(rows.filter((r) => r.usd < 4)).toEqual([])
    expect(rows.filter((r) => r.big).map((r) => r.price)).toEqual([180, 20])
  })
  test('labels never overlap each other or the price, however the levels bunch', () => {
    const cases = [
      [L(101, 1), L(103, 1), L(105, 1), L(107, 1), L(109, 1), L(1, 5)],
      [L(200, 1), L(197, 1), L(194, 1), L(191, 1), L(188, 1)],
      [L(99, 3), L(97, 2), L(95, 1), L(300, 4)],
      [L(100, 3)],
    ]
    for (const c of cases) {
      const { rows, nowY } = railModel(c, 100)
      const ys = [...rows.map((r) => r.y), nowY].sort((a, b) => a - b)
      expect(clear(ys)).toBe(true)
      expect(ys[0]).toBeGreaterThanOrEqual(-1e-9)
      expect(ys.at(-1)).toBeLessThanOrEqual(1 + 1e-9)
    }
  })
  test('nothing to show without levels or a price', () => {
    expect(railModel([], 100).rows).toEqual([])
    expect(railModel([L(1, 1)], 0).rows).toEqual([])
    expect(railModel([L(NaN, 1), L(1, 0)], 5).rows).toEqual([])
  })
})
