import { useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { DataTable, EasedNumber, ErrorBlock, Segmented, Sheet, SkeletonRows, type Column } from '..'
import type { useCoins } from '../../../lib/coins'
import { rankCoin } from '../../../lib/find'
import { fundingAprPct, type Market } from '../../../lib/hl'
import { opensAt, opensText } from '../../../lib/hours'
import type { Loaded } from '../../../lib/hooks'
import { findMarket, kindOf, nameOf, notOn, tickerOf } from '../../../lib/markets'
import { pct, signClass, usdCompact } from '../../../lib/num'
import { oneOf, useSaved } from '../../../lib/saved'
import type { AcctId } from '../../../lib/types'

type Coins = ReturnType<typeof useCoins>

const TABS = [
  { value: 'yours', label: 'Yours' },
  { value: 'crypto', label: 'Crypto' },
  { value: 'stock', label: 'Stocks and indices', short: 'Stocks' },
  { value: 'commodity', label: 'Commodities' },
] as const
type TabId = (typeof TABS)[number]['value']
const isTab = oneOf(TABS.map((t) => t.value))
/** As many rows as anyone scrolls through; the search has the rest. */
const MOST = 60

interface Props {
  markets: Loaded<Market[]>
  coins: Coins
  coin: string
  account: AcctId
  onPick: (coin: string) => void
  now: number
}

/** His markets and everything Hyperliquid lists, by kind, with a search over all of it. Picking one opens it on the chart. */
export function Markets({ markets, coins, coin, account, onPick }: Props) {
  const [find, setFind] = useState('')
  const [tab, setTab] = useSaved<TabId>('markets.tab', 'yours', isTab)
  const [at, setAt] = useState<string | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const want = find.trim()
  const rows = useMemo(() => {
    const all = markets.data ?? []
    const busy = (l: Market[]) => l.sort((a, b) => b.volumeUsd - a.volumeUsd).slice(0, MOST)
    if (want) {
      const found = all.flatMap((m) => {
        const r = rankCoin(m.coin, want)
        return r == null ? [] : [{ m, r }]
      })
      return found.sort((a, b) => a.r - b.r || b.m.volumeUsd - a.m.volumeUsd).slice(0, 30).map((x) => x.m)
    }
    return tab === 'yours' ? coins.coins.flatMap((c) => findMarket(all, c) ?? []) : busy(all.filter((m) => kindOf(m.coin) === tab))
  }, [markets.data, want, tab, coins.coins])
  const on = rows.find((m) => m.coin === at) ?? (want ? rows[0] : undefined)

  // The table can be sorted, so up and down follow the order on screen.
  const keys = (e: KeyboardEvent) => {
    if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || !(e.target instanceof HTMLElement) || e.target.closest('[role=radiogroup], select')) return
    const shown = [...(list.current?.querySelectorAll<HTMLElement>('[data-coin]') ?? [])]
    if (!shown.length) return
    e.preventDefault()
    const i = shown.findIndex((x) => x.dataset.coin === on?.coin)
    const next = shown[e.key === 'ArrowDown' ? (i + 1) % shown.length : (i <= 0 ? shown.length : i) - 1]!
    setAt(next.dataset.coin!)
    next.closest('tr, li')?.scrollIntoView({ block: 'nearest' })
  }
  const cols: Column<Market>[] = [
    {
      key: 'coin',
      label: 'Market',
      priority: 1,
      sortValue: (m) => nameOf(m.coin),
      render: (m) => {
        const kept = coins.coins.includes(m.coin)
        const off = notOn(m.coin, account)
        return (
          <span className="market" data-coin={m.coin}>
            <button
              type="button"
              className="star"
              aria-pressed={kept}
              aria-label={`Keep ${nameOf(m.coin)} in Yours`}
              title={kept ? 'Take out of Yours' : 'Keep in Yours'}
              onClick={(e) => {
                e.stopPropagation()
                coins.keep(m.coin, !kept)
              }}
            >
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                <path d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z" />
              </svg>
            </button>
            <span>
              <b>{nameOf(m.coin)}</b>
              {nameOf(m.coin) !== tickerOf(m.coin) && <small>{tickerOf(m.coin)}</small>}
              {off && <small>Not on {off}</small>}
            </span>
          </span>
        )
      },
    },
    { key: 'px', label: 'Price', priority: 1, align: 'right', sortValue: (m) => m.px, render: (m) => <EasedNumber value={m.px} />, list: 'end' },
    { key: 'chg', label: '24h', priority: 1, align: 'right', sortValue: (m) => m.changePct, render: (m) => <span className={signClass(m.changePct)}>{pct(m.changePct)}</span>, list: 'end' },
    { key: 'vol', label: 'Volume', priority: 1, align: 'right', sortValue: (m) => m.volumeUsd, render: (m) => usdCompact(m.volumeUsd), list: 'hide' },
    { key: 'oi', label: 'Open interest', priority: 1, align: 'right', sortValue: (m) => m.oiUsd, render: (m) => usdCompact(m.oiUsd), list: 'hide' },
    { key: 'fund', label: 'Funding', priority: 1, align: 'right', sortValue: (m) => m.funding, render: (m) => <span className={signClass(m.funding)}>{pct(fundingAprPct(m.funding), 1)}</span>, list: 'hide' },
  ]
  return (
    <div className="flex flex-col min-h-0 flex-1" onKeyDown={keys}>
      <form
        className="p-2 border-b border-border"
        onSubmit={(e) => {
          e.preventDefault()
          if (on) onPick(on.coin)
          else if (want && !rows.length) onPick(want.toUpperCase())
        }}
      >
        <input
          className="w-full"
          aria-label="Find a market"
          placeholder="Find a market"
          value={find}
          onChange={(e) => {
            setFind(e.target.value)
            setAt(null)
            list.current?.scrollTo(0, 0)
          }}
          autoComplete="off"
          spellCheck={false}
        />
        <span className="sr-only" role="status">{at && on ? nameOf(on.coin) : ''}</span>
      </form>
      {!want && (
        <div className="market-tabs">
          <Segmented label="Kind of market" options={TABS} value={tab} onChange={(t) => (setTab(t), setAt(null))} />
        </div>
      )}
      <div ref={list} className="min-h-0 overflow-y-auto">
        {markets.error && markets.data && <ErrorBlock since={markets.readAt} message={markets.error} onRetry={markets.refetch} />}
        {rows.length ? (
          <DataTable columns={cols} rows={rows} rowKey={(m) => m.coin} sortable={!want} onRowClick={(m) => onPick(m.coin)} isSelected={(m) => (on ? m === on : m.coin === coin)} />
        ) : markets.loading ? (
          <SkeletonRows rows={5} />
        ) : !markets.data ? (
          <ErrorBlock message={markets.error ?? 'Hyperliquid isn’t answering right now.'} onRetry={markets.refetch} />
        ) : want ? (
          <p className="m-0 p-[var(--panel-pad)] text-sm text-text-secondary">
            Hyperliquid lists no {want}.{' '}
            <button type="button" className="link-btn" onClick={() => onPick(want.toUpperCase())}>
              Plan it without a chart
            </button>
          </p>
        ) : (
          <p className="m-0 p-[var(--panel-pad)] text-sm text-text-secondary">{tab === 'yours' ? 'Nothing kept here. The star beside a market keeps it.' : 'Hyperliquid isn’t showing these right now.'}</p>
        )}
      </div>
    </div>
  )
}

/** The market on the chart; pressing it opens the others. */
export function CoinPicker(props: Props) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const market = props.markets.data?.find((m) => m.coin === props.coin)
  const opens = opensAt(props.coin, props.now)
  const [name, ticker] = [nameOf(props.coin), tickerOf(props.coin)]
  return (
    <>
      <button ref={button} type="button" className="coin-pick" aria-haspopup="dialog" aria-expanded={open} aria-label={`${name}. Pick another market`} onClick={() => setOpen(true)}>
        <b>
          {name} <span className="chev" aria-hidden="true" />
        </b>
        <small>
          {opens != null ? opensText(opens, props.now) : market ? `${name !== ticker ? `${ticker} up` : 'Up'} to ${market.maxLeverage}x` : ''}
        </small>
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} anchor={button} label="Markets" width={640}>
        <div className="flex flex-col h-[70dvh]">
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
