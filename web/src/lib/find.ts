// Find (Ctrl K): what it lists for what is typed. It only ever opens something; nothing here reaches the server. Pure.
import type { ChartLevelsView } from './api'
import { parseLine } from '../../../src/journal/util'
import { alsoOf, nameOf, tickerOf } from './markets'
import { px } from './num'
import type { AcctId, Side } from './types'

export interface FindItem {
  id: string
  label: string
  /** The grey words after the name. */
  note?: string
  /** Set on a coin: the preview reads it. */
  coin?: string
  /** A second short name shown beside the first: SP500 for the S&P 500. */
  ticker?: string
  /** Other words it answers to. */
  also?: string
}
export interface FindGroup {
  title: string
  items: FindItem[]
}

export interface FindSources {
  /** Coins with an open trade. */
  open: readonly string[]
  /** Last opened first. */
  recent: readonly string[]
  /** His list, then everything the exchange lists, busiest first. */
  coins: readonly string[]
  pages: readonly FindItem[]
  commands: readonly FindItem[]
}

const COINS = 8
const coinItem = (coin: string, note?: string): FindItem => ({ id: `coin:${coin}`, label: nameOf(coin), coin, note, ...(nameOf(coin) === coin ? {} : { ticker: tickerOf(coin) }), also: alsoOf(coin) })
/** How well a market answers to what is typed, 0 the best; null when it doesn't. */
export const rankCoin = (coin: string, want: string) => rank(coinItem(coin), want.trim().toLowerCase())

/** 0 is the whole name, 1 its start, 2 the start of a later word, 3 anywhere; null is no match. */
function rank(item: FindItem, want: string): number | null {
  const names = [item.label, item.ticker ?? ''].map((n) => n.toLowerCase())
  if (names.includes(want)) return 0
  if (names.some((n) => n.startsWith(want))) return 1
  const name = item.label.toLowerCase()
  const all = `${name} ${item.note ?? ''} ${item.also ?? ''}`.toLowerCase()
  if (all.split(/[\s:]+/).some((w) => w.startsWith(want))) return 2
  return all.includes(want) ? 3 : null
}

function best(items: readonly FindItem[], want: string, most = Infinity): FindItem[] {
  return items
    .flatMap((item, i) => {
      const r = rank(item, want)
      return r == null ? [] : [{ item, r, i }]
    })
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .slice(0, most)
    .map((x) => x.item)
}

export function findGroups(query: string, s: FindSources): FindGroup[] {
  const want = query.trim().toLowerCase().replace(/\s+/g, ' ')
  const open = [...new Set(s.open)]
  if (!want) {
    const recent = [...new Set(s.recent)].filter((c) => !open.includes(c)).slice(0, 5)
    const known = recent.length ? recent : [...new Set(s.coins)].filter((c) => !open.includes(c)).slice(0, 5)
    return [
      { title: 'Open positions', items: open.map((c) => coinItem(c)) },
      { title: recent.length ? 'Recent coins' : 'Coins', items: known.map((c) => coinItem(c)) },
      { title: 'Pages', items: [...s.pages] },
      { title: 'Commands', items: [...s.commands] },
    ].filter((g) => g.items.length)
  }
  const coins = [...new Set([...open, ...s.recent, ...s.coins])].map((c) => coinItem(c, open.includes(c) ? 'Open position' : undefined))
  const groups = [
    // A coin's name only: "open" shouldn't list every coin he holds.
    { title: 'Coins', items: best(coins.map((c) => ({ ...c, note: undefined })), want, COINS).map((c) => coins.find((x) => x.id === c.id)!) },
    { title: 'Pages', items: best(s.pages, want) },
    { title: 'Commands', items: best(s.commands, want) },
  ].filter((g) => g.items.length)
  // The best match goes first, whatever kind it is: "journal" is the page before any coin that has those letters.
  const top = (g: FindGroup) => rank({ ...g.items[0]!, note: g.title === 'Coins' ? undefined : g.items[0]!.note }, want) ?? 9
  return groups.map((g, i) => ({ g, i })).sort((a, b) => top(a.g) - top(b.g) || a.i - b.i).map((x) => x.g)
}

export interface TypedOrder {
  account: AcctId | null
  pair: string
  side: Side
  entry: number
  stop: number | null
  target: number | null
}
/** "long btc 48900 stop 47900" as the ticket's own line reads it; null unless it names a side, a coin and an entry. A
 * stop order isn't a plan's entry, so it isn't read as one. */
export function typedOrder(query: string): TypedOrder | null {
  const p = parseLine(query)
  if (!/\d/.test(query) || !p.side || !p.pair || !((p.entry ?? 0) > 0) || p.order === 'stop' || p.order === 'market') return null
  return { account: p.account ?? null, pair: p.pair, side: p.side, entry: p.entry!, stop: p.stop ?? null, target: p.tp ?? null }
}
/** "Long BTC at <price>, stop <price>". */
export const orderWords = (o: TypedOrder, coin: string) =>
  [`${o.side === 'long' ? 'Long' : 'Short'} ${coin} at ${px(o.entry)}`, o.stop != null && `stop ${px(o.stop)}`, o.target != null && `target ${px(o.target)}`].filter(Boolean).join(', ')

type Level = ChartLevelsView['levels'][number]

/** The nearest big liquidation level on each side: at least half the largest there. */
export function bigLevels(view: Pick<ChartLevelsView, 'levels'> | null): { above: Level | null; below: Level | null } {
  const pick = (side: 'short' | 'long') => {
    const all = (view?.levels ?? []).filter((l) => l.kind === 'liq' && l.side === side && l.price > 0)
    const most = Math.max(0, ...all.map((l) => l.sizeUsd ?? 0))
    const big = all.filter((l) => (l.sizeUsd ?? 0) >= most / 2)
    return big.sort((a, b) => (side === 'short' ? a.price - b.price : b.price - a.price))[0] ?? null
  }
  return { above: pick('short'), below: pick('long') }
}
