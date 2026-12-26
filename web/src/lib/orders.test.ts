import { describe, expect, test } from 'bun:test'
import { algoState, askedText, fixedFirst, heldAt, isOnlyStop, orderWord, widens, type RestingOrder } from './orders'
import type { DeskState, Row } from './types'

const row = (x: Partial<Row>) => ({ account: 'propr', status: 'open', propr_key: 'P1', propr_account: 'urn:a', ...x }) as Row
const state = (live: string | null) => ({ propr: { live: live && { accountId: live } } }) as unknown as DeskState

describe('orders from the page', () => {
  test('a row is reachable only when the exchange has it open', () => {
    expect(heldAt(row({}), state(null))).toEqual({ id: 'P1', account: 'urn:a' })
    expect(heldAt(row({ propr_account: null }), state('urn:b'))).toEqual({ id: 'P1', account: 'urn:b' })
    for (const x of [{ status: 'planned' }, { account: 'breakout' }, { propr_key: null }] as Partial<Row>[]) expect(heldAt(row(x), state('urn:b'))).toBeNull()
    expect(heldAt(row({ propr_account: null }), state(null))).toBeNull()
  })
  test('a stop only gets tighter, on both sides', () => {
    expect([widens('long', 100, 99), widens('long', 100, 101), widens('short', 100, 101), widens('short', 100, 99), widens('long', null, 5), widens('long', 100, 100)]).toEqual([true, false, true, false, false, false])
  })
  test('which stop comes first, on both sides', () => {
    expect([fixedFirst('long', 95, 94), fixedFirst('long', 95, 98), fixedFirst('short', 105, 106), fixedFirst('short', 105, 102), fixedFirst('long', null, 98)]).toEqual([true, false, true, false, false])
  })
  test('a press says where it went, never that it was sent', () => {
    expect(askedText({ status: 'proposed', text: '' })).toContain('Nothing is sent before you approve it')
    expect(askedText({ status: 'recorded', text: '', note: 'Test account: written down, nothing sent.' })).toBe('Test account: written down, nothing sent.')
  })
  test('what a running order is doing', () => {
    const a = { status: 'running', filled: 0, next_at: null }
    const say = (x: object, on = true) => algoState({ ...a, ...x }, on, () => '10:05')
    expect([say({}), say({ filled: 1 }), say({ next_at: 'x' }), say({ status: 'paused' }), say({ asked_to: 'pause' }), say({ asked_to: 'cancel' }), say({}, false)]).toEqual(['Waiting for its first part', 'Running', 'Next part at 10:05', 'Paused', 'Pausing', 'Stopping', 'Waiting for the server’s order loop'])
  })
  test('order words', () => expect(['stop_market', 'take_profit_limit', 'limit'].map(orderWord)).toEqual(['Stop', 'Target', 'Limit']))
})

test('a position’s only stop is known, and a second stop or an entry still resting frees it', () => {
  const o = (x: Partial<RestingOrder>) => ({ account: 'a', order_id: '1', group_id: null, symbol: 'BTC', type: 'stop_market', position_side: 'long', reduce_only: true, ...x }) as RestingOrder
  const stop = o({})
  expect(isOnlyStop(stop, [stop, o({ order_id: '2', type: 'take_profit_market' }), o({ order_id: '3', symbol: 'ETH' })])).toBe(true)
  expect(isOnlyStop(stop, [stop, o({ order_id: '2' })])).toBe(false)
  const own = o({ group_id: 'g' })
  expect(isOnlyStop(own, [own, o({ order_id: '2', type: 'limit', reduce_only: false, group_id: 'g' })])).toBe(false)
  expect(isOnlyStop(o({ type: 'take_profit_market' }), [])).toBe(false)
})
