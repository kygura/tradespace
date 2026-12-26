import { useCallback, useState } from 'react'

// Choices this browser remembers: the timeframe, a dock's tab, a half-written plan. Storage can be blocked or hold
// something old, so a value that doesn't pass `valid` reads as never saved, and saving never throws.

type Valid<T> = (v: unknown) => v is T

const full = (key: string) => `tradespace.${key}`

export function readSaved<T>(key: string, valid: Valid<T>): T | null {
  try {
    const raw = localStorage.getItem(full(key))
    if (raw == null) return null
    let v: unknown = raw
    try {
      v = JSON.parse(raw)
    } catch {
      // saved as a bare word by an earlier version
    }
    return valid(v) ? v : null
  } catch {
    return null
  }
}

export function save(key: string, value: unknown) {
  try {
    if (value == null) localStorage.removeItem(full(key))
    else localStorage.setItem(full(key), JSON.stringify(value))
  } catch {
    // blocked storage: the choice lasts for this visit
  }
}

/** One of a fixed list, for `valid`. */
export const oneOf =
  <T extends string>(list: readonly T[]): Valid<T> =>
  (v): v is T =>
    (list as readonly unknown[]).includes(v)

export function useSaved<T>(key: string, first: T, valid: Valid<T>): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => readSaved(key, valid) ?? first)
  const set = useCallback(
    (v: T) => {
      setValue(() => v)
      save(key, v)
    },
    [key],
  )
  return [value, set]
}

/** A draft kept per coin, with when it was last touched so the page can say how old it is. */
export interface Draft<T> {
  at: string
  data: T
}

const draftKey = (coin: string) => `draft.${coin.toUpperCase()}`

export function readDraft<T>(coin: string, valid: Valid<T>): Draft<T> | null {
  return readSaved(draftKey(coin), (v): v is Draft<T> => {
    const d = v as Draft<unknown> | null
    return typeof d === 'object' && d != null && typeof d.at === 'string' && !Number.isNaN(Date.parse(d.at)) && valid(d.data)
  })
}

/** Keeps the draft; null forgets it. */
export function saveDraft<T>(coin: string, data: T | null, now = Date.now()) {
  save(draftKey(coin), data == null ? null : { at: new Date(now).toISOString(), data })
}
