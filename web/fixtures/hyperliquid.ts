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
export const MARK: Record<string, number> = Object.fromEntries(COINS.map(([c, p]) => [c, p]))

/** 0..1, the same for the same seed. */
const rnd = (seed: number) => {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453
  return x - Math.floor(x)
}
const seedOf = (s: string) => [...s].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) % 9973
const STEP: Record<string, number> = { '5m': 3e5, '15m': 9e5, '1h': 36e5, '4h': 144e5, '1d': 864e5, '1w': 6048e5 }

/** A smooth path that ends at the mark now, so the chart, the table and the levels agree. */
function price(coin: string, t: number, now: number, step: number): number {
  const mark = MARK[coin] ?? 10
  const s = seedOf(coin)
  const k = (now - t) / step
  const wave = (x: number) => Math.sin(x / 9 + s) * 0.006 + Math.sin(x / 31 + s * 2) * 0.014 + Math.sin(x / 97 + s * 3) * 0.03
  return mark * (1 + (wave(k) - wave(0)) * Math.sqrt(step / 36e5 > 1 ? 1.8 : 1) + (rnd(s + Math.floor(t / step)) - 0.5) * 0.004 * Math.min(1, k))
}

export function hyperliquid(b: Record<string, unknown>): unknown {
  const now = Date.now()
  switch (b.type) {
    case 'metaAndAssetCtxs':
      return [
        { universe: COINS.map(([name, , maxLeverage]) => ({ name, maxLeverage })) },
        COINS.map(([name, px], i) => ({
          markPx: String(px),
          oraclePx: String(px * (1 + (rnd(i) - 0.5) * 0.0006)),
          funding: String((rnd(i + 40) - 0.35) * 0.00003),
          openInterest: String((2e9 / (i + 1)) / px),
          dayNtlVlm: String(4e9 / (i + 1) ** 1.4),
          prevDayPx: String(px / (1 + (rnd(i + 9) - 0.5) * 0.06)),
          premium: String((rnd(i + 3) - 0.5) * 0.0008),
        })),
      ]
    case 'allMids':
      return Object.fromEntries(COINS.map(([c, p]) => [c, String(p)]))
    case 'candleSnapshot': {
      const r = b.req as { coin: string; interval: string; startTime: number; endTime: number }
      const step = STEP[r.interval] ?? 36e5
      const out = []
      for (let t = Math.ceil(r.startTime / step) * step; t < Math.min(r.endTime, now); t += step) {
        const o = price(r.coin, t, now, step)
        const c = t + step > now ? (MARK[r.coin] ?? 10) : price(r.coin, t + step, now, step)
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
    case 'l2Book': {
      const m = MARK[String(b.coin)] ?? 10
      const side = (d: number) => Array.from({ length: 20 }, (_, i) => ({ px: String(m * (1 + d * (i + 1) * 0.0001)), sz: String(Math.round((1e5 / m) * (1 + rnd(i))) / 10), n: 3 }))
      return { coin: b.coin, time: now, levels: [side(-1), side(1)] }
    }
    case 'predictedFundings':
      return COINS.map(([c]) => [c, [['HlPerp', { fundingRate: '0.0000125', nextFundingTime: now + 18e5 }], ['BinPerp', { fundingRate: '0.0001', nextFundingTime: now + 72e5, fundingIntervalHours: 8 }], ['BybitPerp', { fundingRate: '0.00008', nextFundingTime: now + 72e5, fundingIntervalHours: 8 }]]])
    default:
      return []
  }
}
