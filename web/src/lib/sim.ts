// Simulate chat (src/branches/chat.ts): the thread, the calls and the pure helpers the page renders with.
import { api } from './api'
import type { AskView } from './asks'

export interface Pt {
  ts: number
  value: number
}
export interface Allocation {
  coin: string
  weightPct: number
  side?: 'long' | 'short'
  leverage?: number
}
export interface ScheduleStep {
  date: string
  until?: string
  at?: 'low' | 'high'
  ref?: string
  allocations: Allocation[]
  note?: string
}
/** The server's BranchConfig (src/branches/config.ts); the page only reads it and sends it back. */
export interface BranchConfig {
  description?: string
  startDate: string
  endDate?: string
  initialCapitalUsd: number
  allocations: Allocation[]
  rebalance: 'none' | 'monthly' | 'weekly' | 'threshold5pct'
  schedule?: ScheduleStep[]
  dca?: { coin: string; amountUsd: number; every: 'weekly' | 'monthly' }[]
  costs?: { feeBps: number; fundingAprPct?: number }
  cashflow?: { amountUsd: number; every: 'weekly' | 'monthly' }
  rollingWindowDays?: number
  scenario?: { horizonDays: number; paths: number; method?: 'gbm' | 'bootstrap'; blockDays?: number; targetUsd?: number; assumptions: unknown[] }
}
export interface SimStats {
  finalValue: number
  cagrPct: number
  maxDrawdownPct: number
  vsBtcPct: number
  vsUsdcPct: number
  volPct: number
  sharpe: number
  sortino: number
  calmar: number
  longestDrawdownDays: number
  /** Absent on results from before costs existed. */
  feesUsd?: number
  fundingUsd?: number
  twrPct?: number
  netFlowUsd?: number
}
export interface SimRolling {
  windowDays: number
  stepDays: number
  points: { ts: number; returnPct: number; vsBtcPct: number; maxDrawdownPct: number }[]
  summary: { n: number; positivePct: number; beatBtcPct: number; p10: number; median: number; p90: number; worst: number; best: number }
}
export interface SimResult {
  equity: Pt[]
  benchmarks: { btc: Pt[]; usdc: Pt[] }
  stats: SimStats
  monthly: { month: string; returnPct: number }[]
  moves?: { step: number; date: string; valueUsd: number }[]
  twr?: Pt[]
  rolling?: SimRolling
  montecarlo?: {
    median: Pt[]
    p10: Pt[]
    p90: Pt[]
    p25?: Pt[]
    p75?: Pt[]
    summary?: { method: 'gbm' | 'bootstrap'; investedUsd: number; finalP10: number; finalMedian: number; finalP90: number; lossPct: number; targetPct?: number; depletedPct?: number }
  }
  warnings: string[]
}
export interface SimBranch {
  name: string
  config: BranchConfig
  result?: SimResult
  warnings: string[]
  error?: string
}
export interface SimRun {
  id: string
  title: string
  assumptions: string[]
  branches: SimBranch[]
}
export interface ChatTurn {
  role: 'user' | 'assistant'
  text: string
  /** Assistant turns: the paths it ran, sent back so follow-ups can edit them. */
  paths?: { name: string; config: BranchConfig }[]
  /** The user turn Claude is working on: the question's id, so a reload picks the wait up again. */
  ask?: string
  /** Assistant turns: the runs to draw. Kept on the page only, never sent. */
  runs?: SimRun[]
}

export const EXAMPLES = [
  'Start with $2.5M in cash on January 1, 2025. Buy the March–April bottom with reasonable leverage in BTC, ETH and HYPE, scale out over the summer and be fully out by October. Show how much it moves and the deepest drop.',
  'Compare 60/40 BTC/USDC rebalanced monthly against 100% BTC since 2024.',
  'What if I had shorted ETH at 2x from the 2025 August high until the end of the year?',
]

/** Paths sent back with an assistant turn: every branch that ran, at most 8. */
export function pathsOf(runs: SimRun[]): ChatTurn['paths'] {
  const out = runs.flatMap((r) => r.branches.filter((b) => !b.error).map((b) => ({ name: b.name, config: b.config })))
  return out.slice(0, 8)
}

/** The thread as the server takes it: role, text and paths, without the drawn runs. */
export function wireTurns(turns: ChatTurn[]) {
  return turns.map(({ role, text, paths }) => ({ role, text, ...(paths?.length && { paths }) }))
}

export interface SimAnswer {
  reply: string
  runs: SimRun[]
}
/** The answer at once, or the question Claude is working on (lib/asks.ts). */
export const simChat = (turns: ChatTurn[]) => api<SimAnswer | { ask: AskView }>('/api/branches/chat', { body: { messages: wireTurns(turns) } })
export const saveBranch = (name: string, config: BranchConfig) => api<{ id: string }>('/api/branches', { body: { name, config } })

/** "35 BTC 3× / 20 ETH SHORT / 45 USDC". */
export function legsText(allocations: Allocation[]): string {
  if (!allocations.length) return '—'
  return allocations
    .map((a) => `${Math.round(a.weightPct)} ${a.coin}${a.side === 'short' ? ' SHORT' : ''}${(a.leverage ?? 1) > 1 ? ` ${a.leverage}×` : ''}`)
    .join(' / ')
}

/** One row per scheduled move: the fill date (else the asked date), the hindsight window, the label and the holdings after. */
export function moveRows(config: BranchConfig, filled: SimResult['moves'] = []) {
  const at = new Map(filled.map((m) => [m.step, m]))
  return (config.schedule ?? []).map((s, i) => ({
    when: at.get(i)?.date ?? s.date,
    filled: at.has(i),
    valueUsd: at.get(i)?.valueUsd,
    window: s.until ? `${s.at === 'high' ? 'high' : 'low'} of ${s.ref ?? 'BTC'}, ${s.date} → ${s.until}` : undefined,
    note: s.note,
    holdings: legsText(s.allocations),
  }))
}

export const returnPct = (b: SimBranch) => (b.result ? (b.result.stats.finalValue / b.config.initialCapitalUsd - 1) * 100 : 0)

/** Branch, BTC and USDC on one row per day, for one chart. */
export function curveRows(r: SimResult): { ts: number; value: number; btc?: number; usdc?: number }[] {
  const btc = new Map(r.benchmarks.btc.map((p) => [p.ts, p.value]))
  const usdc = new Map(r.benchmarks.usdc.map((p) => [p.ts, p.value]))
  return r.equity.map((p) => ({ ts: p.ts, value: p.value, btc: btc.get(p.ts), usdc: usdc.get(p.ts) }))
}

/** The projection as chart rows: the outer (p10–p90) and inner (p25–p75, when present) bands and the median. */
export function fanRows(mc: NonNullable<SimResult['montecarlo']>) {
  return mc.median.map((m, i) => ({
    ts: m.ts,
    median: m.value,
    outer: [mc.p10[i]!.value, mc.p90[i]!.value] as [number, number],
    ...(mc.p25 && mc.p75 && { inner: [mc.p25[i]!.value, mc.p75[i]!.value] as [number, number] }),
  }))
}

const KEY = 'tradespace.simulate.thread'
/** The thread survives a reload in this browser only (a convenience, never the record). */
export function loadThread(): ChatTurn[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(v) ? (v as ChatTurn[]) : []
  } catch {
    return []
  }
}
export function storeThread(turns: ChatTurn[]) {
  try {
    if (turns.length) localStorage.setItem(KEY, JSON.stringify(turns))
    else localStorage.removeItem(KEY)
  } catch {
    // Full or blocked storage: the thread just won't survive a reload.
  }
}
