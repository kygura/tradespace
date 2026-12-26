import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { Button, ErrorBlock, Panel, SetupsLog, SkeletonRows } from '../components'
import { usePageTitle } from '../components/PageContainer'
import { Tabs } from '../components/Tabs'
import { MarketChart } from '../components/charts/MarketChart'
import { PerpHeader } from '../components/charts/PerpHeader'
import { PlanForm } from '../components/plan/PlanForm'
import { ClosedTable, OpenTable, PlansTable, closedRows, liveRows, rowLines } from '../components/plan/TradeTables'
import { useMinuteNow } from '../components/plan/useMinuteNow'
import { LevelsBook, OrderBook } from '../components/trade/LevelsBook'
import { CoinPicker, Markets } from '../components/trade/Markets'
import { levelsApi } from '../../lib/api'
import { contextLines, entryLines, pickSetup, setupLines, type PriceLevel } from '../../lib/chart-levels'
import { useCoins } from '../../lib/coins'
import { useDesk } from '../../lib/desk'
import { useMarkets, useStoredTf, useVisiblePoll } from '../../lib/hooks'
import { px } from '../../lib/num'
import { oneOf, readSaved, save, useSaved } from '../../lib/saved'
import { tradePath, type Pick, type TradeLink } from '../../lib/trade'
import type { Row } from '../../lib/types'

// Trade: the page the desk opens on. Chart first, markets and levels beside it, the ticket on the right and everything
// that is running docked below. On a wide screen it all fits one window and each tile scrolls by itself; on a phone the
// chart comes first, then the dock, and the ticket is a screen of its own. Nothing here sends an order: the ticket
// writes plans to the journal.

const isCoin = (v: unknown): v is string => typeof v === 'string' && /^[\w:.-]{1,24}$/.test(v)
const DOCK = ['open', 'plans', 'setups', 'closed'] as const
const SIDE = ['levels', 'book'] as const
const NONE: PriceLevel[] = []

export function Trade() {
  const { coin: param } = useParams()
  const navigate = useNavigate()
  const link = useLocation().state as TradeLink | null
  const { state, stateAt, stateError, stateRetrying, refresh } = useDesk()
  const now = useMinuteNow()
  const markets = useMarkets()
  const coins = useCoins()
  const [tf, setTf] = useStoredTf()
  const [dock, setDock] = useSaved<(typeof DOCK)[number]>('trade.dock', 'open', oneOf(DOCK))
  const [side, setSide] = useSaved<(typeof SIDE)[number]>('trade.side', 'levels', oneOf(SIDE))
  const [ticket, setTicket] = useState(!!link?.ticket)
  const [typed, setTyped] = useState<PriceLevel[]>(NONE)
  const [picked, setPicked] = useState<(Pick & { coin: string }) | null>(null)

  const asked = isCoin(param) ? param : (readSaved('trade.coin', isCoin) ?? 'BTC')
  const market = useMemo(() => markets.data?.find((m) => m.coin.toLowerCase() === asked.toLowerCase()) ?? null, [markets.data, asked])
  const coin = market?.coin ?? asked
  usePageTitle(market ? `${coin} ${px(market.mark)}` : coin)
  useEffect(() => save('trade.coin', coin), [coin])

  // Every 5 minutes: the stop map changes every 15, and each read costs the store.
  const levels = useVisiblePoll(() => levelsApi.get(coin), 300_000, [coin])
  const view = levels.data?.coin === coin.toUpperCase() ? levels.data : null

  const go = useCallback((c: string, more?: TradeLink) => navigate(tradePath(c), { state: more ?? null, replace: true }), [navigate])
  const draw = (c: string, p: Pick) => {
    setPicked({ ...p, coin: c })
    if (c !== coin) go(c)
  }

  // One trade's levels at a time: what was picked, else the trade that is on, else the first live setup. What is typed in
  // the ticket goes on top.
  const pick: Pick | null =
    picked?.coin.toUpperCase() === coin.toUpperCase()
      ? picked
      : link?.pick
        ? link.pick
        : (() => {
            const on = state && liveRows(state).find((r) => r.pair === coin)
            if (on) return { key: on.id, title: '', lines: rowLines(on) }
            const id = pickSetup(view, null)
            return id ? { key: id, title: '', lines: setupLines(view, id) } : null
          })()
  const lines = typed.length ? typed : (pick?.lines ?? NONE)
  const context = useMemo(() => contextLines(view), [view])

  const pickCoin = (c: string) => {
    setPicked(null)
    go(c)
  }
  const chartRow = (r: Row) => draw(r.pair, { key: r.id, title: `${r.pair} ${r.side}`, lines: rowLines(r) })
  const planButton = useRef<HTMLDivElement>(null)
  const closeTicket = useCallback(() => {
    setTicket(false)
    planButton.current?.querySelector('button')?.focus()
  }, [])

  const problem = stateError && (stateRetrying ? 'The desk didn’t answer. Trying again in a few seconds.' : stateError)
  const missing = <>{problem ? <ErrorBlock message={problem} onRetry={() => void refresh()} /> : <SkeletonRows rows={4} />}</>

  return (
    <>
      <h1 className="sr-only">Trade {coin}</h1>
      {state && problem && <ErrorBlock since={stateAt} message={problem} onRetry={() => void refresh()} />}
      <div className="trade">
        <Panel className="trade-chart" label="Chart">
          <PerpHeader coin={coin} market={market}>
            <CoinPicker markets={markets} coins={coins} coin={coin} onPick={pickCoin} />
          </PerpHeader>
          <MarketChart fill coin={coin} tf={tf} onTfChange={setTf} lines={lines} context={context} guide={false} />
        </Panel>

        <div className="trade-side">
          <Panel className="trade-markets" label="Markets">
            <Markets markets={markets} coins={coins} coin={coin} onPick={pickCoin} />
          </Panel>
          <Panel label="Levels and order book">
            <Tabs
              label="Levels and order book"
              value={side}
              onChange={setSide}
              tabs={[
                { id: 'levels', label: 'Liquidations', body: () => <LevelsBook coin={coin} view={levels} mark={market?.mark ?? null} /> },
                { id: 'book', label: 'Order book', body: () => <OrderBook coin={coin} /> },
              ]}
            />
          </Panel>
        </div>

        {state ? (
          <PlanForm state={state} now={now} coin={coin} mark={market?.mark ?? null} onCoin={pickCoin} onLines={setTyped} open={ticket} onClose={closeTicket} />
        ) : (
          <Panel className="trade-ticket" label="Ticket">
            {missing}
          </Panel>
        )}

        <Panel className="trade-dock" label="Running">
          <Tabs
            label="Running"
            value={dock}
            onChange={setDock}
            tabs={[
              { id: 'open', label: 'Positions', count: state ? liveRows(state).length : undefined, body: () => (state ? <OpenTable state={state} onChart={chartRow} /> : missing) },
              { id: 'plans', label: 'Plans', count: state?.plans?.filter((p) => p.status !== 'placed').length, body: () => (state ? <PlansTable state={state} now={now} /> : missing) },
              { id: 'setups', label: 'Setups', body: () => <SetupsLog bare chartedId={pick?.key ?? null} onChart={(x) => draw(x.coin, { key: x.id, title: '', lines: entryLines(x) })} /> },
              { id: 'closed', label: 'History', count: state ? closedRows(state).length : undefined, body: () => (state ? <ClosedTable state={state} /> : missing) },
            ]}
          />
        </Panel>
      </div>
      <div ref={planButton} className="trade-bar">
        <Button tier="primary" onClick={() => setTicket(true)}>
          Write a {coin} plan
        </Button>
      </div>
    </>
  )
}
