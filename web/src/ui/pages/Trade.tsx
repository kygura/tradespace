import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { Button, EmptyBlock, ErrorBlock, Panel, SetupsLog, SkeletonRows, Tag } from '../components'
import { usePageTitle } from '../components/PageContainer'
import { Tabs } from '../components/Tabs'
import { ChartPanel } from '../components/charts/ChartPanel'
import type { Hands } from '../components/charts/PlanLines'
import type { Fill } from '../components/charts/tradeLayer'
import { PerpHeader } from '../components/charts/PerpHeader'
import { PlanForm, draftWords } from '../components/plan/PlanForm'
import { ClosedTable, OpenTable, PlansTable, SideTag, closedRows, liveRows, openRows, positionOf, rowLines } from '../components/plan/TradeTables'
import { MovePanel, type Moved } from '../components/trade/Manage'
import { RestingList, RunningList, useRunning } from '../components/trade/Running'
import { useEdges } from '../components/trade/Edges'
import { useMinuteNow } from '../components/plan/useMinuteNow'
import { WhileDown, useDown } from '../components/Down'
import { LevelsBook, OrderBook, TradesList } from '../components/trade/LevelsBook'
import { CoinPicker } from '../components/trade/Markets'
import { oldRead } from '../../lib/accountLine'
import { type ChartLevelsView } from '../../lib/api'
import { contextLines, entryLines, pickSetup, setupLines, type PriceLevel } from '../../lib/chart-levels'
import { useHold } from '../../lib/build'
import { noteCoin, useCoins } from '../../lib/coins'
import { INTERVALS } from '../../lib/hl'
import { useDesk } from '../../lib/desk'
import { useMedia, useStoredTf, useVisiblePoll } from '../../lib/hooks'
import { readLevels } from '../../lib/levels'
import { live, useMarkets } from '../../lib/live'
import { findMarket, nameOf, notOn, pairOf } from '../../lib/markets'
import { marketText } from '../../lib/marketText'
import { px } from '../../lib/num'
import { oneOf, readSaved, save, useSaved } from '../../lib/saved'
import { widens } from '../../lib/orders'
import { useProposals } from '../../lib/proposals'
import { nudge, num, type Box } from '../../lib/ticket'
import { tradePath, type Pick, type TradeLink } from '../../lib/trade'
import type { Row, Side } from '../../lib/types'

// Trade: the page the desk opens on. The chart takes what room there is, with the liquidation levels and the order book
// beside it, the ticket on the right and everything that is on docked below. On a wide screen it all fits one window and
// each tile scrolls by itself; on a phone the chart and the levels share the first screen and the ticket slides up under
// the chart. Nothing here sends an order: the ticket writes plans to the journal, and a change to a position or an order
// waits for his OK or is only written down.

const isCoin = (v: unknown): v is string => typeof v === 'string' && /^[\w:.-]{1,24}$/.test(v)
const DOCK = ['open', 'running', 'setups', 'resting', 'plans', 'closed'] as const
const isDock = oneOf(DOCK)
const isTf = oneOf(INTERVALS)
const SIDE = ['levels', 'book', 'trades', 'setups'] as const
const UNIT = ['coin', 'usd'] as const
const NONE: PriceLevel[] = []
const ms = (iso: string | null) => (iso ? Date.parse(iso) : NaN)

export function Trade() {
  const { coin: param } = useParams()
  const navigate = useNavigate()
  const here = useLocation()
  const link = here.state as TradeLink | null
  const [params] = useSearchParams()
  const { account, state, stateAt, stateError, stateRetrying, refresh } = useDesk()
  const now = useMinuteNow()
  const coins = useCoins()
  const [keptTf, keepTf] = useStoredTf()
  const [keptDock, keepDock] = useSaved<(typeof DOCK)[number]>('trade.dock', 'open', oneOf(DOCK))
  // What the address says goes first, then what this browser kept.
  const tfAsked = params.get('tf')
  const dockAsked = params.get('tab')
  const tf = isTf(tfAsked) ? tfAsked : keptTf
  const dock = isDock(dockAsked) ? dockAsked : keptDock
  const [side, setSide] = useSaved<(typeof SIDE)[number]>('trade.side', 'levels', oneOf(SIDE))
  const [unit, setUnit] = useSaved<(typeof UNIT)[number]>('book.unit', 'coin', oneOf(UNIT))
  const [ticket, setTicket] = useState(!!link?.ticket)
  const [typed, setTyped] = useState<PriceLevel[]>(NONE)
  const [full, setFull] = useState(false)
  const [pane, setPane] = useState<'chart' | 'levels'>('chart')
  const [want, setWant] = useState<{ n: number; side?: Side; price?: number | string; box?: Box; focus?: boolean } | null>(null)
  const hands = useRef<Hands | null>(null)
  const [asking, setAsking] = useState<{ box: Box; name: string } | null>(null)
  const [picked, setPicked] = useState<(Pick & { coin: string }) | null>(null)

  const asked = isCoin(param) ? param : (readSaved('trade.coin', isCoin) ?? 'BTC')
  const known = findMarket(live.get().rows, asked)?.coin ?? null
  const markets = useMarkets(known ? [known] : [])
  const market = useMemo(() => findMarket(markets.data, asked), [markets.data, asked])
  const coin = market?.coin ?? asked
  /** As the journal and the ticket write it. */
  const pair = pairOf(coin, markets.data)
  const isHere = (name: string) => (findMarket(markets.data, name)?.coin ?? name) === coin
  usePageTitle(nameOf(coin))
  const settled = !!markets.data || !!markets.error
  useEffect(() => {
    // "SP500" in the address is xyz:SP500 once the markets are read; one market isn't two in the list of recent ones.
    if (!settled) return
    save('trade.coin', coin)
    noteCoin(coin)
  }, [coin, settled])

  // The address always names the coin, the timeframe and the tab, so a copied one opens the same view. Coins are steps
  // that Back returns through; a timeframe or a tab isn't.
  const address = (c: string, t: string = tf, d: string = dock) => {
    const q = new URLSearchParams(params)
    q.set('tf', t)
    q.set('tab', d)
    return { pathname: tradePath(c), search: `?${q}` }
  }
  // The asked-for ticket opens once, not again with every change of the address.
  const kept = link && { ...link, ticket: undefined }
  const whole = isCoin(param) && tfAsked === tf && dockAsked === dock
  useEffect(() => {
    if (!whole) navigate(address(asked), { state: kept, replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [whole])
  const setTf = (t: typeof tf) => {
    keepTf(t)
    navigate(address(coin, t), { state: kept, replace: true })
  }
  const setDock = (d: typeof dock) => {
    keepDock(d)
    navigate(address(coin, tf, d), { state: kept, replace: true })
  }

  // Every 5 minutes: the stop map changes every 15, and each read costs the store.
  const levels = useVisiblePoll(() => readLevels(coin, pair), 300_000, [coin, pair])
  const view = levels.data?.coin === coin.toUpperCase() ? levels.data : null

  const go = (name: string) => {
    const c = findMarket(markets.data, name)?.coin ?? name
    if (c !== coin) navigate(address(c))
  }
  const draw = (c: string, p: Pick) => {
    setPicked({ ...p, coin: c })
    go(c)
  }

  // One trade's levels at a time: what was picked, else the trade that is on, else the first live setup. What is typed in
  // the ticket goes on top.
  const pick: Pick | null =
    picked && isHere(picked.coin)
      ? picked
      : link?.pick
        ? link.pick
        : (() => {
            const on = state && liveRows(state).find((r) => isHere(r.pair))
            if (on) return { key: on.id, title: '', lines: rowLines(on) }
            const id = pickSetup(view, null)
            return id ? { key: id, title: '', lines: setupLines(view, id) } : null
          })()
  const run = useRunning()
  const waiting = (useProposals().data?.items ?? []).filter((p) => p.status === 'pending').length
  const manage = !!run.data
  // The position on show: its stop and target can be taken hold of, and letting go says what that would mean.
  const row = !typed.length && manage ? state?.rows.find((r) => r.id === pick?.key && r.status === 'open' && isHere(r.pair)) : undefined
  const held = row && state && !oldRead(state, row.account, now, row.propr_account) ? positionOf(row, state, coin) : null
  const [moved, setMoved] = useState<Moved & { id: string; dropped?: boolean }>({ id: '' })
  const mine = held && moved.id === held.id ? moved : null
  const at = { stop: num(mine?.stop ?? '') ?? held?.stop ?? null, target: num(mine?.target ?? '') ?? held?.target ?? null }
  const posHands = useRef<Hands | null>(null)
  const before = useRef(moved)
  const moveLine = (box: Box, to: string) => {
    const n = num(to)
    if (!held || n == null) return
    // A stop only gets tighter, so it doesn't go past where it is.
    const price = box === 'stop' && widens(held.side, held.stop, n) ? String(held.stop) : to
    setMoved((m) => ({ ...(m.id === held.id ? m : null), id: held.id, [box === 'stop' ? 'stop' : 'target']: price }))
  }
  posHands.current = held && {
    grab: () => void (before.current = moved),
    move: moveLine,
    step: (box, steps) => {
      const from = box === 'stop' ? at.stop : at.target
      if (from != null) moveLine(box, nudge(from, steps))
    },
    back: () => setMoved(before.current),
    drop: () => setMoved((m) => ({ ...m, dropped: true })),
  }
  const heldLines = useMemo<PriceLevel[] | null>(
    () =>
      held &&
      rowLines({ entry: row!.entry, stop: at.stop, target: at.target }).map((l) => (l.kind === 'entry' ? l : { ...l, box: l.kind === 'stop' ? 'stop' : 'target0', name: l.label, label: `${l.label} of the open ${held.coin} ${held.side}` })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [held?.id, row?.entry, at.stop, at.target],
  )
  const changed = !!held && !!mine?.dropped && (at.stop !== held.stop || at.target !== held.target)
  useHold(changed)
  // While he types a new trade, the one that is on stays on the chart in grey.
  const under = useMemo<PriceLevel[]>(() => {
    const on = typed.length ? state?.rows.find((r) => r.status === 'open' && isHere(r.pair)) : null
    return on ? rowLines(on).map((l) => ({ price: l.price, kind: 'exit' as const, label: `${l.label} of the open position`, tag: `Open ${l.label.toLowerCase()}` })) : NONE
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!typed.length, state?.rows, coin, settled])
  const lines = useMemo(() => (typed.length ? [...typed, ...under] : (heldLines ?? pick?.lines ?? NONE)), [typed, under, heldLines, pick?.lines])
  const context = useMemo(() => contextLines(view), [view])

  const pickCoin = (c: string) => {
    setPicked(null)
    go(c)
  }
  const chartRow = (r: Row) => draw(r.pair, { key: r.id, title: `${r.pair} ${r.side}`, lines: rowLines(r) })
  // Where his own trades on this coin opened and closed.
  const fills = useMemo<Fill[]>(
    () =>
      (state?.rows ?? []).flatMap((r) => {
        if (!isHere(r.pair) || r.status === 'planned' || r.status === 'blocked') return []
        const at = (iso: string | null, price: number | null, buy: boolean) => (price != null && ms(iso) > 0 ? [{ t: ms(iso), price, buy, size: r.size_usd && r.entry ? r.size_usd / r.entry : null }] : [])
        return [...at(r.opened, r.entry, r.side === 'long'), ...at(r.closed, r.exit, r.side === 'short')]
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state?.rows, coin, settled],
  )
  // Under 1024 px the ticket is a sheet, so a side or a price pressed on the page brings it up.
  const ask = (w: { side?: Side; price?: number | string; box?: Box; focus?: boolean }) => {
    setWant((old) => ({ ...w, n: (old?.n ?? 0) + 1 }))
    setPane('chart')
    setTicket(true)
  }
  // "New ticket" from the keyboard or Find, here already or not.
  const asks = link?.ticket ? here.key : null
  const answered = useRef<string | null>(null)
  useEffect(() => {
    if (!asks || answered.current === asks) return
    answered.current = asks
    ask({ focus: true, price: link?.price })
  }, [asks])
  useEffect(() => {
    if (!full) return
    const close = (e: KeyboardEvent) => e.key === 'Escape' && !document.querySelector('dialog[open]') && setFull(false)
    document.addEventListener('keydown', close)
    document.documentElement.classList.add('has-full')
    return () => {
      document.removeEventListener('keydown', close)
      document.documentElement.classList.remove('has-full')
    }
  }, [full])
  const edges = useEdges()
  // Under about 900 px the levels leave the book a row or two, so it gets a tab of its own.
  const low = useMedia('(min-width: 1024px) and (max-height: 899px)')
  const book = <OrderBook coin={coin} price={market?.px ?? null} unit={unit} onUnit={setUnit} onPrice={(price) => ask({ price })} />
  const planButton = useRef<HTMLDivElement>(null)
  const opener = useRef<HTMLButtonElement>(null)
  const closeTicket = useCallback(() => {
    setTicket(false)
    ;(opener.current ?? planButton.current?.querySelector('button'))?.focus()
  }, [])

  const problem = stateError && (stateRetrying ? 'The desk didn’t answer. Trying again in a few seconds.' : stateError)
  const down = useDown()
  const words = down ? draftWords(coin) : null
  const missing = <>{problem ? <ErrorBlock message={problem} onRetry={() => void refresh()} /> : <SkeletonRows rows={4} />}</>

  return (
    <>
      <h1 className="sr-only">Trade {nameOf(coin)}</h1>
      {state && problem && <ErrorBlock since={stateAt} message={problem} onRetry={() => void refresh()} />}
      {!problem && markets.data && markets.error && <ErrorBlock since={markets.readAt} message={markets.error} onRetry={markets.refetch} />}
      <WhileDown>
      <div className="trade" style={edges.style} data-pane={pane} data-ticket={ticket || undefined} data-full={full || undefined}>
        <Panel className="trade-chart" label="Chart">
          <PerpHeader coin={coin} market={market} account={account} now={now}>
            <CoinPicker markets={markets} coins={coins} coin={coin} account={account} now={now} onPick={pickCoin} />
          </PerpHeader>
          <div className="tabs pane-tabs">
            <button type="button" aria-pressed={pane === 'chart'} onClick={() => setPane('chart')}>
              Chart
            </button>
            <button type="button" aria-pressed={pane === 'levels'} onClick={() => setPane('levels')}>
              Levels
            </button>
            {notOn(coin, account) && (
              <span className="tabs-end">
                <Tag tone="gray">Not on {notOn(coin, account)}</Tag>
              </span>
            )}
          </div>
          <ChartPanel full={full} onFull={setFull} coin={coin} price={market?.px ?? null} slow={markets.slow} tf={tf} onTfChange={setTf} lines={lines} context={context} fills={fills} hands={held ? posHands : hands} asking={asking?.name ?? null} onFill={(p) => asking && hands.current?.move(asking.box, p)} onPlus={(price) => ask({ price, box: 'entry0' })} />
          {changed && (
            <div className="chart-move">
              <MovePanel p={held} value={mine!} onChange={(v) => setMoved({ ...v, id: held.id, dropped: true })} onClose={() => setMoved({ id: '' })} />
            </div>
          )}
        </Panel>

        <Panel className="trade-side" label="Levels and setups">
          <Tabs
            label="Levels and setups"
            end={<CopyButton text={() => marketText({ coin, market, view, draft: typed, now: Date.now() })} />}
            value={side === 'book' && !low ? 'levels' : side}
            onChange={setSide}
            tabs={[
              {
                id: 'levels',
                label: 'Levels',
                body: () => (
                  <div className="levels">
                    <LevelsBook coin={coin} view={levels} mark={market?.px ?? null} change={market?.changePct ?? null} onPrice={(price) => ask({ price })} />
                    {!low && book}
                  </div>
                ),
              },
              ...(low ? [{ id: 'book' as const, label: 'Book', body: () => book }] : []),
              { id: 'trades', label: 'Trades', body: () => <TradesList coin={coin} unit={unit} onUnit={setUnit} /> },
              { id: 'setups', label: 'Setups', count: view?.setups.length, body: () => <CoinSetups coin={coin} view={view} shown={pick?.key ?? null} onShow={(id) => draw(coin, { key: id, title: '', lines: setupLines(view, id) })} /> },
            ]}
          />
        </Panel>

        {state ? (
          <PlanForm state={state} now={now} coin={pair} market={coin} mark={market?.px ?? null} onCoin={pickCoin} onLines={setTyped} want={want} hands={hands} onBox={setAsking} open={ticket} onClose={closeTicket} />
        ) : (
          <Panel className="trade-ticket" label="Ticket" open={ticket}>
            {words ? <p className="m-0 p-[var(--panel-pad)] tabular">Your draft is kept: {words}. It opens again when the desk answers.</p> : missing}
            <div className="p-[var(--panel-pad)]">
              <button type="button" className="btn ticket-close" onClick={closeTicket}>
                Close
              </button>
            </div>
          </Panel>
        )}

        {edges.handles}
        <Panel className="trade-dock" label="Running">
          <Tabs
            label="Running"
            value={dock}
            onChange={setDock}
            tabs={[
              { id: 'open', label: 'Positions', count: state ? openRows(state).length : undefined, body: () => (state ? <OpenTable state={state} onChart={chartRow} manage={manage} /> : missing) },
              { id: 'running', label: 'Running', count: (run.data?.algos.length ?? 0) + waiting, body: () => <RunningList running={run} /> },
              { id: 'setups', label: 'Setups', body: () => <SetupsLog bare chartedId={pick?.key ?? null} onChart={(x) => draw(x.coin, { key: x.id, title: '', lines: entryLines(x) })} /> },
              { id: 'resting', label: 'Resting', count: run.data?.orders?.length, body: () => <RestingList running={run} /> },
              { id: 'plans', label: 'Tickets', count: state?.plans?.filter((p) => p.status !== 'placed').length, body: () => (state ? <PlansTable state={state} now={now} /> : missing) },
              { id: 'closed', label: 'History', count: state ? closedRows(state).length : undefined, body: () => (state ? <ClosedTable state={state} /> : missing) },
            ]}
          />
        </Panel>
      </div>
      </WhileDown>
      <div ref={planButton} className="trade-bar">
        <button type="button" className="go" onClick={(e) => ((opener.current = e.currentTarget), ask({ side: 'long' }))}>
          Plan a long
        </button>
        <button type="button" className="go go--short" onClick={(e) => ((opener.current = e.currentTarget), ask({ side: 'short' }))}>
          Plan a short
        </button>
      </div>
    </>
  )
}

/** Puts the market on the clipboard as plain text and says so. */
function CopyButton({ text }: { text: () => string }) {
  const [said, setSaid] = useState<string | null>(null)
  useEffect(() => {
    if (!said) return
    const t = setTimeout(() => setSaid(null), 2_500)
    return () => clearTimeout(t)
  }, [said])
  return (
    <button type="button" className="btn btn--quiet" title="Copy the price, the levels and your draft as text" onClick={() => navigator.clipboard.writeText(text()).then(() => setSaid('Copied'), () => setSaid('Couldn’t copy'))}>
      <span role="status">{said ?? 'Copy'}</span>
    </button>
  )
}

/** The live setups on this coin, each with its prices; pressing one draws it on the chart. */
function CoinSetups({ coin, view, shown, onShow }: { coin: string; view: ChartLevelsView | null; shown: string | null; onShow: (id: string) => void }) {
  if (!view?.setups.length) return <EmptyBlock label={`No live setup on ${nameOf(coin)}.`} />
  return (
    <ul className="row-list">
      {view.setups.map((s) => {
        const at = (kind: 'entry' | 'stop' | 'tp') => view.levels.filter((l) => l.setupId === s.id && l.kind === kind).map((l) => px(l.price)).join(' / ') || '—'
        return (
          <li key={s.id} aria-current={s.id === shown || undefined}>
            <div className="row-line">
              <div>
                <SideTag side={s.side} />
              </div>
              <Button disabled={s.id === shown} onClick={() => onShow(s.id)}>
                {s.id === shown ? 'On the chart' : 'Show'}
              </Button>
            </div>
            <dl className="kv my-2">
              {(
                [
                  ['Entry', at('entry')],
                  ['Stop', at('stop')],
                  ['Targets', at('tp')],
                ] as const
              ).map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
            {s.why && <p className="m-0 text-text-muted">{s.why}</p>}
          </li>
        )
      })}
    </ul>
  )
}
