// Words and spans for the Bitcoin regime board (ui/pages/CycleBoard.tsx).
import { MINUS, fmt } from './num'
import type { Unit } from '../../../src/cycle/compass.ts'
import type { RegimeState } from '../../../src/cycle/vector.ts'

export const STATE_WORD: Record<RegimeState, string> = {
  strong_risk_on: 'Strong risk-on',
  mild_risk_on: 'Mild risk-on',
  mild_risk_off: 'Mild risk-off',
  strong_risk_off: 'Strong risk-off',
}

/** What would move the state, from the model's own rule (src/cycle/vector.ts). */
export const stateRule = (s: RegimeState) =>
  s.endsWith('risk_on')
    ? 'It leaves risk-on when momentum falls to zero or a second stress sign comes on, for three closes in a row.'
    : 'Risk-on needs momentum above zero and at most one stress sign, for three closes in a row.'

/** A number with its sign, and a real minus. */
export const signedNum = (v: number, d = 0) => {
  const s = fmt(Math.abs(v), d)
  return Number(s.replaceAll(',', '')) === 0 ? s : `${v > 0 ? '+' : MINUS}${s}`
}

/** The six stress signs: each one's words and its own figure. */
export const SIGNS: Record<string, { label: string; value: (v: number) => string }> = {
  price_below_sth: { label: 'Price under recent buyers’ cost', value: (v) => `their cost is $${fmt(v, 0)}` },
  sth_sopr_below_1: { label: 'Recent buyers sell at a loss', value: (v) => `they get back ${fmt(v, 3)} of what they paid, 7-day average` },
  price_below_tmm: { label: 'Price under the true market mean', value: (v) => `the mean is $${fmt(v, 0)}` },
  downside_vol_high: { label: 'Falls larger than usual', value: (v) => `${fmt(v, 1)} times the past year’s median` },
  stables_contracting: { label: 'Stablecoin supply shrinking', value: (v) => `${signedNum(v, 1)}% in 30 days` },
  etf_outflow_7d: { label: 'Money leaving the ETFs', value: (v) => `${signedNum(v)} BTC in 7 days` },
}

/** A Compass input's figure in its unit. */
export function inputText(v: number | null, unit: Unit): string {
  if (v == null) return '–'
  if (unit === 'pct') return `${signedNum(v, 1)}%`
  if (unit === 'pp') return `${signedNum(v, 2)} points`
  if (unit === 'btc') return `${signedNum(v)} BTC`
  if (unit === 'index') return fmt(v, 0)
  return v < 0 ? signedNum(v, 2) : fmt(v, 2)
}

/** Runs of one value as spans inside a window: each ends where the next begins, the last at `end`. */
export function spans<T extends string>(runs: readonly (readonly [string, T])[], start: number, end: number): { key: T; from: number; to: number }[] {
  return runs
    .map(([d, key], i) => ({ key, from: Math.max(start, Date.parse(d)), to: Math.min(end, i + 1 < runs.length ? Date.parse(runs[i + 1]![0]) : end) }))
    .filter((r) => r.to > r.from)
}
