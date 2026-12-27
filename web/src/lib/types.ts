// The API's shapes (src/journal/app.ts). The journal's own types are imported as types only, so the page and the
// server can't drift; the scan feed's rows are typed loosely, as the old page read them.
import type { AskView } from '../../../src/ask/service.ts'
import type { AcctState, GateResult, Payout, ProprLive, Row, Stats } from '../../../src/journal/engine.ts'
import type { Account, AcctId, Plan as FirmPlan, Side } from '../../../src/journal/firms.ts'
import type { Limits } from '../../../src/journal/limits.ts'
import type { PlanFees, PlanLimit } from '../../../src/journal/plan.ts'
import type { PlanMath, PlanTarget, Rung } from '../../../src/journal/plan-math.ts'

export type { AcctState, GateResult, Payout, Row, Stats, Account, AcctId, FirmPlan, Side, Limits, PlanLimit, PlanMath, Rung }

// ---- Plans and cooldown (docs/calm-desk-spec.md) ----

/** What POST /api/plans/check answers: the plan's numbers and every reason it can't be placed now. */
export interface PlanChecks {
  math: PlanMath | null
  /** Plain sentences; empty when the plan passes. */
  blocks: string[]
  ok: boolean
  gate: GateResult | null
  /** How the plan sits against his own thesis for the coin. Advice only: never in `blocks`, never changes `ok`. Absent on
   *  an older server. */
  thesis?: ThesisCheck | null
  /** Where this size meets the account's first limit, and the fees. Absent on an older server. */
  limit?: PlanLimit | null
  fees?: PlanFees | null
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
  /** The first one reached; `targets` has them all with their shares. */
  target: number | null
  targets?: PlanTarget[] | null
  restByHand?: boolean
  note?: string
  status: PlanStatus
  /** ISO time it was written. */
  created?: string
  /** The checks as they stood when it was last saved or placed. */
  checks?: PlanChecks | null
  /** The journal trade it became, once placed. */
  trade_id?: string | null
  /** Claude's research on this plan (docs/research-spec.md, plan research). Absent on an older server. */
  research?: PlanResearch | null
  research_status?: PlanResearchStatus
  /** Why the last research run didn't finish, when `research_status` is "failed". */
  research_error?: string | null
  /** How many research runs this plan has had; a failed one can be tried again while this is under 2. */
  research_attempts?: number
  /** Set while the Claude routine is the one researching: it has until then. */
  research_until?: string | null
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
  targets?: PlanTarget[]
  restByHand?: boolean
  /** Shared by the plans one press wrote on several accounts. */
  group?: string
}

export type ProprLiveView = Omit<ProprLive, 'openRiskUsd'> & { openRiskUsd: number | null }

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
    live: ProprLiveView | null
    /** Every active Propr account; the primary one is `live`. Absent on an older server. */
    accounts?: Array<{ accountId: string; primary: boolean; error: string | null; live: ProprLiveView | null }>
  }
  regime: { headline: string; label: string; asOf: string } | null
  regimeError: string | null
  vision: boolean
  storage: string
  /** Newest first, last 50. Absent on an older server. */
  plans?: Plan[]
  /** Active cooldowns only. Absent on an older server. */
  cooldown?: Cooldown | null
  /** His theses, one per coin. Absent on an older server. */
  theses?: Thesis[]
  /** Whether research is on and when the latest note and review were written. Absent on an older server. */
  research?: ResearchStatus | null
  /** Each desk account's balance, from the desk ledger (src/desk/balances.ts): the one home for balances. Absent on an
   * older server. */
  desk?: { accounts: DeskBalance[]; error: string | null; /** Firms whose list was read and holds no active account. Absent on an older server. */ closed?: AcctId[] }
}

/** One desk account's balance and where it came from: the desk ledger, the owner's dashboard read it starts from (seed),
 * or the starting size. */
export interface DeskBalance {
  id: string
  label: string
  platform: 'breakout' | 'propr' | 'hyperliquid'
  plan: string
  stage: 'eval' | 'funded'
  size: number
  enabled: boolean
  balance: number
  equity: number
  dayStartBalance: number
  openPositions: number
  at: string | null
  source: 'ledger' | 'seed' | 'size'
  from: string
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
  /** The chart it is read on ("1h", "4h", "1D"); none on a run saved before ideas were kept by chart. */
  tf?: string
  /** "owner": the target is only the first level on the way, and the exit is the owner's. */
  exit?: 'owner'
  entry: number
  stop: number
  target: number
  rr: number
  thesis?: string
  regime?: { note?: string } | null
  /** The open narratives on this coin, as the scan read them (src/watch/narratives.ts, tagIdea). */
  narratives?: IdeaNarratives | null
}

export type NarrativeAlignment = 'with' | 'against' | 'none'

export interface IdeaNarrativeTag {
  slug: string
  title: string
  outcome?: string
  odds: number
  expected: 'up' | 'down' | null
  expectedBy: string | null
  alignment: NarrativeAlignment
  /** Where the crowd leans by funding against the move the narrative expects. */
  crowd: 'with' | 'against' | null
}

export interface IdeaNarratives {
  tags: IdeaNarrativeTag[]
  alignment: NarrativeAlignment
  note?: string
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
    /** The shared daily volatility read, one plain line per coin (src/volatility-day.ts). */
    dayVol?: Record<string, string>
    execution?: { mode?: string; modeReason?: string; halted?: string; previews?: Preview[]; decisions?: Decision[] } | null
  }
}

export type DeskSettings = Record<string, number | string | boolean>

export interface TodayFeed {
  runs: Run[]
  source: string
  settings: { settings: DeskSettings; updatedAt: string } | null
}

// ---- Research (docs/research-spec.md) ----

export type ThesisBias = 'long' | 'short' | 'neutral'

/** His own view on a coin, written by him and stored in the journal. */
export interface Thesis {
  coin: string
  bias: ThesisBias
  text: string
  invalidation: number | null
  /** YYYY-MM-DD. */
  review_by: string | null
  /** ISO time it was last saved. */
  updated: string
}

export type PlanThesisFit = 'with' | 'against' | 'neutral' | 'none' | 'stale'

export interface ThesisCheck {
  fit: PlanThesisFit
  note: string
}

export interface Source {
  title: string
  url: string
}

export type NoteFit = 'agrees' | 'disagrees' | 'mixed' | 'no_thesis'

export interface CoinNote {
  coin: string
  /** 2–4 sentences. */
  read: string
  thesis_fit: NoteFit
  catalysts: string[]
  risks: string[]
  /** Indexes into DeskNote.sources. */
  sources: number[]
}

export interface DeskNote {
  id: string
  created: string
  model: string
  summary: string
  coins: CoinNote[]
  watch: string[]
  sources: Source[]
  usage: { input_tokens: number; output_tokens: number; web_searches: number }
}

export interface ReviewGroup {
  key: string
  trades: number
  total_r: number
}

export type ResearchStance = 'supports' | 'challenges' | 'mixed'
export type PlanResearchStatus = 'none' | 'running' | 'done' | 'failed'

/** POST /api/plans/:id/research: one coin and side, researched once, stored on the plan. Advice only. */
export interface PlanResearch {
  created: string
  model: string
  /** 2–3 sentences on the setup as it stands. */
  summary: string
  /** What changed since his thesis was written, or "No thesis for this coin." */
  since_thesis: string
  /** Up to 4 things that would prove the plan wrong, beyond the stop. */
  against: string[]
  /** Whether funding and open interest lean with or against this side. */
  positioning: string
  stance: ResearchStance
  sources: Source[]
  usage: { input_tokens: number; output_tokens: number; web_searches: number }
}

export interface ReviewNumbers {
  week_start: string
  trades: number
  wins: number
  win_rate: number | null
  total_r: number | null
  avg_r: number | null
  by_coin: ReviewGroup[]
  by_weekday: ReviewGroup[]
  against_thesis: { trades: number; total_r: number }
  plans: { saved: number; placed: number; refused: number }
  stop_outs: number
  overrides: number
  /** Closed trades grouped by their plan's research stance. Absent on an older server. */
  by_research?: { key: ResearchStance | 'none'; trades: number; total_r: number }[]
}

export interface Finding {
  title: string
  detail: string
  evidence: string[]
}

export interface WeeklyReview {
  id: string
  created: string
  model: string
  numbers: ReviewNumbers
  findings: Finding[]
  keep_doing: string[]
  change: string[]
  usage: { input_tokens: number; output_tokens: number }
}

/** The research summary inside /api/state. */
export interface ResearchStatus {
  enabled: boolean
  note: { id: string; created: string } | null
  review: { id: string; created: string } | null
}

/** GET /api/research. */
export interface ResearchFeed {
  enabled: boolean
  note: DeskNote | null
  review: WeeklyReview | null
  running?: { note: boolean; review: boolean }
  /** The last note and review the desk asked Claude for. Absent on an older server. */
  asks?: { note: AskView | null; review: AskView | null }
}
