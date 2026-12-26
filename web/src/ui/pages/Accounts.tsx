import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { Tag, Button, DataTable, EmptyBlock, ErrorBlock, Gauge, HowToRead, Meter, MetricStat, PageContainer, Panel, PanelHeader, PressButton, Segmented, Tabs, type Column, type Term } from '../components'
import { proprLine } from '../components/AccountMenu'
import { Devices } from '../components/Devices'
import { Curve, type Mark } from '../components/charts/Curve'
import { RANGE_OPTIONS, daysOf, useRange } from '../components/plan/Results'
import { OpenTable, closedRows, heldFor, openRows, rowLines } from '../components/plan/TradeTables'
import { useMinuteNow } from '../components/plan/useMinuteNow'
import { accountLine, accountName, modeWord, nextReset, openAccounts } from '../../lib/accountLine'
import { api, errText } from '../../lib/api'
import { reasonText } from '../../lib/errors'
import { useDesk } from '../../lib/desk'
import { PLAN, planStage, pnlFromRoom } from '../../lib/ideas'
import { shortPropr } from '../../lib/accounts'
import { ago, dayText, fmt, pct, signClass, usd, when } from '../../lib/num'
import { byDay, drawdown, ENOUGH_TRADES, equityCurve, lastDays, perfStats } from '../../lib/perf'
import { useProposals } from '../../lib/proposals'
import { oneOf, useSaved } from '../../lib/saved'
import { tradePath } from '../../lib/trade'
import type { Account, AcctId, AcctState, DeskBalance, DeskState, Limits } from '../../lib/types'

// Accounts: one account at a time, with its balance between the floor and the target, how it got there, and how much of
// each limit is used. Under it, in tabs: what is open, every account the desk lists, payouts, the firm's size, plan, split,
// stage and rules (Settings), the limits the gate enforces, and the $10K to $100K plan.

const IDS: AcctId[] = ['propr', 'breakout']
const FIRM: Record<AcctId, string> = { breakout: 'Breakout', propr: 'Propr' }
const STAGE: Record<Account['stage'], string> = { eval: 'In evaluation', passed: 'Passed, funding pending', funded: 'Funded' }
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1)

const ACCT_TERMS: readonly Term[] = [
  ['Balance', 'Propr’s own figure when it has been read, otherwise the size plus the journal’s closed trades. It moves when a trade closes, never with the price.'],
  ['Loss today', 'closed losses since the firm’s day began, against your own daily stop. What is left also takes off what the open stops would lose, and never passes the firm’s own limit.'],
  ['Total loss', 'how far the balance is under the starting size, against the way down to the firm’s floor.'],
  ['At risk now', 'what every open trade on the account loses if all their stops fill, against your cap.'],
  ['Loss this week', 'closed losses since Monday 00:00 UTC, against your weekly stop.'],
]

const DOCK = ['open', 'all', 'payouts', 'settings', 'limits', 'plan'] as const

export function Accounts({ state }: { state: DeskState }) {
  const { account: id, setAccount } = useDesk()
  const navigate = useNavigate()
  const now = useMinuteNow()
  const modes = useProposals().data?.modes
  const [dock, setDock] = useSaved<(typeof DOCK)[number]>('accounts.dock', 'open', oneOf(DOCK))
  const a = state.accounts
  const s = state.stats[id]
  const line = accountLine(state, id)
  const mine = useMemo(() => ({ ...state, rows: state.rows.filter((r) => r.account === id), payouts: state.payouts.filter((p) => p.account === id) }), [state, id])
  const mode = modeWord(state, id, modes)
  const p = state.propr
  const known = line.known
  const some = closedRows(mine).length > 0
  const all = everyAccount(state)

  const value = (
    <>
      <div className="p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 break-words">
            <div className="text-text-secondary">{accountName(state, id)} balance</div>
            <div className="text-2xl font-semibold">{usd(line.balance)}</div>
          </div>
          <div className="flex-none text-right">
            <div className="text-text-secondary">Left to lose today</div>
            <div className="text-xl font-semibold">{known ? usd(line.leftToday) : 'Not known'}</div>
          </div>
        </div>
        <Gauge big floor={line.size - line.floorRoom} start={line.size} target={line.targetUsd > 0 ? line.size + line.targetUsd : null} now={line.balance} notes={{ floor: `, ${fmt(s.dd)}% down`, target: `, ${fmt(s.tgt)}% up` }} />
        {line.old && <p className="m-0 mt-3 text-text-secondary">Read {ago(line.old, now)}. What is left today isn’t known until it is read again.</p>}
        {!line.old && (!known || s.halved) && (
          <div role="alert" className="mt-3 text-red-text">
            {!known && `No stop on ${line.noStop.join(', ')}, so what is left today can’t be worked out. `}
            {s.halved && 'Down 4% or more: risk caps are halved.'}
          </div>
        )}
        {!some && <p className="m-0 mt-3 text-text-secondary">The balance over time, your month and the last 20 days show here once a trade has closed.</p>}
      </div>
    </>
  )
  const more = (
    <Tabs
      label={accountName(state, id)}
      value={dock}
      onChange={setDock}
      tabs={[
        { id: 'open', label: 'Open here', count: openRows(mine).length, body: () => <OpenTable state={mine} onChart={(r) => navigate(tradePath(r.pair), { state: { pick: { key: r.id, title: '', lines: rowLines(r) } } })} /> },
        { id: 'all', label: 'Every account', count: all.length, body: () => <EveryAccount rows={all} error={state.desk?.error} /> },
        { id: 'payouts', label: 'Payouts', count: mine.payouts.length, body: () => <Payouts key={id} state={mine} id={id} /> },
        { id: 'settings', label: 'Settings', body: () => <div className="p-[var(--panel-pad)]"><AccountForm key={id} id={id} acct={a[id]} s={s} /></div> },
        { id: 'limits', label: 'Change limits', body: () => <LimitsForm state={state} /> },
        { id: 'plan', label: 'The plan', body: () => <ThePlan state={state} /> },
      ]}
    />
  )

  return (
    <PageContainer title="Accounts" quiet className="grid gap-[var(--gutter)] grid-cols-[minmax(0,1fr)]">
      {p.enabled && p.error && (
        <div role="status" className="notice">
          {proprLine(p, now).text} {p.readAt ? 'The figures are from then.' : 'Showing the journal’s own numbers.'}
        </div>
      )}
      <div className="accounts">
        <div>
          <div role="group" aria-label="Accounts" className="acct-list">
            {IDS.map((x) => (
              <AccountPick key={x} state={state} id={x} mode={modeWord(state, x, modes)} on={x === id} onPick={() => setAccount(x)} />
            ))}
          </div>
          {some && <Month state={mine} now={now} />}
        </div>
        {some ? (
          <div>
            <Panel>{value}</Panel>
            <ValueCurve state={mine} id={id} now={now} />
            <Panel>{more}</Panel>
          </div>
        ) : (
          <div>
            <Panel>
              {value}
              <div className="border-t border-border">{more}</div>
            </Panel>
          </div>
        )}
        <div>
          <LimitsNow state={state} id={id} now={now} mode={mode} />
          {some && <Days state={mine} limit={state.limits.dayLossPct} now={now} />}
          <Devices />
        </div>
      </div>
    </PageContainer>
  )
}

// ---------- the account in numbers ----------

function AccountPick({ state, id, mode, on, onPick }: { state: DeskState; id: AcctId; mode: string | null; on: boolean; onPick: () => void }) {
  const l = accountLine(state, id)
  const change = ((l.balance - l.size) / l.size) * 100
  return (
    <button type="button" className="acct" aria-pressed={on} onClick={onPick}>
      <span>
        <b className="font-semibold">{accountName(state, id)}</b>
        {mode && <Tag tone="amber">{mode}</Tag>}
        {!openAccounts(state).includes(id) && <Tag>Closed</Tag>}
        {state.accounts[id].stage !== 'eval' && <Tag tone="gray">{state.accounts[id].stage === 'funded' ? 'Funded' : 'Passed'}</Tag>}
      </span>
      <span className="justify-between">
        <b className="text-lg font-semibold">{usd(l.balance)}</b>
        <span className={`font-semibold ${l.old ? 'text-text-secondary' : signClass(change)}`}>{pct(change)}</span>
      </span>
      {l.old && <span className="text-text-secondary">Read {ago(l.old)}</span>}
      {l.target != null && (
        <>
          <Meter tone="act" value={l.target} label="Way to its target" />
          <span className="text-text-secondary">{fmt(l.target * 100, 0)}% of the way to its target</span>
        </>
      )}
    </button>
  )
}

function Month({ state, now }: { state: DeskState; now: number }) {
  const month = new Date(now).toISOString().slice(0, 7)
  const closed = closedRows(state).filter((r) => r.closed && new Date(r.closed).toISOString().startsWith(month))
  const days = [...byDay(closed, (r) => r.pnl_pct).values()]
  const took = closed.map((r) => Date.parse(r.closed!) - Date.parse(r.opened ?? '')).filter((x) => x > 0)
  const paid = state.payouts.reduce((t, x) => t + (Number(x.net_usd) || 0), 0)
  const best = days.length ? Math.max(...days) : null
  const worst = days.length ? Math.min(...days) : null
  const rows: [string, string, string?][] = [
    ['Closed trades', String(closed.length)],
    ...(days.length ? ([['Days with a close', String(days.length)], ['Best day', pct(best), signClass(best)], ['Worst day', pct(worst), signClass(worst)]] as [string, string, string?][]) : []),
    ['Average hold', closed.length < ENOUGH_TRADES || !took.length ? 'Needs more trades' : heldFor(took.reduce((x, y) => x + y, 0) / took.length)],
    ['Paid out so far', usd(paid)],
  ]
  return (
    <Panel className="acct-month">
      <PanelHeader title="This month" />
      <dl className="kv p-[var(--panel-pad)]">
        {rows.map(([k, v, tone]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd className={tone}>{v}</dd>
          </div>
        ))}
      </dl>
    </Panel>
  )
}

function ValueCurve({ state, id, now }: { state: DeskState; id: AcctId; now: number }) {
  const [what, setWhat] = useState<'value' | 'dd'>('value')
  const [range, setRange] = useRange('accounts.range')
  const l = accountLine(state, id)
  // The curve ends at the balance, so whatever the journal didn't log sits before its first trade.
  const all = useMemo(() => {
    const total = perfStats(state.rows, id).pnlUsd
    return equityCurve(state.rows, l.balance - total, id)
  }, [state.rows, id, l.balance])
  const shown = lastDays(what === 'value' ? all : drawdown(all), daysOf(range), now)
  const known = l.known && l.leftToday > 0
  const marks: Mark[] = [
    ...(known ? [{ value: l.balance - l.leftToday - l.atRisk, label: `Today’s limit ${usd(l.balance - l.leftToday - l.atRisk)}`, tone: 'warn' as const }] : []),
    { value: l.size - l.floorRoom, label: `Floor ${usd(l.size - l.floorRoom)}`, tone: 'down' },
  ]
  const body = () =>
    shown.length > 1 ? (
      what === 'value' ? <Curve tall points={shown} base={l.size} format={usd} marks={marks} label="Balance after each closed trade" /> : <Curve tall points={shown} format={(n) => pct(n, 1)} label="Drawdown in percent" />
    ) : (
      <EmptyBlock label="No closed trades on this account yet." />
    )
  return (
    <Panel className="flex flex-col">
      <Tabs
        label="Balance"
        value={what}
        onChange={setWhat}
        fill
        end={<Segmented label="Range" options={RANGE_OPTIONS} value={range} onChange={setRange} />}
        tabs={[
          { id: 'value', label: 'Balance', body },
          { id: 'dd', label: 'Drawdown', body },
        ]}
      />
    </Panel>
  )
}

function Rule({ name, value, of, share, tone, note }: { name: string; value: string; of: string; share: number; tone: 'ink' | 'up' | 'down' | 'warn' | 'act'; note: string }) {
  return (
    <div className="rule">
      <div>
        <span className="text-text-muted">{name}</span>
        <span className="text-text-secondary">
          <b className="text-text-primary">{value}</b> / {of}
        </span>
      </div>
      <Meter tone={share >= 1 ? 'down' : tone} value={share} label={name} />
      <small>{note}</small>
    </div>
  )
}

function LimitsNow({ state, id, now, mode }: { state: DeskState; id: AcctId; now: number; mode: string | null }) {
  const s = state.stats[id]
  const lim = state.limits
  const l = accountLine(state, id)
  const lost = (room: number, stop: number) => Math.max(0, -pnlFromRoom(room, stop, s.open_risk))
  const day = lost(s.own_day_room, lim.dayLossPct)
  const week = lost(s.week_room, lim.weekLossPct)
  const total = Math.max(0, l.size - l.balance)
  const open = openRows(state).filter((r) => r.account === id).length
  const rest: [string, string][] = [
    ['Most risk per trade', `${fmt(id === 'propr' ? lim.riskPropr : lim.riskBreakout)}%`],
    ['Most in one direction', `${fmt(lim.sameSideRisk)}%`],
    ['Wait after a loss', `${lim.cooldownMin} min`],
    ['Loosening a limit', 'takes 24 hours'],
    ...(mode ? [['Orders', mode] as [string, string]] : []),
  ]
  const firm = [
    `Lose no more than ${usd((s.daily / 100) * l.size)} in a day, ${fmt(s.daily)}%.`,
    `Never fall under ${usd(l.size - l.floorRoom)}.`,
    ...(l.targetUsd > 0 && state.accounts[id].stage === 'eval' ? [`Reach ${usd(l.size + l.targetUsd)} to pass.`] : []),
    `You keep ${fmt(state.accounts[id].split)}% of the profit${state.accounts[id].stage === 'funded' ? '' : ' once funded'}.`,
  ]
  const left = (n: number) => fmt(Math.max(0, n))
  return (
    <Panel>
      <PanelHeader title="Limits">
        <span className="text-text-secondary">Day starts again {nextReset(id, now)}</span>
        <HowToRead terms={ACCT_TERMS}>The account against the firm’s rules and your own stops. The gate uses these same numbers to say go or block.</HowToRead>
      </PanelHeader>
      <Rule name="Loss today" value={l.old ? 'Not known' : usd((day / 100) * l.size)} of={usd(l.dayLimit)} share={l.old ? 0 : day / lim.dayLossPct} tone="up" note={l.old ? `Read ${ago(l.old, now)}` : l.noStop.length ? 'A trade has no stop' : `${usd(l.leftToday)} left${l.atRisk > 0 ? ' if the open stops fill' : ''}`} />
      <Rule name="Total loss" value={usd(total)} of={usd(l.floorRoom)} share={total / l.floorRoom} tone="up" note={l.old ? `Read ${ago(l.old, now)}` : l.noStop.length ? 'A trade has no stop' : `${usd(l.aboveFloor)} above the floor${l.atRisk > 0 ? ' if the open stops fill' : ''}`} />
      <Rule name="At risk now" value={`${fmt(s.open_risk)}%`} of={`${fmt(lim.openRisk)}%`} share={s.open_risk / lim.openRisk} tone={l.old ? 'ink' : 'warn'} note={`${left(lim.openRisk - s.open_risk)}% left, ${open === 1 ? '1 open position' : `${open} open positions`}`} />
      <Rule name="Losing trades today" value={l.old ? 'Not known' : String(s.today_losses)} of={String(lim.dayLosses)} share={l.old ? 0 : s.today_losses / lim.dayLosses} tone="act" note={l.old ? `Read ${ago(l.old, now)}` : `${Math.max(0, lim.dayLosses - s.today_losses)} left`} />
      <Rule name="Loss this week" value={`${fmt(week)}%`} of={`${fmt(lim.weekLossPct)}%`} share={week / lim.weekLossPct} tone="up" note={`${left(lim.weekLossPct - week)}% left, starts again Monday`} />
      <div className="rule">
        <h3 className="rule-name">The firm’s rules</h3>
        <ul className="rule-words">
          {firm.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
      </div>
      <dl className="kv p-[var(--panel-pad)]">
        {rest.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </Panel>
  )
}

/** What each of the last 20 days closed, against the daily limit. */
function Days({ state, limit, now }: { state: DeskState; limit: number; now: number }) {
  const by = byDay(state.rows, (r) => r.pnl_pct)
  const days = Array.from({ length: 20 }, (_, i) => new Date(now - (19 - i) * 86_400_000).toISOString().slice(0, 10))
  const vals = days.map((d) => by.get(d) ?? 0)
  const top = Math.max(0.5, ...vals)
  const low = Math.max(limit * 1.1, -Math.min(...vals))
  const H = 150
  const y = (v: number) => ((top - v) / (top + low)) * H
  const lost = vals.filter((v) => v < 0).length
  return (
    <Panel>
      <PanelHeader title="Last 20 days">
        <span className="text-text-secondary">limit {fmt(limit)}% a day</span>
      </PanelHeader>
      <div className="p-[var(--panel-pad)]">
        <svg viewBox={`0 0 320 ${H}`} className="days" role="img" aria-label={`Closed result by day, last 20 days: ${vals.filter((v) => v > 0).length} up, ${lost} down, worst ${pct(Math.min(0, ...vals))}.`}>
          {vals.map((v, i) => (
            <rect key={days[i]} x={i * 16 + 2} width="12" rx="1.5" y={v > 0 ? y(v) : y(0)} height={Math.max(1.5, Math.abs(y(v) - y(0)))} className={v > 0 ? 'fill-green' : v < 0 ? 'fill-red' : 'fill-active'}>
              <title>{`${dayText(days[i])}: ${pct(v)}`}</title>
            </rect>
          ))}
          <line x1="0" x2="320" y1={y(-limit)} y2={y(-limit)} strokeDasharray="4 4" className="stroke-amber" />
        </svg>
      </div>
    </Panel>
  )
}

// ---------- the plan for both firms ----------

function ThePlan({ state }: { state: DeskState }) {
  const a = state.accounts
  const passed = IDS.filter((id) => a[id].stage === 'passed')
  const paid = state.payouts.reduce((t, p) => t + (Number(p.net_usd) || 0), 0)
  const stage = planStage(a)
  const next = PLAN[stage]
  return (
    <>
      <Roles />
      <section className="plan-part">
        <h3>$10K to $100K on both firms</h3>
          <p className="m-0 px-[var(--panel-pad)] pt-3 text-base text-text-primary">
            {passed.length
              ? passed.map((id) => `${FIRM[id]} ${cap(a[id].plan)} ${usd(a[id].size)} passed its evaluation; funding waits on your KYC and the agreement.`).join(' ')
              : IDS.every((id) => a[id].stage === 'funded')
                ? 'Both accounts are funded.'
                : 'Evaluations under way.'}
          </p>
          <div className="grid grid-cols-2 md:grid-cols-4">
            {IDS.map((id) => (
              <MetricStat key={id} label={FIRM[id]} value={usd(a[id].size)} delta={`${cap(a[id].plan)} · ${STAGE[a[id].stage].toLowerCase()} · ${a[id].split}% split`} />
            ))}
            <MetricStat label="Paid out so far" value={usd(paid)} />
            <MetricStat label="Plan stage" value={`${stage} of ${PLAN.length}`} delta={next ? `next: ${next.buy}` : 'plan complete'} />
          </div>
          <p className="m-0 px-[var(--panel-pad)] pb-2 text-sm text-text-muted max-w-[100ch]">
            Each rung after the first is paid from payouts, never savings. Funded accounts keep running, so capital stacks. The long run: max out both
            firms, about $400K funded.
          </p>
          <DataTable columns={PLAN_COLS} rows={PLAN.map((row, i) => ({ ...row, n: i + 1, stage }))} rowKey={(x) => x.buy} isSelected={(x) => x.n === stage} />
          <div className="p-[var(--panel-pad)] flex flex-col gap-2 text-sm">
            <p className="m-0 text-text-primary">
              {next
                ? `Stage ${stage + 1} (${next.buy}) is due once unspent payouts reach ${usd(next.fee * 2)}, twice its ${usd(next.fee)} fee. Paid out so far: ${usd(paid)}.`
                : 'Every rung is bought. Next is topping both firms up to their caps.'}
            </p>
            <span className="label">Moving up</span>
            <ul className="m-0 pl-5 list-disc text-text-muted">
              <li>Buy the next rung only when unspent payouts cover twice its fee.</li>
              <li>A failed evaluation is retried once at the same rung, from payouts, before moving on.</li>
              <li>A breached funded account is rebought at the same size before the next rung.</li>
              <li>Propr rungs go ahead only while its reserve holds and payouts aren’t capped; otherwise that money goes to the next Breakout rung.</li>
              <li>Use the cheaper routes below on every purchase.</li>
            </ul>
          </div>
      </section>
      <section className="plan-part">
        <h3>Budget route</h3>
        <DataTable columns={ROUTE_COLS} rows={ROUTES} rowKey={(x) => x.pair} isSelected={(x) => x.pick} />
        <div className="p-[var(--panel-pad)] flex flex-col gap-2 text-sm">
          <span className="label">Cheaper routes</span>
          <ul className="m-0 pl-5 list-disc text-text-muted">
            <li>Breakout’s 5% first-order code, on base fees.</li>
            <li>Breakout Spark waitlist.</li>
            <li>Propr code drops of 20–25% every few weeks.</li>
          </ul>
        </div>
      </section>
    </>
  )
}

// ---------- the tables' columns ----------

const PLAN_COLS: Column<(typeof PLAN)[number] & { n: number; stage: number }>[] = [
  { key: 'n', label: 'Stage', priority: 1, render: (x) => `${x.n}${x.n === x.stage ? ' · now' : x.n < x.stage ? ' · done' : ''}` },
  { key: 'buy', label: 'Buy', priority: 1, render: (x) => <span className="text-text-primary">{x.buy}</span>, list: 'head' },
  { key: 'fee', label: 'Fee', priority: 1, align: 'right', render: (x) => usd(x.fee) },
  { key: 'funded', label: 'Funded total', priority: 1, align: 'right', render: (x) => `$${x.funded}K` },
  { key: 'net', label: 'Net a month at 1.6%', priority: 1, align: 'right', render: (x) => usd(x.net) },
]

interface Route {
  pair: string
  fee: string
  funded: string
  why: string
  pick: boolean
}
const ROUTES: Route[] = [
  { pair: 'Breakout Pro $10K + Propr Pro $10K', fee: '$150', funded: '$20K', why: 'The pick: same rules on both (12% target, 5% floor)', pick: true },
  { pair: 'Breakout Pro $25K + Propr Pro $5K', fee: '$195', funded: '$30K', why: 'Best value per dollar at $200', pick: false },
  { pair: 'Breakout Pro $10K + Propr Turbo $10K', fee: '$115', funded: '$20K', why: 'Cheapest; Propr side fragile (3% floor)', pick: false },
]
const ROUTE_COLS: Column<Route>[] = [
  { key: 'pair', label: 'Pair', priority: 1, render: (x) => x.pair },
  { key: 'fee', label: 'Fee', priority: 1, align: 'right', render: (x) => x.fee },
  { key: 'funded', label: 'Funded', priority: 1, align: 'right', render: (x) => x.funded },
  { key: 'why', label: 'Why', priority: 1, render: (x) => x.why, list: 'line' },
]

// ---------- every account ----------

const FROM: Record<DeskBalance['source'], string> = { ledger: 'Desk ledger', seed: 'Your dashboard', size: 'Starting size' }

interface AnyAccount {
  id: string
  name: string
  size: number | null
  balance: number | null
  /** What its open stops would lose, or why that isn't known. */
  risk: string
  read: string
}

/** Every account the desk or Propr lists, once: the firm's own read where there is one, else the desk's ledger. */
function everyAccount(state: DeskState): AnyAccount[] {
  const propr = new Map((state.propr.accounts ?? []).map((x) => [`propr-${shortPropr(x.accountId)}`, x]))
  const read = (x: NonNullable<DeskState['propr']['accounts']>[number]) => (x.error ? `Propr isn’t showing this account right now.${x.live ? ` Last read ${ago(x.live.readAt)}.` : ''}` : x.live ? `Propr, ${ago(x.live.readAt)}` : 'Not read yet')
  const risk = (x: NonNullable<DeskState['propr']['accounts']>[number] | undefined) => (!x?.live ? '' : x.live.openRiskUsd == null ? `No stop on ${x.live.unprotected.join(', ')}` : usd(x.live.openRiskUsd))
  const listed = (state.desk?.accounts ?? []).map((b) => {
    const x = propr.get(b.id)
    propr.delete(b.id)
    return { id: b.id, name: `${b.label}${b.enabled ? '' : ' (off)'}`, size: b.size, balance: x?.live?.balance ?? b.balance, risk: risk(x), read: x && (x.live || x.error) ? read(x) : `${FROM[b.source]}${b.at ? `, ${ago(b.at)}` : ''}` }
  })
  // Without the desk's list (an older server), Propr's own. An account named only by its end has no other name.
  return [...listed, ...[...propr].map(([id, x]) => ({ id, name: `Propr, ending ${shortPropr(x.accountId).slice(-4)}`, size: x.live?.startingBalance ?? null, balance: x.live?.balance ?? null, risk: risk(x), read: read(x) }))]
}

const EVERY_COLS: Column<AnyAccount>[] = [
  { key: 'name', label: 'Account', priority: 1, render: (x) => <span className="font-medium text-text-primary">{x.name}</span>, list: 'head' },
  { key: 'balance', label: 'Balance', priority: 1, align: 'right', render: (x) => (x.balance == null ? '' : usd(x.balance)), list: 'end' },
  { key: 'size', label: 'Size', priority: 1, align: 'right', render: (x) => (x.size == null ? '' : usd(x.size)) },
  { key: 'change', label: 'Change', priority: 1, align: 'right', render: (x) => (x.balance == null || !x.size ? '' : <span className={signClass(x.balance - x.size)}>{pct(((x.balance - x.size) / x.size) * 100)}</span>) },
  { key: 'risk', label: 'At risk now', priority: 1, align: 'right', render: (x) => x.risk },
  { key: 'read', label: 'Read from', priority: 1, render: (x) => <span className="text-text-secondary">{x.read}</span>, list: 'line' },
]

function EveryAccount({ rows, error }: { rows: AnyAccount[]; error?: string | null }) {
  return (
    <>
      {error && <ErrorBlock message={`The desk’s account list couldn’t be read. ${reasonText(error, '')}`} />}
      {rows.length ? <DataTable columns={EVERY_COLS} rows={rows} rowKey={(x) => x.id} /> : !error && <EmptyBlock label="No account is listed yet." />}
    </>
  )
}

// ---------- roles ----------

// The account plan (docs/account-plan.md, 25 Nov 2026): what each account is for. No sizing rules here; those come
// from the profile, the regime and the setup.
const ROLES: Array<[AcctId, string, string]> = [
  ['breakout', 'The big swings, held for days. Profit stays here to compound.', 'Left to build; taken when the next rung or a need calls for it.'],
  ['propr', 'Control trades: leverage chosen per position, laddered entries at dislocations.', 'Taken early and often, never left to build. Each one needs every position closed.'],
]

const ROLE_COLS: Column<(typeof ROLES)[number]>[] = [
  { key: 'id', label: 'Account', priority: 1, render: ([id]) => <span className="font-medium text-text-primary">{FIRM[id]}</span> },
  { key: 'role', label: 'Role', priority: 1, render: ([, role]) => role, list: 'line' },
  { key: 'payouts', label: 'Payouts', priority: 1, render: ([, , payouts]) => payouts },
]

function Roles() {
  return (
    <section className="plan-part">
      <h3>What each account is for</h3>
        <DataTable columns={ROLE_COLS} rows={ROLES} rowKey={([id]) => id} />
        <div className="p-[var(--panel-pad)] flex flex-col gap-2 text-sm">
          <p className="m-0 text-text-primary max-w-[100ch]">
            “It’s a double bind really, but it’s what we have, so we’ll have to run with it.” Propr lets you pick the leverage, but its reserve is
            thin and unpublished, so profit leaves Propr fast and stays on Breakout.
          </p>
          <ul className="m-0 pl-5 list-disc text-text-muted">
            <li>Longs and shorts on equal footing on both accounts.</li>
            <li>Never opposite positions across the two accounts or against any outside venue: both firms ban it, correlated assets included.</li>
            <li>
              Propr Max: no core slot. Its daily limit caps a multi-day index hold near 0.5x Nasdaq or 0.75x S&amp;P, the regular challenges already
              trade indices at 10x, and it can’t hedge the crypto book. Only a small weekend-dislocation account would fit.
            </li>
          </ul>
        </div>
    </section>
  )
}

// ---------- payouts ----------

function Payouts({ state, id: account }: { state: DeskState; id: AcctId }) {
  const { setState, refresh } = useDesk()
  const [net, setNet] = useState('')
  const [date, setDate] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (fn: () => Promise<{ state: DeskState }>, after?: () => void) => {
    setBusy(true)
    setError(null)
    try {
      setState((await fn()).state)
      after?.()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }
  const cols: Column<DeskState['payouts'][number]>[] = [
    { key: 'date', label: 'Date', priority: 1, render: (p) => dayText(p.date.slice(0, 10)), list: 'head' },
    { key: 'net', label: 'Received', priority: 1, align: 'right', render: (p) => usd(p.net_usd), list: 'end' },
    {
      key: 'remove',
      label: '',
      priority: 1,
      align: 'right',
      render: (p) => (
        <PressButton
          tier="danger"
          waiting="Removing…"
          failed="Not removed"
          recheck={refresh}
          confirm={{ ask: 'Remove this payout?', go: 'Remove payout' }}
          aria-label={`Remove the ${usd(p.net_usd)} payout of ${dayText(p.date.slice(0, 10))}`}
          onPress={async () => setState((await api<{ state: DeskState }>(`/api/payouts/${p.id}`, { method: 'DELETE' })).state)}
        >
          Remove
        </PressButton>
      ),
    },
  ]
  return (
    <>
        <form
          className="p-[var(--panel-pad)] flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void run(() => api('/api/payouts', { body: { account, net_usd: net, date: date || undefined } }), () => setNet(''))
          }}
        >
          <div className="field-grid">
            <label className="field">
              <span className="label">Net USD received</span>
              <input value={net} onChange={(e) => setNet(e.target.value)} inputMode="decimal" required />
            </label>
            <label className="field">
              <span className="label">Date (empty = today)</span>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button tier="plain" type="submit" disabled={busy || !net.trim()}>
              Add payout
            </Button>
            {error && (
              <span role="alert" className="text-sm text-red-text">
                {error}
              </span>
            )}
          </div>
        </form>
        {state.payouts.length === 0 ? (
          <EmptyBlock label="No payouts yet. Add one when a firm pays you; the plan counts them." />
        ) : (
          <DataTable columns={cols} rows={state.payouts} rowKey={(p) => String(p.id)} />
        )}
    </>
  )
}

// ---------- account settings ----------

const RULES: { key: 'target_pct' | 'floor_pct' | 'daily_pct'; label: string; now: (s: AcctState) => number; range: string }[] = [
  { key: 'target_pct', label: 'Profit target %', now: (s) => s.tgt, range: '1 to 100' },
  { key: 'floor_pct', label: 'Max loss (floor) %', now: (s) => s.dd, range: '0.5 to 50' },
  { key: 'daily_pct', label: 'Daily loss limit %', now: (s) => s.daily, range: '0.5 to 50' },
]

type AcctFormState = { size: string; plan: Account['plan']; split: string; stage: Account['stage']; target_pct: string; floor_pct: string; daily_pct: string }
const formOf = (a: Account): AcctFormState => ({
  size: String(a.size),
  plan: a.plan,
  split: String(a.split),
  stage: a.stage,
  target_pct: a.target_pct != null ? String(a.target_pct) : '',
  floor_pct: a.floor_pct != null ? String(a.floor_pct) : '',
  daily_pct: a.daily_pct != null ? String(a.daily_pct) : '',
})

/** Everything the card above states about the account: its size, plan, split and stage, and the firm's rules for it. */
function AccountForm({ id, acct, s }: { id: AcctId; acct: Account; s: AcctState }) {
  const { setState } = useDesk()
  const [form, setForm] = useState(() => formOf(acct))
  const [dirty, setDirty] = useState(false)
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const key = JSON.stringify(formOf(acct))
  useEffect(() => {
    if (!dirty) setForm(formOf(acct))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const edit = (patch: Partial<AcctFormState>) => {
    setForm((f) => ({ ...f, ...patch }))
    setDirty(true)
    setStatus(null)
  }
  const save = async () => {
    setBusy(true)
    try {
      const res = await api<{ state: DeskState }>(`/api/accounts/${id}`, { method: 'PUT', body: form })
      setDirty(false)
      setState(res.state)
      const saved = formOf(res.state.accounts[id])
      // The server keeps the old value when one is out of range, so say which rather than "Saved".
      const num = (x: string) => (x.trim() === '' ? '' : String(Number(x.trim().replace(',', '.'))))
      const kept = (['size', 'split', 'target_pct', 'floor_pct', 'daily_pct'] as const).filter((k) => num(form[k]) !== num(saved[k]))
      setForm(saved)
      setStatus(
        kept.length
          ? { text: `Saved, except ${kept.map((k) => k.replace('_pct', ' %').replace('_', ' ')).join(', ')}: out of range, so left as it was. Size is $1,000 to $500,000, split 50 to 100, target 1 to 100, floor and daily limit 0.5 to 50.`, error: true }
          : { text: 'Saved. The page and the gate use these now.' },
      )
    } catch (e) {
      setStatus({ text: `Not saved: ${errText(e)}`, error: true })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="field-grid">
        <label className="field">
          <span className="label">Size $</span>
          <input value={form.size} onChange={(e) => edit({ size: e.target.value })} inputMode="numeric" />
        </label>
        <label className="field">
          <span className="label">Plan</span>
          <select value={form.plan} onChange={(e) => edit({ plan: e.target.value as Account['plan'] })}>
            <option value="classic">Classic</option>
            <option value="pro">Pro</option>
            <option value="turbo">Turbo</option>
          </select>
        </label>
        <label className="field">
          <span className="label">Profit split %</span>
          <input value={form.split} onChange={(e) => edit({ split: e.target.value })} inputMode="numeric" />
        </label>
        <label className="field">
          <span className="label">Stage</span>
          <select value={form.stage} onChange={(e) => edit({ stage: e.target.value as Account['stage'] })}>
            <option value="eval">Evaluation</option>
            <option value="passed">Passed, funding pending</option>
            <option value="funded">Funded</option>
          </select>
        </label>
        {RULES.map((r) => (
          <label key={r.key} className="field">
            <span className="label">{r.label}</span>
            <input value={form[r.key]} onChange={(e) => edit({ [r.key]: e.target.value })} inputMode="decimal" placeholder={form[r.key] === '' && acct[r.key] == null ? `${fmt(r.now(s))} (plan default)` : 'plan default'} title={`${r.range}. Empty uses the plan’s default.`} />
          </label>
        ))}
      </div>
      <p className="m-0 text-sm text-text-muted max-w-[80ch]">
        Target, floor and daily limit are the firm’s rules for this account. Leave one empty to use the {cap(form.plan)} plan’s usual figure; type your
        firm’s own when it differs. The gate blocks against these.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <Button tier="plain" onClick={save} disabled={busy || !dirty}>
          {busy ? 'Saving…' : `Save ${FIRM[id]}`}
        </Button>
        <span aria-live="polite" className={`text-sm ${status?.error ? 'text-red-text' : 'text-text-secondary'}`}>
          {status?.text}
        </span>
      </div>
    </div>
  )
}

// ---------- limits ----------

const LIMIT_FIELDS: { key: Exclude<keyof Limits, 'oneAlt'>; label: string; mode: 'decimal' | 'numeric' }[] = [
  { key: 'riskBreakout', label: 'Risk Breakout %', mode: 'decimal' },
  { key: 'riskPropr', label: 'Risk Propr %', mode: 'decimal' },
  { key: 'openRisk', label: 'Open risk %', mode: 'decimal' },
  { key: 'sameSideRisk', label: 'One direction %', mode: 'decimal' },
  { key: 'dayLossPct', label: 'Day stop %', mode: 'decimal' },
  { key: 'dayLosses', label: 'Losses a day', mode: 'numeric' },
  { key: 'weekLossPct', label: 'Week stop %', mode: 'decimal' },
  { key: 'minRR', label: 'Full-size R:R', mode: 'decimal' },
  { key: 'rrFloor', label: 'R:R floor', mode: 'decimal' },
  { key: 'cooldownMin', label: 'Cooldown min', mode: 'numeric' },
]

function LimitsForm({ state }: { state: DeskState }) {
  const { setState } = useDesk()
  const fromLimits = (l: Limits) => ({ nums: Object.fromEntries(LIMIT_FIELDS.map((f) => [f.key, String(l[f.key])])) as Record<string, string>, oneAlt: l.oneAlt })
  // The form shows what he asked for: the pending (looser) values when a change is waiting its 24 hours.
  const shown = state.pending?.limits ?? state.limits
  const [form, setForm] = useState(() => fromLimits(shown))
  const [dirty, setDirty] = useState(false)
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const key = JSON.stringify(shown)
  useEffect(() => {
    if (!dirty) setForm(fromLimits(shown))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const edit = (patch: Partial<typeof form>) => {
    setForm((f) => ({ ...f, ...patch }))
    setDirty(true)
    setStatus(null)
  }
  const save = async () => {
    setBusy(true)
    try {
      const res = await api<{ applied: 'now' | 'in 24h'; state: DeskState }>('/api/limits', { method: 'PUT', body: { ...form.nums, oneAlt: form.oneAlt } })
      setDirty(false)
      setState(res.state)
      setStatus({ text: res.applied === 'now' ? 'Saved. In force now.' : `Tighter values apply now; the looser ones from ${when(res.state.pending?.effectiveAt)}.` })
    } catch (e) {
      setStatus({ text: `Not saved: ${errText(e)}`, error: true })
    } finally {
      setBusy(false)
    }
  }
  const pend = state.pending
  const changed = pend ? LIMIT_FIELDS.filter((f) => pend.limits[f.key] !== state.limits[f.key]) : []
  return (
    <div className="p-[var(--panel-pad)] flex flex-col gap-3">
        <ul className="m-0 pl-5 list-disc">
          {state.rules.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
        {pend && (
          <div className="px-3 py-2 text-sm bg-amber-bg rounded-control text-text-primary" role="status">
            <span className="text-amber font-medium">Pending: </span>
            looser limits take effect {when(pend.effectiveAt)}. Until then the rules above are in force.
            {changed.length > 0 && (
              <span className="tabular">
                {' '}
                {changed.map((f) => `${f.label} ${state.limits[f.key]} → ${pend.limits[f.key]}`).join(' · ')}
                {pend.limits.oneAlt !== state.limits.oneAlt ? ` · One alt at a time ${state.limits.oneAlt ? 'on → off' : 'off → on'}` : ''}
              </span>
            )}
          </div>
        )}
        <p className="m-0 text-sm text-text-muted">Tighter values apply at once. Anything looser waits 24 hours, so a limit can’t be talked down in the heat of a trade.</p>
        <div className="field-grid">
          {LIMIT_FIELDS.map((f) => (
            <label key={f.key} className="field">
              <span className="label">{f.label}</span>
              <input inputMode={f.mode} value={form.nums[f.key] ?? ''} onChange={(e) => edit({ nums: { ...form.nums, [f.key]: e.target.value } })} />
            </label>
          ))}
        </div>
        <label className="inline-flex items-center gap-2 text-base">
          <input type="checkbox" checked={form.oneAlt} onChange={(e) => edit({ oneAlt: e.target.checked })} /> One alt at a time
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <Button tier="plain" onClick={save} disabled={busy}>
            Save limits
          </Button>
          <span aria-live="polite" className={`text-sm ${status?.error ? 'text-red-text' : 'text-text-secondary'}`}>
            {status?.text}
          </span>
        </div>
    </div>
  )
}
