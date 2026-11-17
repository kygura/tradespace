// Research on the desk (docs/research-spec.md), the pure parts: his theses (staleness, how a plan sits against one),
// the desk note's thesis-fit labels, its numbered source lists and when the next one arrives, the calm words for a
// generation that can't start, and plan research (stance words, what to show, when to poll). No React, no fetch:
// tested in research.test.ts.
import { parseNum, px } from './num'
import type { NoteFit, Plan, PlanResearchStatus, PlanThesisFit, ResearchStance, Side, Source, Thesis, ThesisBias, ThesisBody, ThesisCheck } from './types'

/** The server keeps up to this many characters of thesis text. */
export const THESIS_TEXT_MAX = 1000

/** The coins the desk always shows (Today's markets, the theses editor). */
export const UNIVERSE = ['BTC', 'ETH', 'HYPE', 'SOL', 'LIT', 'ZEC', 'XPL']

/** "eth", "ETH-PERP", "ETH/USDC" → "ETH". Upper-case letters and digits only, as the server keys theses (kPEPE → KPEPE). */
export function coinOf(pair: string): string {
  const base = pair.trim().split(/[-/:\s]/)[0] ?? ''
  return base.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20)
}

/** Today's date in UTC, YYYY-MM-DD. */
export function todayUtc(now: number = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10)
}

/** A thesis is due for review once its review-by date has passed (the day itself still counts as on time). */
export function isStale(t: Pick<Thesis, 'review_by'> | null | undefined, now: number = Date.now()): boolean {
  return !!t?.review_by && /^\d{4}-\d{2}-\d{2}$/.test(t.review_by) && t.review_by < todayUtc(now)
}

export function thesisFor(theses: readonly Thesis[] | null | undefined, coin: string): Thesis | undefined {
  const c = coinOf(coin)
  return theses?.find((t) => coinOf(t.coin) === c)
}

/** "invalid below 1,800" for a long, "invalid above 1,950" for a short, "invalidation at 1,900" when neutral. */
export function invalidationText(t: Pick<Thesis, 'bias' | 'invalidation'>): string | null {
  if (t.invalidation == null || !Number.isFinite(t.invalidation)) return null
  const p = px(t.invalidation)
  return t.bias === 'long' ? `invalid below ${p}` : t.bias === 'short' ? `invalid above ${p}` : `invalidation at ${p}`
}

/** "short, invalid above 1,950", or just the bias. */
export function thesisSummary(t: Pick<Thesis, 'bias' | 'invalidation'>): string {
  const inv = invalidationText(t)
  return inv ? `${t.bias}, ${inv}` : t.bias
}

/**
 * How a plan on `side` sits against his thesis for the coin, worked out in the browser. Used when the server's plan
 * check carries no thesis line (an older server); the server's own note wins when it has one. Advice only.
 */
export function planThesisFit(thesis: Thesis | undefined, pair: string, side: Side, now: number = Date.now()): ThesisCheck {
  const coin = coinOf(pair)
  if (!thesis) return { fit: 'none', note: `No thesis written for ${coin}.` }
  const sum = thesisSummary(thesis)
  if (isStale(thesis, now)) return { fit: 'stale', note: `Your ${coin} thesis (${sum}) is due for review: its review-by date, ${thesis.review_by}, has passed.` }
  if (thesis.bias === 'neutral') return { fit: 'neutral', note: `Your ${coin} thesis is neutral${invalidationText(thesis) ? ` (${invalidationText(thesis)})` : ''}.` }
  return thesis.bias === side ? { fit: 'with', note: `With your ${coin} thesis (${sum}).` } : { fit: 'against', note: `Against your ${coin} thesis (${sum}).` }
}

/** The plan form's short tag before the thesis note. */
export const PLAN_FIT_LABEL: Record<PlanThesisFit, string> = {
  with: 'With thesis',
  against: 'Against thesis',
  neutral: 'Thesis neutral',
  none: 'No thesis',
  stale: 'Thesis due for review',
}

/** The desk note's thesis fit, in words (the badge never relies on colour alone). */
export function fitLabel(fit: NoteFit | string | null | undefined): { text: string; tone: 'gray' | 'info' | 'amber' } {
  switch (fit) {
    case 'agrees':
      return { text: 'Agrees with your thesis', tone: 'info' }
    case 'disagrees':
      return { text: 'Disagrees with your thesis', tone: 'amber' }
    case 'mixed':
      return { text: 'Mixed against your thesis', tone: 'gray' }
    default:
      return { text: 'No thesis', tone: 'gray' }
  }
}

export interface NumberedSource {
  /** 1-based, the same number wherever the source is cited in the note. */
  n: number
  title: string
  url: string
  host: string
}

/** "www.coindesk.com" → "coindesk.com"; null for anything that isn't an http(s) link. */
export function sourceHost(url: string): string | null {
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    return u.hostname.replace(/^www\./, '')
  } catch {
    return null
  }
}

/**
 * The sources a coin's read cites, numbered by their place in the note's list. Indexes out of range, repeats and
 * links that aren't http(s) are dropped. A source with no title shows its host.
 */
export function noteSources(all: readonly Source[] | null | undefined, indexes: readonly number[] | null | undefined): NumberedSource[] {
  const list = all ?? []
  const seen = new Set<number>()
  const out: NumberedSource[] = []
  for (const i of indexes ?? []) {
    if (!Number.isInteger(i) || i < 0 || i >= list.length || seen.has(i)) continue
    seen.add(i)
    const s = list[i]!
    const host = sourceHost(s.url)
    if (!host) continue
    out.push({ n: i + 1, title: s.title?.trim() || host, url: s.url, host })
  }
  return out.sort((a, b) => a.n - b.n)
}

/** Every source in the note, numbered. */
export function allSources(all: readonly Source[] | null | undefined): NumberedSource[] {
  return noteSources(all, (all ?? []).map((_, i) => i))
}

/** "Written 08:05, Nov 17 by claude-opus-5-5" without the time formatting: the model name, tidied. */
export function modelName(model: string | null | undefined): string {
  return model?.trim() || 'an unnamed model'
}

/**
 * What to say when a generation can't run. The server's own words win (they say when the next one can run); these
 * cover a body without them.
 */
export function generationError(kind: 'note' | 'review', status: number, message: string | null | undefined): string {
  const thing = kind === 'note' ? 'note' : 'review'
  const own = message?.trim()
  if (status === 409) return own || `A ${thing} is already being written. It shows here when it’s done.`
  if (status === 429) return own || `The last ${thing} is under 30 minutes old. A fresh one can be written a little later.`
  if (status === 503) return own || 'Research is off on this server: ANTHROPIC_API_KEY isn’t set.'
  if (status === 404) return 'This server doesn’t write research yet.'
  if (status === 504 || status === 502) return `The ${thing} took longer than the server waits. It may still arrive; check again in a minute.`
  return own ? `The ${thing} wasn’t written: ${own}` : `The ${thing} wasn’t written.`
}

/** The theses editor's rows: the universe first, then any other coin with a thesis, alphabetically. */
export function thesisCoins(theses: readonly Thesis[] | null | undefined, universe: readonly string[] = UNIVERSE): string[] {
  const extra = [...new Set((theses ?? []).map((t) => coinOf(t.coin)))].filter((c) => !universe.includes(c)).sort()
  return [...universe, ...extra]
}

export interface ThesisForm {
  bias: ThesisBias
  text: string
  invalidation: string
  review_by: string
}

/** The editor's fields, read into the PUT body, or the first thing that's wrong with them. */
export function readThesisForm(f: ThesisForm): { body: ThesisBody } | { error: string } {
  const text = f.text.trim()
  if (!text) return { error: 'Write a line or two of thesis to save it.' }
  if (text.length > THESIS_TEXT_MAX) return { error: `Keep the thesis under ${THESIS_TEXT_MAX.toLocaleString('en-US')} characters.` }
  let invalidation: number | null = null
  if (f.invalidation.trim()) {
    const n = parseNum(f.invalidation)
    if (!Number.isFinite(n) || n <= 0) return { error: `“${f.invalidation.trim()}” doesn’t read as a price. Spanish numbers are fine: 1.950 or 1950,5.` }
    invalidation = n
  }
  const review_by = f.review_by.trim() || null
  if (review_by && !/^\d{4}-\d{2}-\d{2}$/.test(review_by)) return { error: 'The review-by date should read YYYY-MM-DD.' }
  return { body: { bias: f.bias, text, invalidation, review_by } }
}

/** A thesis back into the editor's fields. */
export function thesisForm(t: Thesis | undefined): ThesisForm {
  return {
    bias: t?.bias ?? 'neutral',
    text: t?.text ?? '',
    invalidation: t?.invalidation != null ? String(t.invalidation) : '',
    review_by: t?.review_by ?? '',
  }
}

/** Win rate in percent from the counts (the counts are unambiguous; null with no trades). */
export function winRatePct(n: { trades: number; wins: number }): number | null {
  return n.trades > 0 ? (n.wins / n.trades) * 100 : null
}

// ---- The daily note's schedule (.github/workflows/research.yml): 07:13 UTC, no on-demand note. ----

export const NOTE_UTC = { hour: 7, minute: 13 } as const

/** The next scheduled note: today's 07:13 UTC if it hasn't passed, otherwise tomorrow's. */
export function nextNoteAt(now: number = Date.now()): number {
  const d = new Date(now)
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), NOTE_UTC.hour, NOTE_UTC.minute)
  return now < today ? today : today + 86_400_000
}

/** "08:13" in the viewer's own time zone. */
export function localHhmm(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** The viewer's own calendar day, for "today" / "tomorrow". */
export function localDay(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

/** When the next note comes, in UTC and in the viewer's time when that differs: "The next one arrives at 07:13 UTC
 *  (08:13 your time) today." */
export function nextNoteLine(now: number = Date.now(), time: (ms: number) => string = localHhmm, day: (ms: number) => string = localDay): string {
  const next = nextNoteAt(now)
  const when = day(next) === day(now) ? 'today' : 'tomorrow'
  const utc = `${String(NOTE_UTC.hour).padStart(2, '0')}:${String(NOTE_UTC.minute).padStart(2, '0')}`
  const local = time(next)
  return `The next one arrives at ${utc} UTC${local === utc ? '' : ` (${local} your time)`} ${when}.`
}

/** The note panel's empty state. */
export function noNoteYet(now: number = Date.now(), time?: (ms: number) => string, day?: (ms: number) => string): string {
  return `No note yet. ${nextNoteLine(now, time, day)}`
}

// ---- Plan research (docs/research-spec.md, "research per plan"). Advice only: never a block, never delays placing. ----

export const STANCE_LABEL: Record<ResearchStance, string> = {
  supports: 'Research supports the plan',
  challenges: 'Research challenges the plan',
  mixed: 'Research is mixed',
}

/** The stance as words; anything the server sends that isn't one of the three reads as mixed. */
export function stanceLabel(stance: ResearchStance | string | null | undefined): string {
  return STANCE_LABEL[stance as ResearchStance] ?? STANCE_LABEL.mixed
}

/** The weekly review's "By plan research" rows. */
export const BY_RESEARCH_LABEL: Record<ResearchStance | 'none', string> = {
  supports: 'Research supported',
  challenges: 'Research challenged',
  mixed: 'Research mixed',
  none: 'No research',
}

/** A failed run can be tried once more: two attempts in all. An older count-less server reads as one attempt made. */
export const PLAN_RESEARCH_MAX_ATTEMPTS = 2

export function canRetryResearch(p: Pick<Plan, 'research_status' | 'research_attempts'> | null | undefined): boolean {
  return p?.research_status === 'failed' && (p.research_attempts ?? 1) < PLAN_RESEARCH_MAX_ATTEMPTS
}

/** Whether placing a saved draft should ask for research: only when it has none and none is under way or failed. */
export function needsResearch(p: Pick<Plan, 'research' | 'research_status'> | null | undefined): boolean {
  return !!p && !p.research && (p.research_status == null || p.research_status === 'none')
}

export type PlanResearchView =
  | { kind: 'hidden' }
  | { kind: 'running' }
  | { kind: 'done' }
  | { kind: 'failed'; error: string; retry: boolean }
  | { kind: 'message'; text: string }

/**
 * What a plan's research slot shows. `pending`: this tab asked and hasn't heard back. `message`: why this tab's ask
 * didn't start (an older server, research off). A plan with no research fields and nothing asked shows nothing.
 */
export function planResearchView(
  p: Pick<Plan, 'research' | 'research_status' | 'research_error' | 'research_attempts'> | null | undefined,
  pending = false,
  message: string | null = null,
): PlanResearchView {
  const status: PlanResearchStatus | undefined = p?.research_status
  if (pending || status === 'running') return { kind: 'running' }
  if (p?.research) return { kind: 'done' }
  if (message) return { kind: 'message', text: message }
  if (status === 'failed') return { kind: 'failed', error: p?.research_error?.trim() || 'the research call failed.', retry: canRetryResearch(p) }
  return { kind: 'hidden' }
}

/**
 * Calm words for a POST /api/plans/:id/research that didn't start. Null when there's nothing to say beyond what the
 * plan itself will show after a refresh (409: already running or done; 502: the plan carries the error).
 */
export function planResearchError(status: number, message: string | null | undefined): string | null {
  if (status === 409 || status === 502) return null
  if (status === 404 || status === 405) return 'Plan research isn’t available on this server yet. The plan is saved as it is.'
  if (status === 503) return 'Research is off: ANTHROPIC_API_KEY isn’t set on the server. The plan is saved as it is.'
  const own = message?.trim()
  return own ? `Research didn’t start: ${own}` : 'Research didn’t start.'
}

export const RESEARCH_POLL_MS = 15_000
export const RESEARCH_POLL_MAX_MS = 4 * 60_000

export function anyResearchRunning(plans: readonly Pick<Plan, 'research_status'>[] | null | undefined): boolean {
  return (plans ?? []).some((p) => p.research_status === 'running')
}

/**
 * Whether the desk should read /api/state again for plan research: only while a plan is running (or this tab is
 * waiting on its own ask), and for at most 4 minutes from when the wait began.
 */
export function shouldPollResearch(
  plans: readonly Pick<Plan, 'research_status'>[] | null | undefined,
  pending: number,
  since: number | null,
  now: number,
): boolean {
  if (!anyResearchRunning(plans) && pending <= 0) return false
  return since != null && now - since < RESEARCH_POLL_MAX_MS
}
