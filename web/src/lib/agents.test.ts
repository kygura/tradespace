import { expect, test } from 'bun:test'
import { dayOf, limitsBody, limitsForm, limitsText, resultText, limitsWrong, mayDo, ticketOf, KINDS } from './agents'
import type { ProprProposal } from './api'

test('what a key may do reads as a sentence, and only the trading one trades', () => {
  expect(mayDo(['trade:execute', 'trade:read'])).toBe('Reads the accounts, and places orders')
  expect(mayDo(['journal:read'])).toBe('Reads the journal')
  expect(Object.values(KINDS).filter((k) => k.scopes.includes('trade:execute')).map((k) => k.label)).toEqual(['Trade'])
})
test('limits go through the form and back, and an empty box is no limit', () => {
  const l = { coins: ['BTC', 'ETH'], maxRiskPct: 0.25, entriesPerDay: 3, until: '2099-01-31', lossUsd: 1250.5 }
  expect(limitsBody(limitsForm(l))).toEqual(l)
  expect(limitsBody(limitsForm(undefined))).toEqual({})
  expect(limitsBody({ coins: 'btc eth', risk: '0,5%', entries: '0', until: '', loss: '' })).toEqual({ coins: ['BTC', 'ETH'], maxRiskPct: 0.5, entriesPerDay: 0 })
  expect(limitsText(l)).toBe('Only BTC and ETH, up to 0.25% at risk on a trade, 3 entries a day, may lose $1,250.5 in all, new trades until Jan 31, 2099')
  expect([limitsText(undefined), limitsText({})]).toEqual([null, null])
  for (const bad of [{ risk: '0' }, { risk: 'x' }, { entries: '1.5' }, { coins: 'B$' }, { until: '2020-01-31' }, { loss: '0' }, { loss: 'x' }]) expect(limitsWrong({ coins: '', risk: '', entries: '', until: '', loss: '', ...bad })).toBeString()
})
test('the days of a list', () => {
  const now = new Date(2026, 11, 26, 9).getTime()
  expect([dayOf(new Date(2026, 11, 26, 0, 5).toISOString(), now), dayOf(new Date(2026, 11, 25, 23, 55).toISOString(), now), dayOf(new Date(2026, 11, 20).toISOString(), now)]).toEqual(['Today', 'Yesterday', 'Sunday, December 20'])
})
test('a waiting order becomes a ticket, a change to a position does not', () => {
  const p = { source: 'agent', coin: 'BTC', side: 'long', input: { reason: 'Range low' }, ladder: { rungs: [{ px: '60000', qty: '0.01' }], stop: 59000, targets: [63000] } } as unknown as ProprProposal
  expect(ticketOf(p)).toEqual({ pair: 'BTC', side: 'long', ladder: [{ price: 60000, size: 0.01 }], stop: 59000, target: 63000, note: 'Range low' })
  expect(ticketOf({ source: 'change' } as unknown as ProprProposal)).toBeNull()
})

test('a result says what closed, what is open and what can’t be put down to the agent', () => {
  expect(resultText({ closed: 12, net: -86.4, open: 1, untied: 2 })).toBe('12 closed trades, −$86 after fees, 1 open, 2 not attributed')
  expect(resultText({ closed: 0, net: 0, open: 1, untied: 0 })).toBe('0 closed trades, 1 open')
})
