import { useSyncExternalStore } from 'react'

// The one quiet notice: "Copied", "Plan deleted". One at a time, a new one takes the place of the last. It carries no
// count and makes no sound, and anything that needs an answer stays in the page instead.

export const SAID_MS = 4_000

let text = ''
let timer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<() => void>()
const set = (next: string) => {
  text = next
  listeners.forEach((l) => l())
}

export function say(next: string, ms = SAID_MS) {
  clearTimeout(timer)
  set(next)
  timer = setTimeout(() => set(''), ms)
}

export const saidNow = () => text

export function useSaid(): string {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    saidNow,
    () => '',
  )
}

/** Copies and says so. The browser may refuse (no permission, an old phone), and then that is said instead. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    say('Copied')
    return true
  } catch {
    say('Couldn’t copy. Select the text and copy it by hand.', 6_000)
    return false
  }
}
