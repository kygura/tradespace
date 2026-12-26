import { describe, expect, test } from 'bun:test'
import type { Bar } from './hl'
import { average, endsDay, hasVwap, isIndicators, rsi, vwap } from './indicators'

const H = 3_600_000
const bar = (c: number, i = 0, v = 1): Bar => ({ t: i * H, o: c, h: c, l: c, c, v })
const bars = (...c: number[]) => c.map((x, i) => bar(x, i))

describe('the lines over the candles', () => {
  test('a moving average waits for enough candles', () => {
    expect(average(bars(1, 2, 3, 4, 8), 3)).toEqual([null, null, 2, 3, 5])
    expect(average(bars(1, 2), 3)).toEqual([null, null])
  })
  test('VWAP weighs by volume and starts again each day', () => {
    const day = [bar(10, 0, 1), bar(20, 1, 3), bar(50, 24, 2), bar(80, 25, 1)]
    expect(vwap(day)).toEqual([10, 17.5, 50, 60])
    // The chart draws nothing from the last candle of a day to the next one.
    expect(day.map((_, i) => endsDay(day, i))).toEqual([false, true, false, false])
  })
  test('VWAP leaves out a first day that isn’t whole, and candles without volume', () => {
    expect(vwap([bar(10, 5), bar(20, 23), bar(30, 24), bar(40, 25)])).toEqual([null, null, 30, 35])
    expect(vwap([bar(10, 0, 0), bar(20, 1, 2)])).toEqual([null, 20])
  })
  test('RSI, against Wilder’s own worked numbers', () => {
    const c = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.1, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.0, 46.03, 46.41, 46.22, 45.64]
    const v = rsi(bars(...c))
    expect(v.slice(0, 14).every((x) => x === null)).toBe(true)
    expect(v.slice(14).map((x) => Math.round(x! * 10) / 10)).toEqual([70.5, 66.2, 66.5, 69.3, 66.3, 57.9])
  })
  test('RSI only up, only down, and flat', () => {
    const run = (f: (i: number) => number) => rsi(bars(...Array.from({ length: 20 }, (_, i) => f(i)))).at(-1)
    expect([run((i) => 100 + i), run((i) => 100 - i), run(() => 100)]).toEqual([100, 0, 50])
  })
  test('what is remembered is checked, and VWAP is for candles inside a day', () => {
    expect([isIndicators([]), isIndicators(['ma', 'rsi']), isIndicators(['macd']), isIndicators('ma')]).toEqual([true, true, false, false])
    expect([hasVwap('5m'), hasVwap('4h'), hasVwap('12h'), hasVwap('1d')]).toEqual([true, true, false, false])
  })
})
