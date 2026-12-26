import { describe, expect, test } from 'bun:test'
import { ApiError } from './api'
import { LATE_TEXT, Press } from './press'

const later = <T>() => {
  let done!: (v: T) => void
  let fail!: (e: unknown) => void
  const promise = new Promise<T>((a, b) => ((done = a), (fail = b)))
  return { promise, done, fail }
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

describe('a press', () => {
  test('locks until the answer, so a second press sends nothing', async () => {
    const p = new Press(() => {})
    const a = later<string>()
    let sent = 0
    const run = p.run(() => (sent++, a.promise))
    expect(p.state.phase).toBe('waiting')
    await p.run(() => (sent++, Promise.resolve()))
    expect(sent).toBe(1)
    a.done('Not placed. No stop.')
    await run
    expect(p.locked).toBe(false)
    expect(p.state.message).toBe('Not placed. No stop.')
  })

  test('with no answer it says so and re-reads once, and never sends again', async () => {
    const p = new Press(() => {}, 5)
    const a = later<void>()
    let sent = 0
    let read = 0
    const run = p.run(() => (sent++, a.promise), { recheck: () => read++ })
    await tick(25)
    expect(p.state).toEqual({ phase: 'checking', message: LATE_TEXT })
    expect(p.locked).toBe(true)
    expect([sent, read]).toEqual([1, 1])
    a.done()
    await run
    expect(p.state).toEqual({ phase: 'idle', message: null })
  })

  test('a failed re-read changes nothing', async () => {
    const p = new Press(() => {}, 1)
    const a = later<void>()
    const run = p.run(() => a.promise, { recheck: () => Promise.reject(new Error('x')) })
    await tick(10)
    expect(p.state.phase).toBe('checking')
    a.done()
    await run
  })

  test('a failure says what didn’t happen, in plain words, and unlocks', async () => {
    const p = new Press(() => {})
    await p.run(() => Promise.reject(new ApiError('That plan is already placed.', 409)), { failed: 'Not placed' })
    expect(p.state).toEqual({ phase: 'failed', message: 'Not placed: That plan is already placed.' })
    expect(p.locked).toBe(false)
  })

  test('each press has its own id', async () => {
    const p = new Press(() => {})
    const ids: string[] = []
    const work = async (id: string) => void ids.push(id)
    await p.run(work)
    await p.run(work)
    expect(new Set(ids).size).toBe(2)
  })
})
