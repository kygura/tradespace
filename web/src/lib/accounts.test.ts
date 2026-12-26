import { describe, expect, test } from 'bun:test'
import { rowAccount } from './accountLine'

const A = 'urn:prp-account:xxAAAA1111'
const B = 'urn:prp-account:xxBBBB2222'
const st = (ids: string[], labels: Record<string, string> = {}) =>
  ({ propr: { live: { accountId: A, startingBalance: 10_000 }, accounts: ids.map((accountId, i) => ({ accountId, primary: !i, error: null, live: null })) }, desk: { accounts: Object.entries(labels).map(([id, label]) => ({ id, label, platform: 'propr', enabled: true })) } }) as never

describe('the account a trade is on', () => {
  test('goes by the name the header gives it', () => {
    const s = st([A, B], { 'propr-aaaa1111': 'First (propr-aaaa1111)', 'propr-bbbb2222': 'Second' })
    expect(rowAccount({ account: 'propr', propr_account: A }, s)).toBe('First')
    expect(rowAccount({ account: 'propr', propr_account: B }, s)).toBe('Second')
    expect(rowAccount({ account: 'propr' }, s)).toBe('First')
  })
  test('without a list: the firm and its size, and the end of the id for one of several', () => {
    expect(rowAccount({ account: 'propr', propr_account: A }, st([A]))).toBe('Propr 10K')
    expect(rowAccount({ account: 'propr', propr_account: B }, st([A, B]))).toBe('Propr, ending 2222')
    expect(rowAccount({ account: 'breakout' }, st([]))).toBe('Breakout')
  })
})
