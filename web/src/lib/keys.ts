// The keyboard: keys only open, move and focus. None places, closes or cancels anything. Pure.

export type KeyAction = { do: 'find' } | { do: 'help' } | { do: 'page'; n: number } | { do: 'plan' } | { do: 'last-coin' }

export interface KeyPress {
  key: string
  code?: string
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  repeat?: boolean
}

/** What a press means, or null. `typing` is a field with the cursor in it, `dialog` anything open over the page. */
export function keyAction(e: KeyPress, at: { typing: boolean; dialog: boolean }): KeyAction | null {
  if (at.dialog || e.repeat) return null
  if ((e.ctrlKey || e.metaKey) && !e.altKey) return e.key.toLowerCase() === 'k' ? { do: 'find' } : null
  if (at.typing || e.ctrlKey || e.metaKey || e.altKey) return null
  if (e.key === '?') return { do: 'help' }
  if (/^[1-5]$/.test(e.key)) return { do: 'page', n: Number(e.key) }
  if (e.key.toLowerCase() === 'n') return { do: 'plan' }
  // The key left of 1: it writes something else, or nothing yet, on many keyboards.
  if (e.key === '`' || e.code === 'Backquote') return { do: 'last-coin' }
  return null
}

export const KEYS: readonly [string, string][] = [
  ['Ctrl K', 'Find a coin, a page or a command'],
  ['1 to 5', 'Trade, Today, Research, Journal, Agents'],
  ['N', 'Start a ticket'],
  ['Key left of 1', 'Back to the last coin'],
  ['?', 'This list'],
  ['Esc', 'Close what is open'],
]
