import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { Button, DataTable, EmptyBlock, ErrorBlock, FoldPanel, HowToRead, PageContainer, Panel, PanelBody, PanelHeader, SkeletonRows, Tag, type Column, type Term } from '../components'
import { CalibrationPanel, SetupTimingPanel, TrappedSidePanel, VerdictCallsPanel } from '../components/TimingPanels'
import { VerdictsPanel } from '../components/VerdictsPanel'
import { DeskNotePanel, useResearch } from '../components/research'
import { api, errText, signalsApi } from '../../lib/api'
import { useDesk } from '../../lib/desk'
import { reasonText } from '../../lib/errors'
import { useVisiblePoll } from '../../lib/hooks'
import { byChart, chartOf, ladderRungs, narrativeBadge, narrativeLine, todayIdeas, type IdeaRow } from '../../lib/ideas'
import { ago, fmt, px, spaced, usd } from '../../lib/num'
import { signalRows as signalRowsOf, type SignalRow } from '../../lib/signals'
import { tradePath, type Pick } from '../../lib/trade'

// Ideas: what the scan and the watch found, which side is trapped, and the desk's note. A row opens on Trade.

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

export function Ideas() {
  const { state, today, todayError, todayLoading, loadToday, writePlan } = useDesk()
  const navigate = useNavigate()
  // Read once when the page opens, never polled.
  const research = useResearch()
  // The watch's signal queue; a failure just hides the panel.
  const signals = useVisiblePoll(() => signalsApi.list(), 120_000)
  const signalRows = useMemo(() => signalRowsOf(signals.data), [signals.data])
  useEffect(() => {
    loadToday()
  }, [loadToday])
  // Nothing written and nothing on its way: the note has no panel yet.
  const hasNote = !!research.feed?.note || !!research.feed?.running?.note || research.feed?.asks?.note?.state === 'failed'
  const runs = today?.runs ?? []
  const latest = runs[0]
  const ideas = useMemo(() => todayIdeas(runs), [runs])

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
  return (
    <PageContainer title="Ideas" quiet className="flex flex-col gap-[var(--gutter)]">
      <Panel>
        <PanelHeader title="Scan ideas">
          {mode && <Tag tone={mode.tone}>Auto-trader {mode.label}</Tag>}
          {latest && <span className="text-sm text-text-secondary">{ago(latest.generated_at)}</span>}
          <Button onClick={() => loadToday(true)} disabled={todayLoading}>
            {todayLoading ? 'Reading…' : 'Read again'}
          </Button>
        </PanelHeader>
        <PanelBody>
          {todayError && <ErrorBlock message={`Couldn’t read the scan’s ideas. ${todayError}`} onRetry={() => loadToday(true)} />}
          {ex?.halted && <p className="m-0 px-[var(--panel-pad)] py-2 text-text-muted">Auto-trader stopped: {reasonText(ex.halted, 'it couldn’t finish its checks.')}</p>}
          {!today && !todayError ? (
            <SkeletonRows />
          ) : !latest ? (
            !todayError && <EmptyBlock label="No scan ideas yet. They show here after the next scan." />
          ) : ideas.length === 0 ? (
            <EmptyBlock label="No idea cleared the filters in the last 24 hours." />
          ) : (
            byChart(ideas).map((g) => (
              <section key={g.chart} aria-label={`${CHART_NAME[g.chart]} chart ideas`}>
                <h3 className="m-0 px-[var(--panel-pad)] pt-3 pb-1 text-sm font-semibold text-text-primary">{CHART_NAME[g.chart]}</h3>
                <DataTable
                  columns={ideaCols}
                  rows={g.rows}
                  rowKey={(x) => x.key}
                  openLabel={(x) => `${x.idea.coin} ${x.idea.side} idea on the ${CHART_NAME[g.chart].toLowerCase()} chart`}
                  renderOpen={(x) => <IdeaDetail x={x} onPlan={() => toPlan(x)} onChart={() => toChart(x.idea.coin, ideaPick(x))} />}
                />
              </section>
            ))
          )}
          <HowToRead className="px-[var(--panel-pad)] py-2" terms={IDEA_TERMS}>
            What the scan found in the last 24 hours, by chart, each ranked on its own. The same coin can have a different idea on each chart. Open a row for why, to see it on the chart, or to put it in the
            ticket on Trade. Nothing is saved or sent from this page.
          </HowToRead>
        </PanelBody>
      </Panel>
      <div className="cols">
        <div>
          {signals.data && signalRows.length > 0 && (
            <FoldPanel defaultOpen title="Radar signals" aside={<Tag tone={signals.data.unreviewed ? 'amber' : 'gray'}>{signals.data.unreviewed} not reviewed</Tag>}>
              <PanelBody>
                {signals.data.stale && <p className="m-0 px-[var(--panel-pad)] py-1 text-text-muted">{signals.data.stale}</p>}
                {(signals.data.folded?.overCap ?? 0) > 0 && <p className="m-0 px-[var(--panel-pad)] py-1 text-text-muted">{signals.data.folded!.overCap} weaker, not shown: {signals.data.folded!.over.map((r) => r.coin).join(', ')}</p>}
                <DataTable columns={SIGNAL_COLS} rows={signalRows} rowKey={(x) => x.id} />
              </PanelBody>
            </FoldPanel>
          )}
          <SetupTimingPanel />
          <TrappedSidePanel />
        </div>
        <div>
          <VerdictsPanel />
          <VerdictCallsPanel />
          <CalibrationPanel />
          {hasNote && <DeskNotePanel r={research} theses={state?.theses} />}
        </div>
      </div>
    </PageContainer>
  )
}

/** "liquidation_cascade" as words. */
const words = (id: string) => id.replace(/_/g, ' ')

const SIGNAL_COLS: Column<SignalRow>[] = [
  { key: 'when', label: 'When', priority: 1, render: (x) => ago(x.ts), list: 'end' },
  { key: 'coin', label: 'Coin', priority: 1, render: (x) => <span className="font-semibold text-text-primary">{x.coin}</span>, list: 'head' },
  { key: 'sev', label: 'Severity', priority: 2, render: (x) => <Tag tone={x.severity === 'high' ? 'amber' : 'gray'}>{x.severity}</Tag>, list: 'head' },
  { key: 'kinds', label: 'Kinds', priority: 2, render: (x) => `${x.kinds.map(words).join(' + ')}${x.count > 1 ? `, ${x.count} times` : ''}` },
  { key: 'text', label: 'Signal', priority: 1, render: (x) => `${x.text}${x.blocked ? ' (cooling down)' : ''}`, list: 'line' },
  { key: 'review', label: 'Reviewed', priority: 2, render: (x) => (x.reviewedAt ? `${x.verdict ? `${x.verdict}, ` : ''}${ago(x.reviewedAt)}` : <Tag tone="gray">Not yet</Tag>) },
]

const CHART_NAME: Record<ReturnType<typeof chartOf>, string> = { '1w': 'Weekly', '1d': 'Daily', '4h': '4 hours', '1h': '1 hour', '15m': '15 minutes' }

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
      {i.thesis && <p className="m-0 text-text-muted max-w-[110ch]">{spaced(i.thesis)}</p>}
      {i.exit === 'owner' && <p className="m-0 text-text-secondary max-w-[110ch]">The target is only the first level on the way. The exit is yours.</p>}
      {i.regime?.note && <p className="m-0 text-text-secondary max-w-[110ch]">{spaced(i.regime.note)}</p>}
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
        <Button onClick={onPlan}>Write a ticket</Button>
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
      const r = await api<{ sessionUrl: string | null }>('/api/routine', { body: { coin: x.idea.coin, side: x.idea.side, setup: x.idea.setup, tf: chartOf(x.idea) } })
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
