// Orders and positions changed from the page (src/orders/screen.ts on the server). A press never sends an order: it
// becomes a proposal that goes out through Approve, or it is only written down. Everything with a preview reads first.
import { api, type AccountMode } from './api'
import { clock } from './num'
import type { OrderType } from './send'
import type { DeskState, Row, Side } from './types'

export interface ResultAt {
  price: number
  /** The fee to get out. */
  fee: number
  /** After the fees on both ends. */
  result: number
}
export interface ClosePreview extends ResultAt {
  coin: string
  side: Side
  share: number
  size: number
  stays_open: number
  stop: number | null
  mode: AccountMode
  /** Why it can't be asked for now. */
  blocked?: string
}
export interface ExitsPreview {
  coin: string
  side: Side
  size: number
  mode: AccountMode
  stop?: ResultAt & { was: number | null }
  take_profit?: ResultAt & { was: number | null }
}
/** A trailing stop as it would stand if it started now. */
export interface TrailPreview {
  coin: string
  side: Side
  size: number
  mode: AccountMode
  price: number
  /** The fixed stop at the exchange, which stays. */
  stop: number | null
  trail: ResultAt
  blocked?: string
}
export type Trail = { percent: number } | { usd: number }
/** What came of a press. */
export interface Asked {
  status: 'proposed' | 'recorded'
  text: string
  note?: string
  expiresAt?: string
}

export interface RestingOrder {
  account: string
  order_id: string
  group_id: string | null
  symbol: string
  type: string
  position_side?: string
  qty: number | null
  filled: number | null
  price: number | null
  trigger: number | null
  reduce_only: boolean
  created: string | null
}
export interface RunningOrder {
  id: string
  account: string
  symbol: string
  side: Side
  type: string
  reduce_only: boolean
  status: string
  asked_to?: string
  note: string | null
  quantity: number
  filled: number
  filled_pct: number
  average_price: number | null
  limit?: number | null
  stop?: number
  targets?: number[]
  words?: string | null
  /** A trailing stop: how far behind, and where it stands now. */
  trail?: { pct?: number; usd?: number }
  triggers_at?: number
  next_at?: string | null
  ends_at?: string | null
  ended_at?: string
}
export interface RunningView {
  /** The loop that works them is on. */
  on: boolean
  algos: RunningOrder[]
  ended: RunningOrder[]
  /** null when the exchange couldn't be read. */
  orders: RestingOrder[] | null
  positions: unknown[] | null
  unread: string[]
}

const at = (path: string, id: string, what: string, preview = false) => `/api/${path}/${encodeURIComponent(id)}/${what}${preview ? '?preview=1' : ''}`

/** `request` names one press, so a repeat of it never counts twice. */
export const ordersApi = {
  types: () => api<{ types: OrderType[] }>('/api/orders/types'),
  place: (order: Record<string, unknown>, request: string) => api<Partial<Omit<Asked, 'status'>> & { status: string }>('/api/orders', { body: { ...order, request_id: request } }),
  running: () => api<RunningView>('/api/orders/running'),
  closePreview: (id: string, account: string, share: number) => api<ClosePreview>(at('positions', id, 'close', true), { body: { account, share } }),
  close: (id: string, account: string, share: number, request: string) => api<Asked>(at('positions', id, 'close'), { body: { account, share, request_id: request } }),
  exitsPreview: (id: string, account: string, x: Exits) => api<ExitsPreview>(at('positions', id, 'exits', true), { body: { account, ...x } }),
  exits: (id: string, account: string, x: Exits, request: string) => api<Asked>(at('positions', id, 'exits'), { body: { account, ...x, request_id: request } }),
  trailPreview: (id: string, account: string, x: Trail) => api<TrailPreview>(at('positions', id, 'trail', true), { body: { account, ...x } }),
  trail: (id: string, account: string, x: Trail, request: string) => api<Asked>(at('positions', id, 'trail'), { body: { account, ...x, request_id: request } }),
  cancel: (id: string, account: string, request: string) => api<Asked>(at('orders', id, 'cancel'), { body: { account, request_id: request } }),
  steer: (id: string, act: 'pause' | 'resume' | 'stop', request: string) => api<{ status: string } & Partial<Omit<Asked, 'status'>>>(at('orders/running', id, act), { body: { request_id: request } }),
}
export interface Exits {
  stop?: number
  take_profit?: number
}

/** What a press led to, in one sentence. */
export const askedText = (r: Asked) => (r.status === 'proposed' ? `Waiting for your OK${r.expiresAt ? ` until ${clock(Date.parse(r.expiresAt))}` : ''}. Nothing is sent before you approve it.` : (r.note ?? 'Written down, nothing sent.'))

/** The same for an order from the ticket, which a test account answers with what it would have been. */
export const placedText = (r: Partial<Omit<Asked, 'status'>> & { status: string }) => (r.status === 'proposed' ? askedText({ status: 'proposed', text: '', expiresAt: r.expiresAt }) : r.status === 'dry_run' || r.status === 'recorded' ? 'Test account: written down, nothing sent.' : `The desk answered “${r.status}”. Look at Running before you try again.`)

/** Where a journal row's position is on the exchange; null for one the server can't reach (Breakout, a hand-made row). */
export function heldAt(r: Row, state: Pick<DeskState, 'propr'>): { id: string; account: string } | null {
  const account = r.propr_account ?? state.propr.live?.accountId
  return r.status === 'open' && r.account === 'propr' && r.propr_key && account ? { id: r.propr_key, account } : null
}

/** A stop that would lose more than the one there now. */
export const widens = (side: Side, was: number | null, to: number) => was != null && (side === 'long' ? to < was : to > was)

/** What a resting order is, in a word. */
export const orderWord = (type: string) => (type.startsWith('stop') ? 'Stop' : type.startsWith('take_profit') ? 'Target' : type === 'limit' ? 'Limit' : type === 'market' ? 'Market' : type.replace(/_/g, ' '))

const ALGO: Record<string, string> = { twap: 'TWAP', vwap: 'VWAP', pov: 'POV', chase: 'Chase', iceberg: 'Iceberg', swarm: 'Swarm', market: 'Market', limit: 'Limit', ladder: 'Ladder' }
export const algoWord = (type: string) => ALGO[type] ?? type.replace(/_/g, ' ')

/** Which stop the price would meet first as it turns back: the trailing one, or the fixed one at the exchange. */
export const fixedFirst = (side: Side, fixed: number | null, trail: number) => fixed != null && (side === 'long' ? fixed >= trail : fixed <= trail)

/** What a running order is doing now, from its state and what it was asked to do. */
export function algoState(a: Pick<RunningOrder, 'status' | 'asked_to' | 'next_at' | 'filled'>, on: boolean, clock: (iso: string) => string): string {
  if (a.asked_to === 'cancel') return 'Stopping'
  if (a.asked_to === 'pause' && a.status !== 'paused') return 'Pausing'
  if (a.status === 'paused') return a.asked_to === 'run' ? 'Going on' : 'Paused'
  if (!on) return 'Waiting for the server’s order loop'
  if (a.next_at) return `Next part at ${clock(a.next_at)}`
  return a.filled > 0 ? 'Running' : 'Waiting for its first part'
}

/** The one stop a position has: the server refuses to cancel it. A stop whose entry still rests guards nothing yet. */
export function isOnlyStop(o: RestingOrder, all: readonly RestingOrder[]): boolean {
  const stop = (x: RestingOrder) => x.reduce_only && x.type.startsWith('stop')
  const beside = all.filter((x) => x.order_id !== o.order_id && x.account === o.account && x.symbol === o.symbol && x.position_side === o.position_side)
  return stop(o) && !beside.some(stop) && !beside.some((x) => !x.reduce_only && !!o.group_id && x.group_id === o.group_id)
}
