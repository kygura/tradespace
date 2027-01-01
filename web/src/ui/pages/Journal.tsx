import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { Button, Tag, EmptyBlock, HowToRead, PageContainer, Panel, PanelHeader, PressButton, Segmented, Tabs, type Term } from '../components'
import { TradeRecord } from '../components/TradeRecord'
import { CooldownNotice } from '../components/plan/CooldownNotice'
import { ClosedTable, OpenTable, PlansTable, closedRows, openRows, rowLines } from '../components/plan/TradeTables'
import { Figures, Kpis, MonthPanel, ResultCurve } from '../components/plan/Results'
import { WeeklyReview, useResearch } from '../components/research'
import { journalCsv, saveCsv } from '../../lib/csv'
import { oneOf, useSaved } from '../../lib/saved'
import { useMinuteNow } from '../components/plan/useMinuteNow'
import { accountName, rowAccount } from '../../lib/accountLine'
import { api } from '../../lib/api'
import { useDesk } from '../../lib/desk'
import { say } from '../../lib/said'
import { fmt, px, when } from '../../lib/num'
import { tradePath } from '../../lib/trade'
import type { AcctId, DeskState, Row } from '../../lib/types'

// Journal: how the closed trades went, then what is on, what was written and what was refused. Plans are written in the ticket on Trade. All
// checks run on the server; nothing here places an order on an exchange.

const tradeLine = (r: Row) =>
  `${px(r.entry)} → stop ${px(r.stop)} · target ${px(r.target)} · ${fmt(r.risk_pct)}% risk · ${r.planned_rr != null ? 'R:R ' + fmt(r.planned_rr) : 'no R:R'}${r.leverage ? ' · ' + fmt(r.leverage, 1) + 'x' : ''}`

const OPEN_TERMS: readonly Term[] = [
  ['Stop to target', 'where Hyperliquid’s mid price sits between the stop (left) and the target (right), refreshed every 15 seconds. The thin tick is the entry.'],
  ['R', 'the move from the entry in units of the entry-to-stop distance: +1R is as far in profit as the stop is in loss.'],
  ['Show $', 'in an open row: the open result in dollars, from the mid price and the size at entry, for a few seconds. The firm’s own fill and fees are not in it.'],
]

const TABS = ['closed', 'open', 'plans', 'refused', 'figures', 'review'] as const

type Who = 'all' | AcctId

export function Journal({ state: all }: { state: DeskState }) {
  const now = useMinuteNow()
  const navigate = useNavigate()
  const research = useResearch()
  const [tab, setTab] = useSaved<(typeof TABS)[number]>('journal.tab', 'closed', oneOf(TABS))
  const [picked, setPicked] = useState<Who>('all')
  const used = (['propr', 'breakout'] as const).filter((id) => closedRows(all).some((r) => r.account === id))
  const who = used.length > 1 ? picked : 'all'
  const state = useMemo(() => (who === 'all' ? all : { ...all, rows: all.rows.filter((r) => r.account === who), plans: all.plans?.filter((p) => p.account === who) }), [all, who])
  const some = closedRows(all).length > 0
  const other = all.rows.length > 0 || !!all.plans?.length
  return (
    <PageContainer title="Journal" quiet className="grid gap-[var(--gutter)] grid-cols-[minmax(0,1fr)]">
      <CooldownNotice cooldown={all.cooldown} rows={all.rows} now={now} />
      {some ? (
        <>
          {used.length > 1 && (
            <Segmented<Who> className="justify-self-start seg--wrap" label="Account" value={who} onChange={setPicked} options={[{ value: 'all', label: 'Every account' }, ...used.map((id) => ({ value: id, label: accountName(all, id) }))]} />
          )}
          <Kpis state={state} />
          <div className="split-side">
            <ResultCurve state={state} now={now} />
            <MonthPanel state={state} now={now} />
          </div>
        </>
      ) : (
        <Panel>
          <PanelHeader title="No closed trades yet" />
          <p className="m-0 p-[var(--panel-pad)] text-text-muted max-w-[80ch]">After the first one closes you’ll see your result in R over time, a calendar of your days, six figures such as your win rate, and what each coin, setup and time frame made.</p>
        </Panel>
      )}
      {(some || other) && (
        <Panel>
          <Tabs
            label="Trades"
            value={tab}
            onChange={setTab}
            end={tab === 'open' ? <HowToRead inline icon terms={OPEN_TERMS}>Each open or placed trade. Open a row to record a fill or a close, add a note, or see it on the chart.</HowToRead> : undefined}
            tabs={[
              { id: 'closed', label: 'Closed trades', count: closedRows(state).length, body: () => (
                <>
                  <ClosedTable state={state} />
                  <div className="px-[var(--panel-pad)] py-2 border-t border-border">
                    <Button title="Every trade in the journal, open and refused ones too" onClick={() => saveCsv(`tradespace-journal-${new Date(now).toISOString().slice(0, 10)}.csv`, journalCsv(state.rows, (r) => rowAccount(r, state)))}>
                      Export CSV
                    </Button>
                  </div>
                </>
              ) },
              { id: 'open', label: 'Open', count: openRows(state).length, body: () => <OpenTable state={state} onChart={(r) => navigate(tradePath(r.pair), { state: { pick: { key: r.id, title: '', lines: rowLines(r) } } })} /> },
              { id: 'plans', label: 'Tickets', count: state.plans?.length, body: () => <PlansTable state={state} now={now} /> },
              { id: 'refused', label: 'Refused', count: refused(state).length, body: () => <GateLog state={state} /> },
              ...(some ? [{ id: 'figures' as const, label: 'More figures', body: () => <Figures state={state} /> }] : []),
              { id: 'review', label: 'Weekly review', body: () => <WeeklyReview r={research} /> },
            ]}
          />
        </Panel>
      )}
      <TradeRecord />
    </PageContainer>
  )
}

const refused = (state: DeskState) => state.rows.filter((r) => r.status === 'blocked' || r.gate?.override)

// ---------- gate log ----------

function GateLog({ state }: { state: DeskState }) {
  const { setState, refresh } = useDesk()
  const a = state.stats.all
  const list = useMemo(() => refused(state).slice(0, 30), [state])
  const remove = async (id: string) => {
    setState((await api<{ state: DeskState }>(`/api/trades/${id}`, { method: 'DELETE' })).state)
    say('Removed from the gate log')
  }
  return (
      <>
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
                  <Tag tone="red">{r.status === 'blocked' ? 'Blocked' : 'Entered anyway'}</Tag>
                  <span className="text-base text-text-primary">
                    {rowAccount(r, state)} · {r.pair} {r.side}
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
      </>
  )
}
