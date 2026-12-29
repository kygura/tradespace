// The trades as dense tables: open and placed, written plans, closed. Trade docks them under the chart and the Journal
// stacks them. A row opens in place to what can be done with it; nothing here places an order on an exchange.
import { useMemo, useState } from 'react'
import { Tag, Button, DataTable, EmptyBlock, PressButton, type Column } from '..'
import { accountName, oldRead, rowAccount } from '../../../lib/accountLine'
import { findMarket } from '../../../lib/markets'
import { api, errText, plans as plansApi } from '../../../lib/api'
import type { PriceLevel } from '../../../lib/chart-levels'
import { useDesk } from '../../../lib/desk'
import { useMarketsOf } from '../../../lib/live'
import { ago, fmt, pct, px, rMult, signClass, spaced, usd, usdSigned, when } from '../../../lib/num'
import { lockFor, openPnlUsd, rSoFar, timeLeft } from '../../../lib/position'
import { needsResearch } from '../../../lib/research'
import { heldAt } from '../../../lib/orders'
import { say } from '../../../lib/said'
import type { DeskState, Plan, PlanStatus, Row } from '../../../lib/types'
import { planMath } from '../../../../../src/journal/plan-math.ts'
import { PlanResearchView } from '../research/PlanResearchView'
import { PlanNumbers, mathCtx, withShares } from './PlanForm'
import { PositionBar } from './PositionBar'
import { ManageButton, useTrailType, type HeldPosition } from '../trade/Manage'
import { RevealPnl } from './RevealPnl'

export const SideTag = ({ side }: { side: 'long' | 'short' }) => <Tag tone={side === 'long' ? 'green' : 'red'}>{side === 'long' ? 'Long' : 'Short'}</Tag>
const Coin = ({ children }: { children: string }) => <span className="font-semibold text-text-primary">{children}</span>

// ---------- open and placed ----------

export function rowLines(r: Pick<Row, 'entry' | 'stop' | 'target'>): PriceLevel[] {
  return [
    ...(r.entry != null ? [{ price: r.entry, label: 'Entry', kind: 'entry' as const }] : []),
    ...(r.stop != null ? [{ price: r.stop, label: 'Stop', kind: 'stop' as const }] : []),
    ...(r.target != null ? [{ price: r.target, label: 'Target', kind: 'target' as const }] : []),
  ]
}

/** Sizes from thousandths of a bitcoin to millions of a small coin. */
const sizeOf = (n: number) => fmt(n, n < 1 ? 4 : n < 100 ? 2 : 0)

/** Since when a firm's account hasn't been read, for a trade on it: then nobody knows if it is still on. */
const unseen = (state: DeskState, r: Row) => (r.status === 'open' ? oldRead(state, r.account, Date.now(), r.propr_account) : null)

function RSoFar({ r, mid }: { r: Row; mid: number | null }) {
  const x = rSoFar(r.side, r.entry, r.stop, mid)
  return <span className={`font-semibold ${signClass(x)}`}>{rMult(x, 1)}</span>
}

/** The positions that are on: what the tabs count and Find lists. */
export const openRows = (state: DeskState) => state.rows.filter((r) => r.status === 'open')
/** The same, then the plans placed that haven't filled yet. */
export const liveRows = (state: DeskState) => [...openRows(state), ...state.rows.filter((r) => r.status === 'planned')]

export function OpenTable({ state, onChart, manage = false }: { state: DeskState; onChart: (r: Row) => void; /** The server can close positions and move their stops. */ manage?: boolean }) {
  const list = useMemo(() => liveRows(state), [state])
  const markets = useMarketsOf(useMemo(() => [...new Set(list.map((r) => r.pair))], [list]))
  if (!list.length) return <EmptyBlock label="No open trades and no ticket placed." />
  const mid = (r: Row) => findMarket(markets.data, r.pair)?.px ?? null
  const held = (r: Row) => (manage && !unseen(state, r) ? positionOf(r, state, findMarket(markets.data, r.pair)?.coin) : null)
  const cols: Column<Row>[] = [
    { key: 'pair', label: 'Coin', priority: 1, sortValue: (r) => r.pair, render: (r) => <Coin>{r.pair}</Coin>, list: 'head' },
    { key: 'side', label: 'Side', priority: 1, sortValue: (r) => r.side, render: (r) => <SideTag side={r.side} />, list: 'head' },
    { key: 'size', label: 'Size', priority: 2, align: 'right', sortValue: (r) => r.size_usd ?? 0, render: (r) => (r.size_usd && r.entry ? sizeOf(r.size_usd / r.entry) : '—'), list: 'hide' },
    { key: 'entry', label: 'Entry', priority: 1, align: 'right', render: (r) => px(r.entry), list: 'hide' },
    { key: 'now', label: 'Price', priority: 2, align: 'right', render: (r) => px(mid(r)), list: 'hide' },
    { key: 'stop', label: 'Stop', priority: 1, align: 'right', render: (r) => (r.stop == null ? <span className="text-red-text">None</span> : <span className="text-red-text">{px(r.stop)}</span>), list: 'hide' },
    { key: 'target', label: 'Target', priority: 2, align: 'right', render: (r) => <span className="text-green-text">{px(r.target)}</span>, list: 'hide' },
    { key: 'where', label: 'Stop to target', priority: 1, render: (r) => (unseen(state, r) ? <span className="text-text-secondary">Last seen on this account {ago(unseen(state, r))}</span> : <PositionBar waiting={r.status === 'planned'} side={r.side} entry={r.entry} stop={r.stop} target={r.target} mid={mid(r)} />), list: 'hide' },
    { key: 'r', label: 'Result', priority: 1, align: 'right', render: (r) => (r.status === 'planned' ? <span className="text-text-secondary">Not filled</span> : unseen(state, r) ? <span className="text-text-secondary">Not known</span> : <RSoFar r={r} mid={mid(r)} />), list: 'end' },
    { key: 'line', label: '', priority: 1, listOnly: true, render: (r) => unseen(state, r) ? <span className="text-text-secondary">Last seen on this account {ago(unseen(state, r))}</span> : <PositionBar wide waiting={r.status === 'planned'} side={r.side} entry={r.entry} stop={r.stop} target={r.target} mid={mid(r)} />, list: 'line' },
    { key: 'risk', label: 'Risk', priority: 2, align: 'right', sortValue: (r) => r.risk_pct ?? 0, render: (r) => `${fmt(r.risk_pct)}%`, list: 'hide' },
    { key: 'rules', label: 'Rules', priority: 3, render: (r) => (r.gate?.override || r.flags.length ? <Tag tone="amber">Against the rules</Tag> : <span className="text-text-muted">Kept</span>), list: 'hide' },
    { key: 'acct', label: 'Account', priority: 3, sortValue: (r) => rowAccount(r, state), render: (r) => (
        <>
          <span className="cut-name">{rowAccount(r, state)}</span>
          {r.plan_group && list.some((x) => x !== r && x.plan_group === r.plan_group) && <span className="text-text-secondary"> same ticket</span>}
        </>
      ), list: 'hide' },
    ...(list.some(held) ? [{ key: 'close', label: <span className="sr-only">Close</span>, priority: 1, align: 'right', render: (r: Row) => { const p = held(r); return p && <ManageButton p={p} what="close" /> }, list: 'hide' } satisfies Column<Row>] : []),
  ]
  return <DataTable columns={cols} rows={list} rowKey={(r) => r.id} sortable openLabel={(r) => `${r.pair} ${r.side}`} renderOpen={(r) => <TradeDetail r={r} state={state} old={!!unseen(state, r)} mid={mid(r)} held={held(r)} onChart={() => onChart(r)} />} />
}

/** A row as a position the server can reach, or null. */
export function positionOf(r: Row, state: DeskState, market = r.pair): HeldPosition | null {
  const on = heldAt(r, state)
  return on && { ...on, coin: r.pair, market, side: r.side, stop: r.stop, target: r.target }
}

/** "0.0446 BTC from <price> on Demo One, <price> now": what the row has no room for on a phone. */
export function rowWords(r: Row, state: DeskState, mid: number | null): string {
  const size = r.size_usd && r.entry ? `${sizeOf(r.size_usd / r.entry)} ${r.pair}` : r.pair
  const at = r.entry == null ? '' : ` ${r.status === 'planned' ? 'at' : 'from'} ${px(r.entry)}`
  return `${size}${at} on ${rowAccount(r, state)}${mid != null ? `, ${px(mid)} now` : ''}`
}

function TradeDetail({ r, state, old, mid, held: p, onChart }: { r: Row; state: DeskState; old: boolean; mid: number | null; held: HeldPosition | null; onChart: () => void }) {
  const { setState } = useDesk()
  const trail = !!useTrailType()
  const [exit, setExit] = useState('')
  const [resultUsd, setResultUsd] = useState('')
  const [note, setNote] = useState(r.note)
  const [noting, setNoting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null)

  const act = async (path: string, body: unknown, method = 'POST') => {
    setBusy(true)
    setMsg(null)
    try {
      const res = await api<{ state: DeskState; blocked?: boolean; reasons?: string[] }>(path, { method, body })
      if (res.blocked) setMsg({ text: `Filled against the gate: ${(res.reasons ?? []).join(' ')}`, error: true })
      setState(res.state)
      return true
    } catch (e) {
      setMsg({ text: errText(e), error: true })
      return false
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-2 text-sm">
      <p className="m-0 tabular text-text-primary break-words">{rowWords(r, state, mid)}</p>
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-text-secondary">
        <span>
          {r.status === 'open' ? 'Opened' : 'Placed'} {when(r.opened)}
        </span>
        <span>{r.planned_rr != null ? `Reward to risk ${fmt(r.planned_rr)}` : 'No target set'}</span>
        {r.leverage ? <span>{fmt(r.leverage, 1)}x</span> : null}
        {r.status === 'open' && !old && <RevealPnl usd={openPnlUsd(r.side, r.entry, r.size_usd, mid)} />}
      </div>
      {r.note && !noting && <p className="m-0 text-text-primary max-w-[90ch]">{spaced(r.note)}</p>}
      {r.flags.length > 0 && <p className="m-0 text-red-text">Rules broken: {r.flags.join(' · ')}</p>}
      <div className="flex flex-wrap items-end gap-2">
        {p && (['close', 'stop', 'target', ...(trail ? (['trail'] as const) : [])] as const).map((k) => <ManageButton key={k} p={p} what={k} />)}
        <Button onClick={onChart}>Show on chart</Button>
        {r.status === 'planned' ? (
          <>
            <Button disabled={busy} onClick={() => void act(`/api/trades/${r.id}/fill`, {})}>
              Filled
            </Button>
            <PressButton
              tier="danger"
              waiting="Taking it out…"
              disabled={busy}
              confirm={{ ask: `Take this ${r.pair} ${r.side} ticket out of the journal? It can’t be put back. An order at the exchange stays there.`, go: 'Take it out' }}
              onPress={async () => void (await act(`/api/trades/${r.id}/cancel`, {}))}
            >
              Take out of the journal
            </PressButton>
          </>
        ) : r.source === 'propr' ? null : (
          <>
            <label className="field-in w-40">
              <span>Exit price</span>
              <input value={exit} onChange={(e) => setExit(e.target.value)} inputMode="decimal" />
            </label>
            <label className="field-in w-40">
              <span>or result $</span>
              <input value={resultUsd} onChange={(e) => setResultUsd(e.target.value)} inputMode="decimal" placeholder="-120" />
            </label>
            <Button disabled={busy || (!exit.trim() && !resultUsd.trim())} onClick={() => void act(`/api/trades/${r.id}/close`, { exit: exit.trim(), result_usd: resultUsd.trim() })}>
              Record the close
            </Button>
            <PressButton
              tier="danger"
              waiting="Taking it out…"
              disabled={busy}
              confirm={{ ask: `Take this open ${r.pair} ${r.side} out of the journal? It stops counting toward your risk and your limits, and it can’t be put back. Nothing changes at the exchange.`, go: 'It didn’t fill' }}
              onPress={async () => void (await act(`/api/trades/${r.id}/cancel`, {}))}
            >
              Didn’t fill
            </PressButton>
          </>
        )}
        <Button disabled={busy} onClick={() => (setNote(r.note), setNoting((v) => !v))}>
          {noting ? 'Close note' : r.note ? 'Edit note' : 'Add note'}
        </Button>
      </div>
      {r.status === 'planned' && <p className="m-0 text-text-secondary">This is the journal's ticket. Taking it out leaves any order at the exchange as it is: those are under Resting.</p>}
      {r.status === 'open' && r.source === 'propr' && <p className="m-0 text-text-secondary">It closes here by itself when the position is gone on Propr.</p>}
      {noting && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="field-in grow min-w-[180px]">
            <span>Note</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
          </label>
          <Button disabled={busy} onClick={async () => (await act(`/api/trades/${r.id}/edit`, { note })) && setNoting(false)}>
            Save note
          </Button>
        </div>
      )}
      {msg && (
        <p role="alert" className={`m-0 ${msg.error ? 'text-red-text' : 'text-text-secondary'}`}>
          {msg.text}
        </p>
      )}
    </div>
  )
}

// ---------- saved tickets (the code calls them plans) ----------

const STATUS: Record<PlanStatus, string> = { draft: 'Draft', placed: 'Placed', refused: 'Not placed' }
const SHOWN = 10

function More({ all, n, onToggle }: { all: boolean; n: number; onToggle: () => void }) {
  if (n <= SHOWN) return null
  return (
    <div className="px-[var(--panel-pad)] py-1.5">
      <button type="button" className="link-btn text-sm" onClick={onToggle}>
        {all ? 'Show fewer' : `Show all ${n}`}
      </button>
    </div>
  )
}

export function PlansTable({ state, now }: { state: DeskState; now: number }) {
  const list = state.plans ?? []
  const [all, setAll] = useState(false)
  if (state.plans === undefined) return <EmptyBlock label="This server doesn’t keep tickets yet." />
  if (!list.length) return <EmptyBlock label="No tickets yet. One you save on Trade is kept here, placed or not." />
  const math = (p: Plan) => (p.checks?.math ? withShares(p.checks.math) : planMath(p, mathCtx(state, p.account)))
  const cols: Column<Plan>[] = [
    { key: 'pair', label: 'Coin', priority: 1, sortValue: (p) => p.pair, render: (p) => <Coin>{p.pair}</Coin>, list: 'head' },
    { key: 'side', label: 'Side', priority: 1, sortValue: (p) => p.side, render: (p) => <SideTag side={p.side} />, list: 'head' },
    { key: 'status', label: 'Status', priority: 1, sortValue: (p) => p.status, render: (p) => <Tag>{STATUS[p.status] ?? STATUS.draft}</Tag>, list: 'head' },
    { key: 'entry', label: 'Entry', priority: 1, align: 'right', render: (p) => (p.ladder.length > 1 ? `${p.ladder.length} from ${px(p.ladder[0]?.price)}` : px(p.ladder[0]?.price)) },
    { key: 'stop', label: 'Stop', priority: 1, align: 'right', render: (p) => px(p.stop) },
    { key: 'target', label: 'Target', priority: 2, align: 'right', render: (p) => (p.targets && p.targets.length > 1 ? `${p.targets.length} from ${px(p.target)}` : px(p.target)) },
    { key: 'risk', label: 'At risk', priority: 2, align: 'right', render: (p) => usd(math(p)?.lossUsd) },
    { key: 'rr', label: 'R:R', priority: 1, align: 'right', render: (p) => fmt(math(p)?.rrFull), list: 'end' },
    { key: 'acct', label: 'Account', priority: 3, sortValue: (p) => p.account, render: (p) => <span className="cut-name">{accountName(state, p.account)}</span> },
    { key: 'when', label: 'Written', priority: 2, align: 'right', sortValue: (p) => p.created ?? '', render: (p) => (p.created ? when(p.created) : '—') },
  ]
  return (
    <>
      <DataTable columns={cols} rows={all ? list : list.slice(0, SHOWN)} rowKey={(p) => p.id} sortable openLabel={(p) => `${p.pair} ${p.side} ticket`} renderOpen={(p) => <PlanDetail p={p} m={math(p)} state={state} now={now} />} />
      <More all={all} n={list.length} onToggle={() => setAll((v) => !v)} />
    </>
  )
}

function PlanDetail({ p, m, state, now }: { p: Plan; m: ReturnType<typeof planMath>; state: DeskState; now: number }) {
  const { refresh, setState, researchPlan } = useDesk()
  const open = p.status !== 'placed'
  const lock = open ? lockFor(state.cooldown, p.pair, now) : null
  const lockLeft = lock ? timeLeft(lock.until, now) : null

  // While one button waits for its answer the other is locked, so a plan can't be deleted halfway through placing.
  const [doing, setDoing] = useState<'place' | 'remove' | null>(null)
  const only = (what: 'place' | 'remove', work: () => Promise<string | void>) => async () => {
    setDoing(what)
    try {
      return await work()
    } finally {
      setDoing(null)
    }
  }
  const place = async () => {
    const r = await plansApi.place(p.id)
    setState(r.state)
    // Research once per plan, never awaited: a draft saved before research existed gets it when placed.
    if (r.saved === 'placed' && needsResearch(r.plan ?? p)) researchPlan(p.id)
    if (r.saved !== 'placed') return `Not placed. ${(r.checks?.blocks ?? r.plan?.checks?.blocks ?? []).join(' ')}`
    say('Ticket placed. It’s in the journal as planned.')
  }
  const remove = async () => {
    setState((await plansApi.remove(p.id)).state)
    say('Ticket deleted')
  }

  return (
    <div className="flex flex-col gap-2 text-sm">
      {p.note && <p className="m-0 text-text-primary max-w-[90ch]">{spaced(p.note)}</p>}
      {p.ladder.length > 1 && <p className="m-0 tabular text-text-secondary">{p.ladder.map((r) => `${fmt(r.size, 6)} at ${px(r.price)}`).join(' · ')}</p>}
      {p.targets && (p.targets.length > 1 || p.restByHand) && <p className="m-0 tabular text-text-secondary">Closes {p.targets.map((t) => `${fmt(t.share)}% at ${px(t.price)}`).join(' · ')}{p.restByHand ? ' · the rest by hand' : ''}</p>}
      {m && <PlanNumbers m={m} pair={p.pair} />}
      <PlanResearchView planId={p.id} plan={p} collapsed />
      {p.status === 'refused' && (p.checks?.blocks ?? []).length > 0 && <p className="m-0 text-text-secondary">Why it wasn’t placed: {p.checks!.blocks.join(' ')}</p>}
      {open && (
        <div className="flex flex-wrap items-center gap-2">
          <PressButton waiting="Placing…" failed="Not placed" recheck={refresh} disabled={!!lock || doing === 'remove'} onPress={only('place', place)}>
            {p.status === 'refused' ? 'Try placing again' : 'Place ticket'}
          </PressButton>
          <PressButton tier="danger" waiting="Deleting…" failed="Not deleted" recheck={refresh} disabled={doing === 'place'} confirm={{ ask: `Delete the ${p.pair} ${p.side} ticket?`, go: 'Delete ticket' }} onPress={only('remove', remove)}>
            Delete
          </PressButton>
          {lock && <span className="text-text-secondary">Resting{lockLeft ? ` for ${lockLeft}` : ''} after a loss.</span>}
        </div>
      )}
    </div>
  )
}

// ---------- closed ----------

export const closedRows = (state: DeskState) => state.rows.filter((r) => r.status === 'closed')

/** How long a trade was on: "2h 10m", "1d 4h". */
export function heldFor(ms: number): string {
  if (!(ms > 0)) return '—'
  const min = Math.max(1, Math.round(ms / 60_000))
  const [d, h, m] = [Math.floor(min / 1440), Math.floor((min % 1440) / 60), min % 60]
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`
}
const held = (r: Row) => heldFor(Date.parse(r.closed ?? '') - Date.parse(r.opened ?? ''))

export function ClosedTable({ state }: { state: DeskState }) {
  const [all, setAll] = useState(false)
  const list = useMemo(() => closedRows(state).sort((a, b) => (b.closed ?? '').localeCompare(a.closed ?? '')), [state])
  if (!list.length) return <EmptyBlock label="No closed trades yet." />
  const cols: Column<Row>[] = [
    { key: 'pair', label: 'Coin', priority: 1, sortValue: (r) => r.pair, render: (r) => <Coin>{r.pair}</Coin>, list: 'head' },
    { key: 'side', label: 'Side', priority: 1, sortValue: (r) => r.side, render: (r) => <SideTag side={r.side} />, list: 'head' },
    { key: 'when', label: 'Closed', priority: 1, sortValue: (r) => r.closed ?? '', render: (r) => <span className="whitespace-nowrap">{when(r.closed)}</span>, list: 'fact' },
    { key: 'entry', label: 'Entry', priority: 3, align: 'right', render: (r) => px(r.entry) },
    { key: 'exit', label: 'Exit', priority: 3, align: 'right', render: (r) => px(r.exit) },
    { key: 'size', label: 'Size', priority: 4, align: 'right', render: (r) => (r.size_usd && r.entry ? sizeOf(r.size_usd / r.entry) : '—') },
    { key: 'r', label: 'R', priority: 1, align: 'right', sortValue: (r) => r.realized_r ?? -Infinity, render: (r) => <span className={`font-semibold ${signClass(r.realized_r)}`}>{rMult(r.realized_r)}</span>, list: 'end' },
    { key: 'pnl', label: 'Result', priority: 1, align: 'right', sortValue: (r) => r.pnl_usd ?? -Infinity, render: (r) => <span className={signClass(r.pnl_usd)}>{usdSigned(r.pnl_usd)}</span>, list: 'end' },
    { key: 'held', label: 'Held', priority: 4, align: 'right', render: held },
    { key: 'pct', label: 'Of account', priority: 4, align: 'right', sortValue: (r) => r.pnl_pct ?? -Infinity, render: (r) => <span className={signClass(r.pnl_pct)}>{pct(r.pnl_pct)}</span> },
    { key: 'acct', label: 'Account', priority: 3, sortValue: (r) => rowAccount(r, state), render: (r) => <span className="cut-name">{rowAccount(r, state)}</span> },
    {
      key: 'flags',
      label: 'Rules',
      priority: 2,
      render: (r) =>
        r.flags.length ? (
          <span title={r.flags.join(' · ')}>
            <Tag tone="amber">{r.flags.length} broken</Tag>
          </span>
        ) : (
          <span className="text-text-secondary">Kept</span>
        ),
    },
  ]
  return (
    <>
      <DataTable columns={cols} rows={all ? list : list.slice(0, SHOWN)} rowKey={(r) => r.id} sortable defaultSort={{ key: 'when', dir: 'desc' }} />
      <More all={all} n={list.length} onToggle={() => setAll((v) => !v)} />
    </>
  )
}
