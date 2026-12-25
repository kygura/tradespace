import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { oneOf, readDraft, readSaved, save, saveDraft } from './saved'

const real = globalThis.localStorage
const put = (value: unknown) => Object.defineProperty(globalThis, 'localStorage', { value, configurable: true, writable: true })
let m: Map<string, string>

beforeEach(() => {
  m = new Map()
  put({ getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) })
})
afterEach(() => put(real))

const tf = oneOf(['1h', '4h'])
const isPlan = (v: unknown): v is { entry: string } => typeof (v as { entry?: unknown } | null)?.entry === 'string'

describe('saved choices', () => {
  test('come back, and one that is no longer valid reads as never saved', () => {
    save('chart.tf', '4h')
    expect(readSaved('chart.tf', tf)).toBe('4h')
    save('chart.tf', '9h')
    expect(readSaved('chart.tf', tf)).toBeNull()
  })
  test('a bare word saved by an earlier version still reads', () => {
    m.set('tradespace.chart.tf', '1h')
    expect(readSaved('chart.tf', tf)).toBe('1h')
  })
  test('blocked storage never throws', () => {
    const no = () => {
      throw new Error('blocked')
    }
    put({ getItem: no, setItem: no, removeItem: no })
    expect(() => save('x', '1h')).not.toThrow()
    expect(readSaved('x', tf)).toBeNull()
  })
  test('a draft is kept per coin with when it was touched, and null forgets it', () => {
    saveDraft('btc', { entry: '1' }, Date.UTC(2026, 0, 2))
    expect(readDraft('BTC', isPlan)).toEqual({ at: '2026-01-02T00:00:00.000Z', data: { entry: '1' } })
    expect(readDraft('ETH', isPlan)).toBeNull()
    saveDraft('BTC', null)
    expect(readDraft('BTC', isPlan)).toBeNull()
    save('draft.BTC', { at: 'soon', data: { entry: '1' } })
    expect(readDraft('BTC', isPlan)).toBeNull()
  })
})
