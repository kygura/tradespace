import { useEffect, useRef } from 'react'
import { HlSocket, keyOf, type HlSub } from './hl-ws'

// Ported from hypertrade (src/ui/lib/hlWs.ts). The socket client lives in
// hl-ws.ts; this file is the React adapter around one shared browser
// connection. The connection closes while the tab is hidden and reopens,
// replaying its subscriptions, when it is shown again.
export { type HlSub, type WsCandle } from './hl-ws'

const hlSocket = new HlSocket()

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => (document.visibilityState === 'hidden' ? hlSocket.suspend() : hlSocket.resume()))
}

/** Subscribe while mounted; `sub` null pauses. The handler may change freely. */
export function useHlSubscription<T>(sub: HlSub | null, handler: (data: T) => void) {
  const ref = useRef(handler)
  ref.current = handler
  const key = sub ? keyOf(sub) : null
  useEffect(() => {
    if (!sub) return
    return hlSocket.subscribe(sub, (d) => ref.current(d as T))
    // key captures sub's identity
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
}

/** Called after the socket comes back from a drop. */
export function useHlReconnect(cb: () => void) {
  const ref = useRef(cb)
  ref.current = cb
  useEffect(() => hlSocket.onReconnect(() => ref.current()), [])
}
