// What the public briefing (GET /api/public/briefing) has for Today: the big releases ahead, in plain names, and the
// latest headlines about his markets. Pure.
import { nameOf, tickerOf } from './markets'

export interface BriefingFeed {
  headlines: { at: string; title: string; source: string; group: string; link?: string }[]
  feeds: { ok: boolean }[]
  calendar: { events: { at: string; name: string; kind: string; impact: string; approx?: boolean }[] }
}

const RELEASE: Record<string, string> = {
  fomc: 'Fed rate decision', cpi: 'US inflation (CPI)', nfp: 'US jobs report', ecb: 'ECB rate decision', boj: 'Bank of Japan decision',
}

export interface Release {
  at: number
  what: string
  /** The hour is a best guess. */
  about: boolean
}
/** The next releases that move markets, soonest first. */
export function releases(feed: BriefingFeed, now: number, most = 3): Release[] {
  return feed.calendar.events
    .filter((e) => e.impact !== 'low' && Date.parse(e.at) > now)
    .map((e) => ({ at: Date.parse(e.at), what: RELEASE[e.kind] ?? e.name, about: !!e.approx }))
    .sort((a, b) => a.at - b.at)
    .slice(0, most)
}

/** What headlines call a coin. A stock goes by its name in lib/markets.ts. */
const CALLED: Record<string, readonly string[]> = {
  BTC: ['Bitcoin'], ETH: ['Ethereum', 'Ether'], SOL: ['Solana'], HYPE: ['Hyperliquid'], ZEC: ['Zcash'], XPL: ['Plasma'], LIT: ['Lighter'],
  XRP: ['Ripple'], DOGE: ['Dogecoin'], AVAX: ['Avalanche'], LINK: ['Chainlink'], BNB: ['Binance Coin'], ADA: ['Cardano'], TRX: ['Tron'], SUI: ['Sui'], TON: ['Toncoin'],
  'xyz:SP500': ['S&P 500', 'S&P'], 'xyz:XYZ100': ['Nasdaq'], 'xyz:GOOGL': ['Alphabet', 'Google'], 'xyz:CL': ['oil price', 'oil prices', 'crude'], 'xyz:GOLD': ['Gold', 'gold price'],
}
/** Everyday words that are also a coin's name count only in a crypto paper. */
const EVERYDAY = new Set(['Plasma', 'Lighter', 'Avalanche', 'Sui', 'Tron', 'Ripple'])
/** Tickers that are ordinary words in capitals say nothing by themselves. */
const WORDY = new Set(['LINK', 'LIT', 'HYPE', 'META', 'ANT', 'GOLD', 'TON', 'CL', 'NOW', 'BE', 'APP', 'U', 'NET', 'COST', 'ARM', 'ICE'])

const has = (title: string, word: string) => new RegExp(`(^|[^\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(title)
/** A page about a company, not news. */
const NOT_NEWS = /Stock Price & Latest News|Profile and Biography|^\S+ - /
/** The firms he trades with, and their like, announcing something of their own. */
const PROP_FIRM = /\bprop(rietary)?[ -](trading|firm|account|challenge)|\bfunded (trader|account)|\b(Propr|FTMO|Topstep|HyroTrader|Breakout Prop)\b/i

export interface Headline {
  at: string
  title: string
  source: string
  link?: string
}
/** The latest headlines that name one of `coins`, newest first. */
export function headlinesOn(feed: BriefingFeed, coins: readonly string[], most = 3): Headline[] {
  const words = coins.flatMap((c) => [...(CALLED[c] ?? (nameOf(c) === tickerOf(c) ? [] : [nameOf(c)])), ...(WORDY.has(tickerOf(c)) || tickerOf(c).length < 3 ? [] : [tickerOf(c)])])
  return feed.headlines
    .filter((h) => !NOT_NEWS.test(h.title) && !PROP_FIRM.test(h.title) && words.some((w) => (h.group === 'crypto' || !EVERYDAY.has(w)) && has(h.title, w)))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, most)
    .map(({ at, title, source, link }) => ({ at, title: title.replace(/ - (Reuters|Bloomberg(\.com)?)$/, ''), source, ...(link && /^https:\/\//.test(link) ? { link } : {}) }))
}
