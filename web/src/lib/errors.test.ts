import { describe, expect, test } from 'bun:test'
import { errText, isTechnical, reasonText, serverText } from './errors'

const RAW = [
  'SQLITE_BUSY: database is locked at /srv/app/store.ts:118',
  'Set KV_REST_API_URL and KV_REST_API_TOKEN, then run: bun run journal',
  'fetch failed: connect ECONNREFUSED 10.0.0.7:6379',
  'HTTP 502 from https://api.example.com',
  'Hyperliquid answered 500',
  'Research is off: ANTHROPIC_API_KEY is not set on the server.',
  "TypeError: Cannot read properties of undefined (reading 'plan')",
  'Failed to fetch',
  '{"error":"bad"}',
  '<html><body>502</body></html>',
  'Internal Server Error',
]
const HUMAN = [
  'A plan needs a stop.',
  'The stop must be below the entry on a long.',
  'Risk 2.4% is over your 1% cap.',
  'BTC already has an open trade on Propr.',
  'The last weekly review was written at 08:12 UTC. The next one can be written from 08:42 UTC.',
  'Entry 500 is more than 5% from the live price 640.',
  'EURUSD isn’t listed on Hyperliquid.',
]

describe('what a failure says on screen', () => {
  test('driver text, setting names, commands and codes never show', () => {
    for (const s of RAW) {
      expect(isTechnical(s)).toBe(true)
      for (const shown of [serverText(s, 500), serverText(s, 503, true), errText(new Error(s)), reasonText(s, 'The last read failed.')]) expect(isTechnical(shown)).toBe(false)
    }
  })
  test('sentences written for a person keep every word', () => {
    for (const s of HUMAN) {
      expect(serverText(s, 400)).toBe(s)
      expect(errText(new Error(s))).toBe(s)
      expect(reasonText(s, 'other')).toBe(s)
    }
  })
  test('a failed write says it may have gone through', () => {
    expect(serverText('Internal Server Error', 500, true)).toContain('Check before you try again')
    expect(serverText('', 500)).not.toContain('Check before')
  })
  test('Hyperliquid is named when it is the one not answering', () => {
    expect(errText(new Error('Hyperliquid answered 500'))).toMatch(/^Hyperliquid isn’t answering/)
  })
  test('an empty answer still says something', () => {
    for (const status of [0, 401, 404, 429, 500, 503]) expect(serverText('', status).length).toBeGreaterThan(10)
    expect(errText(undefined).length).toBeGreaterThan(10)
  })
})
