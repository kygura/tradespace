import { useEffect, useRef } from 'react'
import { cadence, PRICE_CADENCE_MS } from './ease'
import { HlSocket, keyOf, type HlSub } from './hl-ws'

// Ported from hypertrade (src/ui/lib/hlWs.ts). The socket client lives in
// hl-ws.ts; this file is the React adapter around one shared browser
// connection. The connection closes while the tab is hidden and reopens,
// replaying its subscriptions, when it is shown again.
export { type HlSub, type WsCandle } from './hl-ws'

/** The tab's one connection. */
export const hlSocket = new HlSocket()

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => (document.visibilityState === 'hidden' ? hlSocket.suspend() : hlSocket.resume()))
}

export interface SubscriptionOptions<T> {
  /** At most one handler call per this many ms (calm desk: prices never move per tick). Default PRICE_CADENCE_MS; 0 = every message. */
  everyMs?: number
  /** Messages with the same key replace each other inside a window; distinct keys are all delivered, in order. */
  keyOf?: (data: T) => unknown
}

/**
 * Subscribe while mounted; `sub` null pauses. The handler may change freely. Messages reach the handler on the desk's
 * price cadence (lib/ease.ts `cadence`): the first at once, then the latest per key once every `everyMs`.
 */
export function useHlSubscription<T>(sub: HlSub | null, handler: (data: T) => void, opts: SubscriptionOptions<T> = {}) {
  const ref = useRef(handler)
  ref.current = handler
  const keyRef = useRef(opts.keyOf)
  keyRef.current = opts.keyOf
  const everyMs = opts.everyMs ?? PRICE_CADENCE_MS
  const key = sub ? keyOf(sub) : null
  useEffect(() => {
    if (!sub) return
    const deliver = (d: T) => ref.current(d)
    const gate = everyMs > 0 ? cadence<T>(deliver, everyMs, (d) => (keyRef.current ? keyRef.current(d) : 0)) : null
    const off = hlSocket.subscribe(sub, (d) => (gate ? gate.push(d as T) : deliver(d as T)))
    return () => {
      off()
      gate?.cancel()
    }
    // key captures sub's identity
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, everyMs])
}

/** Called after the socket comes back from a drop. */
export function useHlReconnect(cb: () => void) {
  const ref = useRef(cb)
  ref.current = cb
  useEffect(() => hlSocket.onReconnect(() => ref.current()), [])
}
