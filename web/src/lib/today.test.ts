import { describe, expect, test } from 'bun:test'
import { DUE_MS, ScanReads, TODAY_MAX_AGE_MS, marketRead } from './today'
import { ago } from './num'
import type { DeskState, TodayFeed } from './types'

const NOW = Date.parse('2026-12-27T13:12:00Z')
const MIN = 60_000
/** As the server sends it: `asOf` is the date of the last closed daily bar, so it is yesterday at best. */
const feed = (scanned: string, regime: object | null = { asOf: '2026-12-26', headline: 'Range, no trend.', stance: { text: 'Small and patient.' } }) =>
  ({ runs: [{ generated_at: scanned, mode: null, report: { regime } }], source: 'kv', settings: null }) as unknown as TodayFeed
const state = { regime: { headline: 'From the journal.', label: 'range', asOf: '2026-12-26' } } as unknown as DeskState

describe('the age of the market read', () => {
  test('a scan from 7 minutes ago with a daily bar dated yesterday is 7 minutes old and not due', () => {
    const r = marketRead(feed('2026-12-27T13:05:00Z'), state, NOW)
    expect(r).toEqual({ headline: 'Small and patient.', at: '2026-12-27T13:05:00Z', late: false })
    expect(ago(r.at, NOW)).toBe('7 min ago')
  })
  test('due again once the next scan and its hour have passed', () => {
    const at = (ms: number) => new Date(NOW - ms).toISOString()
    expect(marketRead(feed(at(DUE_MS)), null, NOW).late).toBe(false)
    expect(marketRead(feed(at(DUE_MS + 1)), null, NOW).late).toBe(true)
  })
  test('the journal’s copy has no read time, so no age and nothing faded', () => {
    const own = { headline: 'From the journal.', at: null, late: false }
    expect(marketRead(null, state, NOW)).toEqual(own)
    // A scan that came without a read of the market: its time isn't the headline's.
    expect(marketRead(feed('2026-12-27T13:05:00Z', null), state, NOW)).toEqual(own)
    expect(marketRead(null, null, NOW)).toEqual({ headline: null, at: null, late: false })
  })
  test('a time that doesn’t parse is no age', () => {
    expect(marketRead(feed('soon'), null, NOW)).toEqual({ headline: 'Small and patient.', at: null, late: false })
  })
})

describe('when the scan is read again', () => {
  test('never before a page asked, then once it is over its age', () => {
    const s = new ScanReads()
    expect(s.again(NOW)).toBe(false)
    expect(s.ask(NOW)).toBe(true)
    s.done(true)
    expect(s.again(NOW + TODAY_MAX_AGE_MS - 1)).toBe(false)
    expect(s.again(NOW + TODAY_MAX_AGE_MS)).toBe(true)
  })
  test('one read at a time; a failed one is tried at the next minute; the button doesn’t wait', () => {
    const s = new ScanReads()
    s.ask(NOW)
    expect(s.again(NOW + 10 * MIN)).toBe(false)
    s.done(false)
    expect(s.again(NOW + MIN)).toBe(true)
    s.done(true)
    expect(s.ask(NOW + MIN + 1)).toBe(false)
    expect(s.ask(NOW + MIN + 1, true)).toBe(true)
  })
  test('signed out: nothing until a page asks again', () => {
    const s = new ScanReads()
    s.ask(NOW)
    s.done(true)
    s.signedOut()
    expect(s.again(NOW + 60 * MIN)).toBe(false)
    expect(s.ask(NOW + 1)).toBe(true)
  })
})
