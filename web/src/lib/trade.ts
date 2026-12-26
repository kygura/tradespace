// Getting to Trade from another page: the address of a coin, and what comes along with it.
import type { PriceLevel } from './chart-levels'

export const tradePath = (coin: string) => `/trade/${encodeURIComponent(coin)}`

/** Levels to draw on the chart: a setup, an idea or a trade picked somewhere. */
export interface Pick {
  key: string
  title: string
  lines: PriceLevel[]
}

/** What a link to Trade may carry in the browser's history entry. */
export interface TradeLink {
  pick?: Pick
  /** Open the ticket too, where it is a screen of its own. */
  ticket?: boolean
  /** A price to put in the ticket's entry. */
  price?: number
}
