// An order in words (POST /api/orders/say, src/say on the server). The server reads the sentence and says what it comes
// to; the press that follows sends `request`, the same one the ticket or a position's buttons would send.
import { api } from './api'
import { askedText, placedText, type Asked } from './orders'

export interface SayAnswer {
  status: 'ready' | 'refused' | 'needs' | 'unclear'
  text: string
  account?: string
  words?: string
  /** Claude's plain form, when the rules couldn't read the sentence. */
  reread?: string
  assumptions: string[]
  notes?: string[]
  problem?: string
  unread?: string[]
  when?: string
  cut?: string
  gets?: { quantity: number; notional_usd: number; risk_usd: number; leverage: number }
  /** The press leads to something to approve; else it is only written down. */
  asks?: boolean
  request?: { path: string; body: Record<string, unknown> }
}
/** An instruction that waits (src/say/standing.ts). */
export interface Standing {
  id: string
  account: string
  coin: string
  text: string
  words: string
  when: string
  expires: string
  saw: string | null
  lookedAt: string | null
}
export interface StandingEnded extends Standing {
  ended: string
  why: string
}

export const sayApi = {
  read: (text: string, account: string) => api<SayAnswer>('/api/orders/say', { body: { text, account } }),
  send: (r: NonNullable<SayAnswer['request']>, request: string) => api<Partial<Omit<Asked, 'status'>> & { status: string; expires?: string }>(r.path, { body: { ...r.body, request_id: request } }),
  standing: () => api<{ waiting: Standing[]; ended: StandingEnded[] }>('/api/orders/standing'),
  remove: (id: string, account: string, request: string) => api<{ status: string }>(`/api/orders/standing/${encodeURIComponent(id)}/remove`, { body: { account, request_id: request } }),
}

const DOES = /\b(buy|sell|long|short|close|exit|trim|cut|reduce|cover|flatten|twap|vwap|pov|chase|iceberg|swarm|trail|stop|target|breakeven)\b/i
/** Whether what is typed in Find may be an order: a few words, one of which does something. */
export const sayable = (query: string) => query.trim().split(/\s+/).length >= 3 && DOES.test(query)

/** What a press led to. */
export const sentText = (r: Awaited<ReturnType<typeof sayApi.send>>, day: (iso: string) => string) =>
  r.status === 'waiting' ? `It waits${r.expires ? ` until ${day(r.expires)}` : ''}. You are told when it happens, and nothing is sent without your OK.` : r.status === 'recorded' && r.note ? askedText({ status: 'recorded', text: '', note: r.note }) : placedText(r)
