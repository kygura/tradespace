import { describe, expect, test } from 'bun:test'
import { allSources, coinOf, fitLabel, generationError, invalidationText, isStale, noteSources, planThesisFit, readThesisForm, sourceHost, thesisCoins, thesisFor, thesisForm, thesisSummary, todayUtc, winRatePct } from './research'
import type { Thesis } from './types'

const NOW = Date.parse('2026-11-17T10:00:00Z')
const eth: Thesis = { coin: 'ETH', bias: 'short', text: 'Lower highs since the summer.', invalidation: 1950, review_by: '2026-11-30', updated: '2026-11-10T08:00:00Z' }

describe('coins', () => {
  test('coinOf strips quote suffixes and upper-cases', () => {
    expect(coinOf('eth')).toBe('ETH')
    expect(coinOf('ETH-PERP')).toBe('ETH')
    expect(coinOf('btc/usdc')).toBe('BTC')
    expect(coinOf('kPEPE')).toBe('KPEPE')
    expect(coinOf('  ')).toBe('')
  })
  test('thesisFor matches case-insensitively', () => {
    expect(thesisFor([eth], 'eth-usd')).toBe(eth)
    expect(thesisFor([eth], 'BTC')).toBeUndefined()
    expect(thesisFor(undefined, 'ETH')).toBeUndefined()
  })
  test('thesisCoins: universe first, then other theses alphabetically, no repeats', () => {
    const t = (coin: string): Thesis => ({ ...eth, coin })
    expect(thesisCoins([t('DOGE'), t('ETH'), t('AAVE'), t('doge')], ['BTC', 'ETH'])).toEqual(['BTC', 'ETH', 'AAVE', 'DOGE'])
  })
})

describe('staleness', () => {
  test('todayUtc', () => expect(todayUtc(NOW)).toBe('2026-11-17'))
  test('past review date is stale; today and later are not', () => {
    expect(isStale({ review_by: '2026-11-16' }, NOW)).toBe(true)
    expect(isStale({ review_by: '2026-11-17' }, NOW)).toBe(false)
    expect(isStale({ review_by: '2026-12-01' }, NOW)).toBe(false)
  })
  test('no date or a malformed one is never stale', () => {
    expect(isStale({ review_by: null }, NOW)).toBe(false)
    expect(isStale({ review_by: 'soon' }, NOW)).toBe(false)
    expect(isStale(undefined, NOW)).toBe(false)
  })
})

describe('thesis wording', () => {
  test('invalidation side follows the bias', () => {
    expect(invalidationText(eth)).toBe('invalid above 1,950')
    expect(invalidationText({ bias: 'long', invalidation: 1800 })).toBe('invalid below 1,800')
    expect(invalidationText({ bias: 'neutral', invalidation: 1900 })).toBe('invalidation at 1,900')
    expect(invalidationText({ bias: 'long', invalidation: null })).toBeNull()
  })
  test('summary', () => {
    expect(thesisSummary(eth)).toBe('short, invalid above 1,950')
    expect(thesisSummary({ bias: 'long', invalidation: null })).toBe('long')
  })
})

describe('plan against thesis', () => {
  test('against and with', () => {
    expect(planThesisFit(eth, 'eth', 'long', NOW)).toEqual({ fit: 'against', note: 'Against your ETH thesis (short, invalid above 1,950).' })
    expect(planThesisFit(eth, 'ETH', 'short', NOW)).toEqual({ fit: 'with', note: 'With your ETH thesis (short, invalid above 1,950).' })
  })
  test('none, neutral and stale', () => {
    expect(planThesisFit(undefined, 'sol', 'long', NOW)).toEqual({ fit: 'none', note: 'No thesis written for SOL.' })
    expect(planThesisFit({ ...eth, bias: 'neutral', invalidation: null }, 'ETH', 'long', NOW).fit).toBe('neutral')
    const stale = planThesisFit({ ...eth, review_by: '2026-11-01' }, 'ETH', 'long', NOW)
    expect(stale.fit).toBe('stale')
    expect(stale.note).toContain('due for review')
  })
})

describe('fit labels', () => {
  test('every fit has words', () => {
    expect(fitLabel('agrees').text).toBe('Agrees with your thesis')
    expect(fitLabel('disagrees').text).toBe('Disagrees with your thesis')
    expect(fitLabel('mixed').text).toBe('Mixed against your thesis')
    expect(fitLabel('no_thesis').text).toBe('No thesis')
    expect(fitLabel('something new').text).toBe('No thesis')
  })
})

describe('sources', () => {
  const src = [
    { title: 'ETH ETF flows', url: 'https://www.coindesk.com/a' },
    { title: '', url: 'https://theblock.co/b' },
    { title: 'Bad', url: 'javascript:alert(1)' },
    { title: 'Unlock schedule', url: 'http://token.unlocks.app/x' },
  ]
  test('host', () => {
    expect(sourceHost('https://www.coindesk.com/a')).toBe('coindesk.com')
    expect(sourceHost('ftp://x.com')).toBeNull()
    expect(sourceHost('not a url')).toBeNull()
  })
  test('numbered by place in the note, deduped, bad indexes and links dropped, sorted', () => {
    expect(noteSources(src, [3, 0, 0, 2, 9, -1, 1.5])).toEqual([
      { n: 1, title: 'ETH ETF flows', url: 'https://www.coindesk.com/a', host: 'coindesk.com' },
      { n: 4, title: 'Unlock schedule', url: 'http://token.unlocks.app/x', host: 'token.unlocks.app' },
    ])
  })
  test('untitled source shows its host', () => {
    expect(noteSources(src, [1])[0]!.title).toBe('theblock.co')
  })
  test('missing lists are empty', () => {
    expect(noteSources(undefined, [0])).toEqual([])
    expect(noteSources(src, undefined)).toEqual([])
    expect(allSources(src).map((s) => s.n)).toEqual([1, 2, 4])
  })
})

describe('generation errors', () => {
  test('server words win', () => {
    expect(generationError('note', 429, 'The last note is 12 minutes old. Try again after 08:35 UTC.')).toBe('The last note is 12 minutes old. Try again after 08:35 UTC.')
  })
  test('fallbacks', () => {
    expect(generationError('note', 409, '')).toContain('already being written')
    expect(generationError('review', 429, null)).toContain('under 30 minutes old')
    expect(generationError('note', 503, undefined)).toContain('ANTHROPIC_API_KEY')
    expect(generationError('note', 404, 'Not found')).toBe('This server doesn’t write research yet.')
    expect(generationError('review', 500, 'boom')).toBe('The review wasn’t written: boom')
  })
  test('no urgency words', () => {
    for (const s of [409, 429, 503, 404, 504, 500]) expect(generationError('note', s, null)).not.toMatch(/now|hurry|miss/i)
  })
})

describe('thesis form', () => {
  test('reads Spanish numbers', () => {
    expect(readThesisForm({ bias: 'short', text: ' Lower highs ', invalidation: '1.950', review_by: '2026-12-01' })).toEqual({ body: { bias: 'short', text: 'Lower highs', invalidation: 1950, review_by: '2026-12-01' } })
    expect(readThesisForm({ bias: 'long', text: 'x', invalidation: '91.200,5', review_by: '' })).toEqual({ body: { bias: 'long', text: 'x', invalidation: 91200.5, review_by: null } })
  })
  test('blank invalidation is null; errors are sentences', () => {
    expect(readThesisForm({ bias: 'neutral', text: 'x', invalidation: ' ', review_by: '' })).toEqual({ body: { bias: 'neutral', text: 'x', invalidation: null, review_by: null } })
    expect(readThesisForm({ bias: 'long', text: '', invalidation: '', review_by: '' })).toHaveProperty('error')
    expect(readThesisForm({ bias: 'long', text: 'x', invalidation: 'abc', review_by: '' })).toHaveProperty('error')
    expect(readThesisForm({ bias: 'long', text: 'x', invalidation: '-5', review_by: '' })).toHaveProperty('error')
    expect(readThesisForm({ bias: 'long', text: 'x', invalidation: '', review_by: '17/11/2026' })).toHaveProperty('error')
  })
  test('round trip', () => {
    expect(thesisForm(eth)).toEqual({ bias: 'short', text: eth.text, invalidation: '1950', review_by: '2026-11-30' })
    expect(thesisForm(undefined)).toEqual({ bias: 'neutral', text: '', invalidation: '', review_by: '' })
  })
})

test('win rate from counts', () => {
  expect(winRatePct({ trades: 4, wins: 1 })).toBe(25)
  expect(winRatePct({ trades: 0, wins: 0 })).toBeNull()
})
