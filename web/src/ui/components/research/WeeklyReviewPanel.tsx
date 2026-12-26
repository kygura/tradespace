import { DataTable, type Column } from '../DataTable'
import { MetricStat } from '../MetricStat'
import { Panel, PanelBody, PanelHeader } from '../Panel'
import type { Term } from '../HowToRead'
import { fmt, rMult, signClass } from '../../../lib/num'
import { BY_RESEARCH_LABEL, winRatePct } from '../../../lib/research'
import type { ReviewGroup, WeeklyReview } from '../../../lib/types'
import { GenerateButton, GenerateStatus, ResearchGate, ResearchGuide, WrittenBy } from './ResearchState'
import type { Research } from './useResearch'

// Performance's "Weekly review" (docs/research-spec.md, Desk): the week's numbers, worked out from the journal by plain
// code, then Claude's findings with their evidence, what to keep doing and what to change.

const REVIEW_TERMS: readonly Term[] = [
  ['Trades', 'trades closed in the week, both accounts.'],
  ['Total R / Average R', 'the sum and the mean of the closed trades’ R multiples. R is the result over what the trade risked at its stop.'],
  ['Plans', 'plans written in the week: saved, placed (logged as a trade) and refused (asked to place, a check said no).'],
  ['Stop-outs', 'trades closed at a loss, each of which started a cooldown.'],
  ['Overrides', 'positions recorded as “I already entered it” rather than placed from a plan.'],
  ['Against your thesis', 'trades whose side went against the thesis you had written for the coin.'],
  ['By plan research', 'closed trades grouped by what the research said about their plan when it was written: supported, challenged, mixed, or none.'],
  ['Evidence', 'the trades, notes or numbers a finding rests on.'],
]

const groupCols = (first: string): Column<ReviewGroup>[] => [
  { key: 'key', label: first, priority: 1, render: (g) => <span className="font-medium text-text-primary">{g.key}</span> },
  { key: 'n', label: 'Trades', priority: 1, align: 'right', render: (g) => g.trades },
  { key: 'r', label: 'Total R', priority: 1, align: 'right', render: (g) => <span className={signClass(g.total_r)}>{rMult(g.total_r)}</span> },
]

export function WeeklyReviewPanel({ r, bare = false }: { r: Research; /** Inside a tab: no panel or heading of its own. */ bare?: boolean }) {
  const review = r.feed?.review ?? null
  const body = (
    <>
        <GenerateStatus r={r} kind="review" />
        <ResearchGate r={r} empty="No review yet. The first one is written on a Monday, or when you run it.">
          {review ? <ReviewBody review={review} /> : null}
        </ResearchGate>
        <ResearchGuide terms={REVIEW_TERMS}>
          Every Monday (or when you run it) the week’s numbers are worked out from the journal by plain code, for both accounts. Claude then reads
          those numbers with the week’s trades and notes and writes the findings, with the evidence for each; this part uses no web search.
        </ResearchGuide>
    </>
  )
  if (bare)
    return (
      <>
        <div className="flex justify-end px-[var(--panel-pad)] pt-2">
          <GenerateButton r={r} kind="review" />
        </div>
        {body}
      </>
    )
  return (
    <Panel>
      <PanelHeader title="Weekly review">
        <GenerateButton r={r} kind="review" />
      </PanelHeader>
      <PanelBody>{body}</PanelBody>
    </Panel>
  )
}

function ReviewBody({ review }: { review: WeeklyReview }) {
  const n = review.numbers
  const wr = winRatePct(n)
  const context: (ReviewGroup & { id: string })[] = [
    { id: 'thesis', key: 'Against your thesis', trades: n.against_thesis?.trades ?? 0, total_r: n.against_thesis?.total_r ?? 0 },
  ]
  // Absent on an older server: then the table isn't shown at all.
  const byResearch: (ReviewGroup & { id: string })[] | null = n.by_research
    ? n.by_research.map((g) => ({ id: g.key, key: BY_RESEARCH_LABEL[g.key] ?? g.key, trades: g.trades, total_r: g.total_r }))
    : null
  return (
    <div className="flex flex-col">
      <p className="m-0 px-[var(--panel-pad)] pt-3 text-sm text-text-muted">Week of {n.week_start}, both accounts.</p>
      <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7">
        <MetricStat label="Trades" value={String(n.trades)} delta={`${n.wins} won`} />
        <MetricStat label="Win rate" value={wr != null ? `${fmt(wr, 0)}%` : '—'} />
        <MetricStat label="Total R" value={rMult(n.total_r)} deltaPositive={n.total_r == null || n.total_r === 0 ? null : n.total_r > 0} />
        <MetricStat label="Average R" value={rMult(n.avg_r)} />
        <MetricStat label="Plans" value={`${n.plans?.saved ?? 0} saved`} delta={`${n.plans?.placed ?? 0} placed · ${n.plans?.refused ?? 0} refused`} />
        <MetricStat label="Stop-outs" value={String(n.stop_outs ?? 0)} />
        <MetricStat label="Overrides" value={String(n.overrides ?? 0)} />
      </div>

      <div className={`grid grid-cols-1 gap-x-[var(--gutter)] border-t border-border ${byResearch ? 'lg:grid-cols-2 2xl:grid-cols-4' : 'lg:grid-cols-3'}`}>
        <SmallTable title="By coin">
          <DataTable columns={groupCols('Coin')} rows={n.by_coin ?? []} rowKey={(g) => g.key} emptyLabel={<Quiet>No closed trades this week.</Quiet>} />
        </SmallTable>
        <SmallTable title="By weekday">
          <DataTable columns={groupCols('Day')} rows={n.by_weekday ?? []} rowKey={(g) => g.key} emptyLabel={<Quiet>No closed trades this week.</Quiet>} />
        </SmallTable>
        <SmallTable title="Against the context">
          <DataTable columns={groupCols('Trades')} rows={context} rowKey={(g) => g.id} />
        </SmallTable>
        {byResearch && (
          <SmallTable title="By plan research">
            <DataTable columns={groupCols('Research')} rows={byResearch} rowKey={(g) => g.id} emptyLabel={<Quiet>No closed trades this week.</Quiet>} />
          </SmallTable>
        )}
      </div>

      <div className="flex flex-col gap-3 p-[var(--panel-pad)] border-t border-border">
        <span className="label">Findings</span>
        {review.findings?.length ? (
          review.findings.map((f, i) => (
            <section key={i} className="flex flex-col gap-1 max-w-[110ch]">
              <h3 className="m-0 text-base font-medium text-text-primary">{f.title}</h3>
              <p className="m-0 text-sm text-text-primary">{f.detail}</p>
              {f.evidence?.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="text-xs text-text-secondary">Evidence</span>
                  <ul className="m-0 pl-5 list-disc text-sm text-text-muted">
                    {f.evidence.map((e, k) => (
                      <li key={k}>{e}</li>
                    ))}
                  </ul>
                </div>
              )}
            </section>
          ))
        ) : (
          <Quiet>No findings this week.</Quiet>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-[var(--gutter)] p-[var(--panel-pad)] border-t border-border">
        <List title="Keep doing" items={review.keep_doing} />
        <List title="Change" items={review.change} />
      </div>
      <div className="px-[var(--panel-pad)] pb-3">
        <WrittenBy created={review.created} model={review.model} />
      </div>
    </div>
  )
}

function SmallTable({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 pt-3 min-w-0">
      <span className="label px-[var(--panel-pad)]">{title}</span>
      {children}
    </div>
  )
}

function List({ title, items }: { title: string; items: string[] | undefined }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="label">{title}</span>
      {items?.length ? (
        <ul className="m-0 pl-5 list-disc text-sm text-text-primary">
          {items.map((x, i) => (
            <li key={i}>{x}</li>
          ))}
        </ul>
      ) : (
        <Quiet>Nothing this week.</Quiet>
      )}
    </div>
  )
}

function Quiet({ children }: { children: React.ReactNode }) {
  return <p className="m-0 px-[var(--panel-pad)] py-2 text-sm text-text-secondary">{children}</p>
}
