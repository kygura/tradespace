import { describe, expect, test } from 'bun:test'
import { marketOf, parseBook, type Market, type RawCtx } from './hl'
import { HlSocket } from './hl-ws'
import { LiveMarkets, SILENT_MS } from './live'
import { addTrades, fundingIn, largeFrom, stepOf } from './depth'
import { endAt } from './hooks'
import { marketText } from './marketText'
import { onTheWay } from './chart-levels'

const ctx = (mid: number, over: Partial<RawCtx> = {}): RawCtx => ({ markPx: mid * 1.0004, midPx: mid, oraclePx: mid, funding: '0.0000125', openInterest: '10', dayNtlVlm: '1000', prevDayPx: '100', premium: null, ...over })
const table = (px: number): Market[] => [marketOf('BTC', 40, ctx(px))!, marketOf('ETH', 25, ctx(5))!]

/** A socket that says what the test tells it to. */
class Tape {
  static OPEN = 1
  static last: Tape
  readyState = 1
  sent: { method: string; subscription?: { type: string; coin?: string } }[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  closed = false
  constructor() {
    Tape.last = this
  }
  send(t: string) {
    this.sent.push(JSON.parse(t))
  }
  close() {
    this.closed = true
  }
  say(channel: string, data: unknown) {
    this.onmessage?.({ data: JSON.stringify({ channel, data }) })
  }
}

const settle = () => new Promise((r) => setTimeout(r, 0))
const setup = (prices: number[]) => {
  let t = 1_000_000
  let reads = 0
  const socket = new HlSocket({ create: () => new Tape() as unknown as WebSocket })
  const m = new LiveMarkets({ now: () => t, read: async () => table(prices[Math.min(reads++, prices.length - 1)]!), subscribe: (s, on) => socket.subscribe(s, on) })
  return { m, socket, pass: (ms: number) => (t += ms), reads: () => reads }
}

describe('one price', () => {
  test('a recorded stream: every reader sees the same figure at every step, and only on the beat', async () => {
    const { m, socket, pass } = setup([100])
    const seen: number[][] = [[], [], []]
    const px = () => m.get().rows!.find((r) => r.coin === 'BTC')!.px
    const offs = seen.map((s) => m.listen(() => s.push(px())))
    const off = m.watch('BTC')
    await settle()
    Tape.last.onopen?.()
    for (const p of [101, 102, 103]) Tape.last.say('activeAssetCtx', { coin: 'BTC', ctx: ctx(p) })
    expect(px()).toBe(100)
    pass(2_000)
    m.beat()
    Tape.last.say('activeAssetCtx', { coin: 'BTC', ctx: ctx(99.5) })
    pass(2_000)
    m.beat()
    expect(seen).toEqual([[100, 103, 99.5], [100, 103, 99.5], [100, 103, 99.5]])
    expect(m.get().slow).toBe(false)
    off()
    offs.forEach((x) => x())
    socket.stop()
  })
  test('ten seconds of silence: it says so, reads every few seconds, and goes back to the stream', async () => {
    const { m, socket, pass, reads } = setup([100, 104, 105])
    const stop = m.listen(() => {})
    const off = m.watch('BTC')
    await settle()
    Tape.last.onopen?.()
    Tape.last.say('activeAssetCtx', { coin: 'BTC', ctx: ctx(101) })
    pass(2_000)
    m.beat()
    pass(SILENT_MS)
    m.beat()
    await settle()
    expect(m.get()).toMatchObject({ slow: true })
    expect(m.get().rows![0]!.px).toBe(104)
    pass(5_000)
    m.beat()
    await settle()
    expect(reads()).toBe(3)
    Tape.last.say('activeAssetCtx', { coin: 'BTC', ctx: ctx(106) })
    m.beat()
    expect(m.get().slow).toBe(false)
    expect(m.get().rows![0]!.px).toBe(106)
    off()
    stop()
    socket.stop()
  })
  test('a failed read keeps the last rows', async () => {
    let fail = false
    let t = 0
    const m = new LiveMarkets({ now: () => t, subscribe: () => () => {}, read: async () => (fail ? Promise.reject(Object.assign(new Error('Hyperliquid answered 500'), { status: 500 })) : table(100)) })
    const stop = m.listen(() => {})
    await settle()
    fail = true
    t = 30_000
    m.beat()
    await settle()
    expect(m.get()).toMatchObject({ status: 500, readAt: 0 })
    expect(m.get().rows).toHaveLength(2)
    stop()
  })
})

describe('the socket', () => {
  test('hiding the tab closes it, and showing it asks for the same things again', () => {
    const s = new HlSocket({ create: () => new Tape() as unknown as WebSocket })
    s.subscribe({ type: 'l2Book', coin: 'BTC', nSigFigs: 3 }, () => {})
    const first = Tape.last
    first.onopen?.()
    s.suspend()
    expect(first.closed).toBe(true)
    expect(s.state).toBe('closed')
    s.resume()
    expect(Tape.last).not.toBe(first)
    Tape.last.onopen?.()
    s.stop()
  })
  test('each message reaches its own subscription, the book under any grouping', () => {
    const s = new HlSocket({ create: () => new Tape() as unknown as WebSocket })
    const got: string[] = []
    s.subscribe({ type: 'l2Book', coin: 'BTC', nSigFigs: 3 }, () => got.push('book'))
    s.subscribe({ type: 'trades', coin: 'BTC' }, () => got.push('trades'))
    s.subscribe({ type: 'bbo', coin: 'ETH' }, () => got.push('bbo'))
    const w = Tape.last
    w.onopen?.()
    w.say('l2Book', { coin: 'BTC', time: 1, levels: [[], []] })
    w.say('trades', [{ coin: 'BTC' }])
    w.say('bbo', { coin: 'BTC' })
    w.say('bbo', { coin: 'ETH' })
    w.say('subscriptionResponse', {})
    expect(got).toEqual(['book', 'trades', 'bbo'])
    s.stop()
  })
})

describe('the book, the trades and the chart', () => {
  test('the price step of each grouping', () => {
    expect([5, 4, 3, 2].map((n) => stepOf(64_000, n as 5))).toEqual([1, 10, 100, 1000])
    expect(stepOf(0.6123, 5)).toBe(0.00001)
    expect(parseBook({ time: 1, levels: [[{ px: '1', sz: '2' }], []] })).toEqual({ bids: [{ px: 1, sz: 2 }], asks: [], time: 1 })
  })
  test('trades: newest first, each once, fifty at most, and the large ones by the middle one', () => {
    const t = (id: number, sz = 1) => ({ id, t: id, buy: true, px: 10, sz })
    expect(addTrades([t(1), t(2)], [t(2), t(3)]).map((x) => x.id)).toEqual([3, 2, 1])
    expect(addTrades([], Array.from({ length: 80 }, (_, i) => t(i)))).toHaveLength(50)
    expect(largeFrom([t(1), t(2), t(3, 9)])).toBe(50)
    expect(largeFrom([])).toBe(Infinity)
  })
  test('the running candle ends at the price; a finished one is left alone', () => {
    const b = [{ t: 0, o: 10, h: 12, l: 9, c: 11, v: 1, f: null, p: null }]
    expect(endAt(b, 13, '1h', 1_000)[0]).toMatchObject({ c: 13, h: 13, l: 9 })
    expect(endAt(b, 13, '1h', 3_600_000)).toBe(b)
    expect(endAt(b, null, '1h', 0)).toBe(b)
  })
  test('funding is paid on the hour', () => {
    expect(fundingIn(Date.parse('2026-01-05T10:36:30Z'))).toBe(24)
    expect(fundingIn(Date.parse('2026-01-05T10:00:00Z'))).toBe(60)
  })
})

describe('levels', () => {
  const l = (price: number, side: 'long' | 'short', kind: 'liq' | 'stops', sizeUsd: number) => ({ price, side, kind, sizeUsd, tag: 'measured' }) as never
  const all = [l(110, 'short', 'liq', 5), l(105, 'short', 'liq', 2), l(103, 'short', 'stops', 9), l(95, 'long', 'liq', 4), l(97, 'long', 'stops', 3)]
  test('what is on the way counts everything between, the level itself included', () => {
    expect(onTheWay(all, 100, { price: 110, side: 'short' })).toEqual({ usd: 7, kind: 'liq' })
    expect(onTheWay(all, 100, { price: 103, side: 'short' })).toEqual({ usd: 9, kind: 'stops' })
    expect(onTheWay(all, 100, { price: 95, side: 'long' })).toEqual({ usd: 4, kind: 'liq' })
  })
  test('copied text holds the market, the levels and the draft, and nothing about an account', () => {
    const text = marketText({ coin: 'BTC', market: marketOf('BTC', 40, ctx(100)), view: { coin: 'BTC', levels: all } as never, now: 0, draft: [{ kind: 'entry', price: 99, label: 'Entry · your ticket', tag: 'Entry 2 BTC' }, { kind: 'stop', price: 95, label: 'x', tag: 'Stop −$125' }] })
    expect(text).toBe(['BTC 100, 1970-01-01 00:00 UTC', '24 h 0%, funding +11% a year, open interest $1.0K', '', 'Levels', '110  $5 short liquidations, +10%', '105  $2 short liquidations, +5%', '103  $9 short stops, +3%', '97  $3 long stops, −3%', '95  $4 long liquidations, −5%', '', 'Draft', 'Entry 99', 'Stop 95'].join('\n'))
    expect(text).not.toContain('125')
  })
})
