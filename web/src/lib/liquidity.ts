// Cash out (src/branches/liquidity.ts): the call, and the pure helpers its form and chart use.
import type { LiquidityInput, LiquidityResult, LiquidityRun } from '../../../src/branches/liquidity.ts'
import { api } from './api'
import { parseNum } from './num'

export type { LiquidityInput, LiquidityResult, LiquidityRun }

export const runLiquidity = (input: LiquidityInput) => api<LiquidityResult>('/api/branches/liquidity', { body: input })

/** The form as typed. */
export interface CashOutForm {
  coin: string
  account: string
  positions: string
  leverages: string
  sizeIs: 'margin' | 'notional'
  start: string
  end: string
  share: string
  slippage: string
}

/** The first example: VVV from its lowest December 2025 close to today. */
export const EXAMPLE: CashOutForm = {
  coin: 'VVV',
  account: '2,000,000',
  positions: '50k, 100k',
  leverages: '1, 3, 5',
  sizeIs: 'margin',
  start: '2025-12-01',
  end: '',
  share: '10',
  slippage: '1',
}

/** "50k", "1.5M", "2,000,000". NaN when it isn't a number. */
export function money(s: string): number {
  const m = /^\$?\s*(.+?)\s*([km])?$/i.exec(s.trim())
  const n = m ? parseNum(m[1]!) : null
  return n == null ? NaN : n * (m![2]?.toLowerCase() === 'm' ? 1e6 : m![2] ? 1e3 : 1)
}

/** Splits "50k, 100k" but not "50,000": a comma right before exactly three digits groups thousands, any other comma
 * separates. Semicolons and spaces always separate. */
export function moneyList(s: string): number[] {
  return s
    .split(/[;\s]+|,(?!\d{3}(?!\d))/)
    .filter((x) => x && x !== ',')
    .map((x) => money(x.replace(/,$/, '')))
}

/** The request, or the first thing wrong with the form. The server checks the ranges. */
export function toInput(f: CashOutForm): LiquidityInput | string {
  const accountUsd = money(f.account)
  const positionsUsd = moneyList(f.positions)
  const leverages = moneyList(f.leverages.replace(/x/gi, ''))
  const sharePct = money(f.share.replace('%', ''))
  const slippageX = money(f.slippage)
  if (!f.coin.trim()) return 'Give a coin'
  if (!Number.isFinite(accountUsd)) return 'Account size: not a number'
  if (!positionsUsd.length || !positionsUsd.every(Number.isFinite)) return 'Position sizes: numbers separated by commas, e.g. 50k, 100k'
  if (!leverages.length || !leverages.every(Number.isFinite)) return 'Leverage: numbers separated by commas, e.g. 1, 3, 5'
  if (!f.start) return 'Pick a start date'
  if (!Number.isFinite(sharePct)) return 'Share of volume: not a number'
  if (!Number.isFinite(slippageX)) return 'Slippage: not a number'
  return { coin: f.coin.trim(), accountUsd, positionsUsd, leverages, sizeIs: f.sizeIs, startDate: f.start, ...(f.end && { endDate: f.end }), sharePct, slippageX }
}

/** How much of the paper gain could be cashed, percent. Undefined when paper made nothing. */
export const cashedPct = (r: LiquidityRun) => (r.paper && r.real && r.paper.pnlUsd > 0 ? (r.real.pnlUsd / r.paper.pnlUsd) * 100 : undefined)

/** Both curves on one row per day. */
export function gapRows(r: LiquidityRun): { ts: number; paper: number; real?: number }[] {
  const real = new Map(r.real?.equity.map((p) => [p.ts, p.value]))
  return (r.paper?.equity ?? []).map((p) => ({ ts: p.ts, paper: p.value, real: real.get(p.ts) }))
}
