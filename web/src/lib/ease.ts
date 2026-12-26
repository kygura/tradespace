// Calm price motion (docs/calm-desk-spec.md §1, §4). Prices on the desk change every couple of seconds, never per tick, and
// ease into place instead of jumping or flashing. The pure parts (the tween and the cadence gate) are tested in
// ease.test.ts; useEased is the React hook over the tween.
import { useEffect, useRef, useState } from 'react'

/** How often a streamed price may reach the screen: one UI update per window, whatever the feed's tick rate. */
export const PRICE_CADENCE_MS = 2_000

/** Default length of a price easing into its new value. */
export const EASE_MS = 300

/** Ease-out cubic: fast start, soft landing. t is clamped to [0, 1]. */
export function easeOutCubic(t: number): number {
  const x = Math.min(1, Math.max(0, t))
  return 1 - (1 - x) ** 3
}

/**
 * The value shown `elapsed` ms into a tween from `from` to `to` lasting `ms`. Lands exactly on `to` at or after the
 * end; a non-finite end point or a zero length snaps straight to `to`.
 */
export function tween(from: number, to: number, elapsed: number, ms: number): number {
  if (!Number.isFinite(from) || !Number.isFinite(to) || !(ms > 0) || elapsed >= ms) return to
  if (elapsed <= 0) return from
  return from + (to - from) * easeOutCubic(elapsed / ms)
}

/** True when a change is better shown as a snap than a tween: no previous value, or a jump of 50% or more (a new coin). */
export function shouldSnap(from: number, to: number): boolean {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from === to) return true
  const base = Math.max(Math.abs(from), Math.abs(to))
  return base > 0 && Math.abs(to - from) / base >= 0.5
}

export function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

/**
 * `value`, eased over `ms` with requestAnimationFrame each time it changes. Snaps under prefers-reduced-motion, on
 * the first render, and on a jump too large to read as a move (see shouldSnap).
 */
export function useEased(value: number, ms = EASE_MS): number {
  const [shown, setShown] = useState(value)
  const shownRef = useRef(value)

  useEffect(() => {
    const from = shownRef.current
    const snap = (v: number) => {
      shownRef.current = v
      setShown(v)
    }
    if (shouldSnap(from, value) || !(ms > 0) || typeof requestAnimationFrame !== 'function' || prefersReducedMotion()) {
      snap(value)
      return
    }
    let raf = 0
    let start: number | null = null
    const step = (now: number) => {
      start ??= now
      const elapsed = now - start
      snap(tween(from, value, elapsed, ms))
      if (elapsed < ms) raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [value, ms])

  return shown
}

export interface CadenceClock {
  now: () => number
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

const realClock: CadenceClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
}

export interface Cadence<T> {
  /** Offer a message; it reaches `emit` at the next window, replacing any held message with the same key. */
  push: (value: T) => void
  /** Drop held messages and the pending timer. */
  cancel: () => void
}

/**
 * Lets a stream through at most once per `everyMs`. The first message passes at once; later ones are held and the
 * latest per key is emitted, in first-seen order, when the window ends. With the default key every message shares one
 * slot (latest wins); a candle feed keys by bar open time so the closing value of a finished bar is not lost when the
 * next bar starts inside the same window.
 */
export function cadence<T>(emit: (value: T) => void, everyMs: number, keyOf: (value: T) => unknown = () => 0, clock: CadenceClock = realClock): Cadence<T> {
  let last = -Infinity
  let timer: unknown = null
  const held = new Map<unknown, T>()

  const flush = () => {
    timer = null
    last = clock.now()
    const out = [...held.values()]
    held.clear()
    out.forEach(emit)
  }

  return {
    push(value) {
      held.set(keyOf(value), value)
      if (timer != null) return
      const wait = last + everyMs - clock.now()
      if (wait <= 0) flush()
      else timer = clock.setTimeout(flush, wait)
    },
    cancel() {
      if (timer != null) clock.clearTimeout(timer)
      timer = null
      held.clear()
    },
  }
}
