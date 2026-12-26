// The live desk chart's price lines (GET /api/levels, src/desk/chart-levels.ts): which ones to draw and the short title
// each carries on the price axis, with its source in the title so no line reads without one. Pure.
import type { ChartLevel, ChartLevelsView, LevelSetup } from '../../../src/desk/chart-levels.ts'
import type { SetupEntry } from '../../../src/desk/setups.ts'
import { px, usdCompact } from './num'
import type { Box } from './ticket'

export type { ChartLevel, ChartLevelsView, LevelSetup }

/** A horizontal level drawn across the price pane, labelled on the axis. entry, stop and target/tp belong to a trade;
 * liq and stops are context (liquidation clusters, resting stops). */
export interface PriceLevel {
  price: number
  label: string
  kind: 'entry' | 'stop' | 'target' | 'exit' | 'tp' | 'liq' | 'stops'
  /** What the line says on the chart when its kind isn't enough: "Stop −$125". */
  tag?: string
  /** The box in the ticket this line is, so it can be moved, and its name alone. */
  box?: Box
  name?: string
  /** A cluster's size and whose positions they are. */
  usd?: number
  side?: 'long' | 'short'
}

const TAG: Record<ChartLevel['tag'], string> = { inbox: 'inbox', 'setups log': 'setups log', measured: 'measured', estimated: 'estimated', 'stop map': 'stop map' }

/** The axis title of one level: what it is, its size for a cluster, and where it came from. */
export function levelTitle(l: ChartLevel): string {
  const src = TAG[l.tag]
  if (l.kind === 'liq' || l.kind === 'stops') {
    const what = `${l.kind === 'liq' ? 'Liq' : 'Stops'} ${l.side}s`
    const size = l.sizeUsd != null ? ` ${l.tag === 'estimated' ? '~' : ''}${usdCompact(l.sizeUsd)}` : ''
    return `${what}${size} · ${src}`
  }
  const n = /(\d+)$/.exec(l.label)?.[1]
  const what = l.kind === 'entry' ? (l.label.startsWith('filled') ? 'Fill' : `Entry${n ? ` ${n}` : ''}`) : l.kind === 'stop' ? 'Stop' : `TP${n ? ` ${n}` : ''}`
  return `${what} · ${src}`
}

const asLine = (l: ChartLevel): PriceLevel => ({ price: l.price, label: levelTitle(l), kind: l.kind, ...(l.sizeUsd != null ? { usd: l.sizeUsd, side: l.side } : {}) })

/** Liquidation and stop clusters: the context drawn under any setup. */
export function contextLines(v: ChartLevelsView | null | undefined): PriceLevel[] {
  return (v?.levels ?? []).filter((l) => l.kind === 'liq' || l.kind === 'stops').map(asLine)
}

/** One setup's entry, stop and take-profits from the levels view. */
export function setupLines(v: ChartLevelsView | null | undefined, setupId: string | null): PriceLevel[] {
  if (!setupId) return []
  return (v?.levels ?? []).filter((l) => l.setupId === setupId).map(asLine)
}

/** A setups-log card's own levels, for when it is picked from the log rather than from the chart's list. */
export function entryLines(e: Pick<SetupEntry, 'entry' | 'stop' | 'targets'>): PriceLevel[] {
  const ok = (x: number) => Number.isFinite(x) && x > 0
  return [
    ...(ok(e.entry) ? [{ price: e.entry, label: 'Entry · setups log', kind: 'entry' as const }] : []),
    ...(ok(e.stop) ? [{ price: e.stop, label: 'Stop · setups log', kind: 'stop' as const }] : []),
    ...e.targets.filter(ok).map((p, i, all) => ({ price: p, label: `TP${all.length > 1 ? ` ${i + 1}` : ''} · setups log`, kind: 'tp' as const })),
  ]
}

const STATE: Record<string, string> = { logged: 'logged', armed: 'armed', held: 'held', open: 'open', ready: 'ready', dry: 'dry run' }

/** One line naming a setup in the chart's picker: side, first entry, where it lives and its state. */
export function setupChip(s: LevelSetup, v: ChartLevelsView | null | undefined): string {
  const entry = (v?.levels ?? []).find((l) => l.setupId === s.id && l.kind === 'entry')
  const at = entry ? ` ${px(entry.price)}` : ''
  return `${s.side === 'long' ? 'Long' : 'Short'}${at} · ${s.origin === 'inbox' ? 'inbox' : 'setups log'} ${STATE[s.state] ?? s.state}`
}

/** The setup the chart opens on: the one picked if it is still listed, else the first (inbox first, then the log). */
export function pickSetup(v: ChartLevelsView | null | undefined, picked: string | null): string | null {
  const ids = (v?.setups ?? []).map((s) => s.id)
  return picked && ids.includes(picked) ? picked : (ids[0] ?? null)
}

/** The clusters passed on the way from the price to a level, the level's own included: whose they are and how much.
 * Liquidations add up; resting stops only when there is nothing else on the way. Pure. */
export function onTheWay(levels: readonly ChartLevel[], from: number, to: Pick<ChartLevel, 'price' | 'side'>): { usd: number; kind: 'liq' | 'stops' } | null {
  const passed = levels.filter((l) => l.side === to.side && (to.price > from ? l.price > from && l.price <= to.price : l.price < from && l.price >= to.price))
  const sum = (kind: 'liq' | 'stops') => passed.reduce((t, l) => t + (l.kind === kind ? (l.sizeUsd ?? 0) : 0), 0)
  const kind = sum('liq') > 0 ? 'liq' : 'stops'
  return sum(kind) > 0 ? { usd: sum(kind), kind } : null
}
