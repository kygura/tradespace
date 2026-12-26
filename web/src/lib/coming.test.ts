import { describe, expect, test } from 'bun:test'
import { headlinesOn, releases, type BriefingFeed } from './coming'

const now = Date.parse('2027-01-10T12:00:00Z')
const feed = (more: Partial<BriefingFeed>): BriefingFeed => ({ headlines: [], feeds: [], calendar: { events: [] }, ...more })
const h = (title: string, group = 'markets', at = '2027-01-10T11:00:00Z') => ({ at, title, source: 'Reuters', group, link: 'https://example.com/a' })

describe('coming up', () => {
  test('releases ahead, soonest first, in plain words; low ones and past ones are left out', () => {
    const ev = (at: string, kind: string, name = kind, impact = 'high') => ({ at, kind, name, impact })
    const f = feed({ calendar: { events: [ev('2027-01-13T13:30:00Z', 'cpi'), ev('2027-01-12T13:30:00Z', 'other', 'US PPI', 'medium'), ev('2027-01-11T13:30:00Z', 'other', 'Small print', 'low'), ev('2027-01-09T13:30:00Z', 'nfp')] } })
    expect(releases(f, now).map((x) => x.what)).toEqual(['US PPI', 'US inflation (CPI)'])
  })
  test('headlines name one of his markets', () => {
    const f = feed({ headlines: [h('Bitcoin slips under its January low - Reuters'), h('The S&P 500’s earnings growth runs through Nvidia'), h('England bowl out South Africa'), h('Cloudflare is not a coin'), h('Etherington wins an award')] })
    expect(headlinesOn(f, ['BTC', 'ETH', 'xyz:SP500']).map((x) => x.title)).toEqual(['Bitcoin slips under its January low', 'The S&P 500’s earnings growth runs through Nvidia'])
    expect(headlinesOn(f, ['SOL'])).toEqual([])
  })
  test('everyday words count only in a crypto paper, and a wordy ticker not at all', () => {
    const f = feed({ headlines: [h('Lighter cars sell better'), h('Lighter opens its token sale', 'crypto'), h('What HYPE means for shops')] })
    expect(headlinesOn(f, ['LIT', 'HYPE']).map((x) => x.title)).toEqual(['Lighter opens its token sale'])
  })
  test('no prop firm’s own news and no company pages; the newest three', () => {
    const f = feed({
      headlines: [h('Prop firm FTMO adds Bitcoin accounts'), h('NVDA.O - | Stock Price & Latest News'), ...[1, 2, 3, 4].map((k) => h(`Bitcoin story ${k}`, 'crypto', `2027-01-10T0${k}:00:00Z`))],
    })
    expect(headlinesOn(f, ['BTC', 'xyz:NVDA']).map((x) => x.title)).toEqual(['Bitcoin story 4', 'Bitcoin story 3', 'Bitcoin story 2'])
  })
  test('only a web address becomes a link', () => {
    expect(headlinesOn(feed({ headlines: [{ ...h('Bitcoin up'), link: 'javascript:alert(1)' }] }), ['BTC'])[0]).not.toHaveProperty('link')
  })
})
