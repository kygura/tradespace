// Names and kinds of the markets on Hyperliquid: its own perps, which are coins, and trade.xyz's, which follow stocks,
// indices, commodities and currencies and carry the prefix "xyz:". Pure.
import desk from '../../../radar/assets.json'
import type { Market } from './hl'
import type { AcctId } from './types'

export const XYZ = 'xyz'
export type Kind = 'crypto' | 'stock' | 'commodity'

/** What people call it, by ticker. A market without one here goes by its ticker. */
const NAMES: Record<string, string> = {
  SP500: 'S&P 500', XYZ100: 'Nasdaq 100', JP225: 'Nikkei 225', KR200: 'Kospi 200', NIFTY: 'Nifty 50',
  NVDA: 'Nvidia', ANT: 'Anthropic', TSLA: 'Tesla', AAPL: 'Apple', META: 'Meta', GOOGL: 'Alphabet', MSFT: 'Microsoft', AMZN: 'Amazon', AMD: 'AMD',
  COIN: 'Coinbase', HOOD: 'Robinhood', MSTR: 'Strategy', CRCL: 'Circle', PLTR: 'Palantir', INTC: 'Intel', MU: 'Micron', ORCL: 'Oracle', NFLX: 'Netflix', COST: 'Costco', LLY: 'Eli Lilly',
  SNDK: 'Sandisk', RIVN: 'Rivian', TSM: 'TSMC', BABA: 'Alibaba', CRWV: 'CoreWeave', HIMS: 'Hims & Hers', DKNG: 'DraftKings', LITE: 'Lumentum', GME: 'GameStop', RKLB: 'Rocket Lab', MRVL: 'Marvell',
  CBRS: 'Cerebras', ARM: 'Arm', ASML: 'ASML', IBM: 'IBM', DELL: 'Dell', AVGO: 'Broadcom', NOW: 'ServiceNow', WDC: 'Western Digital', NBIS: 'Nebius', SPCX: 'SpaceX', BE: 'Bloom Energy', NOK: 'Nokia', QCOM: 'Qualcomm',
  AMAT: 'Applied Materials', GEV: 'GE Vernova', RDDT: 'Reddit', NET: 'Cloudflare', CRWD: 'CrowdStrike', MRNA: 'Moderna', BMNR: 'BitMine', CVX: 'Chevron', LRCX: 'Lam Research', GLW: 'Corning', TTWO: 'Take-Two',
  APP: 'AppLovin', COHR: 'Coherent', RBLX: 'Roblox', SMCI: 'Super Micro', SNOW: 'Snowflake', STX: 'Seagate', PANW: 'Palo Alto', ACN: 'Accenture', NU: 'Nubank', ZM: 'Zoom', EBAY: 'eBay', BB: 'BlackBerry', BX: 'Blackstone',
  MELI: 'MercadoLibre', U: 'Unity', WULF: 'TeraWulf', TWST: 'Twist Bioscience', QNT: 'Quantinuum', USAR: 'USA Rare Earth', SKHX: 'SK Hynix', SKHY: 'SK Hynix ADS', SMSN: 'Samsung', HYUNDAI: 'Hyundai', SOFTBANK: 'SoftBank', KIOXIA: 'Kioxia',
  TENCENT: 'Tencent', MINIMAX: 'MiniMax', ZHIPU: 'Zhipu', UNITREE: 'Unitree', RELIANCE: 'Reliance', SHEIN: 'Shein', CAMBRICON: 'Cambricon', ADVANTEST: 'Advantest', IBIDEN: 'Ibiden', GIGADEV: 'GigaDevice', JIO: 'Jio',
  OPENAI: 'OpenAI', ANDURIL: 'Anduril', STRIPE: 'Stripe', RAMP: 'Ramp', KALSHI: 'Kalshi', POLY: 'Polymarket', KRAKEN: 'Kraken',
  GOLD: 'Gold', SILVER: 'Silver', CL: 'WTI oil', BRENTOIL: 'Brent oil', NATGAS: 'Natural gas', COPPER: 'Copper', PLATINUM: 'Platinum', PALLADIUM: 'Palladium', HO: 'Diesel',
  EUR: 'Euro', JPY: 'Yen', GBP: 'Pound',
}
/** Other words Find and the picker answer to. */
const ALSO: Record<string, string> = { SP500: 'spx es', XYZ100: 'ndx nq', ANT: 'claude', GOOGL: 'google goog', SPCX: 'spacex', CL: 'crude oil wti', BRENTOIL: 'crude', MSTR: 'microstrategy', SMSN: 'samsung', GOLD: 'xau', SILVER: 'xag', XPL: 'plasma' }
const COMMODITIES = new Set(['GOLD', 'SILVER', 'CL', 'BRENTOIL', 'NATGAS', 'COPPER', 'PLATINUM', 'PALLADIUM', 'HO', 'ALUMINIUM', 'URANIUM', 'CORN', 'WHEAT', 'TTF'])

export const isXyz = (coin: string) => coin.toLowerCase().startsWith(`${XYZ}:`)
/** "xyz:SP500" is SP500. A coin is its own ticker. */
export const tickerOf = (coin: string) => (isXyz(coin) ? coin.slice(XYZ.length + 1) : coin)
export const nameOf = (coin: string) => (isXyz(coin) ? (NAMES[tickerOf(coin)] ?? tickerOf(coin)) : coin)
export const alsoOf = (coin: string) => (isXyz(coin) ? `${tickerOf(coin)} ${ALSO[tickerOf(coin)] ?? ''}`.trim() : ALSO[coin])
export const kindOf = (coin: string): Kind => (!isXyz(coin) ? 'crypto' : COMMODITIES.has(tickerOf(coin)) ? 'commodity' : 'stock')

/** How the journal and the desk write a market: letters and digits, without the prefix. */
const plain = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '')

/** The market a name means: "BTC", "btc", "xyz:SP500", "SP500" as the journal writes it. A coin goes before a stock with
 * the same ticker, which is written with its prefix ("XYZSTX"). */
export function findMarket(rows: readonly Market[] | null | undefined, name: string): Market | null {
  if (!rows) return null
  const want = name.toLowerCase()
  return (
    rows.find((m) => m.coin === name) ??
    rows.find((m) => m.coin.toLowerCase() === want) ??
    rows.find((m) => m.coin.toLowerCase() === `${XYZ}:${want}`) ??
    rows.find((m) => plain(m.coin) === plain(name)) ??
    null
  )
}

/** The name a plan on this market is saved under. */
export function pairOf(coin: string, rows: readonly Market[] | null | undefined): string {
  if (!isXyz(coin)) return coin
  const t = tickerOf(coin)
  return rows?.some((m) => m.coin.toUpperCase() === t.toUpperCase()) ? plain(coin) : t
}

const LISTED = desk.assets as readonly { symbol: string; hl: string; venues: readonly string[] }[]
/** The desk's own list (radar/assets.json) in its order, with Anthropic, which he follows, after the other stocks. */
export const DESK_LIST: readonly string[] = [...LISTED.map((a) => a.hl), ...(LISTED.some((a) => a.hl === 'xyz:ANT') ? [] : ['xyz:ANT'])]
const FIRM: Record<AcctId, string> = { propr: 'Propr', breakout: 'Breakout' }
/** The firm that doesn't list this market, or null when it does or the desk's list doesn't say. */
export function notOn(coin: string, account: AcctId): string | null {
  const a = LISTED.find((x) => x.hl === coin)
  return a && !a.venues.includes(account) ? FIRM[account] : null
}
