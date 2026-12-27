// What the desk asked the Claude routine (src/ask): with no API key, or no credits left on it, the server starts the
// routine and the page waits for the answer here. One
// waiter for every page that asks. It takes minutes, not seconds: the page says so, and the server keeps the question, so
// leaving the page loses nothing. A question that is never answered comes back failed from the server.
import { useEffect, useRef } from 'react'
import type { AskView } from '../../../src/ask/service.ts'
import { api, ApiError } from './api'

export type { AskView } from '../../../src/ask/service.ts'

/** What a page says while it waits. */
export const ASK_RUNNING = 'This takes a few minutes. You can leave the page; the answer is kept.'

/** Often while an answer is likely, then less. */
export const askPollMs = (waitedMs: number) => (waitedMs < 4 * 60_000 ? 5_000 : 15_000)

export const getAsk = (id: string) => api<{ ask: AskView }>(`/api/asks/${encodeURIComponent(id)}`).then((r) => r.ask)

/** Waits until the question is answered or failed. A read that fails is tried again; only a question the desk no longer
 * has ends the wait early. Rejects when `signal` stops it. */
export async function waitForAsk(id: string, signal?: AbortSignal, read = getAsk, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<AskView> {
  const from = Date.now()
  for (;;) {
    await sleep(askPollMs(Date.now() - from))
    signal?.throwIfAborted()
    // In a background tab nothing is read; it catches up when the tab is looked at again.
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') continue
    try {
      const a = await read(id)
      signal?.throwIfAborted()
      if (a.state !== 'running') return a
    } catch (e) {
      if (signal?.aborted || (e instanceof ApiError && (e.status === 404 || e.status === 401))) throw e
    }
  }
}

/** Calls `done` once when a running question settles, or when the desk no longer has it. */
export function useAskDone(ask: Pick<AskView, 'id' | 'state'> | null | undefined, done: (a: AskView | null) => void): void {
  const fn = useRef(done)
  fn.current = done
  const id = ask?.state === 'running' ? ask.id : null
  useEffect(() => {
    if (!id) return
    const stop = new AbortController()
    waitForAsk(id, stop.signal).then(
      (a) => fn.current(a),
      () => void (stop.signal.aborted || fn.current(null)),
    )
    return () => stop.abort()
  }, [id])
}
