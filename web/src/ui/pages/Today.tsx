import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { Badge, Button, DataTable, EasedNumber, EmptyBlock, ErrorBlock, FoldPanel, HowToRead, PageContainer, Panel, PanelBody, PanelHeader, Segmented, SetupsLog, DeskThesis, SkeletonRows, type Column, type Term } from '../components'
import { MarketChart, type PriceLevel } from '../components/charts/MarketChart'
import { PerpHeader } from '../components/charts/PerpHeader'
import { api, errText, levelsApi, proprApi, signalsApi, thesisApi, type AccountMode, type ProprAgentProposal, type ProprEngineProposal, type ProprProposal, type ProprScanProposal, type VerdictGroup, type VerdictsView } from '../../lib/api'
import { ThesisMark } from '../components/ThesisMark'
import { CalibrationPanel, SetupTimingPanel, TrappedSidePanel } from '../components/TimingPanels'
import { openMarks } from '../../lib/thesis'
import { reasonText } from '../../lib/errors'
import { useDesk } from '../../lib/desk'
import { fundingAprPct, type Market } from '../../lib/hl'
import { prefersReducedMotion } from '../../lib/ease'
import { useMarkets, useStoredTf, useVisiblePoll } from '../../lib/hooks'
import { ladderRungs, narrativeBadge, narrativeLine, regimeTitle, todayIdeas, volatilityLine, type IdeaRow } from '../../lib/ideas'
import { UNIVERSE } from '../../lib/research'
import { foldLine, signalRows as signalRowsOf, type SignalRow } from '../../lib/signals'
import { DeskNotePanel, useResearch } from '../components/research'
import { ago, fmt, pct, px, signClass, usd, usdCompact, when } from '../../lib/num'
import { contextLines, entryLines, pickSetup, setupChip, setupLines } from '../../lib/chart-levels'
import type { SetupEntry } from '../../lib/api'
import type { DeskSettings, TodayFeed } from '../../lib/types'

// Today: the regime, the desk note, his markets from Hyperliquid, the selected coin's chart, the scan's ideas and the auto-trader
// settings. Markets and the chart need nothing but Hyperliquid; the regime and the ideas show when they're there.

const COINS_KEY = 'tradespace.coins'

function loadCoins(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(COINS_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 30) : []
  } catch {
    return []
  }
}

function saveCoins(coins: string[]) {
  try {
    localStorage.setItem(COINS_KEY, JSON.stringify(coins))
  } catch {
    // blocked storage: the added coins last for this visit
  }
}

const MODE: Record<string, { label: string; tone: 'gray' | 'green' | 'red' }> = { dry_run: { label: 'dry run', tone: 'gray' }, live: { label: 'live', tone: 'green' }, killed: { label: 'paused', tone: 'red' } }

const MARKET_TERMS: readonly Term[] = [
  ['Price', 'Hyperliquid’s mark price for the perp, in USD.'],
  ['24 h', 'the mark against the price 24 hours ago, in percent.'],
  ['Funding / h', 'the current hourly funding rate. Positive means longs pay shorts each hour; negative means shorts pay longs.'],
  ['Funding / yr', 'the same hourly rate held for a year (× 24 × 365). It moves every hour, so it is a rate, not a forecast.'],
  ['Open interest', 'the dollar value of all open contracts on Hyperliquid (contracts × mark).'],
  ['Volume 24 h', 'dollars traded on Hyperliquid in the last 24 hours.'],
]

export function Today() {
  const { state, stateError, stateRetrying, refresh, today, todayError, todayLoading, loadToday, writePlan, setTodaySettings } = useDesk()
  const navigate = useNavigate()
  const markets = useMarkets()
  const [extra, setExtra] = useState(loadCoins)
  const [coin, setCoin] = useState('BTC')
  const [ideaKey, setIdeaKey] = useState<string | null>(null)
  // The setup drawn on the chart: one from the chart's own picker (the levels view), or a card picked in the setups log.
  const [levelSetup, setLevelSetup] = useState<string | null>(null)
  const [logPick, setLogPick] = useState<SetupEntry | null>(null)
  const [tf, setTf] = useStoredTf()
  const [add, setAdd] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  // The desk note: read once when Today opens and after a fresh note is written, never polled.
  const research = useResearch()
  // One read of the open theses for the marks beside coins; a failure just means no marks.
  const openTheses = useVisiblePoll(() => thesisApi.list('open').then((r) => r.items), 120_000)
  const marks = useMemo(() => openMarks(openTheses.data), [openTheses.data])
  // The watch's signal queue, unreviewed first (each group newest first); a failure just hides the panel.
  const signals = useVisiblePoll(() => signalsApi.list(), 120_000)
  // Orders the auto-trader proposed in approval mode; a failure (older server, signed out) just hides the panel.
  const proposals = useVisiblePoll(() => proprApi.proposals(), 60_000)
  // The chart's levels for the selected coin: live setups, liquidation and stop clusters; a failure just draws none.
  // Every 5 minutes: the stop map changes every 15, and each read costs the store (inbox, setups log, two maps).
  const chartLevels = useVisiblePoll(() => levelsApi.get(coin), 300_000, [coin])
  // Unreviewed ones folded one row per coin per day as the wake reads them (strongest up to the cap), then reviewed.
  const signalRows = useMemo(() => signalRowsOf(signals.data), [signals.data])

  useEffect(() => {
    loadToday()
  }, [loadToday])

  const runs = today?.runs ?? []
  const latest = runs[0]
  const ideas = useMemo(() => todayIdeas(runs), [runs])
  const picked = ideas.find((x) => x.key === ideaKey) ?? null

  const coins = useMemo(() => [...UNIVERSE, ...extra.filter((c) => !UNIVERSE.includes(c))], [extra])
  const rows = useMemo(() => {
    const by = new Map((markets.data ?? []).map((m) => [m.coin, m]))
    return coins.map((c) => by.get(c)).filter((m): m is Market => m != null)
  }, [markets.data, coins])
  const missing = markets.data ? coins.filter((c) => !rows.some((m) => m.coin === c)) : []

  const addCoin = (e: React.FormEvent) => {
    e.preventDefault()
    const want = add.trim()
    if (!want) return
    if (!markets.data) return setAddError('Hyperliquid’s list hasn’t loaded yet. Try again in a moment.')
    const hit = markets.data.find((m) => m.coin.toLowerCase() === want.toLowerCase())
    if (!hit) return setAddError(`Hyperliquid lists no perp called ${want.toUpperCase()}. Use its ticker there, such as DOGE or kPEPE.`)
    if (!coins.includes(hit.coin)) {
      const next = [...extra, hit.coin]
      setExtra(next)
      saveCoins(next)
    }
    setAdd('')
    setAddError(null)
    setCoin(hit.coin)
    setIdeaKey(null)
  }

  const removeCoin = (c: string) => {
    const next = extra.filter((x) => x !== c)
    setExtra(next)
    saveCoins(next)
    if (coin === c) setCoin('BTC')
  }

  // Levels are only drawn on the coin they belong to: a view still loading for the previous coin draws nothing.
  const levelView = chartLevels.data?.coin === coin.toUpperCase() ? chartLevels.data : null
  const shownSetup = pickSetup(levelView, levelSetup)
  const chartPick = picked ? 'idea' : logPick && logPick.coin === coin ? 'log' : shownSetup ? 'levels' : null
  const levels: PriceLevel[] | undefined =
    chartPick === 'idea' && picked
      ? [
          ...ladderRungs(picked.idea, picked.preview?.plan).map((p, i, all) => ({ price: p, label: all.length > 1 ? `Entry ${i + 1} · scan` : 'Entry · scan', kind: 'entry' as const })),
          { price: picked.idea.stop, label: 'Stop · scan', kind: 'stop' as const },
          { price: picked.idea.target, label: 'Target · scan', kind: 'target' as const },
        ]
      : chartPick === 'log' && logPick
        ? entryLines(logPick)
        : chartPick === 'levels'
          ? setupLines(levelView, shownSetup)
          : undefined
  const context = contextLines(levelView)
  const chartTitle =
    chartPick === 'idea' && picked
      ? `${picked.idea.side} idea`
      : chartPick === 'log' && logPick
        ? `${logPick.side} setup`
        : chartPick === 'levels'
          ? `${levelView?.setups.find((x) => x.id === shownSetup)?.side ?? ''} setup`.trim()
          : undefined
  const showLogSetup = (x: SetupEntry) => {
    setLogPick(x)
    setIdeaKey(null)
    setCoin(x.coin)
    window.scrollTo({ top: document.getElementById('today-chart')?.offsetTop ?? 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }

  const marketCols: Column<Market>[] = [
    {
      key: 'coin',
      label: 'Coin',
      priority: 1,
      sortValue: (m) => m.coin,
      render: (m) => (
        <span className="inline-flex items-center gap-2">
          <span className="font-medium text-text-primary">{m.coin}</span>
          <ThesisMark mark={marks.get(m.coin.toUpperCase())} />
          {!UNIVERSE.includes(m.coin) && (
            <button
              type="button"
              className="link-btn text-xs"
              aria-label={`Remove ${m.coin} from the list`}
              onClick={(e) => {
                e.stopPropagation()
                removeCoin(m.coin)
              }}
            >
              remove
            </button>
          )}
        </span>
      ),
    },
    { key: 'px', label: 'Price', priority: 1, align: 'right', sortValue: (m) => m.mark, render: (m) => <EasedNumber value={m.mark} />, list: 'end' },
    { key: 'chg', label: '24 h', priority: 1, align: 'right', sortValue: (m) => m.changePct, render: (m) => <span className={signClass(m.changePct)}>{pct(m.changePct)}</span>, list: 'end' },
    { key: 'fh', label: 'Funding / h', priority: 3, align: 'right', sortValue: (m) => m.funding, render: (m) => <span className={signClass(m.funding)}>{pct(m.funding * 100, 4)}</span> },
    { key: 'fy', label: 'Funding / yr', priority: 2, align: 'right', sortValue: (m) => m.funding, render: (m) => <span className={signClass(m.funding)}>{pct(fundingAprPct(m.funding), 1)}</span> },
    { key: 'oi', label: 'Open interest', priority: 3, align: 'right', sortValue: (m) => m.oiUsd, render: (m) => usdCompact(m.oiUsd) },
    { key: 'vol', label: 'Volume 24 h', priority: 4, align: 'right', sortValue: (m) => m.volumeUsd, render: (m) => usdCompact(m.volumeUsd) },
  ]

  // "Write a plan": the idea's ladder, stop and target go into the Journal's plan form. Nothing is saved or placed
  // until he does it there.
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
    navigate('/journal')
  }

  const ideaCols: Column<IdeaRow>[] = [
    { key: 'coin', label: 'Coin', priority: 1, render: (x) => <span className="inline-flex items-center gap-1.5"><span className="font-medium text-text-primary">{x.idea.coin}</span><ThesisMark mark={marks.get(x.idea.coin.toUpperCase())} /></span> },
    { key: 'side', label: 'Side', priority: 1, render: (x) => <Badge tone={x.idea.side === 'long' ? 'green' : 'red'}>{x.idea.side === 'long' ? '▲ Long' : '▼ Short'}</Badge>, list: 'head' },
    { key: 'setup', label: 'Setup', priority: 3, render: (x) => String(x.idea.setup).replace(/_/g, ' ') },
    {
      key: 'entry',
      label: 'Entry ladder',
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
        return b ? <Badge tone={b.tone}>{b.label}</Badge> : <span className="text-text-secondary">—</span>
      },
    },
    { key: 'auto', label: 'Auto-trader', priority: 2, render: (x) => <AutoBadge x={x} /> },
    {
      key: 'gate',
      label: '',
      list: 'line',
      priority: 1,
      align: 'right',
      render: (x) => (
        <Button
          tier="ghost"
          onClick={(e) => {
            e.stopPropagation()
            toPlan(x)
          }}
        >
          Write a plan
        </Button>
      ),
    },
  ]

  const ex = latest?.report?.execution
  const mode = MODE[ex?.mode ?? latest?.mode ?? '']
  const feedRegime = latest?.report?.regime ?? null
  // The selected coin's daily volatility, BTC's when the scan does not read that coin.
  const volLine = volatilityLine(runs, coin) ?? volatilityLine(runs, 'BTC')

  return (
    <PageContainer title="Today" className="py-3 flex flex-col gap-[var(--gutter)]">
      {/* Regime strip */}
      <Panel>
        <div className="p-[var(--panel-pad)] flex flex-col gap-1.5">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="label">Regime</span>
            {feedRegime ? (
              <>
                <span className="text-base font-medium text-text-primary">{regimeTitle(feedRegime)}</span>
                {feedRegime.asOf && <span className="text-xs text-text-secondary">as of {when(feedRegime.asOf)}</span>}
              </>
            ) : state?.regime ? (
              <span className="text-xs text-text-secondary">as of {when(state.regime.asOf)}</span>
            ) : null}
          </div>
          <p className="m-0 text-md text-text-primary max-w-[110ch]">
            {feedRegime?.stance?.text ??
              feedRegime?.headline ??
              state?.regime?.headline ??
              (state ? 'The regime hasn’t been read yet, so its caps aren’t applied.' : stateError ? `The regime couldn’t be read. ${stateRetrying ? 'Trying again in a few seconds.' : stateError}` : 'Reading the regime…')}
          </p>
          {!state && stateError && (
            <div>
              <Button tier="ghost" onClick={() => void refresh()}>
                Try again
              </Button>
            </div>
          )}
          {feedRegime?.prop && <p className="m-0 text-sm text-text-muted max-w-[110ch]">{feedRegime.prop}</p>}
          {volLine && <p className="m-0 text-sm text-text-secondary max-w-[110ch]">Volatility: {volLine}</p>}
          {feedRegime && (
            <div className="flex flex-wrap gap-1.5">
              {feedRegime.stance?.riskScale != null && <Badge tone="gray">Risk ×{fmt(feedRegime.stance.riskScale)}</Badge>}
              {feedRegime.stance?.maxLeverage != null && <Badge tone="gray">Propr up to {fmt(feedRegime.stance.maxLeverage, 0)}x</Badge>}
              {feedRegime.changeRisk?.band && (
                <Badge tone={feedRegime.changeRisk.band === 'high' ? 'amber' : 'gray'}>
                  Change risk {feedRegime.changeRisk.band}
                  {feedRegime.changeRisk.lean && feedRegime.changeRisk.lean !== 'none' ? `, leaning ${feedRegime.changeRisk.lean}` : ''}
                </Badge>
              )}
            </div>
          )}
        </div>
      </Panel>

      <DeskNotePanel r={research} theses={state?.theses} />

      {/* The desk's HTF / LTF thesis documents, then its setups: what to place by hand, per account */}
      <DeskThesis />
      <SetupsLog onChart={showLogSetup} chartedId={chartPick === 'log' ? (logPick?.id ?? null) : null} />

      {/* Markets + chart */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-[var(--gutter)] items-start">
        <Panel className="xl:col-span-6">
          <PanelHeader title="Markets">
            <span className="src-tag src-tag--hl">Hyperliquid</span>
          </PanelHeader>
          <PanelBody>
            {markets.error && markets.data && <ErrorBlock message={`Showing the last read. ${markets.error}`} onRetry={markets.refetch} />}
            {markets.data ? (
              <DataTable columns={marketCols} rows={rows} rowKey={(m) => m.coin} sortable onRowClick={(m) => (setCoin(m.coin), setIdeaKey(null), setLogPick(null))} isSelected={(m) => m.coin === coin} />
            ) : markets.loading ? (
              <SkeletonRows rows={5} />
            ) : (
              <ErrorBlock message={markets.error ?? 'Hyperliquid isn’t answering right now.'} onRetry={markets.refetch} />
            )}
            {missing.length > 0 && <p className="m-0 px-[var(--panel-pad)] pt-2 text-xs text-text-secondary">Not listed on Hyperliquid right now: {missing.join(', ')}.</p>}
            <form onSubmit={addCoin} className="flex flex-wrap items-end gap-2 p-[var(--panel-pad)]">
              <label className="field" style={{ maxWidth: 200 }}>
                <span className="label">Add a coin</span>
                <input value={add} onChange={(e) => (setAdd(e.target.value), setAddError(null))} placeholder="DOGE" autoComplete="off" spellCheck={false} aria-invalid={addError ? true : undefined} aria-describedby={addError ? 'add-coin-error' : undefined} />
              </label>
              <Button tier="ghost" type="submit" disabled={!add.trim()}>
                Add
              </Button>
              {addError && (
                <p id="add-coin-error" role="alert" className="m-0 basis-full text-sm text-red-text">
                  {addError}
                </p>
              )}
            </form>
            <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={MARKET_TERMS}>
              Your coins as Hyperliquid quotes them, refreshed every 30 seconds while this tab is open; a new price eases into place. Select a
              row to chart it; added coins are kept in this browser.
            </HowToRead>
          </PanelBody>
        </Panel>

        <Panel className="xl:col-span-6" id="today-chart">
          <MarketChart
            coin={coin}
            tf={tf}
            onTfChange={setTf}
            lines={levels}
            context={context}
            title={chartTitle}
            header={
              <>
                <PerpHeader coin={coin} market={markets.data?.find((m) => m.coin === coin) ?? null} />
                {levelView && levelView.setups.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 px-[var(--panel-pad)] py-1.5 border-b border-border">
                    <span className="label shrink-0">Setups</span>
                    <Segmented<string>
                      className="seg--wrap"
                      label={`${coin} setups to draw`}
                      value={chartPick === 'levels' ? (shownSetup ?? '') : ''}
                      onChange={(id) => (setLevelSetup(id), setLogPick(null), setIdeaKey(null))}
                      options={levelView.setups.map((x) => ({ value: x.id, label: setupChip(x, levelView), title: x.why || undefined }))}
                    />
                  </div>
                )}
              </>
            }
          />
        </Panel>
      </div>

      {/* Ideas */}
      <Panel>
        <PanelHeader title="Scan ideas">
          {mode && <Badge tone={mode.tone}>Auto-trader {mode.label}</Badge>}
          <Button tier="ghost" onClick={() => loadToday(true)} disabled={todayLoading}>
            {todayLoading ? 'Reading…' : 'Refresh'}
          </Button>
        </PanelHeader>
        <PanelBody>
          {todayError && <ErrorBlock message={`Couldn’t read the scan’s ideas. ${todayError}`} onRetry={() => loadToday(true)} />}
          {!today && !todayError ? (
            <SkeletonRows />
          ) : !latest ? (
            !todayError && (
              <EmptyBlock
                label="No scan ideas yet. They show here after the next scan; the markets and charts above don’t need it."
              />
            )
          ) : (
            <>
              <p className="m-0 px-[var(--panel-pad)] py-2 text-sm text-text-muted">
                Last scan {ago(latest.generated_at)} ({when(latest.generated_at)}).{' '}
                {ideas.length ? `${ideas.length} idea${ideas.length === 1 ? '' : 's'} in the last 24 hours.` : 'No idea cleared the filters in the last 24 hours.'}
                {ex?.halted ? ` Auto-trader stopped: ${reasonText(ex.halted, 'it couldn’t finish its checks.')}` : ''}
              </p>
              {ideas.length === 0 ? (
                <EmptyBlock label="Nothing to trade from the radar right now. That’s a fine answer in the middle of a range." />
              ) : (
                <DataTable
                  columns={ideaCols}
                  rows={ideas}
                  rowKey={(x) => x.key}
                  onRowClick={(x) => {
                    setIdeaKey(x.key)
                    setCoin(x.idea.coin)
                    window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
                  }}
                  isSelected={(x) => x.key === ideaKey}
                />
              )}
              {picked && <IdeaDetail x={picked} />}
              <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={IDEA_TERMS}>
                What the scan found in the last 24 hours, one row per coin, side and setup. Select a row to draw its entries, stop and target on the
                chart above. “Write a plan” copies the idea’s ladder, stop and target into the Journal’s plan form, where you check the numbers and
                save it. Nothing is saved or sent from this page.
              </HowToRead>
            </>
          )}
        </PanelBody>
      </Panel>

      {signals.data && (
        <Panel>
          <PanelHeader title="Radar signals">
            <Badge tone={signals.data.unreviewed ? 'amber' : 'gray'}>{signals.data.unreviewed} unreviewed</Badge>
          </PanelHeader>
          <PanelBody>
            {signals.data.stale && <p className="m-0 px-[var(--panel-pad)] py-1 text-sm text-text-muted">{signals.data.stale}</p>}
            {foldLine(signals.data) && <p className="m-0 px-[var(--panel-pad)] py-1 text-sm text-text-muted">{foldLine(signals.data)}</p>}
            {signalRows.length === 0 ? (
              <EmptyBlock label="The watch hasn’t queued a signal yet." />
            ) : (
              <DataTable columns={SIGNAL_COLS} rows={signalRows} rowKey={(x) => x.id} />
            )}
          </PanelBody>
        </Panel>
      )}

      <VerdictsPanel />
      <SetupTimingPanel />
      <TrappedSidePanel />
      <CalibrationPanel />

      {proposals.data && (proposals.data.items.length > 0 || Object.values(proposals.data.modes).includes('approve')) && <Approvals data={proposals.data} onChange={proposals.refetch} />}

      {proposals.data && <AccountModes modes={proposals.data.modes} onChanged={proposals.refetch} />}

      <AutoSettings doc={today?.settings ?? null} onSaved={(s) => {
          setTodaySettings(s)
          proposals.refetch()
        }} />
    </PageContainer>
  )
}

/** "liquidation_cascade" as words. */
const words = (id: string) => id.replace(/_/g, ' ')

const SIGNAL_COLS: Column<SignalRow>[] = [
  { key: 'when', label: 'When', priority: 1, render: (x) => ago(x.ts), list: 'end' },
  { key: 'coin', label: 'Coin', priority: 1, render: (x) => <span className="font-medium text-text-primary">{x.coin}</span>, list: 'head' },
  { key: 'sev', label: 'Severity', priority: 2, render: (x) => <Badge tone={x.severity === 'high' ? 'amber' : 'gray'}>{x.severity}</Badge>, list: 'head' },
  { key: 'kinds', label: 'Kinds', priority: 2, render: (x) => `${x.kinds.map(words).join(' + ')}${x.count > 1 ? ` · ${x.count}` : ''}` },
  { key: 'text', label: 'Signal', priority: 1, render: (x) => `${x.text}${x.blocked ? ' (cooling down)' : ''}`, list: 'line' },
  { key: 'review', label: 'Reviewed', priority: 2, render: (x) => (x.reviewedAt ? `${x.verdict ? `${x.verdict} · ` : ''}${ago(x.reviewedAt)}` : <Badge tone="info">pending</Badge>) },
]

/** The routine's verdicts and the raw signals, graded at read time. Read once when Today opens (it reads candles for
 * every coin); a failure or an empty record hides it. */
function VerdictsPanel() {
  const [view, setView] = useState<VerdictsView | null>(null)
  useEffect(() => {
    let live = true
    signalsApi.verdicts().then((v) => live && setView(v), () => undefined)
    return () => {
      live = false
    }
  }, [])
  const s = view?.summary
  if (!view || !s || (!view.counts.verdicts && !view.counts.signals)) return null
  return (
    <Panel>
      <PanelHeader title="Verdicts">
        <Badge tone="gray">{view.days} days</Badge>
      </PanelHeader>
      <PanelBody>
        <DataTable columns={verdictCols('Verdict', true)} rows={s.byVerdict} rowKey={(x) => x.group} />
        <DataTable columns={verdictCols('Signal kind', false)} rows={s.byKind} rowKey={(x) => x.group} />
        <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={VERDICT_TERMS}>
          What the routine said and what price did next, from Hyperliquid 1h candles. Facts, not a verdict on the verdicts: a thin sample reads as thin.
        </HowToRead>
      </PanelBody>
    </Panel>
  )
}

const h24 = (x: VerdictGroup) => x.horizons.find((h) => h.horizon === '24h')!
const share = (x: number | null) => (x == null ? '—' : `${Math.round(x * 100)}%`)

function verdictCols(label: string, touches: boolean): Column<VerdictGroup>[] {
  const cols: Column<VerdictGroup>[] = [
    { key: 'group', label, priority: 1, render: (x) => <span className="font-medium text-text-primary">{words(x.group)}</span> },
    { key: 'n', label: 'n', priority: 1, align: 'right', render: (x) => (x.graded === x.n ? x.n : `${x.graded}/${x.n}`) },
    { key: 'hit', label: 'Hit 24h', priority: 1, align: 'right', render: (x) => share(h24(x).abs.hitRate) },
    {
      key: 'btc',
      label: 'vs BTC 24h',
      priority: 2,
      align: 'right',
      render: (x) => {
        const v = h24(x).vsBtc
        if (v.mean == null) return '—'
        const ci = v.ci95 ? ` (${pct(v.ci95[0] * 100, 1)} to ${pct(v.ci95[1] * 100, 1)})` : `, ${v.clusters} day${v.clusters === 1 ? '' : 's'}`
        return <span className={signClass(v.mean)}>{pct(v.mean * 100, 2)}<span className="text-text-muted">{ci}</span></span>
      },
    },
  ]
  if (touches) cols.push({ key: 'touch', label: 'Target / kill first', priority: 2, align: 'right', render: (x) => (x.touch ? `${x.touch.target} / ${x.touch.kill}${x.touch.open ? ` · ${x.touch.open} open` : ''}` : '—') })
  return cols
}

const VERDICT_TERMS: readonly Term[] = [
  ['Verdict', 'take, watch or pass, sent by the routine with the ack: a side, a kill level (where the idea is wrong) and a one-line reason. Graded from the ack on its own side, a pass too.'],
  ['Signal kind', 'every watch signal, answered or not, graded from its own time on the side its kind sets up (against a 2-sigma move, against the side paying funding, the flushed side after liquidations). Funding spreads and crowded narratives have no side and are counted only.'],
  ['n', 'graded at 24h over all; the rest are under 24 hours old or had no candles.'],
  ['Hit 24h', 'share whose price 24 hours later was on the right side of the start.'],
  ['vs BTC 24h', 'mean return minus BTC’s over the same 24 hours, each UTC day counted once; the 95% interval shows from 5 days, below that the day count.'],
  ['Target / kill first', 'which level the 1h candles touched first within 72 hours; the kill when one candle holds both.'],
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
  if (d?.status === 'proposed') return <Badge tone="amber">Auto: awaiting your approval</Badge>
  if (d && (d.status === 'placed' || d.status === 'would_place')) return <Badge tone="green">{d.status === 'placed' ? 'Auto: placed on Propr' : 'Auto: would place'}</Badge>
  if (p?.auto) return <Badge tone="green">Auto: would take it</Badge>
  if (p?.reasons?.length) return <Badge tone="gray">Auto: skips it</Badge>
  return <span className="text-text-secondary">—</span>
}

function IdeaDetail({ x }: { x: IdeaRow }) {
  const i = x.idea
  const p = x.preview?.plan
  const rungs = p?.rungs ?? []
  return (
    <div className="px-[var(--panel-pad)] py-3 border-t border-border flex flex-col gap-1.5 text-sm">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="text-md font-medium text-text-primary">
          {i.coin} {i.side}
        </span>
        <span className="text-text-secondary">
          {String(i.setup).replace(/_/g, ' ')} · {ago(x.at)}
        </span>
      </div>
      <p className="m-0 tabular text-text-primary">
        Entry {px(i.entry)} · stop {px(i.stop)} · target {px(i.target)} · R:R {fmt(i.rr)}
      </p>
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
      <AskClaude key={x.key} x={x} />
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
    <div className="flex flex-wrap items-center gap-2 pt-1">
      <Button tier="neutral" onClick={ask} disabled={busy || (res != null && !res.error)}>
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
        <Badge tone={pending.length ? 'amber' : 'gray'}>{pending.length} waiting</Badge>
      </PanelHeader>
      <PanelBody>
        <div className="p-[var(--panel-pad)] flex flex-col gap-3">
          {!pending.length && (
            <p className="m-0 text-sm text-text-muted">
              {asking ? 'Nothing waiting. An account on Ask me first sends nothing until you approve it here.' : 'Nothing waiting. Every account is on Dry run or Automatic.'}
            </p>
          )}
          {[...pending, ...recent].map((p) => (
            <ProposalRow key={p.id} p={p} onChange={onChange} />
          ))}
        </div>
      </PanelBody>
    </Panel>
  )
}

function ProposalRow({ p, onChange }: { p: ProprProposal; onChange: () => void }) {
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const st = PROPOSAL_STATUS[p.status]
  const act = async (what: 'approve' | 'reject') => {
    setBusy(what)
    setError(null)
    try {
      await (what === 'approve' ? proprApi.approve(p.id) : proprApi.reject(p.id))
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(null)
      onChange()
    }
  }
  return (
    <div className="flex flex-col gap-1 text-sm border-b border-border-subtle pb-2 last:border-b-0 last:pb-0">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="text-md font-medium text-text-primary">
          {p.coin} {p.side}
        </span>
        <Badge tone="gray">{p.source === 'agent' ? `agent · ${p.caller.name}` : p.source === 'engine' ? `engine · ${p.label ?? p.accountId}` : 'scan'}</Badge>
        {p.source === 'executor' && <span className="text-text-secondary">{p.setup.replace(/_/g, ' ')}</span>}
        <Badge tone={st.tone}>{st.label}</Badge>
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
          <Button tier="neutral" onClick={() => act('approve')} disabled={busy != null}>
            {busy === 'approve' ? 'Checking and sending…' : 'Approve'}
          </Button>
          <Button tier="ghost" onClick={() => act('reject')} disabled={busy != null}>
            {busy === 'reject' ? 'Rejecting…' : 'Reject'}
          </Button>
        </div>
      )}
      {error && <span className="text-red-text">{error}</span>}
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
    <div className="flex flex-col gap-0.5 tabular text-text-secondary">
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
    <div className="flex flex-col gap-0.5 tabular text-text-secondary">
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
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          <label className="inline-flex items-center gap-2 text-md">
            <input type="checkbox" checked={form.firstAtMarket} onChange={(e) => edit({ firstAtMarket: e.target.checked })} /> First order at market
          </label>
          <label className="inline-flex items-center gap-2 text-md">
            <input type="checkbox" checked={form.paused} onChange={(e) => edit({ paused: e.target.checked })} /> Pause the auto-trader
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button tier="neutral" onClick={save} disabled={saving}>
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
