// The desk's own API (src/journal/app.ts): JSON, same origin, session cookie. Any 401 means signed out.
import type { HistoryEntry, RegimeThesis } from '../../../src/intel/core/types.ts'
import type { AskView } from '../../../src/ask/service.ts'
import type { EvalView } from '../../../src/eval/service.ts'
import type { CycleBoard } from '../../../src/cycle/board.ts'
import type { CycleHistory } from '../../../src/cycle/history.ts'
import type { VerdictsView } from '../../../src/verdicts/read.ts'
import type { CalibrationReport, ForcedView, ManualSetup } from './timing'
import type { FrameView } from '../../../src/desk/frames.ts'
import type { AssetResearch } from '../../../src/desk/research.ts'
import type { SetupEntry } from '../../../src/desk/setups.ts'
import type { CheckerScore } from '../../../src/desk/plan.ts'
import type { CasesView, CaseView } from '../../../src/desk/cases.ts'
import type { ChartLevelsView } from '../../../src/desk/chart-levels.ts'
import type { DeskState, Plan, PlanBody, PlanChecks, ResearchFeed, WeeklyReview } from './types'
import { plainReasons } from '../../../src/engine/words.ts'
import { holdFor } from './build'
import { serverText } from './errors'
import { withFingerprint } from './fingerprint'
import { OLD_STATUS, setupRows, type SetupRow, type SetupState } from './setups'
import type { LedgerThesis, ReviseBody, ThesisListItem, ThesisMemory, ThesisRevision, ThesisSubject } from './thesis'

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The server's machine-readable reason, when it sends one (the thesis ledger: no_invalidation, not_open, ...). */
    readonly code?: string,
    /** With code "fingerprint": what the phone has to sign (lib/fingerprint.ts). */
    readonly options?: unknown,
  ) {
    super(message)
  }
}

let onSignedOut: (() => void) | null = null
/** Called on any 401, so the app can show the sign-in screen. */
export function setSignedOutHandler(fn: (() => void) | null) {
  onSignedOut = fn
}

type Opts = { method?: string; body?: unknown; form?: FormData }
const methodOf = (o: Opts) => o.method ?? (o.body !== undefined || o.form ? 'POST' : 'GET')

/** Anything but a plain read keeps the page from moving to a new build until it is answered (lib/build.ts). */
export const api = <T>(path: string, opts: Opts = {}): Promise<T> => (methodOf(opts) === 'GET' ? send<T>(path, opts) : holdFor(() => send<T>(path, opts)))

async function send<T>(path: string, opts: Opts): Promise<T> {
  let r: Response
  try {
    r = await fetch(path, {
      method: methodOf(opts),
      credentials: 'same-origin',
      headers: opts.form ? undefined : { 'content-type': 'application/json' },
      body: opts.form ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
    })
  } catch {
    throw new ApiError(serverText(null, 0), 0)
  }
  if (r.status === 204) return undefined as T
  // The function answers in plain text when it can't start.
  const raw = await r.text().catch(() => '')
  let body: { error?: string; code?: string; reasons?: unknown; options?: unknown } = {}
  try {
    body = raw ? (JSON.parse(raw) as typeof body) : {}
  } catch {
    if (!r.ok && raw.length < 300 && !raw.trimStart().startsWith('<')) body = { error: raw.trim() }
  }
  if (r.status === 401 && path !== '/api/login') onSignedOut?.()
  if (!r.ok) {
    // A refused order answers with its reasons instead.
    const why = Array.isArray(body.reasons) ? plainReasons(body.reasons.filter((x) => typeof x === 'string')).join(' ') : ''
    const own = typeof body.error === 'string' ? body.error : why
    const text = serverText(own, r.status, isWrite(path, opts))
    // The words that don't fit on a page are still worth having when looking for the cause.
    if (own && own !== text) console.error(`${path} (${r.status}): ${own}`)
    throw new ApiError(text, r.status, typeof body.code === 'string' ? body.code : undefined, body.options)
  }
  return body as T
}

/** Posts that only work something out and save nothing. */
const READ_POSTS = ['/api/plans/check', '/api/branches/']
function isWrite(path: string, opts: Opts): boolean {
  return methodOf(opts) !== 'GET' && !READ_POSTS.some((p) => path.startsWith(p))
}

export { errText } from './errors'

// ---- Plans (docs/calm-desk-spec.md §2): the only way an entry reaches the journal as planned or open. ----

export interface PlanSaveResponse {
  plan: Plan
  /** "placed" (a journal trade now exists), "draft" (not asked to place) or "refused" (asked, checks failed). */
  saved: 'placed' | 'draft' | 'refused'
  state: DeskState
  checks?: PlanChecks
}

export const plans = {
  /** The plan's numbers and blocks. Never saves. */
  check: (b: PlanBody) => api<{ checks: PlanChecks }>('/api/plans/check', { body: b }),
  /** Always saves the plan; with `place`, also logs the trade when the checks pass. */
  save: (b: PlanBody & { note?: string; place?: boolean; filled?: boolean }) => api<PlanSaveResponse>('/api/plans', { body: b }),
  /** Places a saved draft if it passes the checks now. */
  place: (id: string) => api<PlanSaveResponse>(`/api/plans/${encodeURIComponent(id)}/place`, { method: 'POST', body: {} }),
  /** Removes a draft; a placed plan stays. */
  remove: (id: string) => api<{ state: DeskState }>(`/api/plans/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /**
   * Researches a saved plan once (docs/research-spec.md, plan research): a few minutes. 409 while running or done,
   * 503 when research is off, 502 when the run failed (the plan says why), 404 on an older server. The answer's
   * fields are read defensively: `state` when the server sends it, otherwise the desk refreshes.
   */
  research: (id: string) => api<{ plan?: Plan; state?: DeskState }>(`/api/plans/${encodeURIComponent(id)}/research`, { method: 'POST', body: {} }),
}

// ---- Thesis ledger (docs/THESIS.md) and research (docs/research-spec.md): the daily desk note (read only) and the weekly review. ----

export const thesisApi = {
  list: (status: string) => api<{ items: ThesisListItem[] }>(`/api/thesis${status ? `?status=${status}` : ''}`),
  get: (s: ThesisSubject) => api<ThesisMemory>(`/api/thesis/${s.kind}/${encodeURIComponent(s.key)}`),
  revise: (s: ThesisSubject, b: ReviseBody) =>
    api<{ thesis: LedgerThesis; revision: ThesisRevision; created: boolean }>(`/api/thesis/${s.kind}/${encodeURIComponent(s.key)}/revise`, { body: b }),
  close: (id: string, reason: string) => api<{ thesis: LedgerThesis }>(`/api/thesis/${encodeURIComponent(id)}/close`, { body: { reason } }),
}

// ---- Radar signals: the watch's queue (docs/radar-watch.md), unreviewed until the routine acks them. Read only here. ----

export type { VerdictsView }
export type VerdictGroup = NonNullable<VerdictsView['summary']>['byVerdict'][number]

export interface RadarSignal {
  id: string
  ts: string
  severity: 'low' | 'medium' | 'high'
  coin: string
  kind: string
  text: string
  blocked: boolean
  reviewedAt: string | null
  verdict?: 'take' | 'watch' | 'pass'
  repeats?: number
}

/** One coin's unreviewed signals of one UTC day, folded (src/watch/queue.ts foldByCoin). */
export interface RadarCoinRow {
  key: string
  day: string
  coin: string
  severity: RadarSignal['severity']
  kinds: string[]
  parts: RadarSignal[]
  firstAt: string
  lastAt: string
  blocked: boolean
}

/** The unreviewed signals as the wake reads them: stand-alone items, the strongest coin rows, the rest counted. */
export interface RadarFold {
  header: string
  cap: number
  overCap: number
  own: RadarSignal[]
  rows: RadarCoinRow[]
  over: Array<{ key: string; day: string; coin: string; severity: RadarSignal['severity']; kinds: string[]; ids: string[]; lastAt: string }>
}

export interface RadarSignalsView {
  items: RadarSignal[]
  unreviewed: number
  total: number
  /** Present on a server that folds (byCoin); an older server leaves it out. */
  folded?: RadarFold
  /** The loops past their stale threshold, one line; null when fresh; absent where no supervisor runs. */
  stale?: string | null
}

// ---- Propr approvals (src/exec/approvals.ts): orders the auto-trader proposed while the account is in approval mode. ----

interface ProprProposalBase {
  id: string
  created: string
  expires: string
  accountId: string
  coin: string
  side: 'long' | 'short'
  setup: string
  status: 'pending' | 'sending' | 'placed' | 'failed' | 'refused' | 'rejected' | 'expired' | 'superseded' | 'unknown'
  decidedAt: string | null
  reasons: string[]
}

/** A scan idea the auto-trader would have sent. Items from before `source` existed come back as 'executor'. */
export interface ProprScanProposal extends ProprProposalBase {
  source: 'executor'
  plan: { qty: number; avgEntry: number; stop: number; target: number; rr: number; rrAvg: number; riskUsd: number; riskPct: number; notionalUsd: number; proprLeverage: number; rungs: Array<{ px: number; qty: number; market: boolean }> }
}

/** A ladder an agent key sent live through POST /api/v1/propr/ladder. */
export interface ProprAgentProposal extends ProprProposalBase {
  source: 'agent'
  input: { symbol: string; side: 'long' | 'short'; range_low: number; range_high: number; orders: number; stop: number; targets: number[]; leverage: number; reason: string }
  ladder: { qty: number; avgEntry: number; stop: number; targets: number[]; rungs: Array<{ px: number; qty: number }>; riskUsd: number; riskPct: number; leverage: number; setLeverage: number; rr: Array<{ target: number; fromAvg: number; fromWorst: number }> }
  caller: { keyId: string; name: string }
}

/** What the execution engine sized for one account (src/engine/executor.ts), waiting for the owner. */
export interface ProprEngineProposal extends ProprProposalBase {
  source: 'engine'
  label?: string
  intent: { coin: string; side: 'long' | 'short'; reason: string; setup?: string; postOnly?: true }
  sized: { legs: Array<{ price: number; qty: number }>; stop: number; targets: number[]; qty: number; avgEntry: number; notionalUsd: number; riskUsd: number; riskPct: number; rr: number; leverage: number; setLeverage: number; warnings: string[] }
}

/** A change asked for on the page (src/orders/screen.ts): a close, a moved stop or target, a cancel, or going on. */
export interface ProprChangeProposal extends ProprProposalBase {
  source: 'change'
  /** The change in words. */
  text: string
}

export type ProprProposal = ProprScanProposal | ProprAgentProposal | ProprEngineProposal | ProprChangeProposal

/** An account's mode (src/engine/modes.ts): an account with none stored is dry. */
export type AccountMode = 'dry' | 'approve' | 'auto'

/** Who does Claude's work on the desk (src/ask/backend.ts), and what the server has set up for it. */
export type AiChoice = 'auto' | 'routine' | 'api'
export type AiSettings = { choice: AiChoice; api: boolean; routine: boolean }
export const aiSettings = {
  get: () => api<AiSettings>('/api/ai-settings'),
  set: (choice: AiChoice) => api<AiSettings>('/api/ai-settings', { method: 'PUT', body: { choice } }),
}

export const proprApi = {
  proposals: () => api<{ modes: Record<string, AccountMode>; items: ProprProposal[] }>('/api/propr/proposals'),
  /** The accounts the desk sizes for (keyless list): id and label. */
  accounts: () => api<{ accounts: Array<{ id: string; label: string; platform: string }> }>('/api/public/accounts'),
  /** Per-account mode; auto is the owner's signed-in session only (the server refuses it otherwise). */
  setMode: (account: string, mode: AccountMode) => withFingerprint<{ modes: Record<string, AccountMode> }>('/api/desk-modes', { method: 'PUT', body: { account, mode } }),
  /** Runs every guard again at the live price, then sends; a stale or failing proposal comes back refused with why. */
  approve: (id: string) => withFingerprint<{ proposal: ProprProposal | null }>(`/api/propr/proposals/${encodeURIComponent(id)}/approve`, { method: 'POST', body: {} }),
  reject: (id: string) => api<{ proposal: ProprProposal }>(`/api/propr/proposals/${encodeURIComponent(id)}/reject`, { method: 'POST', body: {} }),
}

export const signalsApi = {
  list: (limit = 50) => api<RadarSignalsView>(`/api/signals?brief=1&byCoin=1&limit=${limit}`),
  /** The routine's verdicts and the raw signals, graded on Hyperliquid 1h candles; summary only. */
  verdicts: (days = 30) => api<VerdictsView>(`/api/verdicts?graded=1&brief=1&days=${days}`),
}

type Board = import('../../../src/desk/board.ts').Board
/** The timing layer (docs/timing-spec.md section 5): the trapped-side map, the setups inbox with each setup's timing,
 * the calibration of p_target and the verdicts with their grades. Read only. */
export const timingApi = {
  forced: () => api<ForcedView>('/api/forced'),
  inbox: () => api<{ items: ManualSetup[]; total: number }>('/api/inbox?state=all&limit=300'),
  calibration: () => api<CalibrationReport>('/api/calibration'),
  verdicts: (days = 30) => api<VerdictsView>(`/api/verdicts?graded=1&days=${days}`),
}

/** The Plans page (docs/setups.md): both views and what follows from each. Arming and dropping are the inbox's own routes;
 * the desk decides and routes, never the page. Starting a suggestion makes it a plan on paper. */
export const boardApi = {
  read: () => api<Board>('/api/board'),
  start: (id: string) => api<{ id: string }>(`/api/board/drafts/${encodeURIComponent(id)}/start`, { method: 'POST', body: {} }),
  dropDraft: (id: string) => api<{ status: string }>(`/api/board/drafts/${encodeURIComponent(id)}/drop`, { method: 'POST', body: {} }),
  score: () => api<CheckerScore>('/api/inbox/checker'),
  arm: (id: string) => withFingerprint<ManualSetup>(`/api/inbox/${encodeURIComponent(id)}/arm`, { method: 'POST', body: {} }),
  drop: (id: string) => api<ManualSetup>(`/api/inbox/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: { reason: 'dropped on the page' } }),
}

/** The desk's setups log (src/desk/setups.ts), newest first. `account`: a desk account id or a platform. */
export type { SetupEntry }
export const setupsApi = {
  /** One state's setups. `status` is for a server from before `state`, whose rows setupRows sorts. */
  byState: async (q: { state: SetupState; account?: string; limit?: number }): Promise<SetupRow[]> => {
    const p = new URLSearchParams({ state: q.state, status: OLD_STATUS[q.state], limit: String(q.limit ?? 30) })
    if (q.account) p.set('account', q.account)
    return setupRows((await api<{ items: (SetupEntry | SetupRow)[] }>(`/api/setups?${p}`)).items, q.state)
  },
}

/** The trade record (src/desk/cases.ts): every idea with what came of it, newest first. */
export type { CasesView, CaseView }
export const casesApi = {
  list: (q: { taken?: string; limit?: number } = {}) => {
    const p = new URLSearchParams()
    if (q.taken) p.set('taken', q.taken)
    p.set('limit', String(q.limit ?? 50))
    return api<CasesView>(`/api/cases?${p}`)
  },
}

/** The live desk chart's levels for one coin (src/desk/chart-levels.ts): setups, liquidation and stop clusters. */
export type { ChartLevelsView }
export const levelsApi = {
  get: (coin: string) => api<ChartLevelsView>(`/api/levels?coin=${encodeURIComponent(coin)}`),
}

/** The shared HTF and LTF documents (src/desk/frames.ts) and each asset's research (src/desk/research.ts; an older server sends
 * none), written by the routine. */
export type { FrameView }
export const framesApi = {
  read: () => api<{ frames: FrameView[]; assets?: Record<string, AssetResearch> }>('/api/frames'),
}

export const research = {
  /** The latest note and review. An older server answers 404. */
  get: () => api<ResearchFeed>('/api/research'),
  /** Runs the weekly review now: the review, or the running question when the routine writes it. 409 while one runs, 429 when the last is recent, 503 when off. The
   *  daily note has no button: it arrives on its schedule only. */
  review: () => api<{ review?: WeeklyReview; ask?: AskView }>('/api/research/review', { method: 'POST', body: {} }),
}

// ---- Intel (docs/intel-spec.md): the living regime thesis, read only; rewritten on its schedule. ----

export interface IntelFeed {
  enabled: boolean
  thesis: RegimeThesis | null
  history: HistoryEntry[]
  /** The last rewrite the desk asked for. Absent on an older server. */
  ask?: AskView | null
}

export const intel = {
  /** 404 on a server from before the thesis existed. */
  get: () => api<IntelFeed>('/api/intel'),
}

// ---- Eval (docs/eval.md): path odds and tracked specs for BTC, ETH, HYPE, read only; refreshed after the daily scan. ----

export interface EvalFeed {
  view: EvalView | null
  refreshedAt: string | null
}

export const evalApi = {
  get: (horizon = 60, levels = '') => {
    const q = new URLSearchParams()
    if (horizon !== 60) q.set('horizon', String(horizon))
    if (levels) q.set('levels', levels)
    const qs = q.toString()
    return api<EvalFeed>(`/api/eval${qs ? `?${qs}` : ''}`)
  },
}

// ---- Bitcoin's past cycles beside this one (docs/cycle.md), read only; worked out with the day's cycle read. ----

export interface CycleFeed {
  /** Null until the first daily price read. */
  history: CycleHistory | null
  /** Absent from a server older than the board. */
  board?: CycleBoard | null
}

export const cycleApi = {
  /** 404 on a server from before it existed. */
  get: () => api<CycleFeed>('/api/cycle'),
}

// ---- Goals (src/goals): any goal as a live tree, revised on the page, in its chat and by the agent API. ----

export type { GoalDoc, GoalNode, NodeCheck, GoalRevision } from '../../../src/goals/contract.ts'
export type { GoalView } from '../../../src/goals/service.ts'
export type { ChatTurn as GoalChatTurn, GoalIndexRow } from '../../../src/goals/store.ts'
type GoalView = import('../../../src/goals/service.ts').GoalView
type GoalDoc = import('../../../src/goals/contract.ts').GoalDoc
type GoalChatTurn = import('../../../src/goals/store.ts').ChatTurn
type GoalIndexRow = import('../../../src/goals/store.ts').GoalIndexRow

export const goalsApi = {
  list: () => api<{ goals: GoalIndexRow[]; chat: boolean }>('/api/goals'),
  get: (id: string) => api<{ goal: GoalView; /** The live stop of the plan's open trade. */ stop?: number | null; chat: GoalChatTurn[]; chatEnabled: boolean; ask?: AskView | null }>(`/api/goals/${encodeURIComponent(id)}`),
  create: (title: string, statement: string, decompose: boolean) =>
    api<{ goal: GoalDoc; ask?: AskView; error?: string }>('/api/goals', { body: { title, statement, decompose } }),
  revise: (id: string, reason: string, ops: unknown[]) => api<{ goal: GoalDoc; changes: string[] }>(`/api/goals/${encodeURIComponent(id)}/revise`, { body: { reason, ops } }),
  chat: (id: string, text: string) => api<{ ask?: AskView }>(`/api/goals/${encodeURIComponent(id)}/chat`, { body: { text } }),
  remove: (id: string) => api<{ ok: true }>(`/api/goals/${encodeURIComponent(id)}`, { method: 'DELETE' }),
}

// ---- Agent keys (src/core/auth.ts): bearer keys for the agent API and the MCP connector. His session only. ----

export type AgentScope = 'journal:read' | 'journal:write' | 'trade:read' | 'trade:execute'

export interface AgentKeyView {
  id: string
  name: string
  scopes: AgentScope[]
  created_at: string
  revoked_at: string | null
  last_used_at?: string | null
  /** The one desk account the key acts on; absent: every account. */
  account?: string
  paused_at?: string | null
  limits?: KeyLimits
}

/** What a key may do inside its account's rules (src/agent/key-limits.ts). */
export interface KeyLimits {
  coins?: string[]
  maxRiskPct?: number
  entriesPerDay?: number
  /** The last day it may open anything, YYYY-MM-DD in UTC. */
  until?: string
  /** What its trades may lose in all, in dollars after fees, from when it was set. */
  lossUsd?: number
}

/** What one key's trades came to after fees. `untied`: trades it had a part in that can't be put down to it alone. */
export interface KeyResult {
  closed: number
  net: number
  open: number
  untied: number
}

/** `paused` and `routine` are missing on a server from before the pause. */
export interface AgentKeysView {
  keys: AgentKeyView[]
  scopes: AgentScope[]
  paused?: { all: string | null; routine: string | null }
  routine?: boolean
  /** By key id. Null when they can't be read, missing on an older server. */
  results?: Record<string, { real?: KeyResult; paper?: KeyResult; lost?: number }> | null
}

export interface AgentActivity {
  id: string
  at: string
  agent_id: string | null
  agent: string
  text: string
  ok: boolean
  why: string | null
}

export interface ExchangeProvider {
  id: string
  name: string
  steps: string[]
  link: string
  set: boolean
  /** Set in the host's own settings, so the page can't change it. */
  by_host: boolean
  /** Saved or removed, and waiting for the server to restart. */
  pending: boolean
}

export interface ExchangeKeyFound {
  provider: { id: string; name: string }
  accounts: { id: string; label: string; balance: number | null; is_new: boolean; mode: 'dry' | 'approve' | 'auto' }[]
  can: string[]
  notes: string[]
  replaces: boolean
  /** Accounts the desk has now that this key does not reach. */
  dropped: { id: string; label: string }[]
}

/** The keys Tradespace reaches trading providers with. A key goes up and never comes back. */
export const exchangeKeys = {
  list: () => api<{ providers: ExchangeProvider[]; locked: boolean }>('/api/exchange-keys'),
  check: (key: string, provider?: string) => api<ExchangeKeyFound | { choose: { id: string; name: string }[] }>('/api/exchange-keys/check', { body: { key, provider } }),
  save: (key: string, provider: string) => withFingerprint<ExchangeKeyFound & { providers: ExchangeProvider[]; restarting: boolean }>('/api/exchange-keys', { body: { key, provider } }),
  remove: (id: string) => withFingerprint<{ providers: ExchangeProvider[]; restarting: boolean }>(`/api/exchange-keys/${encodeURIComponent(id)}/remove`, { method: 'POST', body: {} }),
}

export const agentKeys = {
  list: () => api<AgentKeysView>('/api/agent-keys'),
  /** One key by its id, every agent ('all') or the server's research routine ('routine'); `on` pauses. */
  pause: (id: string, on: boolean) => withFingerprint<Pick<AgentKeysView, 'keys' | 'paused'>>(`/api/agent-keys/${encodeURIComponent(id)}/${on ? 'pause' : 'resume'}`, { method: 'POST', body: {} }),
  setLimits: (id: string, limits: KeyLimits) => withFingerprint<Pick<AgentKeysView, 'keys' | 'paused' | 'results'>>(`/api/agent-keys/${encodeURIComponent(id)}/limits`, { body: { limits } }),
  activity: (q: { agent: string | null; refused: boolean; cursor: string | null }) =>
    api<{ items: AgentActivity[]; next: string | null }>(`/api/agent-activity?${new URLSearchParams({ ...(q.agent ? { agent: q.agent } : {}), ...(q.refused ? { refused: '1' } : {}), ...(q.cursor ? { cursor: q.cursor } : {}) })}`),
  /** The plain key comes back here once and is never readable again. */
  create: (b: { name: string; scopes: AgentScope[]; account?: string; confirm_execute?: boolean }) => withFingerprint<{ key: string; record: AgentKeyView }>('/api/agent-keys', { body: b }),
  /** Ties a key that has no account to one, for good. */
  setAccount: (id: string, account: string) => withFingerprint<{ keys: AgentKeyView[] }>(`/api/agent-keys/${encodeURIComponent(id)}/account`, { body: { account } }),
  revoke: (id: string) => api<{ keys: AgentKeyView[] }>(`/api/agent-keys/${encodeURIComponent(id)}/revoke`, { method: 'POST', body: {} }),
}
