import { proprSize } from '../../lib/accounts'
import { useMemo } from 'react'
import { Navigate, useParams } from 'react-router'
import { DataTable, EmptyBlock, HowToRead, LeanBar, MetricStat, PageContainer, Panel, PanelBody, PanelHeader, SectionTabs, type Column, type Term } from '../components'
import { DrawdownChart, DrawdownGuide } from '../components/charts/DrawdownChart'
import { EquityChart, EquityGuide } from '../components/charts/EquityChart'
import { RDistChart, RDistGuide } from '../components/charts/RDistChart'
import { fmt, pct, rMult, signClass, usd, usdSigned } from '../../lib/num'
import { byCoin, byWeekday, closedRows, equityCurve, maxDrawdownPct, perfStats, rBuckets, type Group, type Scope } from '../../lib/perf'
import { PERFORMANCE } from '../../lib/places'
import type { DeskState, Row } from '../../lib/types'
import { WeeklyReviewPanel, useResearch } from '../components/research'

// Performance: everything here is worked out in the browser from the journal's closed trades (lib/perf.ts), except the
// weekly review at the bottom, which the server writes (docs/research-spec.md).

const TABS = [
  { to: `${PERFORMANCE}/all`, label: 'Combined', short: 'Both' },
  { to: `${PERFORMANCE}/propr`, label: 'Propr' },
  { to: `${PERFORMANCE}/breakout`, label: 'Breakout', short: 'BO' },
]
const NAME: Record<Scope, string> = { all: 'both accounts', propr: 'Propr', breakout: 'Breakout' }

const STAT_TERMS: readonly Term[] = [
  ['Win rate', 'closed trades that ended above zero, as a percent of closed trades.'],
  ['Average R', 'the mean R multiple per closed trade. R is the result divided by what the trade risked at its stop.'],
  ['Expectancy', 'what one trade is worth on average, in R: win rate × average win minus loss rate × average loss. Above zero, the trades have made money per unit risked.'],
  ['Profit factor', 'dollars won over dollars lost. Above 1 the wins outweigh the losses.'],
  ['Max drawdown', 'the deepest fall of the equity curve from its own high, in percent.'],
  ['Longest losing streak', 'the most losing trades closed in a row.'],
]

const tradeName = (r: Row | null) => (r ? `${r.pair} ${r.side} · ${usdSigned(r.pnl_usd)}` : '—')

export function Performance({ state }: { state: DeskState }) {
  const { scope: raw } = useParams()
  const scope: Scope | null = raw === 'all' || raw === 'propr' || raw === 'breakout' ? raw : null

  const calc = useMemo(() => {
    if (!scope) return null
    const propr = proprSize(state)
    const start = scope === 'all' ? propr + state.stats.breakout.size : scope === 'propr' ? propr : state.stats[scope].size
    const equity = equityCurve(state.rows, start, scope)
    const closed = closedRows(state.rows, scope)
    return {
      start,
      equity,
      stats: perfStats(state.rows, scope),
      buckets: rBuckets(closed.map((r) => r.realized_r).filter((x): x is number => x != null)),
      coins: byCoin(state.rows, scope),
      days: byWeekday(state.rows, scope),
      maxDd: maxDrawdownPct(equity),
    }
  }, [state.rows, state.stats, state.propr, scope])

  // The weekly review: read once when the screen opens and after a run, never polled.
  const research = useResearch()

  if (!scope || !calc) return <Navigate to={`${PERFORMANCE}/all`} replace />
  const s = calc.stats

  return (
    <PageContainer title="Performance" className="py-3 flex flex-col gap-[var(--gutter)]">
      <SectionTabs label="account" tabs={TABS} />
      {s.closed === 0 ? (
        <Panel>
          <EmptyBlock label={`No closed trades on ${NAME[scope]} yet. Nothing to review; results show here once a trade closes.`} />
        </Panel>
      ) : (
        <>
          <Panel>
            <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8">
              <MetricStat label="Closed trades" value={String(s.closed)} delta={`${s.wins} won · ${s.losses} lost`} />
              <MetricStat label="Win rate" value={s.winRate != null ? fmt(s.winRate, 0) + '%' : '—'} />
              <MetricStat label="Average R" value={rMult(s.avgR)} delta={s.totalR != null ? `total ${rMult(s.totalR)}` : null} deltaPositive={s.totalR == null || s.totalR === 0 ? null : s.totalR > 0} />
              <MetricStat label="Expectancy" value={rMult(s.expectancyR)} delta={s.avgWinR != null || s.avgLossR != null ? `win ${rMult(s.avgWinR)} · loss ${rMult(s.avgLossR)}` : null} />
              <MetricStat label="Profit factor" value={s.profitFactor != null ? fmt(s.profitFactor) : '—'} delta={s.profitFactor == null ? 'no losses yet' : null} />
              <MetricStat label="Net P&L" value={usdSigned(s.pnlUsd)} delta={pct((s.pnlUsd / calc.start) * 100) + ' of size'} deltaPositive={s.pnlUsd === 0 ? null : s.pnlUsd > 0} />
              <MetricStat label="Max drawdown" value={calc.equity.length ? `−${fmt(calc.maxDd)}%` : '—'} />
              <MetricStat label="Longest losing streak" value={String(s.longestLosingStreak)} />
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 border-t border-border">
              <MetricStat label="Best trade" value={tradeName(s.best)} delta={s.best ? rMult(s.best.realized_r) : null} deltaPositive={s.best?.realized_r != null ? s.best.realized_r > 0 : null} />
              <MetricStat label="Worst trade" value={tradeName(s.worst)} delta={s.worst ? rMult(s.worst.realized_r) : null} deltaPositive={s.worst?.realized_r != null ? s.worst.realized_r > 0 : null} />
            </div>
            <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={STAT_TERMS}>
              Results of the closed trades on {NAME[scope]}, from the journal.{s.withR < s.closed ? ` ${s.closed - s.withR} of ${s.closed} had no stop, so they have no R and are left out of the R figures.` : ''}
            </HowToRead>
          </Panel>

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-[var(--gutter)] items-start">
            <Panel>
              <PanelHeader title="Equity curve">
                <span className="text-xs text-text-secondary tabular">from {usd(calc.start)}</span>
              </PanelHeader>
              <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-3">
                {calc.equity.length ? <EquityChart equity={calc.equity} start={calc.start} /> : <EmptyBlock label="These closed trades have no P&L to plot: they were closed without an exit price or a result." />}
                <EquityGuide />
              </PanelBody>
            </Panel>
            <div className="flex flex-col gap-[var(--gutter)]">
              <Panel>
                <PanelHeader title="Drawdown">
                  <span className="text-xs text-text-secondary tabular">max −{fmt(calc.maxDd)}%</span>
                </PanelHeader>
                <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-3">
                  {calc.equity.length ? <DrawdownChart equity={calc.equity} /> : <EmptyBlock label="No equity curve to measure a drawdown on yet." />}
                  <DrawdownGuide />
                </PanelBody>
              </Panel>
              <Panel>
                <PanelHeader title="R-multiple distribution">
                  <span className="text-xs text-text-secondary tabular">{s.withR} trades</span>
                </PanelHeader>
                <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-3">
                  {s.withR ? <RDistChart buckets={calc.buckets} /> : <EmptyBlock label="None of these trades had a stop, so none has an R multiple." />}
                  <RDistGuide />
                </PanelBody>
              </Panel>
            </div>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-[var(--gutter)] items-start">
            <GroupTable title="P&L by coin" first="Coin" groups={calc.coins}>
              Closed trades grouped by coin, biggest dollar result first. The bar is that coin’s P&L against the largest one in the table: green to
              the right for a gain, red to the left for a loss.
            </GroupTable>
            <GroupTable title="P&L by weekday" first="Day" groups={calc.days}>
              Closed trades grouped by the weekday they closed on (UTC). The bar is that day’s P&L against the largest one in the table.
            </GroupTable>
          </div>
        </>
      )}
      <WeeklyReviewPanel r={research} />
    </PageContainer>
  )
}

function GroupTable({ title, first, groups, children }: { title: string; first: string; groups: Group[]; children: string }) {
  const max = Math.max(1, ...groups.map((g) => Math.abs(g.pnlUsd)))
  const cols: Column<Group>[] = [
    { key: 'key', label: first, priority: 1, render: (g) => <span className="font-medium text-text-primary">{g.key}</span> },
    { key: 'n', label: 'Trades', priority: 1, align: 'right', render: (g) => g.trades },
    { key: 'win', label: 'Won', priority: 2, align: 'right', render: (g) => (g.trades ? `${fmt((g.wins / g.trades) * 100, 0)}%` : '—') },
    { key: 'r', label: 'Total R', priority: 2, align: 'right', render: (g) => (g.trades ? <span className={signClass(g.totalR)}>{rMult(g.totalR)}</span> : '—') },
    { key: 'pnl', label: 'P&L', priority: 1, align: 'right', render: (g) => (g.trades ? <span className={signClass(g.pnlUsd)}>{usdSigned(g.pnlUsd)}</span> : '—'), list: 'end' },
    { key: 'bar', label: '', priority: 1, align: 'right', render: (g) => <LeanBar lean={g.pnlUsd / max} width={96} />, list: 'hide' },
  ]
  return (
    <Panel>
      <PanelHeader title={title} />
      <PanelBody>
        <DataTable columns={cols} rows={groups} rowKey={(g) => g.key} />
        <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border">{children}</HowToRead>
      </PanelBody>
    </Panel>
  )
}
