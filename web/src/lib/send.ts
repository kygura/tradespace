// The ticket's draft as an order for the exchange (POST /api/orders). It never goes out by itself: the server makes it a
// proposal, or only writes it down on a test account. Pure.
import type { AccountMode } from './api'
import { px } from './num'
import { ladderGap, num, type Form } from './ticket'
import type { DeskState, PlanBody } from './types'

export interface OrderType {
  id: string
  label: string
  available: boolean
  /** Why it can't be chosen now. */
  why?: string
  /** This server can send it post-only. */
  post_only?: boolean
}

/** What a type asks for beside the price, the stop, the targets and the risk. */
export type AlgoF = { limit?: string; minutes?: string; rate?: string; clips?: string; aggression?: string; randomize?: boolean }
type AlgoField = Exclude<keyof AlgoF, 'randomize'>
export interface TypeInfo {
  /** One line on what it does. */
  does: string
  /** What the entry box means. */
  entry: string
  fields: readonly { key: AlgoField; label: string; unit?: string; start?: string; min: number; max: number; needed?: boolean }[]
  vary?: boolean
}

const worst = { key: 'limit', label: 'Worst price', min: 0, max: Infinity } as const
const over = (start: string, min: number) => ({ key: 'minutes', label: 'Over', unit: 'min', start, min, max: 1440, needed: true }) as const
const giveUp = { key: 'minutes', label: 'Give up after', unit: 'min', min: 5, max: 1440 } as const
const ABOUT = 'At about'

export const TYPE_INFO: Record<string, TypeInfo> = {
  market: { does: 'Fills now at the price in the book.', entry: ABOUT, fields: [] },
  stop: { does: 'Buys or sells at market once the price gets there.', entry: 'Starts at', fields: [] },
  twap: { does: 'Equal parts over the time you set.', entry: ABOUT, fields: [over('60', 5), worst], vary: true },
  vwap: { does: 'More in busy hours, less in quiet ones.', entry: ABOUT, fields: [over('720', 180), worst], vary: true },
  pov: { does: 'Keeps to a share of what trades, however long it takes.', entry: ABOUT, fields: [{ key: 'rate', label: 'Share of volume', unit: '%', start: '5', min: 1, max: 30, needed: true }, worst, giveUp] },
  chase: { does: 'Stays at the best price until it fills, never past your worst price.', entry: ABOUT, fields: [worst, giveUp] },
  iceberg: { does: 'Shows one part at your price and hides the rest.', entry: 'Price', fields: [{ key: 'clips', label: 'Parts', start: '10', min: 10, max: 200, needed: true }], vary: true },
  swarm: { does: 'Many small market orders at once. Fast, and it pays the spread.', entry: ABOUT, fields: [{ key: 'clips', label: 'Orders', start: '10', min: 2, max: 200, needed: true }, { key: 'aggression', label: 'Pace, 1 to 5', start: '3', min: 1, max: 5, needed: true }, worst] },
}

/** The boxes as they start for a type. */
export const startAlgo = (type: string): AlgoF => Object.fromEntries((TYPE_INFO[type]?.fields ?? []).flatMap((x) => (x.start ? [[x.key, x.start]] : [])))

/** The desk's accounts at the exchange, the firm's first one first, and what each may do. */
export function sendAccounts(state: Pick<DeskState, 'desk'>, modes: Record<string, AccountMode> | undefined): { id: string; label: string; mode: AccountMode }[] {
  if (!modes) return []
  return (state.desk?.accounts ?? []).filter((a) => a.platform === 'propr' && a.enabled).map((a) => ({ id: a.id, label: a.label ?? a.id, mode: modes[a.id] ?? 'dry' }))
}

/** Why this draft can't be an order at the exchange, though it can be a plan. */
export function whyNotSend(f: Form, body: PlanBody, type: string): string | null {
  const t = body.targets ?? []
  if (type === 'ladder' && (body.ladder.length < 2 || body.ladder.length !== f.ladder.length)) return ladderGap(f) ?? 'Every order of a ladder needs a price and a size.'
  if (body.restByHand || t.some((x) => Math.abs(x.share - 100 / t.length) > 1)) return 'The exchange closes the same share at each target. Give every target the same share, adding to 100, to send it.'
  for (const x of TYPE_INFO[type]?.fields ?? []) {
    const raw = f.algo?.[x.key]?.trim() ?? ''
    if (!raw && !x.needed) continue
    const v = num(raw)
    if (v == null || v <= 0 || v < x.min || v > x.max) return x.max === Infinity ? `${x.label}: a price above 0.` : `${x.label}: from ${x.min} to ${x.max}.`
  }
  const stop = body.stop
  const last = num(f.algo?.limit ?? '')
  if (TYPE_INFO[type]?.fields.some((x) => x.key === 'limit') && last != null && stop != null && (f.side === 'long' ? last <= stop : last >= stop)) return 'The worst price is on the wrong side of the stop.'
  if (type === 'market' && !((num(f.maxSlip ?? '') ?? 0) > 0 && num(f.maxSlip ?? '')! <= 5)) return 'Set the most slippage you take, up to 5%.'
  return null
}

/** What is wrong with a post-only order whose price is past the market: the exchange would refuse it. */
export function postOnlyFills(f: Pick<Form, 'side'>, rungs: PlanBody['ladder'], mark: number | null): string | null {
  if (mark == null || !rungs.some((r) => (f.side === 'long' ? r.price > mark : r.price < mark))) return null
  return `Post-only has to rest, and this would fill right away. Put the entry ${f.side === 'long' ? 'under' : 'over'} ${px(mark)}, or turn post-only off.`
}

/** The body for POST /api/orders, without its request id. */
export function orderBody(f: Form, body: PlanBody, x: { type: string; account: string; riskUsd: number; leverage: number | null }): Record<string, unknown> {
  const rungs = body.ladder
  const total = rungs.reduce((t, r) => t + r.size, 0)
  const info = TYPE_INFO[x.type]
  const price = rungs[0]?.price ?? null
  const algo: Record<string, unknown> = {}
  for (const k of info?.fields ?? []) {
    const v = num(f.algo?.[k.key] ?? '')
    if (v != null) algo[k.key] = v
  }
  if (info?.vary && f.algo?.randomize) algo.randomize = true
  return {
    account: x.account, coin: body.pair, side: f.side, type: x.type, stop: body.stop, targets: body.targets ?? [], risk_usd: Math.round(x.riskUsd * 100) / 100, leverage: Math.max(1, Math.ceil(x.leverage ?? 1)),
    ...(f.note.trim() ? { reason: f.note.trim() } : {}),
    ...(x.type === 'ladder' ? { orders: f.ladder.length, rungs: rungs.map((r) => ({ price: r.price, weight: total > 0 ? r.size / total : 1 })) } : x.type === 'limit' || x.type === 'stop' ? { price } : {}),
    ...(f.postOnly && (x.type === 'limit' || x.type === 'ladder') ? { post_only: true } : {}),
    ...(x.type === 'iceberg' ? { limit: price } : {}),
    ...(x.type === 'market' ? { max_slippage_pct: num(f.maxSlip ?? '') } : {}),
    ...algo,
  }
}
