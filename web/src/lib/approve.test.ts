import { expect, test } from 'bun:test'
import { approveAsk } from './approve'

test('Approve asks with the side, the size, the account and the loss at the stop', () => {
  expect(approveAsk({ coin: 'BTC', side: 'long', qty: 0.03, account: 'Demo One', riskUsd: 25 })).toBe('Send long 0.03 BTC to Demo One? At the stop it loses $25.')
  expect(approveAsk({ coin: 'BTC', side: 'short', qty: 0, account: null, riskUsd: null })).toBe('Send short BTC to its account? Its loss at the stop isn’t known.')
})
