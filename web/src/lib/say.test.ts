import { describe, expect, test } from 'bun:test'
import { sayable, sentText, wireThread, type DeskTurn } from './say'

describe('an order in words', () => {
  test('is offered for a few words, never for a coin or a page name', () => {
    for (const q of ['twap into 1 btc over 2 hours', 'close half my eth', 'if btc drops 5% close my long', 'Set my stop under the cluster', 'what is my biggest risk']) expect(sayable(q)).toBe(true)
    for (const q of ['', 'btc', 'close', 'long btc', 'closed trades']) expect(sayable(q)).toBe(false)
  })
  test('the thread sent says what was planned and what was done, starts with the owner, and fits', () => {
    const t: DeskTurn[] = Array.from({ length: 31 }, (_, i) => (i % 2 ? { role: 'assistant', text: 'x'.repeat(9000), steps: [{ kind: 'done', words: 'Close, BTC', tool: 'propr_close', status: 'closed' }] } : { role: 'user', text: `q${i}` }))
    const w = wireThread(t)
    expect([w.length, w[0]!.role, w.at(-1)!.text]).toEqual([19, 'user', 'q30'])
    expect(w[1]!.text).toStartWith('[Done on paper: Close, BTC]')
    expect(Math.max(...w.map((x) => x.text.length))).toBeLessThanOrEqual(4000)
  })
  test('says what came of it, and never that something was sent', () => {
    const day = () => 'Friday'
    expect(sentText({ status: 'waiting', expires: 'x' }, day)).toBe('It waits until Friday. You are told when it happens, and nothing is sent without your OK.')
    expect(sentText({ status: 'proposed' }, day)).toContain('Nothing is sent before you approve it.')
    expect(sentText({ status: 'recorded', note: 'Written down.' }, day)).toBe('Written down.')
    expect(sentText({ status: 'dry_run' }, day)).toContain('nothing sent')
  })
})
