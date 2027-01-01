import { expect, test } from 'bun:test'
import { journalCsv, toCsv } from './csv'
import type { Row } from './types'

test('quotes as RFC 4180 and ends every line with CRLF', () => {
  expect(toCsv([['a', 'b,c', 'say "hi"', 'two\nlines', null, undefined, NaN]])).toBe('a,"b,c","say ""hi""","two\nlines",,,\r\n')
})
test('text that would run as a formula is disarmed, negative numbers are not touched', () => {
  expect(toCsv([['=1+1', '+1', '-1', '@SUM(A1)', '\tx', '\rx', -12.5, 'a=b']])).toBe(`'=1+1,'+1,'-1,'@SUM(A1),'\tx,"'\rx",-12.5,a=b\r\n`)
})
test('a journal row: one cell for each name, results as plain numbers, notes disarmed', () => {
  const row = { id: 't1', pair: 'BTC', side: 'long', status: 'closed', pnl_usd: -50, realized_r: -1, note: '=HYPERLINK("x")' } as Row
  const [head, line] = journalCsv([row], () => 'Propr').split('\r\n')
  const at = (name: string) => line!.split(',')[head!.split(',').indexOf(name)]
  expect([at('account'), at('result_usd'), at('result_r'), at('exit'), at('note')]).toEqual(['Propr', '-50', '-1', '', `"'=HYPERLINK(""x"")"`])
})
