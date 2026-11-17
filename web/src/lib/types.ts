// The API's shapes (src/journal/app.ts). The journal's own types are imported as types only, so the page and the
// server can't drift; the scan feed's rows are typed loosely, as the old page read them.
import type { AcctState, GateResult, Payout, ProprLive, Row, Stats } from '../../../src/journal/engine.ts'
import type { Account, AcctId, Plan as FirmPlan, Side } from '../../../src/journal/firms.ts'
import type { Limits } from '../../../src/journal/limits.ts'
import type { PlanMath, Rung } from '../../../src/journal/plan-math.ts'

export type { AcctState, GateResult, Payout, Row, Stats, Account, AcctId, FirmPlan, Side, Limits, PlanMath, Rung }

// ---- Plans and cooldown (docs/calm-desk-spec.md) ----

/** What POST /api/plans/check answers: the plan's numbers and every reason it can't be placed now. */
export interface PlanChecks {
  math: PlanMath | null
  /** Plain sentences; empty when the plan passes. */
  blocks: string[]
  ok: boolean
  gate: GateResult | null
}

export type PlanStatus = 'draft' | 'placed' | 'refused'

/** A written plan, saved whether or not it was placed. Fields past the body are read defensively. */
export interface Plan {
  id: string
  account: AcctId
  pair: string
  side: Side
  ladder: Rung[]
  stop: number | null
  target: number | null
  note?: string
  status: PlanStatus
  /** ISO time it was written. */
  created?: string
  /** The checks as they stood when it was last saved or placed. */
  checks?: PlanChecks | null
  /** The journal trade it became, once placed. */
  trade_id?: string | null
}

export interface CoinCooldown {
  pair: string
  until: string
  tradeId: string
}

/** Active entry locks after a loss: per coin, or every coin until the daily reset. */
export interface Cooldown {
  coins: CoinCooldown[]
  day: { until: string; tradeIds: string[] } | null
}

export interface PlanBody {
  account: AcctId
  pair: string
  side: Side
  ladder: Rung[]
  stop: number | null
  target: number | null
}

export interface DeskState {
  now: string
  accounts: Record<AcctId, Account>
  limits: Limits
  pending: { limits: Limits; effectiveAt: string } | null
  rules: string[]
  /** Newest first. */
  rows: Row[]
  stats: Stats
  payouts: Payout[]
  propr: {
    enabled: boolean
    readAt: string | null
    error: string | null
    last: unknown
    live: (Omit<ProprLive, 'openRiskUsd'> & { openRiskUsd: number | null }) | null
  }
  regime: { headline: string; label: string; asOf: string } | null
  regimeError: string | null
  vision: boolean
  storage: string
  /** Newest first, last 50. Absent on an older server. */
  plans?: Plan[]
  /** Active cooldowns only. Absent on an older server. */
  cooldown?: Cooldown | null
}

export interface DraftFields {
  account: AcctId
  pair: string
  side: Side
  entry: number | null
  stop: number | null
  target: number | null
  risk_pct: number | null
  leverage: number | null
  order?: string | null
}

export interface GateResponse {
  draft: DraftFields
  missing: string[]
  gate: GateResult | null
}

// ---- Today feed (the scan's runs) ----

export interface Idea {
  coin: string
  side: Side
  setup: string
  entry: number
  stop: number
  target: number
  rr: number
  thesis?: string
  regime?: { note?: string } | null
}

export interface LadderPlan {
  rungs?: { px: number; qty?: number }[]
  avgEntry?: number
  rrAvg?: number
  leverage?: number
  proprLeverage?: number
  riskUsd?: number
  riskPct?: number
  notionalUsd?: number
  qty?: number
}

export interface Preview {
  coin: string
  side: Side
  setup: string
  auto?: boolean
  reasons?: string[]
  plan?: LadderPlan
}

export interface Decision {
  coin: string
  side: Side
  setup: string
  status?: string
}

export interface FeedRegime {
  asOf?: string
  label: string
  zone?: string
  headline?: string
  prop?: string
  stance?: { text?: string; riskScale?: number; maxLeverage?: number }
  changeRisk?: { band?: string; lean?: string }
}

export interface Run {
  generated_at: string
  mode: string | null
  report?: {
    ideas?: Idea[]
    regime?: FeedRegime | null
    execution?: { mode?: string; modeReason?: string; halted?: string; previews?: Preview[]; decisions?: Decision[] } | null
  }
}

export type DeskSettings = Record<string, number | string | boolean>

export interface TodayFeed {
  runs: Run[]
  source: string
  settings: { settings: DeskSettings; updatedAt: string } | null
}
