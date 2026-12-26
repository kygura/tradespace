// When the market behind a trade.xyz perp is closed. The perp trades on, but its price then has nothing to follow, so the
// chart shades those hours and the header says when it opens. Pure.
//
// Hours: docs.trade.xyz, specification index. Holidays: docs.trade.xyz (holiday closures) for 2026 and nyse.com for 2027,
// where the futures keep the 2026 pattern. Both read on 2026-12-26. Markets outside the US have hours of their own that
// aren't here, so nothing is shaded for them.
import { isXyz, kindOf, tickerOf } from './markets'

type Session = 'index' | 'commodity' | 'stock' | 'day' | 'currency'
const HOUR = 3_600_000
const DAY = 24 * 60

/** Listed on a US exchange but priced by day only, 4:00 to 20:00. */
const BY_DAY = new Set(['URNM', 'DKNG', 'BIRD', 'BX', 'ZM', 'EBAY', 'BB', 'BOT', 'SHAZ', 'LYTE', 'NCLD', 'TWST', 'ICE', 'WULF', 'KRE', 'MELI', 'U'])
const ELSEWHERE = new Set(['SKHX', 'SMSN', 'HYUNDAI', 'JP225', 'KR200', 'MINIMAX', 'ZHIPU', 'KIOXIA', 'SOFTBANK', 'GIGADEV', 'CXMT', 'UNITREE', 'SHEIN', 'CAMBRICON', 'RELIANCE', 'NIFTY', 'JIO', 'TENCENT', 'IBIDEN', 'AMEC', 'ADVANTEST'])
/** Private companies: there is no market behind them to open. */
const PRIVATE = new Set(['OPENAI', 'ANDURIL', 'STRIPE', 'RAMP', 'KALSHI', 'POLY', 'KRAKEN'])

export function sessionOf(coin: string): Session | null {
  if (!isXyz(coin)) return null
  const t = tickerOf(coin)
  if (ELSEWHERE.has(t) || PRIVATE.has(t)) return null
  if (t === 'SP500' || t === 'XYZ100') return 'index'
  if (t === 'EUR' || t === 'JPY' || t === 'GBP') return 'currency'
  if (kindOf(coin) === 'commodity') return 'commodity'
  return BY_DAY.has(t) ? 'day' : 'stock'
}

const at = (h: number, m = 0) => h * 60 + m
/** The minute of the day, New York time, from which each kind is closed; 0 is the whole day. */
type Holiday = { index?: number; commodity?: number; stock?: number }
const MONDAY: Holiday = { index: at(13), commodity: at(14, 30), stock: 0 }
const EARLY: Holiday = { index: at(13, 15), commodity: at(14, 45), stock: at(13) }
const SHUT: Holiday = { index: 0, commodity: 0, stock: 0 }
const SUMMER: Holiday = { index: at(13), commodity: at(13), stock: 0 }
const HOLIDAYS: Record<string, Holiday> = {
  '2026-01-01': SHUT, '2026-01-19': MONDAY, '2026-02-16': MONDAY, '2026-04-03': { index: at(9, 15), commodity: 0, stock: 0 }, '2026-05-25': MONDAY, '2026-06-19': SUMMER, '2026-07-03': SUMMER,
  '2026-09-07': MONDAY, '2026-11-26': MONDAY, '2026-11-27': EARLY, '2026-12-24': { index: at(13, 15), commodity: at(13, 45), stock: at(13) }, '2026-12-25': SHUT,
  '2027-01-01': SHUT, '2027-01-18': MONDAY, '2027-02-15': MONDAY, '2027-03-26': { index: at(9, 15), commodity: 0, stock: 0 }, '2027-05-31': MONDAY, '2027-06-18': SUMMER, '2027-07-05': MONDAY,
  '2027-09-06': MONDAY, '2027-11-25': MONDAY, '2027-11-26': EARLY, '2027-12-24': SHUT,
}

/** The first moment of a day in New York, as if its clock were UTC, and back. The clocks change at 2:00 on the second
 * Sunday of March and the first of November. */
function utcOf(wall: number): number {
  const y = new Date(wall).getUTCFullYear()
  const sunday = (month: number, nth: number) => {
    const first = Date.UTC(y, month, 1)
    return first + (((7 - new Date(first).getUTCDay()) % 7) + 7 * (nth - 1)) * 24 * HOUR + 2 * HOUR
  }
  return wall + (wall >= sunday(2, 2) && wall < sunday(10, 1) ? 4 : 5) * HOUR
}

/** The closed stretches of one day, in minutes. */
function closedOn(s: Session, wall: number): [number, number][] {
  const key = (t: number) => new Date(t).toISOString().slice(0, 10)
  const of = (t: number) => HOLIDAYS[key(t)]?.[s === 'day' ? 'stock' : (s as keyof Holiday)]
  const day = new Date(wall).getUTCDay()
  const [shuts, opens] = { index: [at(17), at(18)], commodity: [at(17), at(18)], currency: [at(17), at(17)], stock: [at(20), at(20, 5)], day: [at(20), at(4)] }[s] as [number, number]
  if (day === 6) return [[0, DAY]]
  if (day === 0) return [[0, s === 'day' || of(wall + 24 * HOUR) === 0 ? DAY : opens]]
  const from = of(wall)
  const eve = of(wall + 24 * HOUR) === 0
  const late = day === 5 || eve
  if (s === 'day') return from === 0 ? [[0, DAY]] : [[0, opens], [Math.min(shuts, from ?? DAY), DAY]]
  if (s === 'stock') return [[from ?? shuts, late || (from ?? 0) > 0 ? DAY : opens]]
  if (s === 'currency') return day === 5 ? [[shuts, DAY]] : []
  return [[from ?? shuts, late || from === 0 ? DAY : opens]]
}

export type Span = [from: number, to: number]

/** When the market behind `coin` is closed between two moments, oldest first; empty when it never closes or isn't known. */
export function closedBetween(coin: string, from: number, to: number): Span[] {
  const s = sessionOf(coin)
  if (!s) return []
  const out: Span[] = []
  for (let wall = Math.floor((from - 30 * HOUR) / (24 * HOUR)) * 24 * HOUR; wall < to + 6 * HOUR; wall += 24 * HOUR)
    for (const [a, b] of closedOn(s, wall)) {
      const span: Span = [utcOf(wall + a * 60_000), utcOf(wall + b * 60_000)]
      const last = out[out.length - 1]
      if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1])
      else if (span[1] > span[0]) out.push(span)
    }
  return out.filter((x) => x[1] > from && x[0] < to)
}

/** When the market behind `coin` opens again, or null while it is open or never closes. */
export function opensAt(coin: string, now: number): number | null {
  return closedBetween(coin, now, now + 12 * 24 * HOUR).find((x) => x[0] <= now && x[1] > now)?.[1] ?? null
}

/** "Opens Sunday 23:00" on this device's clock; without the day when it is today. */
export function opensText(t: number, now: number, timeZone?: string): string {
  const day = (x: number) => new Date(x).toLocaleDateString('en-GB', { weekday: 'long', timeZone })
  const time = new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone })
  return t - now < 24 * HOUR && day(t) === day(now) ? `Opens ${time}` : `Opens ${day(t)} ${time}`
}

/** The runs of candles that fall in closed hours, by their opening times: a candle counts by its middle. */
export function closedRuns(coin: string, times: readonly number[], step: number): Span[] {
  // A week always holds open days.
  if (!times.length || step > 24 * HOUR) return []
  const spans = closedBetween(coin, times[0]!, times[times.length - 1]! + step)
  const out: Span[] = []
  let i = 0
  let open = true
  for (const t of times) {
    const mid = t + step / 2
    while (i < spans.length && spans[i]![1] <= mid) i++
    const shut = i < spans.length && spans[i]![0] <= mid
    if (shut && open) out.push([t, t])
    else if (shut) out[out.length - 1]![1] = t
    open = !shut
  }
  return out
}
