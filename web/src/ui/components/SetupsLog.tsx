// The desk's setups log: every entry it built or refused, newest first, with what you need to judge it and type it in
// by hand at the firm, one line each; a row opens to its reasons. In dry mode this is the desk's only output. Nothing here
// places an order: Copy gives the ticket as text, Write a plan opens it in the ticket on Trade.
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { setupsApi, type SetupEntry } from '../../lib/api'
import { ENDED, accountsOf, riskOf, type SetupRow, type SetupState } from '../../lib/setups'
import { reasonText } from '../../lib/errors'
import { copyText } from '../../lib/said'
import { useDesk } from '../../lib/desk'
import { useVisiblePoll } from '../../lib/hooks'
import { ago, fmt, px, usd, when } from '../../lib/num'
import { Tag, type Tone } from './Tag'
import { Button } from './Button'
import { EmptyBlock, ErrorBlock, SkeletonRows } from './state'
import { DataTable, type Column } from './DataTable'
import { tradePath } from '../../lib/trade'
import { HowToRead, type Term } from './HowToRead'
import { Panel, PanelBody, PanelHeader } from './Panel'
import { Segmented } from './Segmented'

const STATUS: Record<SetupEntry['status'], { label: string; tone: Tone }> = {
  ready: { label: 'Ready', tone: 'green' },
  dry: { label: 'Dry run', tone: 'gray' },
  refused: { label: 'Refused', tone: 'red' },
  skipped: { label: 'Skipped', tone: 'gray' },
  failed: { label: 'Failed', tone: 'amber' },
}
const SOURCE: Record<SetupEntry['source'], string> = { routine: 'Claude routine', rules: 'Radar rules', agent: 'Desk agent', manual: 'Your setup' }

const TERMS: readonly Term[] = [
  ['Live', 'its time isn’t up, the price hasn’t touched its stop or its first target, and its account is active. Worked out from hourly candles each time.'],
  ['Ended', 'one of those no longer holds; the last column says which.'],
  ['Dry run', 'built and sized for the account, nothing recorded or sent. Yours to place by hand if you want it.'],
  ['Ready', 'handed out: a ticket for Breakout, an order or proposal for Propr.'],
  ['Refused', 'the desk’s guards or the firm’s rules said no; the reason is on the card.'],
  ['% of daily room', 'the trade’s risk to its stop against what the account can still lose today before the firm’s daily limit, after open stops.'],
  ['% of floor room', 'the same against the room above the maximum-loss floor.'],
]

/** The ticket as plain text, one line per field. */
export function setupText(x: SetupEntry): string {
  const tps = x.targets.map(px).join(' / ')
  return [
    `${x.accountLabel ?? 'All accounts'} · ${x.side.toUpperCase()} ${x.coin} · ${x.orderType} ${px(x.entry)} (${STATUS[x.status].label}, ${SOURCE[x.source]}, ${x.at.slice(0, 16).replace('T', ' ')}Z)`,
    x.qty != null ? `Size: ${fmt(x.qty, 6)} ${x.coin} = ${usd(x.notionalUsd)} notional @ ${x.leverage}x` : null,
    `Stop ${px(x.stop)} | TP ${tps}`,
    x.riskUsd != null ? `Risk ${usd(x.riskUsd)} (${x.riskPct}% of balance) | R:R ${x.rr}` : null,
    x.room ? `Room: daily ${usd(x.room.dailyUsd)}${x.riskOfDailyPct != null ? ` (this uses ${x.riskOfDailyPct}%)` : ''} | floor ${usd(x.room.floorUsd)}${x.riskOfFloorPct != null ? ` (${x.riskOfFloorPct}%)` : ''}${x.room.toTargetUsd != null ? ` | to target ${usd(x.room.toTargetUsd)}` : ''}` : null,
    `Trigger: ${x.trigger}`,
    `Why: ${x.reason}`,
    `Wrong if: ${x.invalidation}`,
    x.checks.length ? `Checks: ${x.checks.join('; ')}` : null,
    x.warnings.length ? `Warnings: ${x.warnings.join('; ')}` : null,
    x.refusal ? `Not sent: ${x.refusal}` : null,
    x.expiresAt ? `Lapses ${x.expiresAt.slice(0, 16).replace('T', ' ')}Z` : null,
  ].filter(Boolean).join('\n')
}

const EMPTY: Record<SetupState, string> = { live: 'No live setup right now.', ended: 'No setup has ended lately.', refused: 'Nothing refused lately.' }

const SIDE = { long: { tone: 'green', word: 'Long' }, short: { tone: 'red', word: 'Short' } } as const

const COLS: Column<SetupRow>[] = [
  { key: 'coin', label: 'Coin', priority: 1, sortValue: (x) => x.coin, render: (x) => <span className="font-semibold text-text-primary">{x.coin}</span>, list: 'head' },
  { key: 'side', label: 'Side', priority: 1, sortValue: (x) => x.side, render: (x) => <Tag tone={SIDE[x.side].tone}>{SIDE[x.side].word}</Tag>, list: 'head' },
  { key: 'entry', label: 'Entry', priority: 1, align: 'right', render: (x) => px(x.entry) },
  { key: 'stop', label: 'Stop', priority: 1, align: 'right', render: (x) => <span className="text-red-text">{px(x.stop)}</span> },
  { key: 'target', label: 'Target', priority: 2, align: 'right', render: (x) => <span className="text-green-text">{px(x.targets[0])}</span> },
  { key: 'risk', label: 'At risk', priority: 2, align: 'right', sortValue: (x) => riskOf(x) ?? 0, render: (x) => usd(riskOf(x)) },
  { key: 'rr', label: 'R:R', priority: 1, align: 'right', sortValue: (x) => x.rr ?? 0, render: (x) => fmt(x.rr), list: 'end' },
  { key: 'acct', label: 'Account', priority: 3, sortValue: accountsOf, render: accountsOf },
  { key: 'at', label: 'Built', priority: 2, align: 'right', sortValue: (x) => x.at, render: (x) => <span title={when(x.at)}>{ago(x.at)}</span> },
  { key: 'status', label: 'Status', priority: 1, sortValue: (x) => x.ended ?? x.status, render: (x) => <Tag tone={x.ended ? 'gray' : STATUS[x.status].tone}>{x.ended ? ENDED[x.ended] : STATUS[x.status].label}</Tag>, list: 'end' },
]

/** Puts a setup in the ticket on Trade. Nothing is saved or sent. */
function useTake() {
  const { writePlan } = useDesk()
  const navigate = useNavigate()
  return (x: SetupRow) => {
    writePlan({ account: x.platform === 'breakout' ? 'breakout' : 'propr', pair: x.coin, side: x.side, ladder: [{ price: x.entry, size: x.qty ?? null }], stop: x.stop, target: x.targets[0] ?? null, note: `${SOURCE[x.source]}: ${x.reason}`.slice(0, 200) })
    navigate(tradePath(x.coin), { state: { ticket: true } })
  }
}

/** What a row opens to: the reasons, the size against the room, and what to do with it. */
function SetupDetail({ x, onChart, charted }: { x: SetupRow; onChart?: (x: SetupRow) => void; charted: boolean }) {
  const toPlan = useTake()
  const says: [string, string, string?][] = [
    ['Why', x.reason],
    ['Trigger', x.trigger],
    ...(x.unchecked && x.state === 'live' ? [['Price', 'Not checked against its stop and target: the candles didn’t load.'] as [string, string]] : []),
    ['Wrong if', x.invalidation],
    ...(x.warnings.length ? [['Warnings', x.warnings.join(' · '), 'text-amber'] as [string, string, string]] : []),
    ...(x.refusal ? [['Not sent', reasonText(x.refusal, 'The firm or the desk refused it.'), 'text-red-text'] as [string, string, string]] : []),
    ...(x.checks.length ? [['Checks', x.checks.join(' · ')] as [string, string]] : []),
  ]
  const facts: [string, string][] = [
    ...(x.targets.length > 1 ? [['Targets', x.targets.map(px).join(' / ')] as [string, string]] : []),
    ...(x.sizes.length > 1 ? x.sizes.map((s): [string, string] => [s.accountLabel ?? 'Every account', s.qty != null ? `${fmt(s.qty, 6)} ${x.coin}, ${usd(s.riskUsd)} at risk${s.riskOfDailyPct != null ? `, ${s.riskOfDailyPct}% of today’s room` : ''}` : 'Not sized']) : []),
    ...(x.sizes.length === 1 && x.qty != null ? [['Size', `${fmt(x.qty, 6)} ${x.coin} · ${usd(x.notionalUsd)} at ${x.leverage}x`] as [string, string]] : []),
    ...(x.sizes.length === 1 && x.riskUsd != null ? [['Risk', `${usd(x.riskUsd)} · ${x.riskPct}% of the account`] as [string, string]] : []),
    ...(x.sizes.length === 1 && x.room ? [['Of today’s room', `${x.riskOfDailyPct ?? '—'}% of ${usd(x.room.dailyUsd)}`] as [string, string], ['Of the room to the floor', `${x.riskOfFloorPct ?? '—'}% of ${usd(x.room.floorUsd)}`] as [string, string]] : []),
    ['From', SOURCE[x.source]],
    ...(x.expiresAt ? [['Lapses', when(x.expiresAt)] as [string, string]] : []),
  ]
  return (
    <div className="flex flex-col gap-2 text-sm">
      <dl className="says">
        {says.map(([k, v, tone]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd className={tone}>{v}</dd>
          </div>
        ))}
      </dl>
      <dl className="kv kv--cols tabular">
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap gap-2">
        {x.accountId && x.state === 'live' && <Button onClick={() => toPlan(x)}>Write a ticket</Button>}
        {onChart && x.state !== 'refused' && (
          <Button onClick={() => onChart(x)} disabled={charted}>
            {charted ? 'On the chart' : 'Show on chart'}
          </Button>
        )}
        <Button onClick={() => void copyText(x.sizes.map((s) => setupText({ ...x, ...s })).join('\n\n'))}>Copy ticket</Button>
      </div>
    </div>
  )
}

/** `account`: a desk account id or a platform (breakout, propr); all accounts when absent. `onChart` draws a setup's
 * entry, stop and targets; `chartedId` marks the one drawn. `bare` leaves the panel out, for a tab of the dock. `take`: a live row opens Trade with it in the ticket; the others open in place. */
export function SetupsLog({ account, title = 'Setups', limit = 30, onChart, chartedId = null, bare = false, take = false }: { account?: string; title?: string; limit?: number; onChart?: (x: SetupRow) => void; chartedId?: string | null; bare?: boolean; take?: boolean }) {
  const toTicket = useTake()
  const [filter, setFilter] = useState<SetupState>('live')
  const [looked, setLooked] = useState(false)
  const q = useVisiblePoll(() => setupsApi.byState({ state: filter, account, limit }), 120_000, [account, limit, filter])
  if (q.error && !q.data) {
    const failed = <ErrorBlock message={q.error} onRetry={q.refetch} />
    return bare ? (
      failed
    ) : (
      <Panel>
        <PanelHeader title={title} />
        {failed}
      </Panel>
    )
  }
  const rows = (q.data ?? []).slice(0, limit)
  // On Today an empty list has no panel. Trade's Setups tab has the ended and the refused ones.
  if (take && !looked && q.data && !rows.length) return null
  const picker = (
    <Segmented<SetupState>
      value={filter}
      onChange={(v) => (setLooked(true), setFilter(v))}
      label="Which setups"
      options={[
        { value: 'live', label: 'Live' },
        { value: 'ended', label: 'Ended' },
        { value: 'refused', label: 'Refused' },
      ]}
    />
  )
  const body =
    q.loading && !q.data ? (
      <SkeletonRows />
    ) : rows.length === 0 ? (
      <EmptyBlock label={EMPTY[filter]} />
    ) : (
      <DataTable
        columns={COLS}
        rows={rows}
        rowKey={(x) => x.id}
        sortable
        isSelected={(x) => x.id === chartedId}
        openLabel={(x) => `${x.coin} ${x.side} setup`}
        {...(take && filter === 'live' ? { onRowClick: toTicket } : { renderOpen: (x: SetupRow) => <SetupDetail x={x} onChart={onChart} charted={x.id === chartedId} /> })}
      />
    )
  if (bare) {
    return (
      <>
        <div className="flex justify-end px-2 py-1 border-b border-border-subtle">{picker}</div>
        {body}
      </>
    )
  }
  return (
    <Panel>
      <PanelHeader title={title}>{picker}</PanelHeader>
      <PanelBody>
        {body}
        <HowToRead terms={TERMS}>
          Every setup the desk built or refused, newest first. One sized for several accounts is one row; open it for each size. Nothing here places an order. Copy ticket gives it as text for the firm’s order form.
        </HowToRead>
      </PanelBody>
    </Panel>
  )
}
