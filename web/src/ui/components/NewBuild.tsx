import { useEffect, useRef } from 'react'
import { useLocation } from 'react-router'
import { BuildWatch, LOOK_MS, Typed, held, useHold, type Box } from '../../lib/build'
import { useDesk } from '../../lib/desk'

// Moves an open page, or the app on the phone, to a newly published site (lib/build.ts). It draws nothing.

const FIELD = 'input:not([type=button], [type=submit], [type=file]), textarea, select'
/** After a change of page: what the new one was handed (a plan for the ticket) is in place by then. */
const SETTLE_MS = 300
const TRIED = 'tradespace.build'

const typed = new Typed()
const idle = () => navigator.onLine && !held() && !typed.any && !document.querySelector('dialog[open]') && !document.activeElement?.matches(FIELD)

const watch = new BuildWatch({
  read: async () => {
    const r = await fetch('/', { cache: 'no-store' })
    return r.ok ? r.text() : null
  },
  running: () => new Set([...document.querySelectorAll('script[src], link[href]')].map((el) => el.getAttribute('src') ?? el.getAttribute('href')!)),
  idle,
  reload: () => location.reload(),
  now: Date.now,
  tried: {
    get: () => {
      try {
        return JSON.parse(sessionStorage.getItem(TRIED) ?? 'null') as { build: string; at: number } | null
      } catch {
        return null
      }
    },
    set: (v) => {
      try {
        sessionStorage.setItem(TRIED, JSON.stringify(v))
      } catch {
        // blocked storage: it may try again at the next change of page
      }
    },
  },
})

export function NewBuild() {
  const { pathname, state: link } = useLocation()
  const { handoff, state } = useDesk()
  // A plan on its way to a ticket that isn't there yet.
  useHold(!!handoff && !state)

  useEffect(() => {
    const field = (e: Event) => (e.target instanceof Element && e.target.matches(FIELD) ? (e.target as unknown as Box) : null)
    const onFocus = (e: Event) => {
      const el = field(e)
      if (el) typed.focus(el)
    }
    const onInput = (e: Event) => {
      const el = field(e)
      if (el) typed.input(el)
    }
    const onVis = () => document.visibilityState === 'visible' && void watch.front()
    const timer = setInterval(() => document.visibilityState === 'visible' && void watch.look(), LOOK_MS)
    document.addEventListener('focusin', onFocus)
    document.addEventListener('input', onInput, true)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      clearInterval(timer)
      document.removeEventListener('focusin', onFocus)
      document.removeEventListener('input', onInput, true)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [])

  const at = useRef(pathname)
  // "New ticket" and "Write a ticket" open the ticket on the page they lead to.
  const opens = !!(link as { ticket?: boolean } | null)?.ticket
  useEffect(() => {
    if (at.current === pathname) return
    at.current = pathname
    typed.moved()
    if (opens) return
    const t = setTimeout(() => watch.move(), SETTLE_MS)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname])
  return null
}
