import { describe, expect, test } from 'bun:test'
import { cadence, easeOutCubic, shouldSnap, tween, type CadenceClock } from './ease'

describe('tween', () => {
  test('starts at from, lands exactly on to', () => {
    expect(tween(100, 110, 0, 600)).toBe(100)
    expect(tween(100, 110, 600, 600)).toBe(110)
    expect(tween(100, 110, 9_999, 600)).toBe(110)
  })

  test('eases out: past halfway at the midpoint, monotonic, never overshoots', () => {
    const mid = tween(100, 110, 300, 600)
    expect(mid).toBeGreaterThan(105)
    expect(mid).toBeLessThan(110)
    let prev = 100
    for (let t = 0; t <= 600; t += 20) {
      const v = tween(100, 110, t, 600)
      expect(v).toBeGreaterThanOrEqual(prev)
      expect(v).toBeLessThanOrEqual(110)
      prev = v
    }
    expect(tween(110, 100, 300, 600)).toBeLessThan(105)
  })

  test('snaps on bad input or no duration', () => {
    expect(tween(NaN, 5, 10, 600)).toBe(5)
    expect(tween(1, 5, 10, 0)).toBe(5)
    expect(tween(1, 5, -10, 600)).toBe(1)
  })

  test('easeOutCubic clamps', () => {
    expect(easeOutCubic(-1)).toBe(0)
    expect(easeOutCubic(2)).toBe(1)
    expect(easeOutCubic(0.5)).toBeCloseTo(0.875)
  })

  test('shouldSnap: first value and big jumps snap, small moves tween', () => {
    expect(shouldSnap(NaN, 100)).toBe(true)
    expect(shouldSnap(100, 100)).toBe(true)
    expect(shouldSnap(100, 101)).toBe(false)
    expect(shouldSnap(100_000, 3_000)).toBe(true)
  })
})

function fakeClock() {
  let t = 0
  const timers: { at: number; fn: () => void; id: number }[] = []
  let id = 0
  const clock: CadenceClock = {
    now: () => t,
    setTimeout: (fn, ms) => {
      timers.push({ at: t + ms, fn, id: ++id })
      return id
    },
    clearTimeout: (h) => {
      const i = timers.findIndex((x) => x.id === h)
      if (i >= 0) timers.splice(i, 1)
    },
  }
  const advance = (ms: number) => {
    t += ms
    for (;;) {
      timers.sort((a, b) => a.at - b.at)
      const next = timers[0]
      if (!next || next.at > t) break
      timers.shift()
      next.fn()
    }
  }
  return { clock, advance }
}

describe('cadence', () => {
  test('first message passes, the rest wait for the window and only the latest is emitted', () => {
    const { clock, advance } = fakeClock()
    const out: number[] = []
    const c = cadence<number>((v) => out.push(v), 4_000, undefined, clock)
    c.push(1)
    expect(out).toEqual([1])
    for (let i = 2; i <= 40; i++) {
      advance(100)
      c.push(i)
    }
    expect(out).toEqual([1])
    advance(4_000)
    expect(out).toEqual([1, 40])
    // A quiet stretch: the next message passes at once again.
    advance(10_000)
    c.push(41)
    expect(out).toEqual([1, 40, 41])
  })

  test('never more than one emit per window under a steady per-tick stream', () => {
    const { clock, advance } = fakeClock()
    const at: number[] = []
    const c = cadence<number>(() => at.push(clock.now()), 3_000, undefined, clock)
    for (let i = 0; i < 300; i++) {
      c.push(i)
      advance(100)
    }
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(3_000)
    expect(at.length).toBeGreaterThanOrEqual(9)
  })

  test('keyed: keeps the latest per key in first-seen order (a finished bar keeps its close)', () => {
    const { clock, advance } = fakeClock()
    const out: { t: number; c: number }[] = []
    const c = cadence<{ t: number; c: number }>((v) => out.push(v), 4_000, (v) => v.t, clock)
    c.push({ t: 1, c: 10 })
    c.push({ t: 1, c: 11 })
    c.push({ t: 1, c: 12 })
    c.push({ t: 2, c: 20 })
    c.push({ t: 2, c: 21 })
    advance(4_000)
    expect(out).toEqual([{ t: 1, c: 10 }, { t: 1, c: 12 }, { t: 2, c: 21 }])
  })

  test('cancel drops held messages', () => {
    const { clock, advance } = fakeClock()
    const out: number[] = []
    const c = cadence<number>((v) => out.push(v), 4_000, undefined, clock)
    c.push(1)
    c.push(2)
    c.cancel()
    advance(10_000)
    expect(out).toEqual([1])
  })
})
