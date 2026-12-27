// Words and label places for the Bitcoin cycle section (ui/pages/Cycle.tsx).
import { MINUS } from './num'

/** -0.767 is "−76.7%"; a whole percent has no decimal. */
export function fallText(f: number): string {
  const a = Math.abs(Math.round(f * 1000) / 10)
  return `${a === 0 ? '' : f < 0 ? MINUS : '+'}${a}%`
}

/** A yearly volatility as a whole percent, or a dash while there is no such day. */
export const yearVol = (v: number | null) => (v == null ? '–' : `${Math.round(v * 100)}%`)

/** The row each year label stands on, so two that end close together don't overlap: 0 is the lowest. */
export function labelRows(xs: number[], room = 34): number[] {
  const last: number[] = []
  const out = xs.map(() => 0)
  const order = xs.map((_, i) => i).sort((a, b) => xs[a]! - xs[b]!)
  for (const i of order) {
    let r = 0
    while (last[r] != null && xs[i]! - last[r]! < room) r++
    last[r] = xs[i]!
    out[i] = r
  }
  return out
}
