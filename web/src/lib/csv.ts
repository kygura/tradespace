// The journal's rows as a CSV file (RFC 4180), made in the browser.
import type { Row } from './types'

type Cell = string | number | null | undefined

/** Text a spreadsheet would run as a formula gets an apostrophe in front; numbers stay numbers, minus sign and all. */
function cell(x: Cell): string {
  if (x == null || (typeof x === 'number' && !Number.isFinite(x))) return ''
  const s = typeof x === 'string' && /^[=+\-@\t\r]/.test(x) ? `'${x}` : String(x)
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export const toCsv = (rows: readonly (readonly Cell[])[]): string => rows.map((r) => r.map(cell).join(',') + '\r\n').join('')

const COLUMNS: readonly [string, (r: Row, account: (r: Row) => string) => Cell][] = [
  ['id', (r) => r.id],
  ['account', (r, account) => account(r)],
  ['coin', (r) => r.pair],
  ['side', (r) => r.side],
  ['status', (r) => r.status],
  ['opened', (r) => r.opened],
  ['closed', (r) => r.closed],
  ['entry', (r) => r.entry],
  ['stop', (r) => r.stop],
  ['target', (r) => r.target],
  ['exit', (r) => r.exit],
  ['size_usd', (r) => r.size_usd],
  ['leverage', (r) => r.leverage],
  ['risk_pct', (r) => r.risk_pct],
  ['planned_rr', (r) => r.planned_rr],
  ['result_r', (r) => r.realized_r],
  ['result_pct', (r) => r.pnl_pct],
  ['result_usd', (r) => r.pnl_usd],
  ['source', (r) => r.source],
  ['line', (r) => r.line],
  ['note', (r) => r.note],
]

export const journalCsv = (rows: readonly Row[], account: (r: Row) => string): string => toCsv([COLUMNS.map(([name]) => name), ...rows.map((r) => COLUMNS.map(([, of]) => of(r, account)))])

/** Saves `text` as a file. The mark in front makes Excel read it as UTF-8. */
export function saveCsv(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob(['\uFEFF', text], { type: 'text/csv;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
