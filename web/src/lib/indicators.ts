// The lines that can be drawn over the candles: moving averages, VWAP and RSI. Pure, one value per bar and null where
// there aren't enough bars yet. They are only drawn: nothing on the desk reads them.
import { INTERVAL_MS, type Bar, type Interval } from './hl'

export type Indicator = 'ma' | 'vwap' | 'rsi'
export const INDICATORS: readonly { id: Indicator; label: string; title: string }[] = [
  { id: 'ma', label: 'Moving averages', title: 'The average close of the last 20, 50 and 200 candles' },
  { id: 'vwap', label: 'VWAP', title: 'The average price paid since 00:00 UTC, by volume. For candles under 12 hours' },
  { id: 'rsi', label: 'RSI', title: 'Rises against falls over 14 candles, from 0 to 100, under the chart' },
]
export const isIndicators = (v: unknown): v is Indicator[] => Array.isArray(v) && v.every((x) => INDICATORS.some((i) => i.id === x))

/** It starts again each day, so on longer candles it would be the candle itself. */
export const hasVwap = (tf: Interval) => INTERVAL_MS[tf] < 12 * 3_600_000

type Values = (number | null)[]

/** The mean close of the last `n` bars. */
export function average(bars: readonly Bar[], n: number): Values {
  let sum = 0
  return bars.map((b, i) => {
    sum += b.c - (i >= n ? bars[i - n]!.c : 0)
    return i >= n - 1 ? sum / n : null
  })
}

const day = (t: number) => Math.floor(t / 86_400_000)
/** The last bar of a UTC day that another day follows. */
export const endsDay = (bars: readonly Bar[], i: number) => i + 1 < bars.length && day(bars[i]!.t) !== day(bars[i + 1]!.t)

/** The average price paid since 00:00 UTC, each bar at the mean of its high, low and close. The first day is left out
 * when its start isn't loaded: it would be another number than the day's. */
export function vwap(bars: readonly Bar[]): Values {
  let [money, amount, on, whole] = [0, 0, NaN, false]
  return bars.map((b) => {
    if (day(b.t) !== on) [money, amount, on, whole] = [0, 0, day(b.t), !Number.isNaN(on) || b.t % 86_400_000 === 0]
    money += ((b.h + b.l + b.c) / 3) * b.v
    amount += b.v
    return whole && amount > 0 ? money / amount : null
  })
}

/** Wilder's RSI over `n` closes. */
export function rsi(bars: readonly Bar[], n = 14): Values {
  let [up, down] = [0, 0]
  return bars.map((b, i) => {
    if (!i) return null
    const d = b.c - bars[i - 1]!.c
    // The first value is the plain mean of n moves, the ones after it are smoothed.
    const [keep, add] = i <= n ? [1, 1 / n] : [(n - 1) / n, 1 / n]
    up = up * keep + Math.max(d, 0) * add
    down = down * keep + Math.max(-d, 0) * add
    if (i < n) return null
    return up + down === 0 ? 50 : (100 * up) / (up + down)
  })
}
