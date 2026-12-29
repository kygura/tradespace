// The ticket's draft: what is typed, dragged or clicked, and what follows from it. The sizes follow the prices and the
// stop, a ladder follows its first and last price, and a line on the chart is one of these fields. Everything here
// changes the draft and nothing else. Pure.
import { MARKET_SLIP_PCT } from '../../../src/orders/sizing'
import { MAX_TARGETS, cleanLadder, cleanTargets, stopValid, targetBlocks } from '../../../src/journal/plan-math.ts'
import type { PriceLevel } from './chart-levels'
import { fmt, grouped, parseNum, usdSigned } from './num'
import { sizeLadderToRisk } from './position'
import type { AlgoF } from './send'
import type { AcctId, PlanBody, Side } from './types'

export { MAX_TARGETS }
export const MAX_RUNGS = 10

export type RungF = { price: string; size: string }
export type TargetF = { price: string; share: string }
/** A ladder said by its ends: the first price, the last, how many, and how much bigger the last order is than the first.
 * `size` is the whole of it when the size was typed. */
export type RangeF = { first: string; last: string; count: number; weight: string; size: string }
/** `risk` is the share of the account the stop may cost, in percent; null when the size was typed. */
export type Form = { side: Side; ladder: RungF[]; range?: RangeF | null; stop: string; targets: TargetF[]; byHand: boolean; note: string; risk?: number | null; /** The most slippage he takes on what fills right away, percent. */ maxSlip?: string; /** The other accounts the same plan goes to. */ also?: AcctId[]; /** An order type from "Advanced"; a limit or a ladder without it. */ type?: string; algo?: AlgoF; /** A limit or a ladder that may only rest. */ postOnly?: boolean; /** Which of the firm's accounts it is sent to. */ on?: string }

/** One price in the ticket: a box he can be typing in, and a line on the chart. */
export type Box = 'stop' | 'first' | 'last' | `entry${number}` | `target${number}`

export const EMPTY_RUNG: RungF = { price: '', size: '' }
export const EMPTY_TARGET: TargetF = { price: '', share: '100' }
export const BLANK: Form = { side: 'long', ladder: [EMPTY_RUNG], stop: '', targets: [EMPTY_TARGET], byHand: false, note: '', maxSlip: String(MARKET_SLIP_PCT), also: [] }

export const num = (s: string): number | null => {
  const n = parseNum(s)
  return Number.isFinite(n) ? n : null
}
const price = (s: string) => {
  const n = num(s)
  return n != null && n > 0 ? n : null
}
export const str = (v: unknown) => (v == null || v === '' || (typeof v === 'number' && !Number.isFinite(v)) ? '' : String(v))

/** A size rounded down to 4 significant digits, so sizing to the cap never lands a hair over it. */
export const sizeStr = (x: number) => {
  if (!(x > 0)) return ''
  const step = 10 ** (Math.floor(Math.log10(x)) - 3)
  return String(Number((Math.floor(x / step) * step).toPrecision(4)))
}

// ---------- Steps of price ----------

/** The smallest step Hyperliquid takes at this price: five digits, and never more than one. */
export const tickOf = (p: number) => (p > 0 ? Math.min(1, 10 ** (Math.floor(Math.log10(p) + 1e-9) - 4)) : 1)

/** A price on its step, written without a tail of digits. */
export function onTick(p: number): string {
  if (!(p > 0)) return ''
  const t = tickOf(p)
  return String(Number((Math.round(p / t) * t).toFixed(Math.max(0, Math.round(-Math.log10(t))))))
}

// ---------- A saved draft ----------

const isRungs = (v: unknown): v is RungF[] => Array.isArray(v) && v.length > 0 && v.every((r) => typeof r?.price === 'string' && typeof r.size === 'string')
const isRange = (v: unknown): v is RangeF => {
  const r = v as RangeF | null
  return typeof r === 'object' && r != null && [r.first, r.last, r.weight, r.size].every((x) => typeof x === 'string') && typeof r.count === 'number'
}

/** Drafts from before a plan had several targets carry the one in `target`. */
export const isForm = (v: unknown): v is Form => {
  const f = v as (Form & { target?: unknown }) | null
  if (typeof f !== 'object' || f == null || (f.side !== 'long' && f.side !== 'short') || typeof f.stop !== 'string' || typeof f.note !== 'string' || !isRungs(f.ladder)) return false
  if (f.range != null && !isRange(f.range)) return false
  return typeof f.target === 'string' || (Array.isArray(f.targets) && f.targets.length > 0 && f.targets.every((t) => typeof t?.price === 'string' && typeof t.share === 'string'))
}
export const fromSaved = (f: Form): Form => {
  const { target, ...rest } = f as Form & { target?: string }
  return { ...rest, maxSlip: typeof f.maxSlip === 'string' ? f.maxSlip : BLANK.maxSlip, also: Array.isArray(f.also) ? f.also.filter((a) => a === 'propr' || a === 'breakout') : [], targets: f.targets ?? [{ price: target ?? '', share: '100' }], byHand: f.byHand === true }
}

export const isBlank = (f: Form) => !f.stop && !f.note && f.targets.every((t) => !t.price) && f.ladder.every((r) => !r.price && !r.size) && !f.range?.first && !f.range?.last

/** "long BTC from <price>, stop <price>": a draft in a few words; null when it says no price yet. */
export function formWords(f: Form, coin: string): string | null {
  const list = (prices: string[]) => prices.filter(Boolean).map(grouped).join(' and ')
  const says = [
    ['from', list(f.range ? [f.range.first, f.range.last] : f.ladder.map((r) => r.price))],
    ['stop', list([f.stop])],
    ['target', list(f.targets.map((t) => t.price))],
  ]
  const known = says.flatMap(([what, at]) => (at ? [`${what} ${at}`] : []))
  return known.length ? `${f.side} ${coin} ${known.join(', ')}` : null
}

// ---------- Ladder and size ----------

/** The prices of a ladder said by its ends, and each order's share of the size, the first counting as one. */
export function rangeRungs(r: RangeF): { price: string; weight: number }[] {
  const [a, b] = [price(r.first), price(r.last)]
  const n = Math.max(2, Math.min(MAX_RUNGS, Math.round(r.count) || 2))
  const w = price(r.weight) ?? 1
  const at = (i: number) => (i === 0 ? (a == null ? r.first : onTick(a)) : i === n - 1 ? (b == null ? r.last : onTick(b)) : a == null || b == null ? '' : onTick(a + ((b - a) * i) / (n - 1)))
  return Array.from({ length: n }, (_, i) => ({ price: at(i), weight: 1 + ((w - 1) * i) / (n - 1) }))
}

/** What a ladder still lacks before it is one; null when it has it, and for a single entry. Until then it has no sizes, so
 * half a ladder can't go in as one order for the whole of it. */
export function ladderGap(f: Form): string | null {
  if (f.range) {
    const [a, b] = [price(f.range.first), price(f.range.last)]
    if (a == null) return 'Set the start price of the ladder.'
    if (b == null) return 'Set the end price of the ladder.'
    return onTick(a) === onTick(b) ? 'The ladder starts and ends at the same price. Use Limit for one price.' : null
  }
  return f.ladder.length > 1 && f.ladder.some((r) => price(r.price) == null) ? 'Set every entry price, or remove the empty one.' : null
}

/** The sizes that follow from the rest: from the risk and the stop, or from the size typed for a whole ladder. */
export function sized(f: Form, accountSize: number, startRisk: number): Form {
  const parts = f.range ? rangeRungs(f.range) : null
  const x: Form = parts ? { ...f, ladder: parts.map((p, i) => ({ price: p.price, size: f.ladder[i]?.size ?? '' })) } : f
  const risk = x.risk === undefined && x.ladder.every((q) => !q.size) ? startRisk : (x.risk ?? null)
  if (parts && ladderGap(x)) return { ...x, risk, ladder: x.ladder.map((q) => ({ ...q, size: '' })) }
  if (risk == null) {
    if (!parts) return { ...x, risk }
    const total = num(f.range!.size) ?? 0
    const sum = parts.reduce((t, p) => t + p.weight, 0)
    return { ...x, risk, ladder: x.ladder.map((q, i) => ({ ...q, size: sizeStr((total * parts[i]!.weight) / sum) })) }
  }
  const ok = x.ladder.map((q) => price(q.price) != null)
  const rungs = x.ladder.flatMap((q, i) => (ok[i] ? [{ price: num(q.price)!, size: parts ? parts[i]!.weight : null }] : []))
  const sizes = sizeLadderToRisk(x.side, rungs, num(x.stop), (risk / 100) * accountSize)
  let k = 0
  return { ...x, risk, ladder: x.ladder.map((q, i) => ({ ...q, size: sizes && ok[i] ? sizeStr(sizes[k++]!) : '' })) }
}

/** The average entry if everything fills. Without sizes yet, the orders count by their weight. */
export function entryOf(f: Form): number | null {
  const w = f.range ? rangeRungs(f.range).map((r) => r.weight) : null
  const all = f.ladder.every((r) => (num(r.size) ?? 0) > 0)
  const list = f.ladder.flatMap((r, i) => (price(r.price) != null ? [{ p: num(r.price)!, w: all ? num(r.size)! : (w?.[i] ?? 1) }] : []))
  const sum = list.reduce((t, x) => t + x.w, 0)
  return sum > 0 ? list.reduce((t, x) => t + x.p * x.w, 0) / sum : null
}

/** From typed orders to the ends of a ladder and back, keeping the prices. */
export const asRange = (f: Form): Form => {
  const prices = f.ladder.map((r) => r.price).filter(Boolean)
  return { ...f, range: { first: prices[0] ?? '', last: prices.length > 1 ? prices[prices.length - 1]! : '', count: Math.max(3, prices.length), weight: '1', size: f.risk === null ? sizeStr(f.ladder.reduce((t, r) => t + (num(r.size) ?? 0), 0)) : '' } }
}

// ---------- Targets ----------

const even = (n: number) => Array.from({ length: n }, (_, i) => String(Math.floor(100 / n) + (i < 100 % n ? 1 : 0)))
const isEven = (t: TargetF[]) => even(t.length).every((s, i) => s === t[i]!.share)

/** One more target. Shares nobody touched are split again; otherwise it takes what is left. */
export function addTarget(f: Form): Form {
  if (f.targets.length >= MAX_TARGETS) return f
  if (isEven(f.targets) && !f.byHand) {
    const s = even(f.targets.length + 1)
    return { ...f, targets: [...f.targets, EMPTY_TARGET].map((t, i) => ({ price: t.price, share: s[i]! })) }
  }
  const left = 100 - f.targets.reduce((t, x) => t + (num(x.share) ?? 0), 0)
  return { ...f, targets: [...f.targets, { price: '', share: left > 0 ? String(left) : '' }] }
}
export function dropTarget(f: Form, i: number): Form {
  const split = isEven(f.targets) && !f.byHand
  const rest = f.targets.filter((_, k) => k !== i)
  const s = even(rest.length)
  return { ...f, targets: split || rest.length === 1 ? rest.map((t, k) => ({ ...t, share: rest.length === 1 && f.byHand ? t.share : s[k]! })) : rest }
}

// ---------- A price as a distance ----------

const dir = (s: Side) => (s === 'short' ? -1 : 1)

/** The stop this many percent from the entry, on the losing side. */
export const stopAt = (side: Side, entry: number, pct: number) => onTick(entry * (1 - (dir(side) * pct) / 100))
/** The target this many times the risk from the entry. */
export const targetAt = (side: Side, entry: number, stop: number, r: number) => onTick(entry + dir(side) * r * Math.abs(entry - stop))
/** How many times the risk a target makes; negative on the wrong side. Null without a stop that can be hit. */
export function multipleOf(side: Side, entry: number | null, stop: number | null, target: number | null): number | null {
  if (entry == null || stop == null || target == null) return null
  const risk = dir(side) * (entry - stop)
  return risk > 0 ? (dir(side) * (target - entry)) / risk : null
}

// ---------- Boxes and lines ----------

/** Puts a price in one box. */
export function setBox(f: Form, box: Box, to: string): Form {
  if (box === 'stop') return { ...f, stop: to }
  const n = Number(/\d+$/.exec(box)?.[0] ?? 0)
  if (box.startsWith('target')) return n < f.targets.length ? { ...f, targets: f.targets.map((t, i) => (i === n ? { ...t, price: to } : t)) } : f
  // A box that isn't there: the ticket went from a ladder to one price, or back.
  if (f.range) return { ...f, range: { ...f.range, [box === 'last' ? 'last' : 'first']: to } }
  const at = n < f.ladder.length ? n : 0
  return { ...f, ladder: f.ladder.map((r, i) => (i === at ? { ...r, price: to } : r)) }
}

export function boxValue(f: Form, box: Box): string {
  if (box === 'stop') return f.stop
  const n = Number(/\d+$/.exec(box)?.[0] ?? 0)
  if (box.startsWith('target')) return f.targets[n]?.price ?? ''
  return (f.range ? (box === 'last' ? f.range.last : f.range.first) : f.ladder[n]?.price) ?? ''
}

/** The price a line stands at, moved by whole steps from the keyboard. */
export const nudge = (from: number, steps: number) => onTick(Math.max(tickOf(from), from + steps * tickOf(from)))

const WORD = (box: Box, f: Form) => {
  const n = Number(/\d+$/.exec(box)?.[0] ?? 0) + 1
  if (box === 'stop') return 'Stop'
  if (box === 'first' || box === 'last') return box === 'first' ? 'Start' : 'End'
  if (box.startsWith('target')) return f.targets.length > 1 ? `Target ${n}` : 'Target'
  return f.ladder.length > 1 ? `Entry ${n}` : 'Entry'
}
/** "the stop", for "Click the chart to set the stop". */
export const boxName = (box: Box, f: Form) => (box === 'first' || box === 'last' ? `the ladder’s ${box === 'first' ? 'start' : 'end'}` : `the ${WORD(box, f).toLowerCase()}`)

/** The draft on the chart, each line saying what it is and what it does. */
export function formLines(f: Form, coin: string, x: { lossUsd: number | null; entry: number | null }): PriceLevel[] {
  const line = (box: Box, at: string, kind: PriceLevel['kind'], more = ''): PriceLevel[] => {
    const p = price(at)
    return p == null ? [] : [{ price: p, label: `${WORD(box, f)} in your ticket`, kind, box, name: WORD(box, f), tag: `${WORD(box, f)}${more ? ` ${more}` : ''}` }]
  }
  const size = (s: string) => (num(s) ? `${fmt(num(s), 4)} ${coin}` : '')
  const total = f.ladder.reduce((t, r) => t + (num(r.size) ?? 0), 0)
  const entries = f.range
    ? [...line('first', f.range.first, 'entry', `of ${f.ladder.length}${total ? `, ${fmt(total, 4)} ${coin}` : ''}`), ...line('last', f.range.last, 'entry')]
    : f.ladder.flatMap((r, i) => line(`entry${i}`, r.price, 'entry', size(r.size)))
  return [
    ...entries,
    ...line('stop', f.stop, 'stop', x.lossUsd != null ? usdSigned(-x.lossUsd) : ''),
    ...(price(f.algo?.limit ?? '') != null && f.type ? [{ price: num(f.algo!.limit!)!, label: 'Worst price in your ticket', kind: 'exit' as const, tag: 'Worst price' }] : []),
    ...f.targets.flatMap((t, i) => {
      const r = multipleOf(f.side, x.entry, num(f.stop), num(t.price))
      return line(`target${i}`, t.price, 'target', [f.targets.length > 1 || f.byHand ? `${t.share || 0}%` : '', r != null && r > 0 ? `${fmt(r, 1)}R` : ''].filter(Boolean).join(', '))
    }),
  ]
}

// ---------- To the server ----------

export function bodyOf(f: Form, account: AcctId, pair: string): PlanBody {
  const targets = cleanTargets(f.targets.map((t) => ({ price: num(t.price), share: num(t.share) })), f.side)
  return {
    account,
    pair: pair.toUpperCase(),
    side: f.side,
    ladder: cleanLadder(f.ladder.map((r) => ({ price: num(r.price), size: num(r.size) }))),
    stop: num(f.stop),
    // A server from before several targets reads this one.
    target: targets[0]?.price ?? null,
    ...(targets.length ? { targets, restByHand: f.byHand } : {}),
  }
}

/** Why the prices as they stand make no sense together, before anyone asks the server. Null while they do, or while
 * something is still missing. */
export function wrongWay(f: Form): string | null {
  const entries = f.ladder.flatMap((r) => (price(r.price) != null ? [{ price: num(r.price)!, size: 1 }] : []))
  if (!entries.length) return null
  const stop = price(f.stop)
  if (stop != null && !stopValid(f.side, entries, stop)) return f.side === 'long' ? 'A long needs its stop below the entry.' : 'A short needs its stop above the entry.'
  if (f.targets.some((t) => { const p = price(t.price); return p != null && entries.some((e) => (f.side === 'long' ? p <= e.price : p >= e.price)) }))
    return f.side === 'long' ? 'A long needs its target above the entry.' : 'A short needs its target below the entry.'
  const set = f.targets.filter((t) => price(t.price) != null)
  if (set.some((t) => !price(t.share))) return 'Give every target a share.'
  return targetBlocks(f.side, entries, cleanTargets(set.map((t) => ({ price: num(t.price), share: num(t.share) })), f.side), f.byHand)[0] ?? null
}
