import type { DeskState, Row } from './types'

const FIRM = { breakout: 'Breakout', propr: 'Propr' } as const

/** The short id the desk uses for a Propr account (propr-nung1btt). */
export const shortPropr = (id: string) => id.replace(/^urn:prp-account:/, '').slice(-8).toLowerCase()

/** The firm of a row, with the account when more than one Propr account is live. */
export function acctName(r: Pick<Row, 'account' | 'propr_account'>, state: Pick<DeskState, 'propr'>): string {
  const many = (state.propr.accounts?.length ?? 0) > 1
  return r.account === 'propr' && many && r.propr_account ? `Propr ${shortPropr(r.propr_account)}` : FIRM[r.account]
}

/** What the Propr accounts started with in all: every live one, or the firm card's size before any was read. */
export function proprSize(state: Pick<DeskState, 'propr' | 'stats'>): number {
  const sizes = (state.propr.accounts ?? []).flatMap((a) => (a.live ? [a.live.startingBalance] : []))
  return sizes.length ? sizes.reduce((t, x) => t + x, 0) : state.stats.propr.size
}
