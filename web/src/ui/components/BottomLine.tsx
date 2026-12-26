import { Link } from 'react-router'
import { useCoins } from '../../lib/coins'
import { useDesk } from '../../lib/desk'
import { useMarkets } from '../../lib/hooks'
import { pct, px, signClass } from '../../lib/num'
import { tradePath } from '../../lib/trade'

/** Every coin's price. The theme shows it in the menu bar or in the bottom line, never both, and it doesn't scroll by itself. */
export function Prices() {
  const { coins } = useCoins()
  const markets = useMarkets()
  const by = new Map((markets.data ?? []).map((m) => [m.coin, m]))
  return (
    <div className="prices">
      {coins.flatMap((c) => {
        const m = by.get(c)
        return m
          ? [
              <Link key={c} to={tradePath(c)}>
                {c} <b>{px(m.mark)}</b> <span className={signClass(m.changePct)}>{pct(m.changePct)}</span>
              </Link>,
            ]
          : []
      })}
    </div>
  )
}

/** The last line of the window: whether the desk answers, and the prices. */
export function BottomLine() {
  const { stateError } = useDesk()
  const markets = useMarkets()
  return (
    <footer className="app-foot">
      <span role="status" className={stateError || markets.error ? 'text-amber' : undefined}>
        {stateError ? 'The desk isn’t answering' : markets.error ? 'Prices aren’t arriving' : 'Up to date'}
      </span>
      <Prices />
    </footer>
  )
}
