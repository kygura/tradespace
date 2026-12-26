import { describe, expect, test } from 'bun:test'
import { BLANK, addTarget, asRange, bodyOf, dropTarget, entryOf, formLines, formWords, fromSaved, isForm, ladderGap, multipleOf, nudge, onTick, rangeRungs, setBox, sized, stopAt, targetAt, tickOf, wrongWay, type Form } from './ticket'

const form = (p: Partial<Form>): Form => ({ ...BLANK, ...p })
const at = (price: string, share = '100') => ({ price, share })
const one = (price: string, size = '') => [{ price, size }]
const loss = (f: Form) => f.ladder.reduce((t, r) => t + Number(r.size) * Math.abs(Number(r.price) - Number(f.stop)), 0)

describe('steps of price', () => {
  test('five digits, never more than one', () => {
    expect(tickOf(64_000)).toBe(1)
    expect(tickOf(250_000)).toBe(1)
    expect(tickOf(3201)).toBeCloseTo(0.1)
    expect(tickOf(0.20992)).toBeCloseTo(0.00001)
  })
  test('a price from the chart lands on its step, with no tail', () => {
    expect(onTick(63_412.337)).toBe('63412')
    expect(onTick(3201.2499)).toBe('3201.2')
    expect(onTick(40.01299999)).toBe('40.013')
    expect(onTick(0.209921234)).toBe('0.20992')
  })
  test('the keyboard moves whole steps and stops above zero', () => {
    expect(nudge(63_412, 10)).toBe('63422')
    expect(nudge(3201.2, -100)).toBe('3191.2')
    expect(Number(nudge(0.0001, -100_000))).toBeGreaterThan(0)
  })
})

describe('size from the risk', () => {
  for (const [side, stop] of [['long', '95'], ['short', '105']] as const)
    test(`${side}: the stop loses the risk, wherever a line is dragged`, () => {
      const f = sized(form({ side, ladder: one('100'), stop, risk: 0.5 }), 10_000, 0.5)
      expect(loss(f)).toBeCloseTo(50, 0)
      expect(loss(sized(setBox(f, 'stop', side === 'long' ? '90' : '110'), 10_000, 0.5))).toBeCloseTo(50, 0)
      expect(loss(sized(setBox(f, 'entry0', side === 'long' ? '99' : '101'), 10_000, 0.5))).toBeCloseTo(50, 0)
    })
  test('a stop dropped on the wrong side stays there, sizes nothing and says why', () => {
    const f = sized(setBox(form({ side: 'long', ladder: one('100'), stop: '95', risk: 0.5 }), 'stop', '101'), 10_000, 0.5)
    expect(f.stop).toBe('101')
    expect(f.ladder[0]!.size).toBe('')
    expect(wrongWay(f)).toBe('A long needs its stop below the entry.')
    expect(wrongWay(form({ side: 'short', ladder: one('100'), stop: '95' }))).toBe('A short needs its stop above the entry.')
  })
  test('a typed size stays when a line moves', () => {
    const f = sized(form({ ladder: one('100', '2'), stop: '95', risk: null }), 10_000, 0.5)
    expect(sized(setBox(f, 'stop', '90'), 10_000, 0.5).ladder[0]!.size).toBe('2')
  })
})

describe('a ladder by its ends', () => {
  const range = { first: '100', last: '96', count: 5, weight: '1', size: '' }
  test('even steps and even sizes', () => {
    expect(rangeRungs(range).map((r) => r.price)).toEqual(['100', '99', '98', '97', '96'])
    const f = sized(form({ range, stop: '90', risk: 1 }), 10_000, 0.5)
    expect(new Set(f.ladder.map((r) => r.size)).size).toBe(1)
    expect(loss(f)).toBeCloseTo(100, 0)
    expect(entryOf(f)).toBeCloseTo(98)
  })
  test('the last three times the first moves the average towards the last, for both sides', () => {
    const long = sized(form({ range: { ...range, weight: '3' }, stop: '90', risk: 1 }), 10_000, 0.5)
    expect(Number(long.ladder[4]!.size) / Number(long.ladder[0]!.size)).toBeCloseTo(3, 1)
    expect(entryOf(long)!).toBeLessThan(98)
    expect(loss(long)).toBeCloseTo(100, 0)
    const short = sized(form({ side: 'short', range: { ...range, first: '96', last: '100', weight: '3' }, stop: '110', risk: 1 }), 10_000, 0.5)
    expect(entryOf(short)!).toBeGreaterThan(98)
    expect(loss(short)).toBeCloseTo(100, 0)
  })
  test('a size typed for the whole ladder is split over it', () => {
    const f = sized(form({ range: { ...range, size: '10' }, stop: '90', risk: null }), 10_000, 0.5)
    expect(f.ladder.map((r) => r.size)).toEqual(['2', '2', '2', '2', '2'])
  })
  test('dragging an end moves the orders between', () => {
    const f = sized(setBox(form({ range, stop: '90' }), 'last', '92'), 10_000, 0.5)
    expect(f.ladder.map((r) => r.price)).toEqual(['100', '98', '96', '94', '92'])
  })
  test('without its end it has no size and no order, and it still counts the orders asked for', () => {
    for (const half of [{ ...range, last: '' }, { ...range, first: '' }, { ...range, last: '100' }])
      for (const risk of [1, null]) {
        const f = sized(form({ range: { ...half, size: '10' }, stop: '90', risk }), 10_000, 0.5)
        expect(ladderGap(f)).toBeTruthy()
        expect(f.ladder).toHaveLength(5)
        expect(f.ladder.every((r) => r.size === '')).toBe(true)
        expect(bodyOf(f, 'propr', 'BTC').ladder).toEqual([])
      }
    const f = sized(form({ range: { ...range, last: '' }, stop: '90' }), 10_000, 0.5)
    expect(ladderGap(f)).toBe('Set the end price of the ladder.')
    expect(formLines(f, 'BTC', { lossUsd: null, entry: 100 })[0]!.tag).toBe('Start of 5')
    expect(ladderGap(sized(form({ range, stop: '90' }), 10_000, 0.5))).toBeNull()
    expect(ladderGap(form({ ladder: [...one('100'), ...one('')] }))).toContain('every entry price')
    expect(ladderGap(form({ ladder: one('') }))).toBeNull()
  })
  test('orders typed one by one become a ladder with the same ends', () => {
    expect(asRange(form({ ladder: [...one('100', '1'), ...one('97', '1'), ...one('96', '2')], risk: null })).range).toEqual({ first: '100', last: '96', count: 3, weight: '1', size: '4' })
  })
})

describe('targets', () => {
  const base = form({ ladder: one('100', '1'), stop: '95' })
  test('shares split evenly until one is typed', () => {
    const two = addTarget(form({ targets: [at('110')] }))
    expect(two.targets.map((t) => t.share)).toEqual(['50', '50'])
    expect(addTarget(two).targets.map((t) => t.share)).toEqual(['34', '33', '33'])
    expect(addTarget({ ...two, targets: [at('110', '60'), at('120', '10')] }).targets[2]!.share).toBe('30')
    expect(addTarget(addTarget(addTarget(addTarget(two)))).targets.length).toBe(4)
    expect(dropTarget(two, 0).targets).toEqual([{ price: '', share: '100' }])
  })
  test('shares that don’t add to 100 are named, unless the rest is closed by hand', () => {
    const f = { ...base, targets: [at('110', '50'), at('120', '30')] }
    expect(wrongWay(f)).toContain('80%')
    expect(wrongWay({ ...f, byHand: true })).toBeNull()
    expect(wrongWay({ ...base, byHand: true, targets: [at('110', '70'), at('120', '50')] })).toContain('120%')
  })
  test('one on the wrong side, both ways', () => {
    expect(wrongWay({ ...base, targets: [at('99')] })).toBe('A long needs its target above the entry.')
    expect(wrongWay(form({ side: 'short', ladder: one('100'), stop: '105', targets: [at('101')] }))).toBe('A short needs its target below the entry.')
  })
  test('they go to the server nearest first, with the first alone for an older one', () => {
    const b = bodyOf({ ...base, targets: [at('120', '40'), at('110', '60')] }, 'propr', 'btc')
    expect(b.targets).toEqual([{ price: 110, share: 60 }, { price: 120, share: 40 }])
    expect(b.target).toBe(110)
  })
})

test('a price and its distance say the same, for both sides', () => {
  expect(stopAt('long', 64_000, 1.5)).toBe('63040')
  expect(stopAt('short', 64_000, 1.5)).toBe('64960')
  expect(targetAt('long', 100, 95, 2)).toBe('110')
  expect(targetAt('short', 100, 105, 2)).toBe('90')
  expect(multipleOf('short', 100, 105, 90)).toBe(2)
  expect(multipleOf('long', 100, 105, 110)).toBeNull()
})

test('a draft saved before there were several targets still opens', () => {
  const old = { side: 'long', ladder: one('100', '1'), stop: '95', target: '110', note: '' }
  expect(isForm(old)).toBe(true)
  expect(fromSaved(old as unknown as Form).targets).toEqual([at('110')])
})

test('each line on the chart names the box it moves', () => {
  const f = sized(form({ range: { first: '100', last: '96', count: 3, weight: '1', size: '' }, stop: '90', targets: [at('110', '50'), at('120', '50')] }), 10_000, 0.5)
  const lines = formLines(f, 'BTC', { lossUsd: 50, entry: entryOf(f) })
  expect(lines.map((l) => l.box)).toEqual(['first', 'last', 'stop', 'target0', 'target1'])
  expect(lines.find((l) => l.box === 'stop')!.tag).toBe('Stop −$50')
  expect(lines.find((l) => l.box === 'target0')!.tag).toBe('Target 1 50%, 1.5R')
})

test('a kept draft in a few words', () => {
  const f = { ...BLANK, side: 'long' as const, stop: '62900', ladder: [{ price: '63980', size: '' }], targets: [{ price: '66200', share: '100' }] }
  expect(formWords(f, 'BTC')).toBe('long BTC from 63,980, stop 62,900, target 66,200')
  expect(formWords(BLANK, 'BTC')).toBeNull()
})
