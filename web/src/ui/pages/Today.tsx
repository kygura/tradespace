import { useEffect, useMemo, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { Tag, Button, DataTable, DeskThesis, EmptyBlock, ErrorBlock, FoldPanel, HowToRead, PageContainer, Panel, PanelBody, PanelHeader, PressButton, Rail, SetupsLog, SkeletonRows, type Column, type Term } from '../components'
import { api, errText, levelsApi, proprApi, signalsApi, thesisApi, type AccountMode, type ProprAgentProposal, type ProprEngineProposal, type ProprProposal, type ProprScanProposal } from '../../lib/api'
import { ThesisMark } from '../components/ThesisMark'
import { TrappedSidePanel } from '../components/TimingPanels'
import { openMarks } from '../../lib/thesis'
import { reasonText } from '../../lib/errors'
import { useDesk } from '../../lib/desk'
import { useMarkets, useVisiblePoll } from '../../lib/hooks'
import { useProposals } from '../../lib/proposals'
import { ladderRungs, narrativeBadge, narrativeLine, regimeTitle, todayIdeas, volatilityLine, type IdeaRow } from '../../lib/ideas'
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

/** One coin's liquidation levels on a price scale. */
function CoinLevels({ coin, mark }: { coin: string; mark: number | null }) {
  const q = useVisiblePoll(() => levelsApi.get(coin), 300_000, [coin])
  const liq = (q.data?.levels ?? []).filter((l) => l.kind === 'liq' && l.sizeUsd != null).map((l) => ({ price: l.price, usd: l.sizeUsd! }))
  const at = q.data?.liq?.at
  return (
    <div className="min-w-0 p-[var(--panel-pad)]">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <Link to={tradePath(coin)} className="tap font-semibold text-text-primary no-underline hover:underline">
          {coin}
        </Link>
        {at && <span className={`text-xs ${Date.now() - Date.parse(at) > 60 * 60_000 ? 'text-amber' : 'text-text-secondary'}`}>{ago(at)}</span>}
      </div>
      {liq.length && mark ? (
        <Rail coin={coin} now={mark} levels={liq} />
      ) : q.loading ? (
        <SkeletonRows />
      ) : q.error ? (
        <p className="m-0 py-3 text-sm text-text-secondary">The levels couldn’t be read.</p>
      ) : (
        <p className="m-0 py-3 text-sm text-text-secondary">None measured yet.</p>
      )}
    </div>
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
  // One read of the open theses for the marks beside coins; a failure just means no marks.
  const openTheses = useVisiblePoll(() => thesisApi.list('open').then((r) => r.items), 120_000)
  const marks = useMemo(() => openMarks(openTheses.data), [openTheses.data])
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
  const mark = (c: string) => markets.data?.find((m) => m.coin === c)?.mark ?? null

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
    { key: 'coin', label: 'Coin', priority: 1, render: (x) => <span className="inline-flex items-center gap-2"><span className="font-medium text-text-primary">{x.idea.coin}</span><ThesisMark mark={marks.get(x.idea.coin.toUpperCase())} /></span> },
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
  const regime = latest?.report?.regime ?? null
  const volLine = volatilityLine(runs, 'BTC')
  const asks = proposals.data && (proposals.data.items.length > 0 || Object.values(proposals.data.modes).includes('approve'))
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
    <PageContainer title="Today">
      {state && stateError && <ErrorBlock since={stateAt} message={stateRetrying ? 'The desk didn’t answer. Trying again in a few seconds.' : stateError} onRetry={() => void refresh()} />}
      <div className="today">
        <div className="today-main">
          {asks && (
            <div id="waiting" className="order-1">
              <Approvals data={proposals.data!} onChange={proposals.refetch} />
            </div>
          )}

          <Panel className="order-2">
            <PanelHeader title={regime ? regimeTitle(regime) : 'Regime'}>
              {(regime?.asOf ?? state?.regime?.asOf) && <span className="text-xs text-text-secondary">as of {when((regime?.asOf ?? state?.regime?.asOf)!)}</span>}
              <Link to="/regime" className="link-btn text-sm">
                Regime
              </Link>
            </PanelHeader>
            <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-2 text-sm">
              <p className="m-0 text-base text-text-primary max-w-[90ch]">
                {regime?.stance?.text ??
                  regime?.headline ??
                  state?.regime?.headline ??
                  (state ? 'The regime hasn’t been read yet, so its caps aren’t applied.' : stateError ? `The regime couldn’t be read. ${stateRetrying ? 'Trying again in a few seconds.' : stateError}` : 'Reading the regime…')}
              </p>
              {!state && stateError && (
                <div>
                  <Button onClick={() => void refresh()}>Try again</Button>
                </div>
              )}
              {regime?.prop && <p className="m-0 text-text-muted max-w-[90ch]">{regime.prop}</p>}
              {volLine && <p className="m-0 text-text-secondary max-w-[90ch]">Volatility: {volLine}</p>}
              {regime && (
                <div className="flex flex-wrap gap-1">
                  {regime.stance?.riskScale != null && <Tag>Risk ×{fmt(regime.stance.riskScale)}</Tag>}
                  {regime.stance?.maxLeverage != null && <Tag>Propr up to {fmt(regime.stance.maxLeverage, 0)}x</Tag>}
                  {regime.changeRisk?.band && (
                    <Tag tone={regime.changeRisk.band === 'high' ? 'amber' : 'gray'}>
                      Change risk {regime.changeRisk.band}
                      {regime.changeRisk.lean && regime.changeRisk.lean !== 'none' ? `, leaning ${regime.changeRisk.lean}` : ''}
                    </Tag>
                  )}
                </div>
              )}
            </PanelBody>
          </Panel>

          <div className="order-5">
            <SetupsLog onChart={(x) => toChart(x.coin, { key: x.id, title: '', lines: entryLines(x) })} />
          </div>

          <Panel className="order-6">
            <PanelHeader title="Scan ideas">
              {mode && <Tag tone={mode.tone}>Auto-trader {mode.label}</Tag>}
              {latest && <span className="text-xs text-text-secondary">{ago(latest.generated_at)}</span>}
              <Button tier="quiet" onClick={() => loadToday(true)} disabled={todayLoading}>
                {todayLoading ? 'Reading…' : 'Refresh'}
              </Button>
            </PanelHeader>
            <PanelBody>
              {todayError && <ErrorBlock message={`Couldn’t read the scan’s ideas. ${todayError}`} onRetry={() => loadToday(true)} />}
              {ex?.halted && <p className="m-0 px-[var(--panel-pad)] py-2 text-sm text-text-muted">Auto-trader stopped: {reasonText(ex.halted, 'it couldn’t finish its checks.')}</p>}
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
              <HowToRead terms={IDEA_TERMS}>
                What the scan found in the last 24 hours, one row per coin, side and setup. Open a row for why, to see it on the chart, or to put it in the
                ticket on Trade. Nothing is saved or sent from this page.
              </HowToRead>
            </PanelBody>
          </Panel>

          <div className="order-7 empty:hidden">
            {signals.data && (
              <FoldPanel title="Radar signals" aside={<Tag tone={signals.data.unreviewed ? 'amber' : 'gray'}>{signals.data.unreviewed} unreviewed</Tag>}>
                <PanelBody>
                  {signals.data.stale && <p className="m-0 px-[var(--panel-pad)] py-1 text-sm text-text-muted">{signals.data.stale}</p>}
                  {foldLine(signals.data) && <p className="m-0 px-[var(--panel-pad)] py-1 text-sm text-text-muted">{foldLine(signals.data)}</p>}
                  {signalRows.length === 0 ? (
                    <EmptyBlock label="The watch hasn’t queued a signal yet." />
                  ) : (
                    <DataTable columns={SIGNAL_COLS} rows={signalRows} rowKey={(x) => x.id} />
                  )}
                </PanelBody>
              </FoldPanel>
            )}
          </div>
          <div className="order-8">
            <DeskNotePanel r={research} theses={state?.theses} />
          </div>
          <div className="order-9 grid gap-[var(--gutter)]">{settings}</div>
        </div>

        <div className="today-side">
          <Panel className="order-4">
            <PanelHeader title="Liquidation levels" />
            <div className="grid grid-cols-2 divide-x divide-border">
              <CoinLevels coin="BTC" mark={mark('BTC')} />
              <CoinLevels coin="ETH" mark={mark('ETH')} />
            </div>
          </Panel>
          <div className="order-3 empty:hidden">
            <DeskThesis />
          </div>
          <div className="order-9 empty:hidden">
            <TrappedSidePanel />
          </div>
        </div>
      </div>
    </PageContainer>
  )
}

/** "liquidation_cascade" as words. */
const words = (id: string) => id.replace(/_/g, ' ')

const SIGNAL_COLS: Column<SignalRow>[] = [
  { key: 'when', label: 'When', priority: 1, render: (x) => ago(x.ts), list: 'end' },
  { key: 'coin', label: 'Coin', priority: 1, render: (x) => <span className="font-medium text-text-primary">{x.coin}</span>, list: 'head' },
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

function Approvals({ data, onChange }: { data: { modes: Record<string, AccountMode>; items: ProprProposal[] }; onChange: () => void }) {
  const asking = Object.values(data.modes).includes('approve')
  const pending = data.items.filter((p) => p.status === 'pending')
  const recent = data.items.filter((p) => p.status !== 'pending').slice(0, 5)
  return (
    <Panel>
      <PanelHeader title="Orders to approve">
        <Tag tone={pending.length ? 'amber' : 'gray'}>{pending.length} waiting</Tag>
      </PanelHeader>
      <PanelBody>
        <div className="p-[var(--panel-pad)] flex flex-col gap-3">
          {!pending.length && (
            <p className="m-0 text-sm text-text-muted">
              {asking ? 'Nothing waiting. An account on Ask me first sends nothing until you approve it here.' : 'Nothing waiting. Every account is on Dry run or Automatic.'}
            </p>
          )}
          {pending.map((p) => (
            <ProposalRow key={p.id} p={p} first={p === pending[0]} onChange={onChange} />
          ))}
          {recent.length > 0 && (
            <details className="fill-from">
              <summary>Answered lately ({recent.length})</summary>
              <div className="flex flex-col gap-3 pt-2">
                {recent.map((p) => (
                  <ProposalRow key={p.id} p={p} first={false} onChange={onChange} />
                ))}
              </div>
            </details>
          )}
        </div>
      </PanelBody>
    </Panel>
  )
}

function ProposalRow({ p, first, onChange }: { p: ProprProposal; first: boolean; onChange: () => void }) {
  // One answer per order: while one button waits, the other is locked too.
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null)
  const st = PROPOSAL_STATUS[p.status]
  const act = async (what: 'approve' | 'reject') => {
    setBusy(what)
    try {
      await (what === 'approve' ? proprApi.approve(p.id) : proprApi.reject(p.id))
    } finally {
      setBusy(null)
      onChange()
    }
  }
  return (
    <div className="flex flex-col gap-1 text-sm border-b border-border-subtle pb-2 last:border-b-0 last:pb-0">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="text-base font-medium text-text-primary">
          {p.coin} {p.side}
        </span>
        <Tag tone="gray">{p.source === 'agent' ? `agent · ${p.caller.name}` : p.source === 'engine' ? `engine · ${p.label ?? p.accountId}` : 'scan'}</Tag>
        {p.source === 'executor' && <span className="text-text-secondary">{p.setup.replace(/_/g, ' ')}</span>}
        <Tag tone={st.tone}>{st.label}</Tag>
        <span className="text-xs text-text-secondary">{p.status === 'pending' ? `proposed ${ago(p.created)}, expires ${when(p.expires)}` : `${ago(p.decidedAt)}`}</span>
      </div>
      {p.source === 'agent' ? <AgentLegs p={p} /> : p.source === 'engine' ? <EngineLegs p={p} /> : <ScanPlan p={p} />}
      {p.status === 'pending' && (
        <p className="m-0 text-text-muted">
          {p.source === 'agent'
            ? 'As the agent sent it. Approving runs the ladder checks again (pause, firm rules, size caps, stop, the live price) on the fresh account; if anything fails, nothing is sent.'
            : p.source === 'engine'
              ? 'As the engine sized it for this account. Approving evaluates it again on the fresh account and the live price; if any check now fails, nothing is sent.'
              : 'As proposed at the scan. Approving rebuilds it at the live price and runs every check again; if anything fails, nothing is sent.'}
        </p>
      )}
      {p.status !== 'pending' && p.reasons.length > 0 && <p className="m-0 text-text-secondary">{p.reasons.map((r) => reasonText(r, 'a check couldn’t be read')).join(' · ')}</p>}
      {p.status === 'pending' && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <PressButton tier={first ? 'primary' : 'plain'} waiting="Checking and sending…" failed="Not sent" recheck={onChange} disabled={busy === 'reject'} onPress={() => act('approve')}>
            Approve
          </PressButton>
          <PressButton waiting="Rejecting…" failed="Not rejected" recheck={onChange} disabled={busy === 'approve'} onPress={() => act('reject')}>
            Reject
          </PressButton>
        </div>
      )}
    </div>
  )
}

function ScanPlan({ p }: { p: ProprScanProposal }) {
  const n = p.plan.rungs?.length ?? 0
  return (
    <p className="m-0 tabular text-text-secondary">
      {n} order{n === 1 ? '' : 's'}
      {n > 1 ? ` from ${px(p.plan.rungs[0]?.px)} to ${px(p.plan.rungs[n - 1]?.px)}` : ''}, average {px(p.plan.avgEntry)} · stop {px(p.plan.stop)} · target {px(p.plan.target)} · R:R {fmt(p.plan.rrAvg || p.plan.rr)} ·{' '}
      {usd(p.plan.riskUsd)} at risk ({fmt(p.plan.riskPct)}%) · Propr {fmt(p.plan.proprLeverage, 1)}x
    </p>
  )
}

/** An agent ladder's legs: each post-only limit, then the shared stop and targets, and the agent's reason. */
function AgentLegs({ p }: { p: ProprAgentProposal }) {
  const l = p.ladder
  return (
    <div className="flex flex-col gap-1 tabular text-text-secondary">
      <ul className="m-0 pl-4">
        {l.rungs.map((r, i) => (
          <li key={i}>
            limit {p.side === 'long' ? 'buy' : 'sell'} {r.qty} at {px(r.px)}
          </li>
        ))}
      </ul>
      <p className="m-0">
        average {px(l.avgEntry)} · stop {px(l.stop)} · {l.targets.length ? `target${l.targets.length === 1 ? '' : 's'} ${l.targets.map((t) => px(t)).join(', ')}` : 'no target'} · {usd(l.riskUsd)} at risk ({fmt(l.riskPct)}%) · {fmt(l.leverage, 1)}x if all fill
      </p>
      {p.input.reason && <p className="m-0 text-text-muted">“{p.input.reason}”</p>}
    </div>
  )
}

/** An engine proposal: the legs the engine sized for the account, the stop, the targets and the risk. */
function EngineLegs({ p }: { p: ProprEngineProposal }) {
  const z = p.sized
  return (
    <div className="flex flex-col gap-1 tabular text-text-secondary">
      <p className="m-0">
        {z.legs.map((l) => `${l.qty} at ${px(l.price)}`).join(', ')} · stop {px(z.stop)} · {z.targets.length ? `target${z.targets.length === 1 ? '' : 's'} ${z.targets.map((t) => px(t)).join(', ')}` : 'no target'} · {usd(z.riskUsd)} at risk ({fmt(z.riskPct)}%) · R:R {fmt(z.rr)} · {fmt(z.setLeverage, 1)}x
      </p>
      {p.intent.reason && <p className="m-0 text-text-muted">“{p.intent.reason}”</p>}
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
          Each account has its own mode. Dry run sends nothing (the default). Ask me first queues each order under Orders to approve. Automatic sends it; only your signed-in session can switch an account to it, and orders still need live trading to be switched on for the desk.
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
