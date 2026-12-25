import { useCallback, useSyncExternalStore } from 'react'

// The desk has one look in two schemes. It follows the device unless this browser was told to stay dark or light.
// index.css holds the colours; here is only which scheme is on: data-look on <html>, absent while following the device.
// web/index.html sets the attribute before the first paint, with the same key and values.

export type Look = 'device' | 'dark' | 'light'

export const LOOKS: readonly { value: Look; label: string }[] = [
  { value: 'device', label: 'Device' },
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
]

export const LOOK_KEY = 'tradespace.theme'

/** What is saved, as a look. The three old themes, and anything else, follow the device. */
export function lookOf(saved: unknown): Look {
  return saved === 'dark' || saved === 'light' ? saved : 'device'
}

/** The scheme on screen for a look, given the device's own. */
export function schemeOf(look: Look, deviceDark: boolean): 'dark' | 'light' {
  return look === 'device' ? (deviceDark ? 'dark' : 'light') : look
}

/** A colour token as it is painted now, always rgb(): the raw token is light-dark(), which a canvas can't use. */
export function paint(token: string, fallback: string): string {
  const probe = document.createElement('span')
  probe.style.cssText = `display:none;color:var(${token})`
  document.documentElement.appendChild(probe)
  const v = getComputedStyle(probe).color
  probe.remove()
  return v || fallback
}

const device = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
const listeners = new Set<() => void>()
let current: Look = 'device'

/** The browser's own bar on a phone takes the page's colour. */
function syncBar() {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (meta) meta.content = paint('--color-body', '#121415')
}

function apply(look: Look) {
  current = look
  const root = document.documentElement
  if (look === 'device') root.removeAttribute('data-look')
  else root.setAttribute('data-look', look)
  syncBar()
  listeners.forEach((l) => l())
}

/** Call once before the first render. */
export function initLook() {
  let saved: string | null = null
  try {
    saved = localStorage.getItem(LOOK_KEY)
  } catch {
    // blocked storage: follow the device
  }
  apply(lookOf(saved))
  device?.addEventListener('change', () => current === 'device' && apply('device'))
}

const subscribe = (cb: () => void) => {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

/** 'dark' or 'light' as painted now. Canvas charts key their rebuild on it, since they read colours once. */
export function useScheme(): 'dark' | 'light' {
  return useSyncExternalStore(subscribe, () => schemeOf(current, device?.matches ?? false), () => 'dark')
}

export function useLook(): [Look, (look: Look) => void] {
  const look = useSyncExternalStore(subscribe, () => current, () => 'device' as const)
  const set = useCallback((next: Look) => {
    try {
      localStorage.setItem(LOOK_KEY, next)
    } catch {
      // blocked storage: the choice lasts for this visit
    }
    apply(next)
  }, [])
  return [look, set]
}
