import { useRef, useState } from 'react'
import { DataTable, EasedNumber, ErrorBlock, Sheet, SkeletonRows, type Column } from '..'
import { fundingAprPct, type Market } from '../../../lib/hl'
import { type Loaded } from '../../../lib/hooks'
import { pct, signClass, usdCompact } from '../../../lib/num'
import type { useCoins } from '../../../lib/coins'

type Coins = ReturnType<typeof useCoins>

/** His coins with their prices, and a search over everything Hyperliquid lists. Picking one opens it on the chart. */
export function Markets({ markets, coins, coin, onPick }: { markets: Loaded<Market[]>; coins: Coins; coin: string; onPick: (coin: string) => void }) {
  const [find, setFind] = useState('')
  const want = find.trim().toUpperCase()
  const by = new Map((markets.data ?? []).map((m) => [m.coin, m]))
  const mine = coins.coins.flatMap((c) => by.get(c) ?? [])
  const rows = want
    ? (markets.data ?? [])
        .filter((m) => m.coin.toUpperCase().includes(want))
        .sort((a, b) => Number(b.coin.toUpperCase().startsWith(want)) - Number(a.coin.toUpperCase().startsWith(want)) || b.volumeUsd - a.volumeUsd)
        .slice(0, 30)
    : mine
  const pick = (c: string) => {
    coins.add(c)
    setFind('')
    onPick(c)
  }
  const cols: Column<Market>[] = [
    {
      key: 'coin',
      label: 'Coin',
      priority: 1,
      sortValue: (m) => m.coin,
      render: (m) => (
        <span className="inline-flex items-center gap-1">
          <span className="font-semibold text-text-primary">{m.coin}</span>
          {coins.added(m.coin) && !want && (
            <button
              type="button"
              className="row-x"
              aria-label={`Remove ${m.coin} from the list`}
              title="Remove from the list"
              onClick={(e) => {
                e.stopPropagation()
                coins.remove(m.coin)
              }}
            >
              Remove
            </button>
          )}
        </span>
      ),
    },
    { key: 'px', label: 'Price', priority: 1, align: 'right', sortValue: (m) => m.mark, render: (m) => <EasedNumber value={m.mark} />, list: 'end' },
    { key: 'chg', label: '24h', priority: 1, align: 'right', sortValue: (m) => m.changePct, render: (m) => <span className={signClass(m.changePct)}>{pct(m.changePct)}</span>, list: 'end' },
    { key: 'fund', label: 'Funding', priority: 1, align: 'right', sortValue: (m) => m.funding, render: (m) => <span className={signClass(m.funding)}>{pct(fundingAprPct(m.funding), 1)}</span> },
    { key: 'vol', label: 'Volume', priority: 1, align: 'right', sortValue: (m) => m.volumeUsd, render: (m) => usdCompact(m.volumeUsd) },
  ]
  return (
    <div className="flex flex-col min-h-0 flex-1">
      <form
        className="p-2 border-b border-border"
        onSubmit={(e) => {
          e.preventDefault()
          if (rows[0]) pick(rows[0].coin)
          else if (want) pick(want)
        }}
      >
        <input className="w-full" aria-label="Find a market" placeholder="Find a market" value={find} onChange={(e) => setFind(e.target.value)} autoComplete="off" spellCheck={false} />
      </form>
      <div className="min-h-0 overflow-y-auto">
        {markets.error && markets.data && <ErrorBlock since={markets.readAt} message={markets.error} onRetry={markets.refetch} />}
        {rows.length ? (
          <DataTable columns={cols} rows={rows} rowKey={(m) => m.coin} sortable onRowClick={(m) => pick(m.coin)} isSelected={(m) => m.coin === coin} />
        ) : markets.loading ? (
          <SkeletonRows rows={5} />
        ) : !markets.data ? (
          <ErrorBlock message={markets.error ?? 'Hyperliquid isn’t answering right now.'} onRetry={markets.refetch} />
        ) : want ? (
          <p className="m-0 p-[var(--panel-pad)] text-sm text-text-secondary">
            Hyperliquid lists no {want}.{' '}
            <button type="button" className="link-btn" onClick={() => pick(want)}>
              Plan it without a chart
            </button>
          </p>
        ) : null}
      </div>
    </div>
  )
}

/** The coin on the chart; pressing it opens the markets. */
export function CoinPicker(props: { markets: Loaded<Market[]>; coins: Coins; coin: string; onPick: (coin: string) => void }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const market = props.markets.data?.find((m) => m.coin === props.coin)
  return (
    <>
      <button ref={button} type="button" className="coin-pick" aria-haspopup="dialog" aria-expanded={open} aria-label={`${props.coin}. Pick another market`} onClick={() => setOpen(true)}>
        <b>
          {props.coin} <span className="chev" aria-hidden="true" />
        </b>
        <small>{market ? `Up to ${market.maxLeverage}x` : 'Perpetual'}</small>
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} anchor={button} label="Markets" width={440}>
        <div className="flex flex-col max-h-[70dvh]">
          <Markets
            {...props}
            onPick={(c) => {
              setOpen(false)
              props.onPick(c)
            }}
          />
        </div>
      </Sheet>
    </>
  )
}
