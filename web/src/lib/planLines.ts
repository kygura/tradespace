import { liveLevel } from '../../../src/goals/plan.ts'
import type { Bar } from './hl'
import type { GoalNode, GoalView } from './api'

// A plan's prices for its chart (docs/plans.md). None is stored: each is worked out from the daily candles or from the
// trade's entry. A condition that isn't about price (funding, a wait) has no line.

export type PlanLineKind = 'entry' | 'stop' | 'next' | 'later' | 'ends'
export interface PlanLine {
  kind: PlanLineKind
  label: string
  price: number
}

const DAY = 86_400_000
type Check = GoalNode['checks'][number]['check']

/** The price at which a check would turn, or null when it has none or the candles don't reach. */
export function priceOf(c: Check, plan: NonNullable<GoalView['plan']>, daily: readonly Bar[], now: number): number | null {
  if (c.kind === 'since_entry') return plan.entry ? plan.entry * (1 + ((plan.side === 'long' ? 1 : -1) * c.pct) / 100) : null
  if (c.kind === 'price_vs_live') return c.asset === plan.coin ? liveLevel(c.ref, daily, now, DAY) : null
  return null
}

/** Steps not done yet, in order. The first is the next one. */
export const toCome = (g: GoalView) => g.nodes.filter((n) => n.step && !n.step.ran && (n.status === 'active' || n.status === 'blocked'))

export function planLines(g: GoalView, stop: number | null, daily: readonly Bar[], now: number): PlanLine[] {
  const p = g.plan!
  const out: PlanLine[] = []
  const add = (kind: PlanLineKind, label: string, price: number | null) => {
    if (price && !out.some((l) => l.kind === kind && l.price === price)) out.push({ kind, label, price })
  }
  const steps = g.nodes.filter((n) => n.step)
  const held = !!p.positionId && !!p.entry
  // A stop moved to the entry is one line.
  const same = held && stop != null && Math.abs(stop / p.entry! - 1) < 0.0005
  if (held) add('entry', same ? 'Entry, stop' : 'Entry', p.entry)
  if (held && !same) add('stop', 'Stop', stop)
  if (p.state === 'running' || p.state === 'paused') {
    toCome(g).forEach((n, i) => n.checks.forEach((c) => add(i ? 'later' : 'next', `Step ${steps.indexOf(n) + 1}`, priceOf(c.check, p, daily, now))))
    g.nodes.find((n) => n.id === p.thesisNode)?.checks.forEach((c) => add('ends', 'Ends', priceOf(c.check, p, daily, now)))
  }
  return out
}

/** Labels no closer than `gap`, in the order of their prices and inside `[lo, hi]`. */
export function spread(ys: readonly number[], gap: number, lo: number, hi: number): number[] {
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y)
  let floor = lo
  for (const o of order) floor = (o.y = Math.max(o.y, floor)) + gap
  let ceil = hi
  for (const o of [...order].reverse()) ceil = (o.y = Math.min(o.y, ceil)) - gap
  const out = [...ys]
  for (const o of order) out[o.i] = o.y
  return out
}
