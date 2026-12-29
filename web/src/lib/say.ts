// An order in words (POST /api/orders/say, src/say on the server). The server reads the sentence and says what it comes
// to; the press that follows sends `request`, the same one the ticket or a position's buttons would send.
import { api } from './api'
import type { AskView } from './asks'
import { askedText, placedText, type Asked } from './orders'

export interface SayAnswer {
  status: 'ready' | 'refused' | 'needs' | 'unclear'
  text: string
  account?: string
  words?: string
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
/** What the desk's agent did on paper, or planned on a real account (src/say/agent.ts). */
export type { PlanCard } from '../../../src/say/agent.ts'
type PlanCard = import('../../../src/say/agent.ts').PlanCard
export type DeskStep =
  | { kind: 'done'; words: string; cut?: string; tool: string; status: string; plan?: string; card?: PlanCard }
  | { kind: 'planned'; words: string; notes?: string[]; cut?: string; gets?: SayAnswer['gets']; asks: boolean; request: NonNullable<SayAnswer['request']> }
export interface DeskAnswer {
  reply: string
  steps: DeskStep[]
}
export interface DeskTurn {
  role: 'user' | 'assistant'
  text: string
  steps?: DeskStep[]
}
/** The thread as sent: a planned step is only words there, so the agent knows what it said before. The server takes 20
 * messages of 4,000 characters, starting with one of the owner's. */
export const wireThread = (turns: DeskTurn[]) =>
  turns.slice(-19).map((t) => {
    const did = (t.steps ?? []).map((s) => `${s.kind === 'done' ? 'Done on paper' : 'Planned, for the owner to press'}: ${s.words}`)
    return { role: t.role, text: [did.length ? `[${did.join('; ')}]`.slice(0, 1500) : '', t.text.slice(0, 2400)].filter(Boolean).join('\n') }
  })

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
  /** The answer at once, or the question Claude's routine is working on (lib/asks.ts). */
  desk: (turns: DeskTurn[], account: string) => api<DeskAnswer | { ask: AskView }>('/api/desk-agent', { body: { messages: wireThread(turns), account, request_id: crypto.randomUUID() } }),
  send: (r: NonNullable<SayAnswer['request']>, request: string) => api<Partial<Omit<Asked, 'status'>> & { status: string; expires?: string }>(r.path, { body: { ...r.body, request_id: request } }),
  standing: () => api<{ waiting: Standing[]; ended: StandingEnded[] }>('/api/orders/standing'),
  remove: (id: string, account: string, request: string) => api<{ status: string }>(`/api/orders/standing/${encodeURIComponent(id)}/remove`, { body: { account, request_id: request } }),
}

/** Whether what is typed in Find may be meant for the desk's agent: a few words. */
export const sayable = (query: string) => query.trim().split(/\s+/).length >= 3

/** What a press led to. */
export const sentText = (r: Awaited<ReturnType<typeof sayApi.send>>, day: (iso: string) => string) =>
  r.status === 'waiting' ? `It waits${r.expires ? ` until ${day(r.expires)}` : ''}. You are told when it happens, and nothing is sent without your OK.` : r.status === 'recorded' && r.note ? askedText({ status: 'recorded', text: '', note: r.note }) : placedText(r)
