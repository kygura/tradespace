// The desk's setups log: every entry it built or refused, newest first, with what you need to judge it and type it in
// by hand at the firm. In dry mode this is the desk's only output. Nothing here places an order: Copy gives the ticket
// as text (for the firm's order form or to talk it over with Claude), Write a plan opens it in the Journal's plan form.
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { setupsApi, type SetupEntry } from '../../lib/api'
import { reasonText } from '../../lib/errors'
import { useDesk } from '../../lib/desk'
import { useVisiblePoll } from '../../lib/hooks'
import { ago, fmt, px, usd, when } from '../../lib/num'
import { Badge, type Tone } from './Badge'
import { Button } from './Button'
import { EmptyBlock } from './state'
import { HowToRead, type Term } from './HowToRead'
import { Panel, PanelBody, PanelHeader } from './Panel'
import { Segmented } from './Segmented'

type Filter = 'all' | 'live' | 'refused'
/** The statuses each filter asks the server for: live is built or handed out, refused is everything else. */
const FILTER_STATUS: Record<Filter, string | undefined> = { all: undefined, live: 'ready,dry', refused: 'refused,skipped,failed' }
const STATUS: Record<SetupEntry['status'], { label: string; tone: Tone }> = {
  ready: { label: 'Ready', tone: 'green' },
  dry: { label: 'Dry run', tone: 'info' },
  refused: { label: 'Refused', tone: 'red' },
  skipped: { label: 'Skipped', tone: 'gray' },
  failed: { label: 'Failed', tone: 'amber' },
}
const SOURCE: Record<SetupEntry['source'], string> = { routine: 'Claude routine', rules: 'Radar rules', agent: 'Desk agent', manual: 'Your setup' }

const TERMS: readonly Term[] = [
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
    `Invalidation: ${x.invalidation}`,
    x.checks.length ? `Checks: ${x.checks.join('; ')}` : null,
    x.warnings.length ? `Warnings: ${x.warnings.join('; ')}` : null,
    x.refusal ? `Not sent: ${x.refusal}` : null,
    x.expiresAt ? `Lapses ${x.expiresAt.slice(0, 16).replace('T', ' ')}Z` : null,
  ].filter(Boolean).join('\n')
}

function Field({ k, v, tone }: { k: string; v: string; tone?: string }) {
  return (
    <div className="flex gap-2 text-sm">
      <span className="text-text-secondary shrink-0 w-[9ch]">{k}</span>
      <span className={tone ?? 'text-text-primary'}>{v}</span>
    </div>
  )
}

function SetupCard({ x, onChart, charted }: { x: SetupEntry; onChart?: (x: SetupEntry) => void; charted: boolean }) {
  const { writePlan } = useDesk()
  const navigate = useNavigate()
  const [copied, setCopied] = useState(false)
  const st = STATUS[x.status]
  const copy = () => {
    void navigator.clipboard?.writeText(setupText(x)).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }
  const toPlan = () => {
    writePlan({ account: x.platform === 'breakout' ? 'breakout' : 'propr', pair: x.coin, side: x.side, ladder: [{ price: x.entry, size: x.qty ?? null }], stop: x.stop, target: x.targets[0] ?? null, note: `${SOURCE[x.source]}: ${x.reason}`.slice(0, 200) })
    navigate('/journal')
  }
  return (
    <li className={`border-t border-border first:border-t-0 px-[var(--panel-pad)] py-2.5 flex flex-col gap-1${charted ? ' bg-selected' : ''}`} aria-current={charted || undefined}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Badge tone={x.side === 'long' ? 'green' : 'red'}>{x.side === 'long' ? '▲ Long' : '▼ Short'}</Badge>
        <span className="font-medium text-text-primary">{x.coin}</span>
        <span className="text-sm text-text-primary">{x.orderType} {px(x.entry)}</span>
        <Badge tone={st.tone}>{st.label}</Badge>
        <span className="text-xs text-text-secondary">{x.accountLabel ?? 'All accounts'} · {SOURCE[x.source]} · <span title={when(x.at)}>{ago(x.at)}</span></span>
      </div>
      {x.qty != null && <Field k="Size" v={`${fmt(x.qty, 6)} ${x.coin} = ${usd(x.notionalUsd)} @ ${x.leverage}x`} />}
      <Field k="Stop / TP" v={`${px(x.stop)}  →  ${x.targets.map(px).join(' / ')}`} />
      {x.riskUsd != null && (
        <Field
          k="Risk"
          v={`${usd(x.riskUsd)} (${x.riskPct}% of balance) · R:R ${x.rr}${x.room ? ` · ${x.riskOfDailyPct ?? '–'}% of daily room ${usd(x.room.dailyUsd)} · ${x.riskOfFloorPct ?? '–'}% of floor room ${usd(x.room.floorUsd)}` : ''}`}
        />
      )}
      <Field k="Trigger" v={x.trigger} />
      <Field k="Why" v={x.reason} />
      <Field k="Wrong if" v={x.invalidation} />
      {x.checks.length > 0 && <Field k="Checks" v={x.checks.join(' · ')} tone="text-text-secondary" />}
      {x.warnings.length > 0 && <Field k="Warnings" v={x.warnings.join(' · ')} tone="text-amber" />}
      {x.refusal && <Field k="Not sent" v={reasonText(x.refusal, 'The firm or the desk refused it.')} tone="text-red-text" />}
      {x.expiresAt && <Field k="Lapses" v={`${when(x.expiresAt)}`} />}
      <div className="flex flex-wrap gap-2 pt-1">
        {onChart && x.status !== 'refused' && (
          <Button tier="ghost" onClick={() => onChart(x)} aria-pressed={charted}>
            {charted ? 'On the chart' : 'Show on chart'}
          </Button>
        )}
        <Button tier="ghost" onClick={copy}>{copied ? 'Copied' : 'Copy'}</Button>
        {x.accountId && x.status !== 'refused' && <Button tier="ghost" onClick={toPlan}>Write a plan</Button>}
      </div>
    </li>
  )
}

/** `account`: a desk account id or a platform (breakout, propr); all accounts when absent. `onChart`: a "Show on chart"
 * button per card (Today draws the setup's entry, stop and take-profits on its chart); `chartedId` marks the one drawn. */
export function SetupsLog({ account, title = 'Setups log', limit = 30, onChart, chartedId = null }: { account?: string; title?: string; limit?: number; onChart?: (x: SetupEntry) => void; chartedId?: string | null }) {
  const [filter, setFilter] = useState<Filter>('live')
  // The server filters and reads only as far back as `limit` matches need, so ask for what the panel shows.
  const q = useVisiblePoll(() => setupsApi.list({ account, limit, status: FILTER_STATUS[filter] }), 120_000, [account, limit, filter])
  if (q.error && !q.data) return null
  const rows = (q.data?.items ?? []).slice(0, limit)
  const count = (f: Filter) => (f === filter && q.data ? ` ${q.data.total}${q.data.more ? '+' : ''}` : '')
  return (
    <Panel>
      <PanelHeader title={title}>
        <Segmented<Filter>
          value={filter}
          onChange={setFilter}
          className="seg--wrap"
          label="Which setups"
          options={[
            { value: 'live', label: `Setups${count('live')}` },
            { value: 'refused', label: `Refused${count('refused')}` },
            { value: 'all', label: 'All' },
          ]}
        />
      </PanelHeader>
      <PanelBody>
        {q.loading && !q.data ? (
          <EmptyBlock label="Reading the setups log…" />
        ) : rows.length === 0 ? (
          <EmptyBlock label={filter === 'refused' ? 'Nothing refused lately.' : 'The desk hasn’t built a setup yet. Each one the routine or the radar proposes shows here, sized per account.'} />
        ) : (
          <ul className="m-0 p-0 list-none">{rows.map((x) => <SetupCard key={x.id} x={x} onChart={onChart} charted={x.id === chartedId} />)}</ul>
        )}
        <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={TERMS}>
          Every entry the desk built or refused, newest first, sized for each account under its firm’s rules. Nothing on this page places an order:
          place the ones you want on the firm’s site. Copy gives the ticket as text, to paste into the order form or into a chat with Claude.
        </HowToRead>
      </PanelBody>
    </Panel>
  )
}
