// The thesis ledger on the desk (docs/THESIS.md): pure helpers for the Theses page and Today's marks. Types are the
// server's own contract; nothing here talks to the network.
import type { CmpOp, EvidencePolarity, LedgerClaim, LedgerEvidence, LedgerThesis, LedgerThesisStatus, NewClaim, ThesisCheck, ThesisListItem, ThesisMemory, ThesisRevision, ThesisStance, ThesisSubject } from '../../../src/thesis/contract.ts'
import { ApiError } from './api'
import { THESES } from './places'
import { errText } from './errors'
import { ago, dayText, MINUS, parseNum, px, usdCompact } from './num'

export type { EvidencePolarity, LedgerClaim, LedgerEvidence, LedgerThesis, LedgerThesisStatus, NewClaim, ThesisCheck, ThesisListItem, ThesisMemory, ThesisRevision, ThesisStance, ThesisSubject }

export const SUMMARY_MAX = 2000
export const REASON_MAX = 1000
export const CLAIM_MAX = 600

// ---- Checks, in words ----

const OP_WORD: Record<CmpOp, string> = { '>': 'above', '>=': 'at or above', '<': 'below', '<=': 'at or below' }

/** What each `metric_threshold` series reads, with its unit (docs/THESIS.md). */
const METRIC_TEXT: Record<string, string> = {
  funding_apr: 'funding on Hyperliquid (% a year)',
  funding_apr_binance: 'funding on Binance (% a year)',
  funding_apr_bybit: 'funding on Bybit (% a year)',
  funding_apr_okx: 'funding on OKX (% a year)',
  funding_spread: 'funding spread across venues (% a year)',
  z_15m: '15 min move (z-score)',
  z_1h: '1 h move (z-score)',
  atr_1h_pct: '1 h ATR (% of price)',
  atr_1d_pct: '1 d ATR (% of price)',
  chg_1h: '1 h price change (%)',
  chg_4h: '4 h price change (%)',
  chg_24h: '24 h price change (%)',
  oi_1h: '1 h open interest change (%)',
  oi_4h: '4 h open interest change (%)',
  oi_24h: '24 h open interest change (%)',
  ls_accounts: 'long/short account ratio',
  ls_top: 'top traders’ long/short ratio',
  taker_buy_1h: '1 h taker buy share (%)',
  taker_buy_4h: '4 h taker buy share (%)',
  liq_long_1h_usd: 'long liquidations in 1 h (USD)',
  liq_short_1h_usd: 'short liquidations in 1 h (USD)',
}
export const METRIC_KEYS = Object.keys(METRIC_TEXT)

const hours = (h: number) => (h >= 48 && h % 24 === 0 ? `${h / 24} d` : `${h} h`)
const signed = (n: number) => (n > 0 ? '+' : n < 0 ? MINUS : '') + px(Math.abs(n))

/** A check as a sentence: "ETH price is above <price>". For an invalidation the check is true when the thesis is wrong. */
export function checkText(c: ThesisCheck): string {
  switch (c.kind) {
    case 'price_vs_level':
      return `${c.asset} price is ${OP_WORD[c.op]} ${px(c.level)}`
    case 'price_held':
      return `every 1 h close of ${c.asset} in the last ${hours(c.window_h)} is ${OP_WORD[c.op]} ${px(c.level)}`
    case 'funding_sign':
      return `${c.asset} funding is ${c.sign}`
    case 'oi_change': {
      const dir = c.price_dir ? ` while price is ${c.price_dir}` : ''
      return `${c.asset} open interest change over ${hours(c.window_h)} is ${OP_WORD[c.op]} ${signed(c.pct)}%${dir}`
    }
    case 'vs_btc':
      return `${c.asset} return minus BTC’s over ${hours(c.window_h)} is ${OP_WORD[c.op]} ${signed(c.pct)} points`
    case 'funding_z':
      return `${c.asset} funding z-score against the last ${hours(c.lookback_h)} is ${OP_WORD[c.op]} ${signed(c.z)}`
    case 'liquidations':
      return `${c.asset} ${c.side} liquidations over ${hours(c.window_h)} are ${OP_WORD[c.op]} ${usdCompact(c.usd)}`
    case 'metric_threshold': {
      const [metric, coin] = c.series.split(':')
      const what = metric ? METRIC_TEXT[metric] : undefined
      return what && coin ? `${coin} ${what} is ${OP_WORD[c.op]} ${px(c.value)}` : `${c.series} is ${OP_WORD[c.op]} ${px(c.value)}`
    }
    case 'event_exists':
      return `an event matching “${c.query}” in the last ${hours(c.since_h)} (not checked by the desk)`
    case 'unknown':
      return c.reason ? `not machine-checked: ${c.reason}` : 'not machine-checked'
    default:
      // A kind a newer server adds: say so rather than draw nothing.
      return `a ${String((c as { kind?: unknown }).kind ?? 'new')} check`
  }
}

// ---- Lists and rows ----

export const STANCE_TEXT: Record<ThesisStance, string> = { long: 'Long', short: 'Short', neutral: 'Neutral' }
export const STATUS_TEXT: Record<LedgerThesisStatus, string> = { open: 'Open', invalidated: 'Invalidated', closed: 'Closed' }

export const subjectLabel = (s: ThesisSubject) => s.key
export const subjectPath = (s: ThesisSubject) => `${THESES}/${s.kind}/${encodeURIComponent(s.key)}`

/** A claim that has broken: a claim contradicted or an invalidation triggered. */
export const isBroken = (c: Pick<LedgerClaim, 'kind' | 'status'>) => (c.kind === 'claim' ? c.status === 'contradicted' : c.status === 'triggered')

/** The warning mark on a row: any live claim broken. */
export const hasWarning = (claims: readonly Pick<LedgerClaim, 'kind' | 'status'>[]) => claims.some(isBroken)

/** Open theses first, then the rest; each group newest update first. */
export function orderItems<T extends { thesis: Pick<LedgerThesis, 'status' | 'updatedAt'> }>(items: readonly T[]): T[] {
  const rank = (t: T) => (t.thesis.status === 'open' ? 0 : 1)
  return [...items].sort((a, b) => rank(a) - rank(b) || Date.parse(b.thesis.updatedAt) - Date.parse(a.thesis.updatedAt))
}

const BY: Record<string, string> = { operator: 'you', agent: 'Claude', system: 'the desk' }

/** "Version 3, 2 h ago, by Claude". */
export function revLine(rev: Pick<ThesisRevision, 'rev' | 'at' | 'author'>, now = Date.now()): string {
  return [`Version ${rev.rev}`, ago(rev.at, now), `by ${BY[rev.author] ?? rev.author}`].filter(Boolean).join(', ')
}

/** The observed value and its age, or why there is none yet. */
export function observedText(c: Pick<LedgerClaim, 'lastValue' | 'checkedAt'>, now = Date.now()): string {
  if (c.lastValue == null && !c.checkedAt) return 'not checked yet'
  const v = c.lastValue == null ? 'no reading' : 'now ' + (typeof c.lastValue === 'number' ? px(c.lastValue) : c.lastValue)
  return `${v}${c.checkedAt ? `, ${ago(c.checkedAt, now)}` : ''}`
}

export function splitClaims<T extends Pick<LedgerClaim, 'kind'>>(claims: readonly T[]): { claims: T[]; wrongIf: T[] } {
  return { claims: claims.filter((c) => c.kind === 'claim'), wrongIf: claims.filter((c) => c.kind === 'invalidation') }
}

/** The claims that broke, for the invalidated banner: triggered invalidations first. */
export const brokenClaims = <T extends Pick<LedgerClaim, 'kind' | 'status'>>(claims: readonly T[]): T[] => claims.filter(isBroken).sort((a, b) => Number(b.kind === 'invalidation') - Number(a.kind === 'invalidation'))

// ---- Evidence ----

/** A link target only for http(s) URLs; anything else (javascript:, data:, junk) is shown as text. */
export function safeUrl(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const u = new URL(url)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null
  } catch {
    return null
  }
}

export const POLARITY_TEXT: Record<EvidencePolarity, string> = { confirms: 'confirms', contradicts: 'contradicts', neutral: 'neutral' }

export interface EvidenceView {
  title: string
  href: string | null
  meta: string
}

/** One evidence row as text: web (title, link), tape (value from a source), record (a signal or narrative pointer). */
export function evidenceView(e: LedgerEvidence): EvidenceView {
  if (e.kind === 'web') return { title: e.source.title || e.source.url, href: safeUrl(e.source.url), meta: e.source.ts ? `page dated ${dayText(e.source.ts)}` : 'web' }
  if (e.kind === 'tape') {
    const v = e.source.value == null ? 'no reading' : typeof e.source.value === 'number' ? px(e.source.value) : e.source.value
    return { title: `${e.source.source.label}: ${v}`, href: safeUrl(e.source.source.url), meta: 'tape' }
  }
  return { title: e.source.table === 'signals' ? `Watch signal ${e.source.id}` : `Narrative ${e.source.id}`, href: null, meta: e.source.table === 'signals' ? 'signal' : 'narrative' }
}

export const newestFirst = <T extends { at: string }>(rows: readonly T[]): T[] => [...rows].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))

// ---- The write form ----

export type Direction = 'above' | 'below'
/** A long is wrong below its level, a short above; neutral leans on "below". */
export const defaultDirection = (stance: ThesisStance): Direction => (stance === 'short' ? 'above' : 'below')

export interface ReviseForm {
  stance: ThesisStance
  summary: string
  reason: string
  /** The WRONG IF price, as typed (Spanish numbers are fine). */
  level: string
  direction: Direction
  /** The coin the level is on: the subject's own for an asset, typed for a theme. */
  asset: string
  /** Extra claims, one per line; they carry no machine check. */
  extra: string
  /** Live claim ids to retire. */
  retire: readonly string[]
}

export interface ReviseBody {
  stance: ThesisStance
  summary: string
  reason: string
  addClaims: NewClaim[]
  retireClaimIds: string[]
  evidence: []
}

export const cleanAsset = (x: string) => x.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20)

/** Live WRONG IF claims left after the retirements. */
export const keptInvalidations = (live: readonly Pick<LedgerClaim, 'id' | 'kind'>[], retire: readonly string[]) => live.filter((c) => c.kind === 'invalidation' && !retire.includes(c.id)).length

/**
 * The revise body, or the one thing still missing (shown beside the disabled button). The WRONG IF line becomes a
 * `price_vs_level` invalidation: above → true when price > level; every revision must leave one live invalidation.
 */
export function buildRevision(f: ReviseForm, live: readonly Pick<LedgerClaim, 'id' | 'kind'>[]): { ok: true; body: ReviseBody } | { ok: false; problem: string } {
  const summary = f.summary.trim()
  const reason = f.reason.trim()
  if (!summary) return { ok: false, problem: 'Write the summary.' }
  if (!reason) return { ok: false, problem: 'Say what changed and why.' }
  const addClaims: NewClaim[] = []
  const levelRaw = f.level.trim()
  if (levelRaw) {
    const level = parseNum(levelRaw)
    if (!Number.isFinite(level) || level <= 0) return { ok: false, problem: 'The WRONG IF level must be a price above zero.' }
    const asset = cleanAsset(f.asset)
    if (!asset) return { ok: false, problem: 'Name the coin the WRONG IF level is on.' }
    addClaims.push({ kind: 'invalidation', text: `Wrong if ${asset} trades ${f.direction} ${px(level)}`, check: { kind: 'price_vs_level', asset, op: f.direction === 'above' ? '>' : '<', level } })
  } else if (keptInvalidations(live, f.retire) === 0) {
    return { ok: false, problem: 'Add a WRONG IF price: a thesis has to say what would prove it wrong.' }
  }
  for (const line of f.extra.split('\n')) {
    const text = line.trim().slice(0, CLAIM_MAX)
    if (text) addClaims.push({ kind: 'claim', text, check: { kind: 'unknown', reason: 'written by hand, no check' } })
  }
  return { ok: true, body: { stance: f.stance, summary, reason, addClaims, retireClaimIds: [...f.retire], evidence: [] } }
}

/** A new subject from the "new thesis" inputs: a coin symbol, or a lowercase slug for a theme. */
export function parseSubjectInput(kind: 'asset' | 'theme', raw: string): ThesisSubject | { error: string } {
  if (kind === 'asset') {
    const key = cleanAsset(raw)
    return key ? { kind, key } : { error: 'Type a coin, like ETH.' }
  }
  const key = raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
  return key ? { kind, key } : { error: 'Type a theme, like eth-etf-flows.' }
}

// ---- Errors ----

const CODE_TEXT: Record<string, string> = {
  no_invalidation: 'A thesis needs a WRONG IF. Add a price level.',
  retire_not_live: 'A claim you retired is already gone. Reload and try again.',
  bad_claim_ref: 'The evidence points at a claim that isn’t there. Reload and try again.',
  not_found: 'There is no such thesis.',
  not_open: 'This thesis is no longer open. Reload the page; saving again starts a new one.',
  conflict: 'The thesis changed at the same moment. Try again.',
}

/** The inline message for a failed write, from the server's error code or field. */
export function thesisErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code && CODE_TEXT[e.code]) return CODE_TEXT[e.code]!
    return e.message
  }
  return errText(e)
}

// ---- Today's marks ----

export interface ThesisMarkInfo {
  stance: ThesisStance
  warn: boolean
  href: string
}

/** Open asset theses by coin, for the thesis mark beside a coin. */
export function openMarks(items: readonly ThesisListItem[] | null | undefined): Map<string, ThesisMarkInfo> {
  const out = new Map<string, ThesisMarkInfo>()
  for (const { thesis, claims } of items ?? []) {
    if (thesis.status !== 'open' || thesis.subject.kind !== 'asset') continue
    out.set(thesis.subject.key.toUpperCase(), { stance: thesis.stance, warn: hasWarning(claims), href: subjectPath(thesis.subject) })
  }
  return out
}
