import { describe, expect, test } from 'bun:test'
import { yours } from './coins'
import { closedBetween, closedRuns, opensAt, opensText } from './hours'
import { marketOf, type Market } from './hl'
import { DESK_LIST, findMarket, kindOf, nameOf, notOn, pairOf } from './markets'

const m = (coin: string): Market => marketOf(coin, 10, { markPx: 1, oraclePx: 1, funding: 0, openInterest: 1, dayNtlVlm: 1, prevDayPx: 1 })!
const ROWS = [m('BTC'), m('kPEPE'), m('STX'), m('xyz:SP500'), m('xyz:STX'), m('xyz:NVDA')]
const t = (s: string) => Date.parse(s)
const HOUR = 3_600_000

describe('names', () => {
  test('a stock goes by its name, a coin by its ticker', () => {
    expect(['xyz:SP500', 'xyz:XYZ100', 'xyz:NVDA', 'xyz:ANT', 'BTC', 'xyz:QQQQ'].map(nameOf)).toEqual(['S&P 500', 'Nasdaq 100', 'Nvidia', 'Anthropic', 'BTC', 'QQQQ'])
    expect(['BTC', 'xyz:SP500', 'xyz:GOLD'].map(kindOf)).toEqual(['crypto', 'stock', 'commodity'])
  })
  test('a market is found however the address, the journal or the desk writes it', () => {
    for (const s of ['xyz:SP500', 'XYZ:sp500', 'SP500', 'sp500', 'XYZSP500']) expect(findMarket(ROWS, s)?.coin).toBe('xyz:SP500')
    expect(findMarket(ROWS, 'kpepe')?.coin).toBe('kPEPE')
    expect(findMarket(ROWS, 'nothing')).toBeNull()
  })
  test('a stock with a coin’s ticker never reads as that coin, and every pair finds its way back', () => {
    expect(findMarket(ROWS, 'STX')?.coin).toBe('STX')
    expect(pairOf('xyz:STX', ROWS)).toBe('XYZSTX')
    expect(pairOf('xyz:SP500', ROWS)).toBe('SP500')
    for (const r of ROWS) expect(findMarket(ROWS, pairOf(r.coin, ROWS))?.coin).toBe(r.coin)
  })
  test('Yours starts as the desk’s list; a star adds and takes away', () => {
    expect(DESK_LIST.slice(0, 2)).toEqual(['BTC', 'ETH'])
    for (const c of ['xyz:SP500', 'xyz:XYZ100', 'xyz:NVDA', 'xyz:ANT']) expect(DESK_LIST).toContain(c)
    expect(yours(['DOGE', 'BTC'], ['ETH'])).toEqual([...DESK_LIST.filter((c) => c !== 'ETH'), 'DOGE'])
  })
  test('says which firm doesn’t list a market, and nothing when the desk’s list doesn’t', () => {
    expect(notOn('xyz:NVDA', 'breakout')).toBe('Breakout')
    expect(notOn('xyz:NVDA', 'propr')).toBeNull()
    expect(notOn('xyz:GOLD', 'propr')).toBeNull()
  })
})

describe('closed hours', () => {
  test('a Saturday is closed until Sunday evening in New York, an hour later there in summer', () => {
    expect(opensAt('xyz:SP500', t('2026-12-26T12:00Z'))).toBe(t('2026-12-27T23:00Z'))
    expect(opensAt('xyz:SP500', t('2026-07-11T12:00Z'))).toBe(t('2026-07-12T22:00Z'))
    expect(opensAt('xyz:NVDA', t('2026-12-19T12:00Z'))).toBe(t('2026-12-21T01:05Z'))
    expect(opensAt('xyz:EUR', t('2026-12-19T12:00Z'))).toBe(t('2026-12-20T22:00Z'))
    expect(opensAt('xyz:BX', t('2026-12-19T12:00Z'))).toBe(t('2026-12-21T09:00Z'))
  })
  test('open in the week, but for the futures’ hour off', () => {
    expect(opensAt('xyz:SP500', t('2026-12-16T15:00Z'))).toBeNull()
    expect(opensAt('xyz:SP500', t('2026-12-16T22:30Z'))).toBe(t('2026-12-16T23:00Z'))
    expect(opensAt('xyz:NVDA', t('2026-12-16T22:30Z'))).toBeNull()
  })
  test('holidays', () => {
    // Thanksgiving: the futures stop at 13:00 and come back at 18:00, the stocks at 20:05.
    expect(opensAt('xyz:SP500', t('2026-11-26T17:59Z'))).toBeNull()
    expect(opensAt('xyz:SP500', t('2026-11-26T18:30Z'))).toBe(t('2026-11-26T23:00Z'))
    expect(opensAt('xyz:NVDA', t('2026-11-26T15:00Z'))).toBe(t('2026-11-27T01:05Z'))
    // Christmas Eve at noon to the Sunday after.
    expect(closedBetween('xyz:SP500', t('2026-12-24T12:00Z'), t('2026-12-28T12:00Z'))).toEqual([[t('2026-12-24T18:15Z'), t('2026-12-27T23:00Z')]])
    // The night before a holiday stays closed.
    expect(opensAt('xyz:NVDA', t('2027-01-18T03:00Z'))).toBe(t('2027-01-19T01:05Z'))
  })
  test('the clocks change on the Sunday itself', () => {
    expect(opensAt('xyz:SP500', t('2027-03-13T12:00Z'))).toBe(t('2027-03-14T22:00Z'))
    expect(opensAt('xyz:SP500', t('2026-10-31T12:00Z'))).toBe(t('2026-11-01T23:00Z'))
  })
  test('a coin, a private company and a market abroad have no hours here', () => {
    for (const c of ['BTC', 'xyz:OPENAI', 'xyz:SMSN']) expect(closedBetween(c, t('2026-12-19T00:00Z'), t('2026-12-21T00:00Z'))).toEqual([])
  })
  test('the candles of a Saturday are one shaded run', () => {
    const from = t('2026-12-18T18:00Z')
    const hours = Array.from({ length: 60 }, (_, i) => from + i * HOUR)
    expect(closedRuns('xyz:SP500', hours, HOUR)).toEqual([[t('2026-12-18T22:00Z'), t('2026-12-20T22:00Z')]])
    expect(closedRuns('BTC', hours, HOUR)).toEqual([])
    const days = Array.from({ length: 7 }, (_, i) => t('2026-12-14T00:00Z') + i * 24 * HOUR)
    expect(closedRuns('xyz:SP500', days, 24 * HOUR)).toEqual([[t('2026-12-19T00:00Z'), t('2026-12-20T00:00Z')]])
    expect(closedRuns('xyz:SP500', [t('2026-12-14T00:00Z')], 7 * 24 * HOUR)).toEqual([])
  })
  test('said on his own clock', () => {
    const at = t('2026-12-27T23:00Z')
    expect(opensText(at, t('2026-12-26T12:00Z'), 'Europe/London')).toBe('Opens Sunday 23:00')
    expect(opensText(at, t('2026-12-27T12:00Z'), 'Europe/London')).toBe('Opens 23:00')
    expect(opensText(at, t('2026-12-26T12:00Z'), 'Europe/Madrid')).toBe('Opens Monday 00:00')
  })
})
