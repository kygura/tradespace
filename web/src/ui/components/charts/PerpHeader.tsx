import { fundingAprPct, hlOiCapped, hlPredicted, predictedAprPct, type Market } from '../../../lib/hl'
import { useVisiblePoll } from '../../../lib/hooks'
import { pct, px, usdCompact } from '../../../lib/num'
import { Badge } from '../Badge'
import { HowToRead, type Term } from '../HowToRead'
import { StatCell } from '../StatCell'

// Ported from hypertrade (src/ui/components/market/PerpPanels.tsx PerpHeader and FundingPanel), trimmed to one row:
// mark, oracle and premium, funding as a yearly rate, open interest, and the next funding Hyperliquid predicts on each
// venue it tracks. Straight from Hyperliquid in the browser: the markets row Today already reads every 30 s
// (metaAndAssetCtxs), predictedFundings and perpsAtOpenInterestCap each at most once a minute.

const VENUE: Record<string, string> = { HlPerp: 'Hyperliquid', BinPerp: 'Binance', BybitPerp: 'Bybit' }

const TERMS: readonly Term[] = [
  ['Mark', 'The price Hyperliquid uses for margin and liquidations, with its change over 24 hours.'],
  ['Oracle · premium', 'Oracle is Hyperliquid’s reference spot price. Premium is how far the perp trades from it, in basis points (1 bp = 0.01%); above zero the perp is rich to spot.'],
  ['Funding', 'The current hourly rate held for a year (× 8,760). Positive means longs pay shorts.'],
  ['Open interest', 'Dollar value of all open contracts on Hyperliquid.'],
  ['Predicted', 'The next funding Hyperliquid predicts for each venue it tracks, scaled to a year by that venue’s settlement interval so they compare. Venues that disagree on the sign show where the crowd differs.'],
  ['At OI cap', 'Hyperliquid reports the perp at its open-interest cap: new positions can only reduce.'],
]

const bp = (frac: number | null) => (frac == null ? '—' : `${frac > 0 ? '+' : frac < 0 ? '−' : ''}${Math.abs(frac * 1e4).toFixed(1)} bp`)

export function PerpHeader({ coin, market }: { coin: string; market: Market | null }) {
  const predicted = useVisiblePoll(() => hlPredicted(coin), 60_000, [coin])
  const capped = useVisiblePoll(() => hlOiCapped(), 60_000)
  const atCap = capped.data?.includes(coin) ?? false
  const venues = (predicted.data ?? []).slice().sort((a, b) => (a.venue === 'HlPerp' ? -1 : b.venue === 'HlPerp' ? 1 : a.venue.localeCompare(b.venue)))
  return (
    <div className="border-b border-border">
      <div className="flex flex-wrap items-start gap-x-5 gap-y-2 px-[var(--panel-pad)] py-2 text-sm">
        <StatCell label="Mark">
          {market ? (
            <>
              {px(market.mark)} <span className={market.changePct >= 0 ? 'text-green-text' : 'text-red-text'}>{pct(market.changePct)}</span>
            </>
          ) : (
            '—'
          )}
        </StatCell>
        <StatCell label="Oracle · premium">{market ? `${px(market.oracle)} · ${bp(market.premium)}` : '—'}</StatCell>
        <StatCell label="Funding" className={market && market.funding < 0 ? 'text-red-text' : 'text-text-primary'}>
          {market ? `${pct(fundingAprPct(market.funding), 1)} APR` : '—'}
        </StatCell>
        <StatCell label="Open interest">{market ? usdCompact(market.oiUsd) : '—'}</StatCell>
        <StatCell label="Predicted funding">
          {venues.length ? (
            <span className="inline-flex flex-wrap gap-x-3">
              {venues.map((v) => (
                <span key={v.venue} className="whitespace-nowrap">
                  <span className="text-text-secondary">{VENUE[v.venue] ?? v.venue} </span>
                  <span className={v.rate < 0 ? 'text-red-text' : undefined}>{pct(predictedAprPct(v), 1)}</span>
                  <span className="text-text-secondary">/{v.intervalHours}h</span>
                </span>
              ))}
            </span>
          ) : predicted.loading ? (
            '…'
          ) : (
            '—'
          )}
        </StatCell>
        <span className="ml-auto flex items-center gap-1.5 self-center">
          {atCap && <Badge tone="amber">At OI cap</Badge>}
          <span className="src-tag src-tag--hl" title="metaAndAssetCtxs, predictedFundings and perpsAtOpenInterestCap from Hyperliquid’s public API">
            Hyperliquid
          </span>
        </span>
      </div>
      <HowToRead className="px-[var(--panel-pad)] py-1.5 border-t border-border" terms={TERMS}>
        {coin} on Hyperliquid: how far the perp trades from spot, who pays to hold, how much is open, and what each venue will charge next.
      </HowToRead>
    </div>
  )
}
