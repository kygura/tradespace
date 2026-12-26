import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { Tag, Button, DataTable, EmptyBlock, ErrorBlock, FoldPanel, HowToRead, PageContainer, Panel, PanelBody, PanelHeader, PressButton, SetupsLog, SkeletonRows, type Column, type Term } from '../components'
import { api, errText, levelsApi, proprApi, signalsApi, type AccountMode, type ProprProposal } from '../../lib/api'
import { Briefing } from '../components/Briefing'
import { LevelsBook } from '../components/trade/LevelsBook'
import { useMinuteNow } from '../components/plan/useMinuteNow'
import { resetAt } from '../../lib/accountLine'
import type { Market } from '../../lib/hl'
import { TrappedSidePanel } from '../components/TimingPanels'
import { reasonText } from '../../lib/errors'
import { useDesk } from '../../lib/desk'
import { useVisiblePoll } from '../../lib/hooks'
import { useMarkets } from '../../lib/live'
import { useProposals } from '../../lib/proposals'
import { ladderRungs, narrativeBadge, narrativeLine, todayIdeas, type IdeaRow } from '../../lib/ideas'
import { foldLine, signalRows as signalRowsOf, type SignalRow } from '../../lib/signals'
import { DeskNotePanel, useResearch } from '../components/research'
import { ago, fmt, px, usd, when } from '../../lib/num'
import { entryLines } from '../../lib/chart-levels'
import { tradePath, type Pick } from '../../lib/trade'
import type { DeskSettings, TodayFeed } from '../../lib/types'

// Today: what waits for him, the read of the market, the levels, then what the desk and the scan would trade. Charts
// and the ticket are on Trade; a row here opens there.

const MODE: Record<string, { label: string; tone: 'gray' | 'green' | 'red' }> = { dry_run: { label: 'dry run', tone: 'gray' }, live: { label: 'live', tone: 'green' }, killed: { label: 'paused', tone: 'red' } }

/** The scan idea's levels, to draw on Trade. */
function ideaPick(x: IdeaRow): Pick {
  const i = x.idea
  return {
    key: x.key,
    title: `${i.coin} ${i.side}`,
    lines: [
      ...ladderRungs(i, x.preview?.plan).map((price) => ({ price, label: 'Entry · scan', kind: 'entry' as const })),
      { price: i.stop, label: 'Stop · scan', kind: 'stop' as const },
      { price: i.target, label: 'Target · scan', kind: 'target' as const },
    ],
  }
}

/** One coin's liquidation and stop levels, as on Trade. A price pressed opens the ticket there with it. */
function CoinLevels({ coin, market }: { coin: string; market: Market | null }) {
  const q = useVisiblePoll(() => levelsApi.get(coin), 300_000, [coin])
  const at = q.data?.liq?.at
  return (
    <Panel>
      <PanelHeader title={`${coin} liquidations`}>
        {at && <span className={Date.now() - Date.parse(at) > 60 * 60_000 ? 'text-amber' : 'text-text-secondary'}>{ago(at)}</span>}
      </PanelHeader>
      <LevelsBook coin={coin} view={q} mark={market?.px ?? null} change={market?.changePct ?? null} />
    </Panel>
  )
}

export function Today() {
  const { state, stateAt, stateError, stateRetrying, refresh, today, todayError, todayLoading, loadToday, writePlan, setTodaySettings } = useDesk()
  const navigate = useNavigate()
  const { hash } = useLocation()
  const markets = useMarkets()
  const proposals = useProposals()
  // The desk note: read once when Today opens, never polled.
  const research = useResearch()
  // The watch's signal queue; a failure just hides the panel.
  const signals = useVisiblePoll(() => signalsApi.list(), 120_000)
  const signalRows = useMemo(() => signalRowsOf(signals.data), [signals.data])

  useEffect(() => {
    loadToday()
  }, [loadToday])

  const pendingN = proposals.data?.items.filter((p) => p.status === 'pending').length ?? 0
  useEffect(() => {
    if (hash === '#waiting' && pendingN) document.getElementById('waiting')?.scrollIntoView({ block: 'center' })
  }, [hash, pendingN])

  const runs = today?.runs ?? []
  const latest = runs[0]
  const ideas = useMemo(() => todayIdeas(runs), [runs])
  const market = (c: string) => markets.data?.find((m) => m.coin === c) ?? null

  // The idea's ladder, stop and target go into the ticket on Trade. Nothing is saved until he does it there.
  const toPlan = (x: IdeaRow) => {
    const i = x.idea
    const p = x.preview?.plan
    const prices = ladderRungs(i, p)
    const given = (p?.rungs ?? []).filter((r) => Number.isFinite(r.px) && r.px > 0)
    const sizes = given.length === prices.length && given.every((r) => r.qty != null && r.qty > 0) ? given.map((r) => r.qty as number) : null
    const even = p?.qty != null && p.qty > 0 ? p.qty / prices.length : null
    writePlan({
      account: 'propr',
      pair: i.coin,
      side: i.side,
      ladder: prices.map((price, k) => ({ price, size: sizes?.[k] ?? even })),
      stop: i.stop,
      target: i.target,
      note: String(i.setup).replace(/_/g, ' '),
    })
    navigate(tradePath(i.coin), { state: { ticket: true } })
  }
  const toChart = (coin: string, pick: Pick) => navigate(tradePath(coin), { state: { pick } })

  const ideaCols: Column<IdeaRow>[] = [
    { key: 'coin', label: 'Coin', priority: 1, render: (x) => <span className="font-semibold text-text-primary">{x.idea.coin}</span> },
    { key: 'side', label: 'Side', priority: 1, render: (x) => <Tag tone={x.idea.side === 'long' ? 'green' : 'red'}>{x.idea.side === 'long' ? 'Long' : 'Short'}</Tag>, list: 'head' },
    { key: 'setup', label: 'Setup', priority: 3, render: (x) => String(x.idea.setup).replace(/_/g, ' ') },
    {
      key: 'entry',
      label: 'Entry',
      priority: 1,
      align: 'right',
      render: (x) => {
        const r = ladderRungs(x.idea, x.preview?.plan)
        return r.length > 1 ? `${r.length} × ${px(r[0])} → ${px(r[r.length - 1])}` : px(r[0])
      },
    },
    { key: 'stop', label: 'Stop', priority: 2, align: 'right', render: (x) => px(x.idea.stop) },
    { key: 'target', label: 'Target', priority: 2, align: 'right', render: (x) => px(x.idea.target) },
    { key: 'rr', label: 'R:R', priority: 1, align: 'right', render: (x) => fmt(x.preview?.plan?.rrAvg ?? x.idea.rr) },
    {
      key: 'size',
      label: 'Size',
      priority: 3,
      align: 'right',
      render: (x) => {
        const p = x.preview?.plan
        return p?.notionalUsd != null ? `${usd(p.notionalUsd)} · ${usd(p.riskUsd)} at risk` : '—'
      },
    },
    {
      key: 'narrative',
      label: 'Narrative',
      priority: 2,
      render: (x) => {
        const b = narrativeBadge(x.idea.narratives)
        return b ? <Tag tone={b.tone}>{b.label}</Tag> : <span className="text-text-secondary">—</span>
      },
    },
    { key: 'auto', label: 'Auto-trader', priority: 2, render: (x) => <AutoBadge x={x} /> },
  ]

  const ex = latest?.report?.execution
  const mode = MODE[ex?.mode ?? latest?.mode ?? '']
  const settings = (
    <>
      {proposals.data && <AccountModes modes={proposals.data.modes} onChanged={proposals.refetch} />}
      <AutoSettings
        doc={today?.settings ?? null}
        onSaved={(s) => {
          setTodaySettings(s)
          proposals.refetch()
        }}
      />
    </>
  )

  return (
    <PageContainer title="Today" quiet>
      {state && stateError && <ErrorBlock since={stateAt} message={stateRetrying ? 'The desk didn’t answer. Trying again in a few seconds.' : stateError} onRetry={() => void refresh()} />}
      <div className="today">
        <Briefing />
        <div className="today-levels">
          <CoinLevels coin="BTC" market={market('BTC')} />
          <CoinLevels coin="ETH" market={market('ETH')} />
        </div>
        <SetupsLog onChart={(x) => toChart(x.coin, { key: x.id, title: '', lines: entryLines(x) })} />
        <div className="today-side">
          <div id="waiting" className={pendingN ? 'today-wait' : undefined}>
            <Approvals data={proposals.data} error={proposals.error} onChange={proposals.refetch} />
          </div>
          <ComingUp pending={(proposals.data?.items ?? []).filter((p) => p.status === 'pending')} />
        </div>
      </div>

      <div className="cols mt-2">
        <div>
          <FoldPanel title="Scan ideas" aside={<span className="text-text-secondary">{[ideas.length ? `${ideas.length}` : null, latest ? ago(latest.generated_at) : null].filter(Boolean).join(', ')}</span>}>
            <PanelBody>
              <div className="flex items-center justify-between gap-2 px-[var(--panel-pad)] pb-2">
                {mode ? <Tag tone={mode.tone}>Auto-trader {mode.label}</Tag> : <span />}
                <Button onClick={() => loadToday(true)} disabled={todayLoading}>
                  {todayLoading ? 'Reading…' : 'Read again'}
                </Button>
              </div>
              {todayError && <ErrorBlock message={`Couldn’t read the scan’s ideas. ${todayError}`} onRetry={() => loadToday(true)} />}
              {ex?.halted && <p className="m-0 px-[var(--panel-pad)] py-2 text-text-muted">Auto-trader stopped: {reasonText(ex.halted, 'it couldn’t finish its checks.')}</p>}
              {!today && !todayError ? (
                <SkeletonRows />
              ) : !latest ? (
                !todayError && <EmptyBlock label="No scan ideas yet. They show here after the next scan." />
              ) : ideas.length === 0 ? (
                <EmptyBlock label="No idea cleared the filters in the last 24 hours." />
              ) : (
                <DataTable
                  columns={ideaCols}
                  rows={ideas}
                  rowKey={(x) => x.key}
                  openLabel={(x) => `${x.idea.coin} ${x.idea.side} idea`}
                  renderOpen={(x) => <IdeaDetail x={x} onPlan={() => toPlan(x)} onChart={() => toChart(x.idea.coin, ideaPick(x))} />}
                />
              )}
              <HowToRead className="px-[var(--panel-pad)] py-2" terms={IDEA_TERMS}>
                What the scan found in the last 24 hours, one row per coin, side and setup. Open a row for why, to see it on the chart, or to put it in the
                ticket on Trade. Nothing is saved or sent from this page.
              </HowToRead>
            </PanelBody>
          </FoldPanel>
          {signals.data && (
            <FoldPanel title="Radar signals" aside={<Tag tone={signals.data.unreviewed ? 'amber' : 'gray'}>{signals.data.unreviewed} unreviewed</Tag>}>
              <PanelBody>
                {signals.data.stale && <p className="m-0 px-[var(--panel-pad)] py-1 text-text-muted">{signals.data.stale}</p>}
                {foldLine(signals.data) && <p className="m-0 px-[var(--panel-pad)] py-1 text-text-muted">{foldLine(signals.data)}</p>}
                {signalRows.length === 0 ? <EmptyBlock label="The watch hasn’t queued a signal yet." /> : <DataTable columns={SIGNAL_COLS} rows={signalRows} rowKey={(x) => x.id} />}
              </PanelBody>
            </FoldPanel>
          )}
          <TrappedSidePanel />
        </div>
        <div>
          <DeskNotePanel r={research} theses={state?.theses} />
          {settings}
        </div>
      </div>
    </PageContainer>
  )
}

/** "Today 14:30", "Tomorrow 01:00", or the day and the time. */
const soon = (iso: string, now: number) => {
  const d = new Date(iso)
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000)
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  return `${days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })} ${time}`
}

/** What happens next, from what the desk already knows. */
function ComingUp({ pending }: { pending: ProprProposal[] }) {
  const { state, account } = useDesk()
  const now = useMinuteNow()
  const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
  const rows: { at: number; when: string; what: string }[] = [
    ...pending.map((p) => ({ at: Date.parse(p.expires), when: soon(p.expires, now), what: `The ${p.coin} ${p.side} order runs out` })),
    ...(state?.cooldown?.day ? [{ at: Date.parse(state.cooldown.day.until), when: soon(state.cooldown.day.until, now), what: 'New entries open again' }] : []),
    ...(state?.cooldown?.coins ?? []).map((c) => ({ at: Date.parse(c.until), when: soon(c.until, now), what: `${c.pair} entries open again` })),
    { at: resetAt(account, now), when: soon(new Date(resetAt(account, now)).toISOString(), now), what: 'The trading day starts again' },
    ...(state?.theses ?? []).flatMap((t) => (t.review_by ? [{ at: Date.parse(t.review_by), when: day(t.review_by), what: `Review the ${t.coin} thesis` }] : [])),
  ]
    .filter((x) => x.at > now)
    .sort((a, b) => a.at - b.at)
    .slice(0, 4)
  return (
    <Panel>
      <PanelHeader title="Coming up" />
      <dl className="coming">
        {rows.map((x) => (
          <div key={x.what}>
            <dt>{x.when}</dt>
            <dd>{x.what}</dd>
          </div>
        ))}
      </dl>
    </Panel>
  )
}

/** "liquidation_cascade" as words. */
const words = (id: string) => id.replace(/_/g, ' ')

const SIGNAL_COLS: Column<SignalRow>[] = [
  { key: 'when', label: 'When', priority: 1, render: (x) => ago(x.ts), list: 'end' },
  { key: 'coin', label: 'Coin', priority: 1, render: (x) => <span className="font-semibold text-text-primary">{x.coin}</span>, list: 'head' },
  { key: 'sev', label: 'Severity', priority: 2, render: (x) => <Tag tone={x.severity === 'high' ? 'amber' : 'gray'}>{x.severity}</Tag>, list: 'head' },
  { key: 'kinds', label: 'Kinds', priority: 2, render: (x) => `${x.kinds.map(words).join(' + ')}${x.count > 1 ? ` · ${x.count}` : ''}` },
  { key: 'text', label: 'Signal', priority: 1, render: (x) => `${x.text}${x.blocked ? ' (cooling down)' : ''}`, list: 'line' },
  { key: 'review', label: 'Reviewed', priority: 2, render: (x) => (x.reviewedAt ? `${x.verdict ? `${x.verdict} · ` : ''}${ago(x.reviewedAt)}` : <Tag tone="gray">pending</Tag>) },
]

const IDEA_TERMS: readonly Term[] = [
  ['Entry ladder', 'the orders the auto-trader would place: how many, from the first price to the last. One price when it planned no ladder.'],
  ['R:R', 'reward to risk: distance to the target over distance to the stop, from the average entry when there is a ladder.'],
  ['Size', 'the position’s dollar value if every order fills, and what it loses at the stop.'],
  ['Narrative', 'whether the idea’s side goes with or against the open narratives on its coin, with their odds. A bias on the setup, never a filter: it changes no score, stop or size. Select the row for each narrative and where the crowd leans.'],
  ['Auto-trader', 'whether the auto-trader would take the idea on Propr, has placed it, or skips it (select the row for its reasons).'],
]

function AutoBadge({ x }: { x: IdeaRow }) {
  const d = x.decision
  const p = x.preview
  if (d?.status === 'proposed') return <Tag tone="amber">Auto: awaiting your approval</Tag>
  if (d && (d.status === 'placed' || d.status === 'would_place')) return <Tag tone="green">{d.status === 'placed' ? 'Auto: placed on Propr' : 'Auto: would place'}</Tag>
  if (p?.auto) return <Tag tone="green">Auto: would take it</Tag>
  if (p?.reasons?.length) return <Tag tone="gray">Auto: skips it</Tag>
  return <span className="text-text-secondary">—</span>
}

function IdeaDetail({ x, onPlan, onChart }: { x: IdeaRow; onPlan: () => void; onChart: () => void }) {
  const i = x.idea
  const p = x.preview?.plan
  const rungs = p?.rungs ?? []
  return (
    <div className="flex flex-col gap-2 text-sm">
      {i.thesis && <p className="m-0 text-text-muted max-w-[110ch]">{i.thesis}</p>}
      {i.regime?.note && <p className="m-0 text-text-secondary max-w-[110ch]">{i.regime.note}</p>}
      {(i.narratives?.tags ?? []).map((t) => (
        <p key={t.slug} className="m-0 text-text-secondary max-w-[110ch]">
          {narrativeLine(t)}
        </p>
      ))}
      {p && (
        <p className="m-0 tabular text-text-secondary">
          {rungs.length} order{rungs.length === 1 ? '' : 's'}
          {rungs.length > 1 ? ` from ${px(rungs[0]?.px)} to ${px(rungs[rungs.length - 1]?.px)}` : ''}
          {p.avgEntry ? `, average ${px(p.avgEntry)}` : ''}
          {p.rrAvg ? `, R:R ${fmt(p.rrAvg)}` : ''} · Propr {fmt(p.proprLeverage ?? p.leverage, 1)}x · {usd(p.riskUsd)} at risk ({fmt(p.riskPct)}%)
        </p>
      )}
      {!x.preview?.auto && x.preview?.reasons?.length ? <p className="m-0 text-text-secondary">Auto-trader skips it: {x.preview.reasons.map((r) => reasonText(r, 'a check couldn’t be read')).join(' · ')}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={onPlan}>Write a plan</Button>
        <Button onClick={onChart}>Show on chart</Button>
        <AskClaude key={x.key} x={x} />
      </div>
    </div>
  )
}

// "Ask Claude": starts the Claude routine on this one idea (POST /api/routine). The token stays on the server; the
// routine reads the news and the regime and sends its verdict to the phone. Hidden when the server has no routine set.
let routineOn: Promise<boolean> | null = null
const routineEnabled = () =>
  (routineOn ??= api<{ enabled: boolean }>('/api/routine')
    .then((r) => r.enabled)
    .catch(() => {
      routineOn = null
      return false
    }))

function AskClaude({ x }: { x: IdeaRow }) {
  const [on, setOn] = useState(false)
  const [busy, setBusy] = useState(false)
  const [res, setRes] = useState<{ url?: string | null; error?: string } | null>(null)
  useEffect(() => {
    let live = true
    void routineEnabled().then((v) => live && setOn(v))
    return () => {
      live = false
    }
  }, [])
  if (!on) return null
  const ask = async () => {
    setBusy(true)
    setRes(null)
    try {
      const r = await api<{ sessionUrl: string | null }>('/api/routine', { body: { coin: x.idea.coin, side: x.idea.side, setup: x.idea.setup } })
      setRes({ url: r.sessionUrl })
    } catch (e) {
      setRes({ error: errText(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button onClick={ask} disabled={busy || (res != null && !res.error)}>
        {busy ? 'Starting…' : 'Ask Claude'}
      </Button>
      {res?.error && <span className="text-red-text">{res.error}</span>}
      {res && !res.error && (
        <span className="text-text-secondary">
          Claude is reading it. The verdict goes to your phone.
          {res.url && (
            <>
              {' '}
              <a className="underline" href={res.url} target="_blank" rel="noreferrer">
                Open the session
              </a>
            </>
          )}
        </span>
      )}
    </div>
  )
}

// ---------- approvals: orders proposed while the Propr account asks first ----------

const PROPOSAL_STATUS: Record<ProprProposal['status'], { label: string; tone: 'gray' | 'green' | 'red' | 'amber' }> = {
  pending: { label: 'Waiting', tone: 'amber' },
  sending: { label: 'Sending', tone: 'amber' },
  placed: { label: 'Sent', tone: 'green' },
  failed: { label: 'Failed', tone: 'red' },
  refused: { label: 'Refused', tone: 'gray' },
  rejected: { label: 'Rejected', tone: 'gray' },
  expired: { label: 'Expired', tone: 'gray' },
}

function Approvals({ data, error, onChange }: { data: { modes: Record<string, AccountMode>; items: ProprProposal[] } | null; error: string | null; onChange: () => void }) {
  const pending = (data?.items ?? []).filter((p) => p.status === 'pending')
  const recent = (data?.items ?? []).filter((p) => p.status !== 'pending').slice(0, 5)
  return (
    <Panel>
      <PanelHeader title="Waiting for your OK">{pending.length > 0 && <Tag tone="amber">{pending.length} waiting</Tag>}</PanelHeader>
      {!data && error && <ErrorBlock message={error} onRetry={onChange} />}
      {data && !pending.length && <p className="m-0 p-[var(--panel-pad)] text-text-muted">Nothing is waiting for you.</p>}
      {pending.map((p) => (
        <ProposalRow key={p.id} p={p} first={p === pending[0]} onChange={onChange} />
      ))}
      {recent.length > 0 && (
        <details className="fill-from px-[var(--panel-pad)] border-t border-border py-1">
          <summary>Answered lately ({recent.length})</summary>
          <ul className="m-0 p-0 list-none grid gap-2 pb-2">
            {recent.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <b className="font-semibold">
                  {p.coin} {p.side}
                </b>
                <Tag tone={PROPOSAL_STATUS[p.status].tone}>{PROPOSAL_STATUS[p.status].label}</Tag>
                <span className="text-text-secondary">{ago(p.decidedAt)}</span>
                {p.reasons.length > 0 && <span className="basis-full text-text-muted">{p.reasons.map((r) => reasonText(r, 'a check couldn’t be read')).join(' ')}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Panel>
  )
}

/** The order as its sender wrote it, whichever of the three sent it. */
function orderOf(p: ProprProposal) {
  if (p.source === 'agent') {
    const l = p.ladder
    return { from: p.caller.name, legs: l.rungs.map((r) => ({ px: r.px, qty: r.qty })), avg: l.avgEntry, stop: l.stop, targets: l.targets, riskUsd: l.riskUsd, riskPct: l.riskPct, rr: null, lev: l.leverage, why: p.input.reason ?? null }
  }
  if (p.source === 'engine') {
    const z = p.sized
    return { from: p.label ?? 'The engine', legs: z.legs.map((l) => ({ px: l.price, qty: l.qty })), avg: null, stop: z.stop, targets: z.targets, riskUsd: z.riskUsd, riskPct: z.riskPct, rr: z.rr, lev: z.setLeverage, why: p.intent.reason ?? null }
  }
  const l = p.plan
  return { from: 'The scan', legs: (l.rungs ?? []).map((r) => ({ px: r.px, qty: r.qty })), avg: l.avgEntry, stop: l.stop, targets: [l.target], riskUsd: l.riskUsd, riskPct: l.riskPct, rr: l.rrAvg || l.rr, lev: l.proprLeverage, why: p.setup.replace(/_/g, ' ') }
}

function ProposalRow({ p, first, onChange }: { p: ProprProposal; first: boolean; onChange: () => void }) {
  // One answer per order: while one button waits, the other is locked too.
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null)
  const act = async (what: 'approve' | 'reject') => {
    setBusy(what)
    try {
      await (what === 'approve' ? proprApi.approve(p.id) : proprApi.reject(p.id))
    } finally {
      setBusy(null)
      onChange()
    }
  }
  const o = orderOf(p)
  const qty = o.legs.reduce((t, l) => t + (Number(l.qty) || 0), 0)
  const facts: [string, ReactNode][] = [
    ['Size', qty ? `${fmt(qty, 6)} ${p.coin}` : '—'],
    ['Stop', <span className="text-red-text">{px(o.stop)}</span>],
    [o.targets.length > 1 ? 'Targets' : 'Target', o.targets.length ? <span className="text-green-text">{o.targets.map((t) => px(t)).join(' / ')}</span> : 'None'],
    ['If it fails', `−${usd(o.riskUsd)}, ${fmt(o.riskPct)}%`],
    ...(o.rr != null ? [['Reward to risk', fmt(o.rr)] as [string, ReactNode]] : []),
    ['Leverage', `${fmt(o.lev, 1)}x`],
  ]
  return (
    <div className="p-[var(--panel-pad)] grid gap-2.5 border-b border-border last:border-b-0">
      <div>
        <p className="m-0 text-lg font-semibold">
          {p.coin} {p.side}, {o.legs.length > 1 ? `${o.legs.length} limits from ${px(o.legs[0]?.px)} to ${px(o.legs[o.legs.length - 1]?.px)}` : `limit ${px(o.legs[0]?.px ?? o.avg)}`}
        </p>
        <p className="m-0 text-text-secondary">
          {o.from}, until {when(p.expires)}
        </p>
      </div>
      <dl className="kv kv--two">
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {o.why && <p className="m-0 text-text-muted">{o.why}</p>}
      <div className="answers">
        <PressButton tier={first ? 'primary' : 'plain'} waiting="Checking and sending…" failed="Not sent" recheck={onChange} disabled={busy === 'reject'} onPress={() => act('approve')}>
          Approve
        </PressButton>
        <PressButton waiting="Refusing…" failed="Not refused" recheck={onChange} disabled={busy === 'approve'} onPress={() => act('reject')}>
          Refuse
        </PressButton>
      </div>
      <p className="m-0 text-xs text-text-secondary">Approving checks it again at the price then. If a check fails, nothing is sent.</p>
    </div>
  )
}

// ---------- account modes ----------

const MODE_LABEL: Record<AccountMode, string> = { dry: 'Dry run', approve: 'Ask me first', auto: 'Automatic' }

/** One select per desk account: dry run (nothing sent), ask me first (queued above), automatic (sent). Automatic is the
 * owner's signed-in session only; the server refuses it otherwise. */
function AccountModes({ modes, onChanged }: { modes: Record<string, AccountMode>; onChanged: () => void }) {
  const accounts = useVisiblePoll(() => proprApi.accounts().then((r) => r.accounts), 300_000)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const set = async (id: string, mode: AccountMode) => {
    setBusy(id)
    setError(null)
    try {
      await proprApi.setMode(id, mode)
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(null)
      onChanged()
    }
  }
  const rows = accounts.data ?? []
  return (
    <FoldPanel title="Account modes">
      <div className="p-[var(--panel-pad)] flex flex-col gap-3">
        <p className="m-0 text-sm text-text-muted max-w-[90ch]">
          Each account has its own mode. Dry run sends nothing (the default). Ask me first queues each order under Waiting for your OK. Automatic sends it; only your signed-in session can switch an account to it, and orders still need live trading to be switched on for the desk.
        </p>
        {!rows.length && <p className="m-0 text-sm text-text-muted">{accounts.data ? 'No account is listed on the desk.' : (accounts.error ?? 'Loading the accounts…')}</p>}
        {rows.map((a) => (
          <label key={a.id} className="field">
            <span className="label">{a.label}</span>
            <select value={modes[a.id] ?? 'dry'} disabled={busy === a.id} onChange={(e) => set(a.id, e.target.value as AccountMode)}>
              {(['dry', 'approve', 'auto'] as const).map((m) => (
                <option key={m} value={m}>
                  {MODE_LABEL[m]}
                </option>
              ))}
            </select>
          </label>
        ))}
        {error && <span className="text-red-text text-sm">{error}</span>}
      </div>
    </FoldPanel>
  )
}

// ---------- auto-trader settings ----------

const AS_NUM: { key: string; label: string; placeholder: string; mode: 'decimal' | 'numeric' }[] = [
  { key: 'riskPct', label: 'Risk per trade %', placeholder: 'default', mode: 'decimal' },
  { key: 'rungs', label: 'Orders per trade', placeholder: 'default', mode: 'numeric' },
  { key: 'leverage', label: 'Propr leverage (1–10x)', placeholder: 'default', mode: 'decimal' },
  { key: 'ladderLeverage', label: 'Ladder leverage cap', placeholder: 'none', mode: 'decimal' },
  { key: 'ttlHours', label: 'Orders live for (h)', placeholder: 'default', mode: 'decimal' },
  { key: 'maxEntriesPerDay', label: 'New trades a day (0–3)', placeholder: 'default', mode: 'numeric' },
]

function AutoSettings({ doc, onSaved }: { doc: TodayFeed['settings']; onSaved: (s: TodayFeed['settings']) => void }) {
  const fromDoc = (s: DeskSettings | undefined) => ({
    nums: Object.fromEntries(AS_NUM.map((f) => [f.key, s?.[f.key] != null ? String(s[f.key]) : ''])) as Record<string, string>,
    mode: typeof s?.ladderLeverageMode === 'string' ? s.ladderLeverageMode : '',
    firstAtMarket: s?.firstAtMarket !== false,
    paused: s?.paused === true,
  })
  const [form, setForm] = useState(() => fromDoc(doc?.settings))
  const [dirty, setDirty] = useState(false)
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null)
  const [saving, setSaving] = useState(false)

  // Take the server's values when they arrive or change, unless he's mid-edit.
  useEffect(() => {
    if (!dirty) setForm(fromDoc(doc?.settings))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc])

  const edit = (patch: Partial<typeof form>) => {
    setForm((f) => ({ ...f, ...patch }))
    setDirty(true)
    setStatus(null)
  }

  const save = async () => {
    const body: Record<string, unknown> = { ...form.nums, firstAtMarket: form.firstAtMarket, paused: form.paused }
    if (form.mode) body.ladderLeverageMode = form.mode
    setSaving(true)
    setStatus(null)
    try {
      const res = await api<{ settings: NonNullable<TodayFeed['settings']> }>('/api/desk-settings', { method: 'PUT', body })
      setDirty(false)
      setForm(fromDoc(res.settings.settings))
      onSaved(res.settings)
      setStatus({ text: 'Saved. The next scan uses these.' })
    } catch (e) {
      setStatus({ text: `Not saved: ${errText(e)}`, error: true })
    } finally {
      setSaving(false)
    }
  }

  return (
    <FoldPanel title="Auto-trader settings">
      <div className="p-[var(--panel-pad)] flex flex-col gap-3">
        <p className="m-0 text-sm text-text-muted max-w-[90ch]">
          These size the ladders above and the auto-trader’s next run on Propr. Going live is set outside this page; pausing here can only stop it. Empty
          fields use the defaults.
        </p>
        <div className="field-grid">
          {AS_NUM.map((f) => (
            <label key={f.key} className="field">
              <span className="label">{f.label}</span>
              <input inputMode={f.mode} placeholder={f.placeholder} value={form.nums[f.key] ?? ''} onChange={(e) => edit({ nums: { ...form.nums, [f.key]: e.target.value } })} />
            </label>
          ))}
          <label className="field">
            <span className="label">Cap applies to</span>
            <select value={form.mode} onChange={(e) => edit({ mode: e.target.value })}>
              <option value="">Default</option>
              <option value="total">Whole ladder</option>
              <option value="per_rung">Each order</option>
            </select>
          </label>
        </div>
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <label className="inline-flex items-center gap-2 text-base">
            <input type="checkbox" checked={form.firstAtMarket} onChange={(e) => edit({ firstAtMarket: e.target.checked })} /> First order at market
          </label>
          <label className="inline-flex items-center gap-2 text-base">
            <input type="checkbox" checked={form.paused} onChange={(e) => edit({ paused: e.target.checked })} /> Pause the auto-trader
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={save} disabled={saving}>
            {saving ? 'Saving…' : 'Save settings'}
          </Button>
          <span aria-live="polite" className={`text-sm ${status?.error ? 'text-red-text' : 'text-text-secondary'}`}>
            {status?.text ?? (doc?.updatedAt ? `Saved ${ago(doc.updatedAt)}.` : 'Using the defaults.')}
          </span>
        </div>
      </div>
    </FoldPanel>
  )
}
