// A setup with one step: where it stands, what it waits for and what the checker said (docs/desk.md "The board"). Pure.
import type { ManualSetup } from '../../../src/desk/inbox.ts'
import type { CallScore, CheckerScore } from '../../../src/desk/plan.ts'
import { planGate } from '../../../src/desk/plan.ts'
import { px } from './num'

export type { CheckerScore, ManualSetup }

const LIVE = ['logged', 'armed', 'held']
export const isLive = (s: Pick<ManualSetup, 'state'>) => LIVE.includes(s.state)
export interface Standing {
  text: string
  tone: 'gray' | 'green' | 'red' | 'amber'
  /** What it means, in a sentence. */
  why: string
}

/** Where a plan stands: who it waits for, or what it waits for. */
export function standing(s: ManualSetup): Standing {
  if (!isLive(s)) return { text: s.state === 'open' ? 'In the trade' : s.state === 'fired' ? 'Sent' : 'Over', tone: 'gray', why: s.plan?.over?.why ? `Over: ${s.plan.over.why}.` : `It is ${s.state}.` }
  const gate = planGate(s)
  if (gate?.waits === 'checker') return { text: 'Waits for the checker', tone: 'gray', why: 'No answer yet. It can’t go on before one.' }
  if (gate?.waits === 'owner') return { text: 'Waits for you', tone: 'amber', why: 'The checker says drop it. It goes no further unless you arm it.' }
  if (s.state === 'held') return { text: 'On hold', tone: 'gray', why: s.hold?.reason ?? 'It is on hold.' }
  if (s.state === 'armed') return { text: 'Armed', tone: 'green', why: s.plan?.waits && !s.plan.waits.closedAt ? `It waits for ${waitsFor(s)}, then the desk decides.` : 'The desk decides when price reaches it.' }
  return s.check ? { text: 'Kept', tone: 'gray', why: 'The checker kept it. Nothing happens until you arm it.' } : { text: 'Not armed', tone: 'gray', why: 'Nothing happens until you arm it.' }
}

const CHART: Record<string, string> = { '15m': '15-minute', '1h': '1-hour', '4h': '4-hour', '1d': 'daily', '1w': 'weekly' }
/** What has to happen first: the close code watches for, else the words it was written with. */
export function waitsFor(s: ManualSetup): string {
  const w = s.plan?.waits
  if (w) return `a ${CHART[w.tf] ?? w.tf} close ${w.op} ${px(w.level)}${w.closedAt ? ' (it came)' : ''}`
  return s.plan?.condition ?? (s.entries.length ? `price at ${s.entries.map((e) => px(e)).join(', ')}` : 'nothing more')
}

/** The versions before this one, newest first. */
export function earlier(s: ManualSetup, items: readonly ManualSetup[]): ManualSetup[] {
  const out: ManualSetup[] = []
  let next = items.find((x) => s.replaces?.includes(x.id))
  while (next && out.length < 10 && !out.includes(next)) {
    out.push(next)
    const at: ManualSetup = next
    next = items.find((x) => at.replaces?.includes(x.id))
  }
  return out
}

const r = (x: number) => `${x < 0 ? '−' : '+'}${Math.abs(x).toFixed(2)}R`
export const scoreText = (c: CallScore) =>
  [c.plans ? `${c.made_money} made money, ${c.lost} lost, ${r(c.avg_r!)} each on average` : 'none finished yet', c.not_filled ? `${c.not_filled} never filled` : ''].filter(Boolean).join('. ')
