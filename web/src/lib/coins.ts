// His coins: the desk's own list and the ones he added, kept in this browser.
import { useMemo } from 'react'
import { useSaved } from './saved'
import { UNIVERSE } from './research'

const isList = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 60 && v.every((x) => typeof x === 'string')

export function useCoins() {
  const [extra, setExtra] = useSaved<string[]>('coins', [], isList)
  return useMemo(() => {
    const coins = [...UNIVERSE, ...extra.filter((c) => !UNIVERSE.includes(c))]
    return {
      coins,
      added: (c: string) => !UNIVERSE.includes(c) && extra.includes(c),
      add: (c: string) => !coins.includes(c) && setExtra([...extra, c].slice(-30)),
      remove: (c: string) => setExtra(extra.filter((x) => x !== c)),
    }
  }, [extra, setExtra])
}
