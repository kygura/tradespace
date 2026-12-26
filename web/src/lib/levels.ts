import { levelsApi, type ChartLevelsView } from './api'
import { live } from './live'
import { isXyz, pairOf } from './markets'

/** What the desk has on a market. The desk writes a stock with its exchange's prefix or by its ticker, so both are read. */
export async function readLevels(coin: string, pair = pairOf(coin, live.get().rows)): Promise<ChartLevelsView> {
  if (!isXyz(coin)) return levelsApi.get(coin)
  const [full, short] = await Promise.all([levelsApi.get(coin), levelsApi.get(pair)])
  const known = new Set(full.setups.map((s) => s.id))
  return {
    ...full,
    coin: coin.toUpperCase(),
    setups: [...full.setups, ...short.setups.filter((s) => !known.has(s.id))],
    levels: [...full.levels, ...short.levels.filter((l) => !l.setupId || !known.has(l.setupId))],
    liq: full.liq ?? short.liq,
    stops: full.stops ?? short.stops,
  }
}
