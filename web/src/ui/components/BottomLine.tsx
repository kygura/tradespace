import { Link } from 'react-router'
import { useCoins } from '../../lib/coins'
import { useDesk } from '../../lib/desk'
import { useMarkets } from '../../lib/hooks'
import { pct, px, signClass } from '../../lib/num'
import { tradePath } from '../../lib/trade'

/** The last line of the window: whether the desk answers, and every coin's price. It doesn't scroll by itself. */
export function BottomLine() {
  const { stateError } = useDesk()
  const { coins } = useCoins()
  const markets = useMarkets()
  const by = new Map((markets.data ?? []).map((m) => [m.coin, m]))
  return (
    <footer className="app-foot">
      <span role="status" className={stateError || markets.error ? 'text-amber' : undefined}>
        {stateError ? 'The desk isn’t answering' : markets.error ? 'Prices aren’t arriving' : 'Up to date'}
      </span>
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
    </footer>
  )
}
