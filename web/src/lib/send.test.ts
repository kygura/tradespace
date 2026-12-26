import { describe, expect, test } from 'bun:test'
import { TYPE_INFO, orderBody, postOnlyFills, sendAccounts, startAlgo, whyNotSend } from './send'
import { BLANK, bodyOf, type Form } from './ticket'
import type { DeskState } from './types'

const form = (x: Partial<Form> = {}): Form => ({ ...BLANK, ladder: [{ price: '100', size: '2' }], stop: '95', targets: [{ price: '110', share: '100' }], ...x })
const make = (f: Form, type: string) => orderBody(f, bodyOf(f, 'propr', 'BTC'), { type, account: 'A', riskUsd: 10.004, leverage: 2.2 })
const no = (f: Form, type = 'limit') => whyNotSend(f, bodyOf(f, 'propr', 'BTC'), type)

describe('the ticket as an order', () => {
  test('a limit carries its price, a ladder its shares, and the leverage is whole', () => {
    expect(make(form(), 'limit')).toMatchObject({ account: 'A', coin: 'BTC', side: 'long', type: 'limit', price: 100, stop: 95, targets: [{ price: 110, share: 100 }], risk_usd: 10, leverage: 3 })
    expect(make(form({ ladder: [{ price: '100', size: '1' }, { price: '98', size: '3' }] }), 'ladder').rungs).toEqual([{ price: 100, weight: 0.25 }, { price: 98, weight: 0.75 }])
  })
  test('each type sends only the fields the server takes for it', () => {
    const algo = { limit: '101', minutes: '60', rate: '7', clips: '12', aggression: '4', randomize: true }
    const keys = (t: string) => Object.keys(make(form({ algo }), t)).filter((k) => ['price', 'limit', 'minutes', 'rate', 'clips', 'aggression', 'randomize', 'max_slippage_pct'].includes(k)).sort()
    expect(Object.fromEntries(Object.keys(TYPE_INFO).map((t) => [t, keys(t)]))).toEqual({
      market: ['max_slippage_pct'], stop: ['price'], twap: ['limit', 'minutes', 'randomize'], vwap: ['limit', 'minutes', 'randomize'], pov: ['limit', 'minutes', 'rate'], chase: ['limit', 'minutes'], iceberg: ['clips', 'limit', 'randomize'], swarm: ['aggression', 'clips', 'limit'],
    })
    expect(make(form({ algo }), 'iceberg').limit).toBe(100)
  })
  test('what the exchange can’t do is said before the press', () => {
    expect(no(form())).toBeNull()
    expect(no(form({ byHand: true, targets: [{ price: '110', share: '50' }] }))).toContain('same share')
    expect(no(form({ targets: [{ price: '110', share: '70' }, { price: '120', share: '30' }] }))).toContain('same share')
    expect(no(form({ targets: [{ price: '110', share: '34' }, { price: '120', share: '33' }, { price: '130', share: '33' }] }))).toBeNull()
    expect(no(form({ algo: startAlgo('twap') }), 'twap')).toBeNull()
    expect(no(form({ algo: { minutes: '2' } }), 'twap')).toBe('Over: from 5 to 1440.')
    expect(no(form({ algo: { minutes: '60', limit: '94' } }), 'twap')).toContain('wrong side')
    expect(no(form({ maxSlip: '' }), 'market')).toContain('slippage')
  })
  test('post-only goes with a limit or a ladder, and is said to be impossible past the price', () => {
    expect(['limit', 'ladder', 'market', 'twap', 'iceberg'].map((t) => make(form({ postOnly: true }), t).post_only)).toEqual([true, true, undefined, undefined, undefined])
    expect(make(form(), 'limit').post_only).toBeUndefined()
    const at = (price: number, side: 'long' | 'short' = 'long') => postOnlyFills({ side }, [{ price, size: 1 }, { price: side === 'long' ? 90 : 110, size: 1 }], 100)
    expect([at(99), at(100), at(101, 'short'), postOnlyFills({ side: 'long' }, [{ price: 101, size: 1 }], null)]).toEqual([null, null, null, null])
    expect(at(101)).toBe('Post-only has to rest, and this would fill right away. Put the entry under 100, or turn post-only off.')
    expect(at(99, 'short')).toContain('over 100')
  })
  test('half a ladder is never an order', () => {
    expect(no(form({ range: { first: '100', last: '', count: 3, weight: '1', size: '' }, ladder: [{ price: '100', size: '2' }, { price: '', size: '' }] }), 'ladder')).toBe('Set the end price of the ladder.')
    expect(no(form({ ladder: [{ price: '100', size: '2' }, { price: '98', size: '' }] }), 'ladder')).toBe('Every order of a ladder needs a price and a size.')
    expect(no(form({ ladder: [{ price: '100', size: '2' }, { price: '98', size: '2' }] }), 'ladder')).toBeNull()
    expect(make(form({ ladder: [{ price: '100', size: '1' }, { price: '98', size: '3' }] }), 'ladder').orders).toBe(2)
  })
  test('every type starts with boxes that can be sent', () => {
    for (const t of Object.keys(TYPE_INFO)) expect([t, no(form({ algo: startAlgo(t) }), t)]).toEqual([t, null])
  })
  test('accounts come from the desk, and one without a mode is a test account', () => {
    const state = { desk: { accounts: [{ id: 'a', label: 'One', platform: 'propr', enabled: true }, { id: 'b', label: 'Two', platform: 'propr', enabled: true }, { id: 'c', label: 'Off', platform: 'propr', enabled: false }, { id: 'd', label: 'B', platform: 'breakout', enabled: true }] } } as unknown as DeskState
    expect(sendAccounts(state, { a: 'approve' })).toEqual([{ id: 'a', label: 'One', mode: 'approve' }, { id: 'b', label: 'Two', mode: 'dry' }])
    expect(sendAccounts(state, undefined)).toEqual([])
  })
})
