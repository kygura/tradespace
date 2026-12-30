import { describe, expect, test } from 'bun:test'
import { ACCOUNT, ALL_PAGES, MENU, movedTo, pageOf, sectionOf } from './places'

describe('old addresses', () => {
  test('go to the page that took their place, with the rest of the address', () => {
    expect(movedTo('/regime')).toBe('/research/regime')
    expect(movedTo('/theses')).toBe('/research/plans/theses')
    expect(movedTo('/theses/asset/BTC')).toBe('/research/plans/theses/asset/BTC')
    expect(movedTo('/theses/theme/risk%20on')).toBe('/research/plans/theses/theme/risk%20on')
    expect(movedTo('/research/theses/asset/BTC')).toBe('/research/plans/theses/asset/BTC')
    expect(movedTo('/research/setups')).toBe('/research/plans')
    expect(movedTo('/research/setups/S1/')).toBe('/research/plans/S1')
    expect(movedTo('/research/setups/theses/asset/BTC')).toBe('/research/plans/theses/asset/BTC')
    expect(movedTo('/simulate/calendar')).toBe('/research/simulate/calendar')
    expect(movedTo('/performance/propr')).toBe('/journal')
    expect(movedTo('/journal/performance/all')).toBe('/journal')
    expect(movedTo('/goals/g1/')).toBe('/journal/goals/g1')
    expect(movedTo('/keys')).toBe('/agents')
    expect(movedTo('/exchange-keys')).toBe('/accounts/keys')
  })
  test('an address that never was one isn’t moved', () => {
    for (const p of ['/', '/nope', '/constructor', '/keyspace']) expect(movedTo(p)).toBeNull()
  })
  test('nothing moves to another old address', () => {
    for (const p of ALL_PAGES) expect(movedTo(p.to)).toBeNull()
  })
})

describe('the menu', () => {
  test('is five words, with Accounts outside it', () => {
    expect(MENU.map((m) => m.label)).toEqual(['Trade', 'Today', 'Research', 'Journal', 'Agents'])
    expect(sectionOf('/accounts/keys')).toBe(ACCOUNT)
  })
  test('marks one section and one page', () => {
    expect(sectionOf('/research/plans/theses/asset/BTC')?.label).toBe('Research')
    expect(sectionOf('/trade/BTC')?.label).toBe('Trade')
    const journal = sectionOf('/journal/goals/g1')!
    expect(pageOf('/journal/goals/g1', journal.pages!)?.label).toBe('Goals')
    expect(pageOf('/journal', journal.pages!)?.label).toBe('Trades')
    expect(pageOf('/accounts/keys', ACCOUNT.pages!)?.label).toBe('Exchange keys')
  })
})
