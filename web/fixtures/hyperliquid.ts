// Made-up Hyperliquid answers: prices come from a fixed random walk, never from the market.
const COINS: Array<[string, number, number]> = [
  ['BTC', 64_000, 40],
  ['ETH', 3_200, 25],
  ['SOL', 150, 20],
  ['HYPE', 40, 10],
  ['XRP', 0.6, 20],
  ['BNB', 580, 10],
  ['DOGE', 0.12, 10],
  ['LINK', 14, 10],
  ['AVAX', 28, 10],
  ['SUI', 1.8, 10],
  ['AAVE', 160, 10],
  ['TAO', 400, 5],
  ['ZEC', 60, 5],
  ['LIT', 1.9, 5],
  ['XPL', 0.21, 5],
  ['kPEPE', 0.0091, 10],
]
const XYZ: Array<[string, number, number]> = [
  ['xyz:SP500', 7_400, 50],
  ['xyz:XYZ100', 27_000, 30],
  ['xyz:NVDA', 210, 20],
  ['xyz:ANT', 480, 10],
  ['xyz:TSLA', 390, 20],
  ['xyz:AAPL', 260, 20],
  ['xyz:META', 700, 20],
  ['xyz:GOOGL', 330, 20],
  ['xyz:GOLD', 4_300, 25],
  ['xyz:SILVER', 52, 25],
  ['xyz:CL', 61, 20],
]
const ALL = [...COINS, ...XYZ]
export const MARK: Record<string, number> = Object.fromEntries(ALL.map(([c, p]) => [c, p]))

/** 0..1, the same for the same seed. */
const rnd = (seed: number) => {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453
  return x - Math.floor(x)
}
const seedOf = (s: string) => [...s].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) % 9973
const STEP: Record<string, number> = { '1m': 6e4, '3m': 18e4, '30m': 18e5, '2h': 72e5, '12h': 432e5, '5m': 3e5, '15m': 9e5, '1h': 36e5, '4h': 144e5, '1d': 864e5, '1w': 6048e5 }

/** A smooth path that ends at the mark now, so the chart, the table and the levels agree. */
export function price(coin: string, t: number, now: number, step: number): number {
  const mark = MARK[coin] ?? 10
  const s = seedOf(coin)
  const k = (now - t) / step
  const wave = (x: number) => Math.sin(x / 9 + s) * 0.006 + Math.sin(x / 31 + s * 2) * 0.014 + Math.sin(x / 97 + s * 3) * 0.03
  return mark * (1 + (wave(k) - wave(0)) * Math.sqrt(step / 36e5 > 1 ? 1.8 : 1) + (rnd(s + Math.floor(t / step)) - 0.5) * 0.004 * Math.min(1, k))
}

/** The price right now: a slow drift of a few hundredths of a percent, the same for REST and the stream. */
export function nowPx(coin: string, t = Date.now()): number {
  const m = MARK[coin] ?? 10
  const s = seedOf(coin)
  return Number((m * (1 + 0.0003 * Math.sin(t / 9_000 + s) + 0.0002 * Math.sin(t / 3_700 + s * 2))).toPrecision(5))
}
const row = (name: string, i: number) => {
  const px = MARK[name]!
  const mid = nowPx(name)
  return {
    markPx: String(Number((mid * 1.0001).toPrecision(5))),
    midPx: String(mid),
    oraclePx: String(px * (1 + (rnd(i) - 0.5) * 0.0006)),
    funding: String((rnd(i + 40) - 0.35) * 0.00003),
    openInterest: String(2e9 / (i + 1) / px),
    dayNtlVlm: String(4e9 / (i + 1) ** 1.4),
    prevDayPx: String(px / (1 + (rnd(i + 9) - 0.5) * 0.06)),
    premium: String((rnd(i + 3) - 0.5) * 0.0008),
  }
}
function book(coin: string, figures = 5) {
  const m = nowPx(coin)
  const step = 10 ** (Math.floor(Math.log10(m)) - Math.min(figures, 5) + 1)
  const beat = Math.floor(Date.now() / 1000)
  const side = (d: number) => Array.from({ length: 20 }, (_, i) => ({ px: String(Number(((Math.floor(m / step) + (d > 0 ? 1 : 0)) * step + d * i * step).toPrecision(5))), sz: String(Math.round((1e5 / m) * (1 + rnd(i + beat)) * 100) / 1000), n: 3 }))
  return { coin, time: Date.now(), levels: [side(-1), side(1)] }
}
let tid = 1
const trade = (coin: string, t: number) => {
  const r = rnd(t % 9973)
  return { coin, side: r > 0.5 ? 'B' : 'A', px: String(nowPx(coin, t)), sz: String(Number((((r > 0.94 ? 4e5 : 9e3) * (0.2 + r)) / (MARK[coin] ?? 10)).toPrecision(3))), time: t, tid: tid++, users: [] }
}

/** What the stream says for one subscription at this moment; null when there is nothing to say. */
export function streamed(sub: { type?: string; coin?: string; interval?: string; nSigFigs?: number }, first: boolean): { channel: string; data: unknown } | null {
  const coin = sub.coin ?? ''
  const i = ALL.findIndex(([c]) => c === coin)
  if (i < 0) return null
  const now = Date.now()
  switch (sub.type) {
    case 'activeAssetCtx':
      return { channel: 'activeAssetCtx', data: { coin, ctx: row(coin, i) } }
    case 'bbo': {
      const [b, a] = book(coin).levels
      return { channel: 'bbo', data: { coin, time: now, bbo: [b![0], a![0]] } }
    }
    case 'l2Book':
      return { channel: 'l2Book', data: book(coin, sub.nSigFigs) }
    case 'trades':
      return { channel: 'trades', data: first ? Array.from({ length: 50 }, (_, k) => trade(coin, now - k * 1_700)) : [trade(coin, now)] }
    default:
      return null
  }
}

export function hyperliquid(b: Record<string, unknown>): unknown {
  const now = Date.now()
  switch (b.type) {
    case 'metaAndAssetCtxs':
      return [
        { universe: (b.dex ? XYZ : COINS).map(([name, , maxLeverage]) => ({ name, maxLeverage })) },
        (b.dex ? XYZ : COINS).map(([name], i) => row(name, i + (b.dex ? COINS.length : 0))),
      ]
    case 'allMids':
      return Object.fromEntries(COINS.map(([c]) => [c, String(nowPx(c))]))
    case 'candleSnapshot': {
      const r = b.req as { coin: string; interval: string; startTime: number; endTime: number }
      const step = STEP[r.interval] ?? 36e5
      const out = []
      for (let t = Math.ceil(r.startTime / step) * step; t < Math.min(r.endTime, now); t += step) {
        const o = price(r.coin, t, now, step)
        const c = t + step > now ? nowPx(r.coin) : price(r.coin, t + step, now, step)
        const w = Math.abs(o - c) * 0.6 + o * 0.002 * rnd(t / step)
        out.push({ t, T: t + step - 1, s: r.coin, i: r.interval, o: String(o), h: String(Math.max(o, c) + w), l: String(Math.min(o, c) - w), c: String(c), v: String(200 + 900 * rnd(t / step + 5)) })
      }
      return out
    }
    case 'fundingHistory': {
      const out = []
      for (let t = Math.ceil(Number(b.startTime) / 36e5) * 36e5; t < now && out.length < 500; t += 36e5) out.push({ coin: b.coin, fundingRate: String((rnd(t / 36e5) - 0.35) * 0.00003), premium: String((rnd(t / 36e5 + 1) - 0.5) * 0.0008), time: t })
      return out
    }
    case 'l2Book':
      return book(String(b.coin), b.nSigFigs as number | undefined)
    case 'recentTrades':
      return Array.from({ length: 50 }, (_, k) => trade(String(b.coin), now - k * 1_700))
    case 'predictedFundings':
      return COINS.map(([c]) => [c, [['HlPerp', { fundingRate: '0.0000125', nextFundingTime: now + 18e5 }], ['BinPerp', { fundingRate: '0.0001', nextFundingTime: now + 72e5, fundingIntervalHours: 8 }], ['BybitPerp', { fundingRate: '0.00008', nextFundingTime: now + 72e5, fundingIntervalHours: 8 }]]])
    default:
      return []
  }
}
