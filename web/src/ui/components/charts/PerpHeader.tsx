import { useId, type ReactNode } from 'react'
import { fundingIn } from '../../../lib/depth'
import { fundingAprPct, hlOiCapped, hlPredicted, predictedAprPct, type Market } from '../../../lib/hl'
import { useVisiblePoll } from '../../../lib/hooks'
import { isXyz, nameOf, notOn } from '../../../lib/markets'
import { bp, pct, px, usdCompact } from '../../../lib/num'
import { useSaved } from '../../../lib/saved'
import { EasedNumber } from '../EasedNumber'
import type { AcctId } from '../../../lib/types'
import { Tag } from '../Tag'
import { HowToRead, type Term } from '../HowToRead'

// The strip over the chart: the coin (its picker is `children`), its price, and a row of small figures. A second row
// opens under it with the mark, the oracle and the other venues. Straight from Hyperliquid in the browser: the market
// streams (lib/live.ts), predictedFundings and
// perpsAtOpenInterestCap each at most once a minute.

const VENUE: Record<string, string> = { BinPerp: 'Binance', BybitPerp: 'Bybit' }

const TERMS: readonly Term[] = [
  ['Price', 'Halfway between the best bid and the best ask. The chart, the levels, the book and the ticket show the same one. The change is over 24 hours.'],
  ['Mark, oracle', 'The mark is what Hyperliquid works out margin and liquidations with. The oracle is the spot price it follows.'],
  ['Volume, open interest', 'Dollars traded on Hyperliquid in the last 24 hours, and the dollar value of all open contracts there.'],
  ['Funding', 'The current hourly rate held for a year (× 8,760). Positive means longs pay shorts. It is paid every full hour; the minutes say how long until the next one.'],
  ['Premium', 'How far the perp trades from Hyperliquid’s reference spot price, in basis points (1 bp = 0.01%). Above zero the perp is rich to spot.'],
  ['Binance, Bybit', 'The next funding Hyperliquid predicts there, scaled to a year by that venue’s settlement interval so they compare.'],
  ['Opens', 'When the stock exchange or the futures market behind this perp opens again, on your clock. The perp trades on until then, with nothing outside to follow. Those hours are shaded on the chart.'],
  ['At OI cap', 'Hyperliquid reports the perp at its open-interest cap: new positions can only reduce.'],
]

function Stat({ label, tone, children, wide = false, phone = false }: { label: ReactNode; tone?: string; children: ReactNode; /** Left out of the first row on a phone. */ wide?: boolean; /** Only on a phone. */ phone?: boolean }) {
  return (
    <div className={`stat ${wide ? 'stat--wide' : ''} ${phone ? 'lg:hidden' : ''}`}>
      <dt>{label}</dt>
      <dd className={tone}>{children}</dd>
    </div>
  )
}

const isBool = (v: unknown): v is boolean => typeof v === 'boolean'

export function PerpHeader({ coin, market, account, now, children }: { coin: string; market: Market | null; account: AcctId; now: number; children?: ReactNode }) {
  const predicted = useVisiblePoll(() => hlPredicted(coin), 60_000, [coin])
  const capped = useVisiblePoll(() => hlOiCapped(isXyz(coin) ? 'xyz' : undefined), 60_000, [isXyz(coin)])
  const [more, setMore] = useSaved('trade.more', false, isBool)
  const id = useId()
  const off = notOn(coin, account)
  const sign = (x: number) => (x < 0 ? 'text-red-text' : 'text-green-text')
  const change = market ? pct(market.changePct) : '—'
  const oi = market ? usdCompact(market.oiUsd) : '—'
  return (
    <>
      <div className="stats">
        {children}
        <span className="stats-price">
          <EasedNumber value={market?.px} />
          {market && <small className={sign(market.changePct)}>{change}</small>}
        </span>
        {capped.data?.includes(coin) && <Tag tone="amber">At OI cap</Tag>}
        {off && (
          <span className="max-lg:hidden">
            <Tag tone="gray">Not on {off}</Tag>
          </span>
        )}
        <dl className="stats-row">
          <Stat label="24 hours" wide tone={market ? sign(market.changePct) : undefined}>
            {change}
          </Stat>
          <Stat label="Volume">{market ? usdCompact(market.volumeUsd) : '—'}</Stat>
          <Stat label="Open interest" wide>
            {oi}
          </Stat>
          <Stat label={<>Funding<span className="max-lg:hidden"> in {fundingIn(now)} min</span></>} tone={market ? sign(market.funding) : undefined}>
            {market ? pct(fundingAprPct(market.funding), 1) : '—'}
            {market && <span className="max-lg:hidden"> a year</span>}
          </Stat>
        </dl>
        <span className="stats-help">
          <button type="button" className="app-nav-link" aria-expanded={more} aria-controls={id} onClick={() => setMore(!more)}>
            <span className="max-lg:sr-only">{more ? 'Less' : 'More'}</span> <span className="chev" aria-hidden="true" />
          </button>
          <span className="max-lg:hidden">
            <HowToRead inline icon terms={TERMS}>
              {market ? px(market.oracle) : '—'} is {nameOf(coin)}’s reference spot price right now.
            </HowToRead>
          </span>
        </span>
      </div>
      {more && (
        <dl id={id} className="stats-more">
          <Stat label="Mark">{px(market?.mark)}</Stat>
          <Stat label="Oracle">{px(market?.oracle)}</Stat>
          <Stat label="Premium">{market ? bp(market.premium) : '—'}</Stat>
          <Stat label="Open interest" phone>
            {oi}
          </Stat>
          <Stat label="Funding in" phone>
            {fundingIn(now)} min
          </Stat>
          {(predicted.data ?? [])
            .filter((v) => VENUE[v.venue])
            .map((v) => (
              <Stat key={v.venue} label={`${VENUE[v.venue]} next`} tone={sign(v.rate)}>
                {pct(predictedAprPct(v), 1)}
              </Stat>
            ))}
        </dl>
      )}
    </>
  )
}
