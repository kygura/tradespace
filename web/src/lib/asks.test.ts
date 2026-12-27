import { describe, expect, test } from 'bun:test'
import { ApiError } from './api'
import { askPollMs, waitForAsk, type AskView } from './asks'

const view = (state: AskView['state']) => ({ id: 'a1', state }) as AskView
const now = async () => {}

describe('waiting for an answer', () => {
  test('reads until it is settled, past reads that fail', async () => {
    const steps = [() => view('running'), () => { throw new ApiError('down', 500) }, () => view('done')]
    let n = 0
    expect((await waitForAsk('a1', undefined, async () => steps[n++]!(), now)).state).toBe('done')
    expect(n).toBe(3)
  })
  test('ends when the desk no longer has the question, or the page is left', async () => {
    await expect(waitForAsk('a1', undefined, async () => { throw new ApiError('gone', 404) }, now)).rejects.toThrow('gone')
    const stop = new AbortController()
    stop.abort()
    await expect(waitForAsk('a1', stop.signal, async () => view('running'), now)).rejects.toThrow()
  })
  test('asks less often as it drags on', () => {
    expect(askPollMs(0)).toBe(5_000)
    expect(askPollMs(5 * 60_000)).toBe(15_000)
  })
})
