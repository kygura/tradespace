import { describe, expect, test } from 'bun:test'
import { bigLevels, findGroups, orderWords, typedOrder, type FindSources } from './find'

const S: FindSources = {
  open: ['SOL', 'SOL', 'BTC'],
  recent: ['BTC', 'HYPE', 'ETH'],
  coins: ['BTC', 'ETH', 'SOL', 'HYPE', 'JTO', 'kPEPE', 'xyz:NVDA'],
  pages: [
    { id: 'p:journal', label: 'Trades', note: 'Journal' },
    { id: 'p:goals', label: 'Goals', note: 'Journal' },
    { id: 'p:accounts', label: 'Accounts' },
  ],
  commands: [{ id: 'c:plan', label: 'New ticket', also: 'order ticket' }],
}
const flat = (q: string) => findGroups(q, S).flatMap((g) => g.items.map((i) => i.label))

describe('Find', () => {
  test('starts with open positions, then recent coins, each coin once', () => {
    const g = findGroups('', S)
    expect(g.map((x) => x.title)).toEqual(['Open positions', 'Recent coins', 'Pages', 'Commands'])
    expect(g[0]!.items.map((i) => i.label)).toEqual(['SOL', 'BTC'])
    expect(g[1]!.items.map((i) => i.label)).toEqual(['HYPE', 'ETH'])
  })
  test('lists his coins, each once, before any was opened', () => {
    expect(findGroups('', { ...S, recent: [], coins: ['HYPE', 'ETH', 'HYPE'] })[1]).toMatchObject({ title: 'Coins', items: [{ label: 'HYPE' }, { label: 'ETH' }] })
  })
  test('finds a coin by its start, any part, or after the exchange’s prefix', () => {
    expect(flat('sol')[0]).toBe('SOL')
    expect(flat('PEPE')[0]).toBe('kPEPE')
    expect(flat('nvda')[0]).toBe('Nvidia')
    expect(flat('nvidia')[0]).toBe('Nvidia')
    expect(findGroups('s&p', { ...S, coins: ['xyz:SP500'] })[0]!.items[0]).toMatchObject({ label: 'S&P 500', ticker: 'SP500', coin: 'xyz:SP500' })
    expect(findGroups('spx', { ...S, coins: ['xyz:SP500'] })[0]!.items[0]).toMatchObject({ label: 'S&P 500' })
  })
  test('finds pages by their section and commands by other words', () => {
    expect(flat('journal')).toEqual(['Trades', 'Goals'])
    expect(flat('ticket')).toEqual(['New ticket'])
  })
  test('puts the closest match first, whatever kind it is', () => {
    expect(flat('goals')[0]).toBe('Goals')
    expect(flat('j')[0]).toBe('JTO')
  })
  test('has nothing for what isn’t there', () => {
    expect(findGroups('zzz', S)).toEqual([])
  })
})

describe('the nearest big level', () => {
  const l = (side: 'long' | 'short', price: number, sizeUsd: number, kind = 'liq') => ({ side, price, sizeUsd, kind }) as never
  test('skips small ones on the way', () => {
    const r = bigLevels({ levels: [l('short', 101, 5), l('short', 104, 60), l('short', 110, 100), l('long', 99, 80), l('long', 90, 100), l('long', 98, 999, 'stops')] })
    expect(r.above?.price).toBe(104)
    expect(r.below?.price).toBe(99)
  })
  test('is empty without a map', () => {
    expect(bigLevels(null)).toEqual({ above: null, below: null })
  })
})

describe('a typed order', () => {
  test('is read as the ticket’s own line reads it', () => {
    const o = typedOrder('long btc 48900 stop 47900')!
    expect(o).toEqual({ account: null, pair: 'BTC', side: 'long', entry: 48900, stop: 47900, target: null })
    expect(orderWords(o, 'BTC')).toBe('Long BTC at 48,900, stop 47,900')
    expect(orderWords(typedOrder('breakout short eth 1850 sl 1900 tp 1700')!, 'ETH')).toBe('Short ETH at 1,850, stop 1,900, target 1,700')
  })
  test('needs a side, a coin and an entry', () => {
    for (const q of ['', 'btc', 'long btc', 'btc 48900', 'long 48900', 'long btc stop 47900', 'buy stop btc 50000', 'long btc market', 'journal']) expect(typedOrder(q)).toBeNull()
  })
})
