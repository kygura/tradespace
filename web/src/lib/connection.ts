// Whether the desk answers, in a few words for the account button and the bottom line. Pure.
import { clock } from './num'

/** A read that takes longer than this is called slow. */
export const SLOW_MS = 2_500

export interface Connection {
  tone: 'ok' | 'slow' | 'down'
  text: string
}

export function connection(d: { stateAt: number | null; stateError: string | null; stateSlow: boolean }, pricesDown = false): Connection {
  if (d.stateError) return { tone: 'down', text: d.stateAt == null ? 'No answer yet' : `No answer since ${clock(d.stateAt)}` }
  if (d.stateSlow) return { tone: 'slow', text: 'Slow to answer' }
  if (pricesDown) return { tone: 'down', text: 'Prices aren’t arriving' }
  return { tone: 'ok', text: d.stateAt == null ? 'Reading…' : 'Up to date' }
}
