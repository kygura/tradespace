import { describe, expect, test } from 'bun:test'
import { ApiError } from './api'
import {
  brokenClaims,
  buildRevision,
  checkText,
  evidenceView,
  hasWarning,
  METRIC_KEYS,
  observedText,
  openMarks,
  orderItems,
  parseSubjectInput,
  revLine,
  safeUrl,
  splitClaims,
  thesisErrorText,
  type LedgerClaim,
  type LedgerEvidence,
  type LedgerThesis,
  type ReviseForm,
  type ThesisCheck,
  type ThesisListItem,
} from './thesis'

const NOW = Date.parse('2026-11-29T12:00:00Z')

describe('checkText: every check kind', () => {
  const cases: [ThesisCheck, string][] = [
    [{ kind: 'price_vs_level', asset: 'ETH', op: '>', level: 1950 }, 'ETH price is above 1,950'],
    [{ kind: 'price_vs_level', asset: 'ETH', op: '<=', level: 0.5 }, 'ETH price is at or below 0.5'],
    [{ kind: 'price_held', asset: 'BTC', op: '>=', level: 90000, window_h: 24 }, 'every 1 h close of BTC in the last 24 h is at or above 90,000'],
    [{ kind: 'price_held', asset: 'BTC', op: '<', level: 90000, window_h: 72 }, 'every 1 h close of BTC in the last 3 d is below 90,000'],
    [{ kind: 'funding_sign', asset: 'SOL', sign: 'negative' }, 'SOL funding is negative'],
    [{ kind: 'oi_change', asset: 'HYPE', window_h: 24, op: '>=', pct: 5 }, 'HYPE open interest change over 24 h is at or above +5%'],
    [{ kind: 'oi_change', asset: 'HYPE', window_h: 4, op: '<', pct: -6, price_dir: 'down' }, 'HYPE open interest change over 4 h is below −6% while price is down'],
    [{ kind: 'vs_btc', asset: 'ETH', window_h: 168, op: '>', pct: 3 }, 'ETH return minus BTC’s over 7 d is above +3 points'],
    [{ kind: 'funding_z', asset: 'ETH', lookback_h: 168, op: '>=', z: 2.5 }, 'ETH funding z-score against the last 7 d is at or above +2.5'],
    [{ kind: 'liquidations', asset: 'ETH', side: 'long', window_h: 1, op: '>', usd: 2_500_000 }, 'ETH long liquidations over 1 h are above $2.5M'],
    [{ kind: 'metric_threshold', series: 'funding_apr:ETH', op: '>=', value: 40 }, 'ETH funding on Hyperliquid (% a year) is at or above 40'],
    [{ kind: 'event_exists', query: 'ETF approval', since_h: 48 }, 'an event matching “ETF approval” in the last 2 d (not checked by the desk)'],
    [{ kind: 'unknown' }, 'not machine-checked'],
    [{ kind: 'unknown', reason: 'no price given' }, 'not machine-checked: no price given'],
  ]
  for (const [check, text] of cases) test(`${check.kind}: ${text}`, () => expect(checkText(check)).toBe(text))

  test('every metric reads as words, and a malformed series falls back to itself', () => {
    expect(METRIC_KEYS).toHaveLength(21)
    for (const m of METRIC_KEYS) expect(checkText({ kind: 'metric_threshold', series: `${m}:BTC`, op: '>', value: 1 })).toMatch(/^BTC .+ is above 1$/)
    expect(checkText({ kind: 'metric_threshold', series: 'made_up:BTC', op: '>', value: 1 })).toBe('made_up:BTC is above 1')
  })

  test('a kind a newer server adds does not throw', () => {
    expect(checkText({ kind: 'brand_new' } as unknown as ThesisCheck)).toBe('a brand_new check')
  })
})

const claim = (id: string, kind: 'claim' | 'invalidation', status: string, extra: Partial<LedgerClaim> = {}): LedgerClaim =>
  ({ id, thesisId: 't1', kind, text: id, check: { kind: 'unknown' }, status, addedRev: 1, retiredRev: null, checkedAt: null, lastValue: null, ...extra }) as LedgerClaim

describe('warnings and rows', () => {
  test('a contradicted claim or a triggered invalidation warns; unknown, supported and clear do not', () => {
    expect(hasWarning([claim('a', 'claim', 'supported'), claim('b', 'invalidation', 'clear'), claim('c', 'claim', 'unknown')])).toBe(false)
    expect(hasWarning([claim('a', 'claim', 'contradicted')])).toBe(true)
    expect(hasWarning([claim('b', 'invalidation', 'triggered')])).toBe(true)
    // "contradicted" is not a status an invalidation has, and "triggered" is not one a claim has
    expect(hasWarning([claim('x', 'invalidation', 'contradicted')])).toBe(false)
    expect(hasWarning([])).toBe(false)
  })

  test('brokenClaims puts triggered invalidations first; splitClaims groups by kind', () => {
    const cs = [claim('a', 'claim', 'contradicted'), claim('b', 'invalidation', 'triggered'), claim('c', 'claim', 'supported')]
    expect(brokenClaims(cs).map((c) => c.id)).toEqual(['b', 'a'])
    const g = splitClaims(cs)
    expect(g.claims.map((c) => c.id)).toEqual(['a', 'c'])
    expect(g.wrongIf.map((c) => c.id)).toEqual(['b'])
  })

  test('observed value and age', () => {
    expect(observedText({ lastValue: null, checkedAt: null }, NOW)).toBe('not checked yet')
    expect(observedText({ lastValue: 1972.5, checkedAt: '2026-11-29T11:55:00Z' }, NOW)).toBe('now 1,972.5, 5 min ago')
    expect(observedText({ lastValue: null, checkedAt: '2026-11-29T11:55:00Z' }, NOW)).toBe('no reading, 5 min ago')
    expect(observedText({ lastValue: 'positive', checkedAt: null }, NOW)).toBe('now positive')
  })

  test('rev line: number, age, author', () => {
    expect(revLine({ rev: 3, at: '2026-11-29T10:00:00Z', author: 'agent' }, NOW)).toBe('Version 3, 2 h ago, by Claude')
  })

  test('open first, then the rest, each newest first', () => {
    const t = (id: string, status: LedgerThesis['status'], updatedAt: string) => ({ thesis: { id, status, updatedAt } })
    const out = orderItems([t('old-closed', 'closed', '2026-11-20T00:00:00Z'), t('open-old', 'open', '2026-11-01T00:00:00Z'), t('inv', 'invalidated', '2026-11-28T00:00:00Z'), t('open-new', 'open', '2026-11-27T00:00:00Z')])
    expect(out.map((x) => x.thesis.id)).toEqual(['open-new', 'open-old', 'inv', 'old-closed'])
  })
})

describe('evidence', () => {
  test('only http(s) URLs become links', () => {
    expect(safeUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1')
    expect(safeUrl('http://example.com/')).toBe('http://example.com/')
    expect(safeUrl('javascript:alert(1)')).toBeNull()
    expect(safeUrl('data:text/html,<b>x</b>')).toBeNull()
    expect(safeUrl('ftp://example.com/x')).toBeNull()
    expect(safeUrl('not a url')).toBeNull()
    expect(safeUrl('')).toBeNull()
    expect(safeUrl(null)).toBeNull()
  })

  const base = { id: 'e1', thesisId: 't1', claimId: null, polarity: 'confirms' as const, at: '2026-11-29T10:00:00Z', runId: null, note: '', dedupeKey: 'k' }
  test('web, tape and record rows', () => {
    // A day of this year shows no year (dayText), so the page's date follows the clock.
    const year = new Date().getUTCFullYear()
    const web: LedgerEvidence = { ...base, kind: 'web', source: { url: 'https://example.com/etf', title: 'ETF flows', ts: `${year}-01-01T08:00:00Z`, observed: false } }
    expect(evidenceView(web)).toEqual({ title: 'ETF flows', href: 'https://example.com/etf', meta: 'page dated Jan 1' })
    const bad: LedgerEvidence = { ...base, kind: 'web', source: { url: 'javascript:alert(1)', title: '', ts: null, observed: false } }
    expect(evidenceView(bad)).toEqual({ title: 'javascript:alert(1)', href: null, meta: 'web' })
    const tape: LedgerEvidence = { ...base, kind: 'tape', source: { value: 1972.5, source: { label: 'Hyperliquid mark' }, ts: '2026-11-29T10:00:00Z' } }
    expect(evidenceView(tape)).toEqual({ title: 'Hyperliquid mark: 1,972.5', href: null, meta: 'tape' })
    const rec: LedgerEvidence = { ...base, kind: 'record', source: { table: 'signals', id: 'signals/2026-11-29/a.json' } }
    expect(evidenceView(rec)).toMatchObject({ title: 'Watch signal signals/2026-11-29/a.json', href: null })
    expect(evidenceView({ ...rec, source: { table: 'narratives', id: 'eth-etf' } }).title).toBe('Narrative eth-etf')
  })
})

describe('the revise form', () => {
  const form = (patch: Partial<ReviseForm> = {}): ReviseForm => ({ stance: 'long', summary: 'Higher lows.', reason: 'Opened.', level: '', direction: 'below', asset: 'ETH', extra: '', retire: [], ...patch })

  test('the WRONG IF line becomes a price_vs_level invalidation', () => {
    const r = buildRevision(form({ level: '1.950', direction: 'below' }), [])
    expect(r).toEqual({
      ok: true,
      body: {
        stance: 'long',
        summary: 'Higher lows.',
        reason: 'Opened.',
        addClaims: [{ kind: 'invalidation', text: 'Wrong if ETH trades below 1,950', check: { kind: 'price_vs_level', asset: 'ETH', op: '<', level: 1950 } }],
        retireClaimIds: [],
        evidence: [],
      },
    })
    const up = buildRevision(form({ stance: 'short', level: '2100,5', direction: 'above' }), [])
    expect(up.ok && up.body.addClaims[0]!.check).toEqual({ kind: 'price_vs_level', asset: 'ETH', op: '>', level: 2100.5 })
  })

  test('extra lines are unknown-check claims', () => {
    const r = buildRevision(form({ level: '1900', extra: ' OI keeps building \n\n funding stays positive' }), [])
    expect(r.ok && r.body.addClaims.slice(1)).toEqual([
      { kind: 'claim', text: 'OI keeps building', check: { kind: 'unknown', reason: 'written by hand, no check' } },
      { kind: 'claim', text: 'funding stays positive', check: { kind: 'unknown', reason: 'written by hand, no check' } },
    ])
  })

  test('no invalidation: blocked, and the reason says why', () => {
    const r = buildRevision(form(), [])
    expect(r.ok).toBe(false)
    expect(!r.ok && r.problem).toMatch(/WRONG IF/)
  })

  test('a live WRONG IF that stays counts; retiring it does not', () => {
    const live = [{ id: 'w1', kind: 'invalidation' as const }, { id: 'c1', kind: 'claim' as const }]
    expect(buildRevision(form(), live).ok).toBe(true)
    expect(buildRevision(form({ retire: ['c1'] }), live).ok).toBe(true)
    expect(buildRevision(form({ retire: ['w1'] }), live).ok).toBe(false)
    const swap = buildRevision(form({ retire: ['w1'], level: '1800' }), live)
    expect(swap.ok && swap.body.retireClaimIds).toEqual(['w1'])
  })

  test('a bad level, a missing coin on a theme, and empty text are each named', () => {
    expect(buildRevision(form({ level: 'abc' }), [])).toEqual({ ok: false, problem: 'The WRONG IF level must be a price above zero.' })
    expect(buildRevision(form({ level: '-5' }), []).ok).toBe(false)
    expect(buildRevision(form({ level: '0' }), []).ok).toBe(false)
    expect(buildRevision(form({ level: '1900', asset: ' ' }), [])).toEqual({ ok: false, problem: 'Name the coin the WRONG IF level is on.' })
    expect(buildRevision(form({ level: '1900', asset: 'eth-perp' }), []).ok && true).toBe(true)
    expect(buildRevision(form({ summary: '  ' }), [])).toEqual({ ok: false, problem: 'Write the summary.' })
    expect(buildRevision(form({ reason: '' }), [])).toEqual({ ok: false, problem: 'Say what changed and why.' })
  })

  test('subjects: a coin is cleaned, a theme becomes a slug', () => {
    expect(parseSubjectInput('asset', ' eth-perp ')).toEqual({ kind: 'asset', key: 'ETHPERP' })
    expect(parseSubjectInput('theme', 'ETH ETF flows!')).toEqual({ kind: 'theme', key: 'eth-etf-flows' })
    expect(parseSubjectInput('asset', '--')).toHaveProperty('error')
    expect(parseSubjectInput('theme', '  ')).toHaveProperty('error')
  })
})

describe('errors', () => {
  test('codes become sentences; other errors keep the server’s words', () => {
    for (const code of ['no_invalidation', 'retire_not_live', 'bad_claim_ref', 'not_found', 'not_open', 'conflict']) {
      const text = thesisErrorText(new ApiError('raw', 422, code))
      expect(text).not.toBe('raw')
      expect(text.length).toBeGreaterThan(10)
    }
    expect(thesisErrorText(new ApiError('summary: too long', 400))).toBe('summary: too long')
    expect(thesisErrorText(new ApiError('boom', 500, 'some_new_code'))).toBe('boom')
    expect(thesisErrorText(new Error('offline'))).toBe('offline')
    expect(thesisErrorText('x')).toBe('Something went wrong. Try again in a minute.')
  })
})

describe('Today’s marks', () => {
  const item = (key: string, status: LedgerThesis['status'], claims: LedgerClaim[], kind: 'asset' | 'theme' = 'asset'): ThesisListItem =>
    ({ thesis: { id: key, subject: { kind, key }, status, stance: 'short', headRev: 1, createdAt: '', updatedAt: '' }, head: { thesisId: key, rev: 1, at: '', author: 'agent', runId: null, stance: 'short', summary: '', reason: '' }, claims })
  test('open asset theses only, with the warning', () => {
    const m = openMarks([item('ETH', 'open', [claim('a', 'claim', 'contradicted')]), item('BTC', 'open', []), item('SOL', 'invalidated', []), item('eth-etf', 'open', [], 'theme')])
    expect([...m.keys()].sort()).toEqual(['BTC', 'ETH'])
    expect(m.get('ETH')).toEqual({ stance: 'short', warn: true, href: '/research/setups/theses/asset/ETH' })
    expect(m.get('BTC')?.warn).toBe(false)
    expect(openMarks(null).size).toBe(0)
  })
})
