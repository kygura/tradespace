import { Link } from 'react-router'
import { useCoins } from '../../lib/coins'
import { connection } from '../../lib/connection'
import { useDesk } from '../../lib/desk'
import { useMarkets } from '../../lib/live'
import { tickerOf } from '../../lib/markets'
import { pct, signClass } from '../../lib/num'
import { tradePath } from '../../lib/trade'
import { EasedNumber } from './EasedNumber'

/** Every coin's price. The theme shows it in the menu bar or in the bottom line, never both, and it doesn't scroll by itself. */
export function Prices() {
  const { coins } = useCoins()
  const markets = useMarkets(coins)
  const by = new Map((markets.data ?? []).map((m) => [m.coin, m]))
  return (
    <div className="prices">
      {coins.flatMap((c) => {
        const m = by.get(c)
        return m
          ? [
              <Link key={c} to={tradePath(c)}>
                {tickerOf(c)} <b><EasedNumber value={m.px} /></b> <span className={signClass(m.changePct)}>{pct(m.changePct)}</span>
              </Link>,
            ]
          : []
      })}
    </div>
  )
}

/** The last line of the window: whether the desk answers, and the prices. */
export function BottomLine() {
  const desk = useDesk()
  const markets = useMarkets()
  const { tone, text } = connection(desk, { down: !!markets.error, slow: markets.slow })
  return (
    <footer className="app-foot">
      <span role="status" className={tone === 'ok' ? undefined : 'text-amber'}>
        {text}
      </span>
      <Prices />
    </footer>
  )
}
