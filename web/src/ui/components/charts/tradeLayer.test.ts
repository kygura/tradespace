import { describe, expect, test } from 'bun:test'
import { barAt, spread } from './tradeLayer'

describe('what is drawn over the candles', () => {
  test('a fill lands on the candle it happened in, and one older than the chart on none', () => {
    expect(barAt([100, 200, 300], 250)).toBe(200)
    expect(barAt([100, 200, 300], 999)).toBe(300)
    expect(barAt([100, 200, 300], 50)).toBeNull()
    expect(barAt([], 50)).toBeNull()
  })
  test('labels that would cover each other move apart and keep their order', () => {
    const [a, b, c] = spread([50, 52, 200], 22) as [number, number, number]
    expect(b - a).toBeGreaterThanOrEqual(21)
    expect(c).toBe(200)
    expect(spread([90, 10], 20)).toEqual([90, 10])
  })
})
