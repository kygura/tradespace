// The site as an app on the phone: the service worker (web/public/sw.js) and Chrome's own offer to install.
import { useSyncExternalStore } from 'react'

/** Chrome's event, which TypeScript's DOM types leave out. It works once. */
interface InstallOffer extends Event {
  prompt(): Promise<unknown>
}

let offer: InstallOffer | null = null
const listeners = new Set<() => void>()
function set(next: InstallOffer | null) {
  offer = next
  listeners.forEach((l) => l())
}

/** Call once before the first render: Chrome makes its offer early, and only once per page. */
export function initInstall(win: Window = window, prod = !!import.meta.env.PROD) {
  win.addEventListener('beforeinstallprompt', (e) => {
    // The account menu offers it instead of Chrome's own bar.
    e.preventDefault()
    set(e as InstallOffer)
  })
  win.addEventListener('appinstalled', () => set(null))
  if (prod) win.navigator.serviceWorker?.register('/sw.js').catch((e: unknown) => console.error('service worker:', e))
}

const subscribe = (cb: () => void) => {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

export function takeOffer(): InstallOffer | null {
  const o = offer
  if (o) set(null)
  return o
}
export const canInstall = () => offer != null

/** Opens Chrome's question, or null while Chrome isn't offering. */
export function useInstall(): (() => void) | null {
  const on = useSyncExternalStore(subscribe, canInstall, () => false)
  return on ? () => void takeOffer()?.prompt() : null
}
