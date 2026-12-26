import type { ReactNode } from 'react'
import { fundingAprPct, hlOiCapped, hlPredicted, predictedAprPct, type Market } from '../../../lib/hl'
import { useVisiblePoll } from '../../../lib/hooks'
import { bp, pct, px, usdCompact } from '../../../lib/num'
import { EasedNumber } from '../EasedNumber'
import { Tag } from '../Tag'
import { HowToRead, type Term } from '../HowToRead'

// The strip over the chart: the coin (its picker is `children`), its price, and a row of small figures. Straight from
// Hyperliquid in the browser: the markets row read every 30 s (metaAndAssetCtxs), predictedFundings and
// perpsAtOpenInterestCap each at most once a minute.

const VENUE: Record<string, string> = { BinPerp: 'Binance', BybitPerp: 'Bybit' }

const TERMS: readonly Term[] = [
  ['Price', 'Hyperliquid’s mark: the price it uses for margin and liquidations. The change is over 24 hours.'],
  ['Volume, open interest', 'Dollars traded on Hyperliquid in the last 24 hours, and the dollar value of all open contracts there.'],
  ['Funding', 'The current hourly rate held for a year (× 8,760). Positive means longs pay shorts.'],
  ['Premium', 'How far the perp trades from Hyperliquid’s reference spot price, in basis points (1 bp = 0.01%). Above zero the perp is rich to spot.'],
  ['Binance, Bybit', 'The next funding Hyperliquid predicts there, scaled to a year by that venue’s settlement interval so they compare.'],
  ['At OI cap', 'Hyperliquid reports the perp at its open-interest cap: new positions can only reduce.'],
]

function Stat({ label, tone, children, wide = false }: { label: string; tone?: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className={wide ? 'stat stat--wide' : 'stat'}>
      <dt>{label}</dt>
      <dd className={tone}>{children}</dd>
    </div>
  )
}

export function PerpHeader({ coin, market, children }: { coin: string; market: Market | null; children?: ReactNode }) {
  const predicted = useVisiblePoll(() => hlPredicted(coin), 60_000, [coin])
  const capped = useVisiblePoll(() => hlOiCapped(), 60_000)
  const sign = (x: number) => (x < 0 ? 'text-red-text' : 'text-green-text')
  return (
    <div className="stats">
      {children}
      <span className="stats-price">
        <EasedNumber value={market?.mark} />
        {market && <small className={sign(market.changePct)}>{pct(market.changePct)}</small>}
      </span>
      {capped.data?.includes(coin) && <Tag tone="amber">At OI cap</Tag>}
      <dl className="stats-row">
        <Stat label="24 hours" wide tone={market ? sign(market.changePct) : undefined}>
          {market ? pct(market.changePct) : '—'}
        </Stat>
        <Stat label="Volume">{market ? usdCompact(market.volumeUsd) : '—'}</Stat>
        <Stat label="Open interest" wide>
          {market ? usdCompact(market.oiUsd) : '—'}
        </Stat>
        <Stat label="Funding" tone={market ? sign(market.funding) : undefined}>
          {market ? `${pct(fundingAprPct(market.funding), 1)} a year` : '—'}
        </Stat>
        <Stat label="Premium" wide>
          {market ? bp(market.premium) : '—'}
        </Stat>
        {(predicted.data ?? [])
          .filter((v) => VENUE[v.venue])
          .map((v) => (
            <Stat key={v.venue} label={`${VENUE[v.venue]} next`} wide tone={sign(v.rate)}>
              {pct(predictedAprPct(v), 1)}
            </Stat>
          ))}
      </dl>
      <span className="stats-help">
        <HowToRead inline icon terms={TERMS}>
          {market ? px(market.oracle) : '—'} is {coin}’s reference spot price right now.
        </HowToRead>
      </span>
    </div>
  )
}
