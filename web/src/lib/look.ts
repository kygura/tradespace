import { useCallback, useSyncExternalStore } from 'react'

// Two choices this browser remembers: the theme (HyperDash, trade.xyz, Muted) and the look (the device's, dark, light).
// The stylesheets hold every value; here is only which are on: data-theme and data-look on <html>. Look is absent while
// following the device. web/index.html sets both before the first paint, with the same keys and values.

export type Theme = 'hyperdash' | 'tradexyz' | 'muted'

export const THEMES: readonly { value: Theme; label: string }[] = [
  { value: 'hyperdash', label: 'HyperDash' },
  { value: 'tradexyz', label: 'trade.xyz' },
  { value: 'muted', label: 'Muted' },
]

export const THEME_KEY = 'tradespace.style'

/** What is saved, as a theme. Before this key there was one for both choices, so a theme saved there still counts; Desk is
 * Muted now. Anything else is the first one. */
export function themeOf(saved: unknown, before?: unknown): Theme {
  const is = (v: unknown) => THEMES.find((t) => t.value === (v === 'desk' ? 'muted' : v))?.value
  return is(saved) ?? is(before) ?? 'hyperdash'
}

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
let theme: Theme = 'hyperdash'

/** The browser's own bar on a phone takes the page's colour. */
function syncBar() {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (meta) meta.content = paint('--color-body', '#141210')
}

function apply(look: Look) {
  current = look
  const root = document.documentElement
  if (look === 'device') root.removeAttribute('data-look')
  else root.setAttribute('data-look', look)
  syncBar()
  listeners.forEach((l) => l())
}

function applyTheme(next: Theme) {
  theme = next
  document.documentElement.setAttribute('data-theme', next)
  syncBar()
  listeners.forEach((l) => l())
}

/** A saved choice, or null where storage is blocked. */
function read(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // blocked storage: the choice lasts for this visit
  }
}

/** Call once before the first render. */
export function initLook() {
  applyTheme(themeOf(read(THEME_KEY), read(LOOK_KEY)))
  apply(lookOf(read(LOOK_KEY)))
  device?.addEventListener('change', () => current === 'device' && apply('device'))
}

const subscribe = (cb: () => void) => {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

/** What is painted now, as one word. Canvas charts key their rebuild on it, since they read colours once. */
export function usePainted(): string {
  return useSyncExternalStore(subscribe, () => `${theme}-${schemeOf(current, device?.matches ?? false)}`, () => 'hyperdash-dark')
}

export function useLook(): [Look, (look: Look) => void] {
  const look = useSyncExternalStore(subscribe, () => current, () => 'device' as const)
  const set = useCallback((next: Look) => {
    save(LOOK_KEY, next)
    apply(next)
  }, [])
  return [look, set]
}

export function useTheme(): [Theme, (theme: Theme) => void] {
  const on = useSyncExternalStore(subscribe, () => theme, () => 'hyperdash' as const)
  const set = useCallback((next: Theme) => {
    save(THEME_KEY, next)
    applyTheme(next)
  }, [])
  return [on, set]
}
