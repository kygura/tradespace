import { describe, expect, test } from 'bun:test'
import { acctName, proprSize } from './accounts'

const A = 'urn:prp-account:xxAAAA1111'
const B = 'urn:prp-account:xxBBBB2222'
const st = (sizes: Array<[string, number | null]>) =>
  ({ stats: { propr: { size: 10_000 } }, propr: { accounts: sizes.map(([accountId, s], i) => ({ accountId, primary: !i, error: null, live: s ? { startingBalance: s } : null })) } }) as never

describe('Propr accounts on the page', () => {
  test('a row names its account only when several are live', () => {
    expect(acctName({ account: 'propr', propr_account: A }, st([[A, 10_000]]))).toBe('Propr')
    expect(acctName({ account: 'propr', propr_account: B }, st([[A, 10_000], [B, 25_000]]))).toBe('Propr bbbb2222')
    expect(acctName({ account: 'propr' }, st([[A, 10_000], [B, 25_000]]))).toBe('Propr')
    expect(acctName({ account: 'breakout' }, st([]))).toBe('Breakout')
  })
  test('the size is every live account, else the firm card', () => {
    expect(proprSize(st([[A, 10_000], [B, 25_000]]))).toBe(35_000)
    expect(proprSize(st([[A, null]]))).toBe(10_000)
  })
})
