// The markets kept in "Yours": the desk's own list, less the ones he took out, and the ones he put in. Kept in this browser.
import { useMemo } from 'react'
import { DESK_LIST } from './markets'
import { readSaved, save, useSaved } from './saved'

const isList = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 60 && v.every((x) => typeof x === 'string')

/** Pure: the list from what was put in and taken out. */
export const yours = (put: readonly string[], out: readonly string[]): string[] => [...DESK_LIST, ...put.filter((c) => !DESK_LIST.includes(c))].filter((c) => !out.includes(c))

export function useCoins() {
  const [put, setPut] = useSaved<string[]>('coins', [], isList)
  const [out, setOut] = useSaved<string[]>('coins.out', [], isList)
  return useMemo(() => {
    const coins = yours(put, out)
    return {
      coins,
      /** Puts a market in Yours or takes it out. */
      keep: (c: string, on: boolean) => {
        const less = (l: string[]) => l.filter((x) => x !== c)
        setOut(on || !DESK_LIST.includes(c) ? less(out) : [...less(out), c])
        setPut(on && !DESK_LIST.includes(c) ? [...less(put), c].slice(-40) : less(put))
      },
    }
  }, [put, out, setPut, setOut])
}

const RECENT = 'coins.recent'
/** The coins opened on Trade, the last one first. */
export const recentCoins = (): string[] => readSaved(RECENT, isList) ?? []
export function noteCoin(coin: string) {
  save(RECENT, [coin, ...recentCoins().filter((c) => c.toUpperCase() !== coin.toUpperCase())].slice(0, 8))
}
