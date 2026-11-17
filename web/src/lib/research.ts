// Research on the desk (docs/research-spec.md), the pure parts: his theses (staleness, how a plan sits against one),
// the desk note's thesis-fit labels and its numbered source lists, and the calm words for a generation that can't
// start. No React, no fetch: tested in research.test.ts.
import { parseNum, px } from './num'
import type { NoteFit, PlanThesisFit, Side, Source, Thesis, ThesisBias, ThesisBody, ThesisCheck } from './types'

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
