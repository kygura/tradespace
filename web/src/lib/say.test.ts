import { describe, expect, test } from 'bun:test'
import { sayable, sentText } from './say'

describe('an order in words', () => {
  test('is offered for a few words that do something, never for a coin or a page', () => {
    for (const q of ['twap into 1 btc over 2 hours', 'close half my eth', 'if btc drops 5% close my long', 'Set my stop under the cluster']) expect(sayable(q)).toBe(true)
    for (const q of ['', 'btc', 'close', 'long btc', 'closed trades', 'the news today', 'open positions now']) expect(sayable(q)).toBe(false)
  })
  test('says what came of it, and never that something was sent', () => {
    const day = () => 'Friday'
    expect(sentText({ status: 'waiting', expires: 'x' }, day)).toBe('It waits until Friday. You are told when it happens, and nothing is sent without your OK.')
    expect(sentText({ status: 'proposed' }, day)).toContain('Nothing is sent before you approve it.')
    expect(sentText({ status: 'recorded', note: 'Written down.' }, day)).toBe('Written down.')
    expect(sentText({ status: 'dry_run' }, day)).toContain('nothing sent')
  })
})
