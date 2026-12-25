import { useMemo, useState } from 'react'
import { Tag, Button, DataTable, EmptyBlock, HowToRead, PageContainer, Panel, PanelBody, PanelHeader, PressButton, type Column, type Term } from '../components'
import { LazyMount } from '../components/LazyMount'
import { MarketChart, type PriceLevel } from '../components/charts/MarketChart'
import { CooldownNotice } from '../components/plan/CooldownNotice'
import { acctName } from '../../lib/accounts'
import { PlanForm } from '../components/plan/PlanForm'
import { PlansList } from '../components/plan/PlansList'
import { PositionBar } from '../components/plan/PositionBar'
import { RevealPnl } from '../components/plan/RevealPnl'
import { useMinuteNow } from '../components/plan/useMinuteNow'
import { TradeRecord } from '../components/TradeRecord'
import { VerdictCallsPanel } from '../components/TimingPanels'
import { api, errText } from '../../lib/api'
import { useDesk } from '../../lib/desk'
import { say } from '../../lib/said'
import { useMids, useStoredTf } from '../../lib/hooks'
import { fmt, pct, px, rMult, signClass, usdSigned, when } from '../../lib/num'
import { openPnlUsd } from '../../lib/position'
import type { DeskState, Row } from '../../lib/types'

// Journal: the cooldown notice, the plan form and its saved plans, open and planned trades with their charts, closed
// trades and the gate log. All checks run on the server; this page shows them and sends what he writes. Nothing
// here places an order on an exchange.

const tradeLine = (r: Row) =>
  `${px(r.entry)} → stop ${px(r.stop)} · target ${px(r.target)} · ${fmt(r.risk_pct)}% risk · ${r.planned_rr != null ? 'R:R ' + fmt(r.planned_rr) : 'no R:R'}${r.leverage ? ' · ' + fmt(r.leverage, 1) + 'x' : ''}`

const SideBadge = ({ side }: { side: 'long' | 'short' }) => <Tag tone={side === 'long' ? 'green' : 'red'}>{side === 'long' ? '▲ Long' : '▼ Short'}</Tag>

export function Journal({ state }: { state: DeskState }) {
  const now = useMinuteNow()
  return (
    <PageContainer title="Journal" className="py-3 flex flex-col gap-[var(--gutter)]">
      <CooldownNotice cooldown={state.cooldown} rows={state.rows} now={now} />
      <PlanForm state={state} now={now} />
      <PlansList state={state} now={now} />
      <OpenTrades state={state} />
      <Closed state={state} />
      <TradeRecord />
      <GateLog state={state} />
      <VerdictCallsPanel />
    </PageContainer>
  )
}

// ---------- open and planned ----------

const TRADE_CHART_TERMS: readonly Term[] = [
  ['Entry line', 'dashed line at the logged entry price.'],
  ['Stop line', 'red line at the stop. No line means the trade was logged without one.'],
  ['Target line', 'green line at the target.'],
  ['The bar', 'where Hyperliquid’s mid price sits between the stop (left) and the target (right), refreshed every 15 seconds. The thin tick is the entry.'],
  ['R so far', 'the move from the entry in units of the entry-to-stop distance: +1R is as far in profit as the stop is in loss.'],
  ['Show $', 'the open result in dollars, from the mid price and the size at entry. It shows for a few seconds when asked. Propr’s or Breakout’s own fill and fees are not in it.'],
]

function levelsOf(r: Row): PriceLevel[] {
  const out: PriceLevel[] = []
  if (r.entry != null) out.push({ price: r.entry, label: 'Entry', kind: 'entry' })
  if (r.stop != null) out.push({ price: r.stop, label: 'Stop', kind: 'stop' })
  if (r.target != null) out.push({ price: r.target, label: 'Target', kind: 'target' })
  return out
}

function OpenTrades({ state }: { state: DeskState }) {
  const list = useMemo(() => state.rows.filter((r) => r.status === 'open' || r.status === 'planned'), [state.rows])
  const mids = useMids(list.length > 0)
  return (
    <Panel>
      <PanelHeader title="Open and planned">
        <span className="text-xs text-text-secondary tabular">{list.length}</span>
      </PanelHeader>
      <PanelBody>
        {list.length === 0 ? (
          <EmptyBlock label="No plan open. Nothing to do." />
        ) : (
          <>
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-[var(--gutter)] p-[var(--panel-pad)]">
              {list.map((r) => (
                <TradeCard key={r.id} r={r} name={acctName(r, state)} mid={mids?.[r.pair] ?? null} />
              ))}
            </div>
            <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={TRADE_CHART_TERMS}>
              Each open or placed plan on its coin’s Hyperliquid price chart, with its entry, stop and target drawn as lines. An open trade shows
              where price sits between its stop and its target, and its R so far; dollars only when you ask.
            </HowToRead>
          </>
        )}
      </PanelBody>
    </Panel>
  )
}

function TradeCard({ r, mid, name }: { r: Row; mid: number | null; name: string }) {
  const { setState } = useDesk()
  const [tf, setTf] = useStoredTf()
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

  const openUsd = openPnlUsd(r.side, r.entry, r.size_usd, mid)

  return (
    <article className="border border-border rounded-panel overflow-hidden flex flex-col min-w-0 bg-panel">
      <div className="p-[var(--panel-pad)] flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-base font-medium text-text-primary">
            {name} · {r.pair}
          </span>
          <SideBadge side={r.side} />
          <Tag tone="gray">{r.status === 'planned' ? 'Placed, not filled' : r.source === 'propr' ? 'From Propr' : 'Open'}</Tag>
          {r.gate?.override && <Tag tone="red">✕ Against the gate</Tag>}
        </div>
        <div className="text-sm tabular text-text-primary">{tradeLine(r)}</div>
        <div className="text-xs text-text-secondary">
          {when(r.opened)}
          {r.note && !noting ? ` · ${r.note}` : ''}
        </div>
        {r.status === 'open' && (
          <div className="flex flex-col gap-2 pt-1">
            <PositionBar side={r.side} entry={r.entry} stop={r.stop} target={r.target} mid={mid} />
            <div className="flex flex-wrap items-baseline gap-3 text-xs text-text-secondary tabular">
              {mid != null && <span>Mid {px(mid)}</span>}
              <RevealPnl usd={openUsd} />
            </div>
          </div>
        )}
        {r.flags.length > 0 && <p className="m-0 text-sm text-red-text">Rules broken: {r.flags.join(' · ')}</p>}
      </div>

      <LazyMount minHeight={300}>
        <div className="border-t border-border">
          <MarketChart coin={r.pair} tf={tf} onTfChange={setTf} lines={levelsOf(r)} funding={false} height={220} title="price" guide={false} />
        </div>
      </LazyMount>

      <div className="p-[var(--panel-pad)] border-t border-border flex flex-col gap-2">
        <div className="flex flex-wrap items-end gap-2">
          {r.status === 'planned' ? (
            <>
              <Button tier="plain" disabled={busy} onClick={() => void act(`/api/trades/${r.id}/fill`, {})}>
                Filled
              </Button>
              <Button tier="plain" disabled={busy} onClick={() => void act(`/api/trades/${r.id}/cancel`, {})}>
                Cancel
              </Button>
            </>
          ) : r.source === 'propr' ? (
            <span className="text-sm text-text-secondary">Closes by itself when the position is gone on Propr.</span>
          ) : (
            <>
              <label className="field" style={{ width: 130 }}>
                <span className="label">Exit price</span>
                <input value={exit} onChange={(e) => setExit(e.target.value)} inputMode="decimal" />
              </label>
              <label className="field" style={{ width: 130 }}>
                <span className="label">or result $</span>
                <input value={resultUsd} onChange={(e) => setResultUsd(e.target.value)} inputMode="decimal" placeholder="-120" />
              </label>
              <Button tier="plain" disabled={busy || (!exit.trim() && !resultUsd.trim())} onClick={() => void act(`/api/trades/${r.id}/close`, { exit: exit.trim(), result_usd: resultUsd.trim() })}>
                Close
              </Button>
              <Button tier="plain" disabled={busy} onClick={() => void act(`/api/trades/${r.id}/cancel`, {})}>
                Didn’t fill
              </Button>
            </>
          )}
          <Button tier="plain" disabled={busy} onClick={() => (setNote(r.note), setNoting((v) => !v))}>
            {noting ? 'Close note' : r.note ? 'Edit note' : 'Add note'}
          </Button>
        </div>
        {noting && (
          <div className="flex flex-wrap items-end gap-2">
            <label className="field grow" style={{ minWidth: 180 }}>
              <span className="label">Note (prices and risk stay as the plan set them)</span>
              <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
            </label>
            <Button tier="plain" disabled={busy} onClick={async () => (await act(`/api/trades/${r.id}/edit`, { note })) && setNoting(false)}>
              Save note
            </Button>
          </div>
        )}
        {msg && (
          <p role="alert" className={`m-0 text-sm ${msg.error ? 'text-red-text' : 'text-text-secondary'}`}>
            {msg.text}
          </p>
        )}
      </div>
    </article>
  )
}

// ---------- closed ----------

function Closed({ state }: { state: DeskState }) {
  const a = state.stats.all
  const list = useMemo(() => state.rows.filter((r) => r.status === 'closed'), [state.rows])
  const cols: Column<Row>[] = [
    { key: 'when', label: 'Closed', priority: 1, sortValue: (r) => r.closed ?? '', render: (r) => <span className="whitespace-nowrap">{when(r.closed)}</span>, list: 'fact' },
    { key: 'acct', label: 'Account', priority: 3, sortValue: (r) => acctName(r, state), render: (r) => acctName(r, state) },
    { key: 'pair', label: 'Coin', priority: 1, sortValue: (r) => r.pair, render: (r) => <span className="font-medium text-text-primary">{r.pair}</span>, list: 'head' },
    { key: 'side', label: 'Side', priority: 2, sortValue: (r) => r.side, render: (r) => <SideBadge side={r.side} />, list: 'head' },
    { key: 'entry', label: 'Entry', priority: 3, align: 'right', render: (r) => px(r.entry) },
    { key: 'exit', label: 'Exit', priority: 3, align: 'right', render: (r) => px(r.exit) },
    { key: 'r', label: 'R', priority: 1, align: 'right', sortValue: (r) => r.realized_r ?? -Infinity, render: (r) => <span className={signClass(r.realized_r)}>{rMult(r.realized_r)}</span>, list: 'end' },
    { key: 'pnl', label: 'P&L', priority: 1, align: 'right', sortValue: (r) => r.pnl_usd ?? -Infinity, render: (r) => <span className={signClass(r.pnl_usd)}>{usdSigned(r.pnl_usd)}</span>, list: 'end' },
    { key: 'pct', label: 'P&L %', priority: 4, align: 'right', sortValue: (r) => r.pnl_pct ?? -Infinity, render: (r) => <span className={signClass(r.pnl_pct)}>{pct(r.pnl_pct)}</span> },
    {
      key: 'flags',
      label: 'Rules',
      priority: 2,
      render: (r) =>
        r.flags.length ? (
          <span title={r.flags.join(' · ')}>
            <Tag tone="red">✕ {r.flags.length} broken</Tag>
          </span>
        ) : (
          <span className="text-text-secondary">—</span>
        ),
    },
  ]
  return (
    <Panel>
      <PanelHeader title="Closed">
        <span className="text-xs text-text-secondary tabular">{list.length}</span>
      </PanelHeader>
      <PanelBody>
        {list.length === 0 ? (
          <EmptyBlock label="No closed trades yet. Close an open trade with its exit price or its result and it lands here." />
        ) : (
          <>
            <p className="m-0 px-[var(--panel-pad)] py-2 text-sm text-text-muted tabular">
              {a.closed} closed · {fmt(a.win_rate, 0)}% won · average {rMult(a.avg_r)} · total {rMult(a.total_r)} · worst run {a.worst_streak} · {usdSigned(a.pnl_usd)}
            </p>
            <DataTable columns={cols} rows={list} rowKey={(r) => r.id} sortable defaultSort={{ key: 'when', dir: 'desc' }} />
          </>
        )}
      </PanelBody>
    </Panel>
  )
}

// ---------- gate log ----------

function GateLog({ state }: { state: DeskState }) {
  const { setState, refresh } = useDesk()
  const a = state.stats.all
  const list = useMemo(() => state.rows.filter((r) => r.status === 'blocked' || r.gate?.override).slice(0, 30), [state.rows])
  const remove = async (id: string) => {
    setState((await api<{ state: DeskState }>(`/api/trades/${id}`, { method: 'DELETE' })).state)
    say('Removed from the gate log')
  }
  return (
    <Panel>
      <PanelHeader title="Gate log" />
      <PanelBody>
        <p className="m-0 px-[var(--panel-pad)] py-2 text-sm text-text-muted">
          This week: {a.blocked_week} blocked, {a.override_week} entered against the gate.
        </p>
        {list.length === 0 ? (
          <EmptyBlock label="Nothing blocked yet." />
        ) : (
          <ul className="m-0 p-0 list-none">
            {list.map((r) => (
              <li key={r.id} className="px-[var(--panel-pad)] py-3 border-t border-border-subtle flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Tag tone="red">{r.status === 'blocked' ? '✕ Blocked' : '✕ Entered anyway'}</Tag>
                  <span className="text-base text-text-primary">
                    {acctName(r, state)} · {r.pair} {r.side}
                  </span>
                  <span className="text-xs text-text-secondary">{when(r.opened)}</span>
                </div>
                <div className="text-sm tabular text-text-muted">{tradeLine(r)}</div>
                {(r.gate?.reasons ?? []).length > 0 && <p className="m-0 text-sm text-red-text">{r.gate!.reasons.join(' · ')}</p>}
                <div>
                  <PressButton
                    tier="danger"
                    waiting="Removing…"
                    failed="Not removed"
                    recheck={refresh}
                    confirm={{ ask: 'Remove it from the log for good?', go: 'Remove entry' }}
                    aria-label={`Remove the ${r.pair} ${r.side} entry`}
                    onPress={() => remove(r.id)}
                  >
                    Remove
                  </PressButton>
                </div>
              </li>
            ))}
          </ul>
        )}
      </PanelBody>
    </Panel>
  )
}
