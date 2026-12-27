import type { ReactNode } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { DataTable, EmptyBlock, ErrorBlock, HowToRead, PageContainer, Panel, PanelBody, PanelHeader, PressButton, SkeletonRows, Tag, type Column, type Term } from '../components'
import { plansApi } from '../../lib/api'
import { useVisiblePoll } from '../../lib/hooks'
import { ago, dayText, px, spaced } from '../../lib/num'
import { PLANS } from '../../lib/places'
import { earlier, isLive, plansByChart, scoreText, standing, waitsFor, type CheckerScore, type ManualSetup } from '../../lib/plans'

// Plans: every plan the model wrote, by chart, each with its own page and the strongest thing against it. Arming one lets
// the desk decide on it by each account's mode; dropping one takes it off the board. Neither sends an order from here.

const CHART_NAME: Record<string, string> = { '1w': 'Weekly', '1d': 'Daily', '4h': '4 hours', '1h': '1 hour', '15m': '15 minutes' }

const COLS: Column<ManualSetup>[] = [
  { key: 'coin', label: 'Coin', priority: 1, render: (s) => <Link className="font-semibold link-btn" to={`${PLANS}/${s.id}`}>{s.coin}</Link> },
  { key: 'side', label: 'Side', priority: 1, render: (s) => <Side s={s} />, list: 'head' },
  { key: 'stands', label: 'Stands', priority: 1, render: (s) => <Stands s={s} />, list: 'head' },
  { key: 'entry', label: 'Entry', priority: 1, align: 'right', render: (s) => s.entries.map((e) => px(e)).join(', ') || 'market' },
  { key: 'stop', label: 'Stop', priority: 2, align: 'right', render: (s) => px(s.stop) },
  { key: 'target', label: 'Target', priority: 2, align: 'right', render: (s) => targetText(s) },
  { key: 'against', label: 'Against it', priority: 1, render: (s) => (s.check ? spaced(s.check.objection) : <span className="text-text-muted">No answer yet</span>), list: 'line' },
]

const targetText = (s: ManualSetup) => (s.targets.length ? s.targets.map((t) => px(t)).join(', ') : 'yours')
const Side = ({ s }: { s: ManualSetup }) => <Tag tone={s.side === 'long' ? 'green' : 'red'}>{s.side === 'long' ? 'Long' : 'Short'}</Tag>
function Stands({ s }: { s: ManualSetup }) {
  const x = standing(s)
  return <Tag tone={x.tone}>{x.text}</Tag>
}

const TERMS: readonly Term[] = [
  ['Against it', 'the strongest objection the checker found, on the plans it kept too.'],
  ['Waits for the checker', 'a second agent tries to kill each new or changed plan. Until it answers, the plan can’t go on.'],
  ['Waits for you', 'the checker says drop it. Arm it anyway, or drop it.'],
  ['Kept', 'the checker found no reason to drop it. Nothing happens until you arm it.'],
  ['Target: yours', 'the exit is yours. When a level is given on these, it is only the first one on the way.'],
]

export function Plans() {
  const { id } = useParams()
  const list = useVisiblePoll(() => plansApi.list(), 120_000)
  const score = useVisiblePoll(() => plansApi.score(), 600_000)
  const items = list.data?.items ?? []
  const one = id ? items.find((s) => s.id === id) : undefined
  if (id) {
    return (
      <PageContainer title="Plan" quiet className="flex flex-col gap-[var(--gutter)]">
        <Link className="link-btn" to={PLANS}>All plans</Link>
        {one ? <PlanPage s={one} items={items} reload={list.refetch} /> : (
          <Panel>
            <PanelBody>{list.error && !list.data ? <ErrorBlock message={`Couldn’t read the plan. ${list.error}`} onRetry={() => void list.refetch()} /> : list.data ? <EmptyBlock label="This plan is no longer kept here. What came of it is in the Journal." /> : <SkeletonRows />}</PanelBody>
          </Panel>
        )}
      </PageContainer>
    )
  }
  const groups = plansByChart(items)
  return (
    <PageContainer title="Plans" quiet className="flex flex-col gap-[var(--gutter)]">
      <Panel>
        <PanelHeader title="On the board" />
        <PanelBody>
          {list.error && !list.data ? (
            <ErrorBlock message={`Couldn’t read the plans. ${list.error}`} onRetry={() => void list.refetch()} />
          ) : !list.data ? (
            <SkeletonRows />
          ) : groups.length === 0 ? (
            <EmptyBlock label="No plan stands. New ones show here after the next read of a chart." />
          ) : (
            groups.map((g) => (
              <section key={g.chart} aria-label={`${CHART_NAME[g.chart]} plans`}>
                <h3 className="m-0 px-[var(--panel-pad)] pt-3 pb-1 text-sm font-semibold text-text-primary">{CHART_NAME[g.chart]}</h3>
                <DataTable columns={COLS} rows={g.rows} rowKey={(s) => s.id} />
              </section>
            ))
          )}
          <HowToRead className="px-[var(--panel-pad)] py-2" terms={TERMS}>
            Every plan the agents wrote that still stands, by chart. Two charts can hold two plans on one coin. The same plan written again stays the same plan here.
          </HowToRead>
        </PanelBody>
      </Panel>
      {score.data && <ScorePanel v={score.data} />}
    </PageContainer>
  )
}

function ScorePanel({ v }: { v: CheckerScore }) {
  return (
    <Panel>
      <PanelHeader title="Is the checker right?" />
      <PanelBody className="p-[var(--panel-pad)]">
        <div className="flex flex-col gap-1 text-sm">
          <p className="m-0 text-text-secondary">{v.ready ? `${v.finished} plans have finished.` : `${v.finished} of ${v.of} plans have finished. Too few to judge it by.`}</p>
          <p className="m-0"><span className="text-text-muted">Kept: </span>{scoreText(v.keep)}.</p>
          <p className="m-0"><span className="text-text-muted">Dropped: </span>{scoreText(v.drop)}.</p>
        </div>
        <HowToRead>Every plan it answered, followed at its own prices after fees, whether anyone traded it or not. If the dropped ones do as well as the kept ones, the checker adds nothing.</HowToRead>
      </PanelBody>
    </Panel>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-text-muted">{label}</dt>
      <dd className="m-0 text-text-primary">{children}</dd>
    </div>
  )
}
const Lines = ({ of }: { of: readonly string[] }) => <ul className="m-0 pl-4 flex flex-col gap-1">{of.map((x) => <li key={x}>{spaced(x)}</li>)}</ul>

function PlanPage({ s, items, reload }: { s: ManualSetup; items: readonly ManualSetup[]; reload: () => void }) {
  const navigate = useNavigate()
  const at = standing(s)
  const c = s.check
  const old = earlier(s, items)
  const newer = s.replacedBy ? items.find((x) => x.id === s.replacedBy) : undefined
  const dropped = c?.call === 'drop' && !c.owner
  const canArm = isLive(s) && !!c && (s.state !== 'armed' || dropped)
  return (
    <>
      <Panel>
        <PanelHeader title={`${s.coin} ${s.side}, ${(CHART_NAME[s.timeframe ?? '1h'] ?? '').toLowerCase()}`}>
          <Stands s={s} />
        </PanelHeader>
        <PanelBody className="p-[var(--panel-pad)]">
          <div className="flex flex-col gap-4 text-sm max-w-[110ch]">
            <p className="m-0 text-text-secondary">{at.why}</p>
            {newer && <p className="m-0"><Link className="link-btn" to={`${PLANS}/${newer.id}`}>Open the plan that took its place</Link></p>}
            <dl className="m-0 grid grid-cols-2 sm:grid-cols-4 gap-3 tabular">
              <Row label="Entry">{s.entries.map((e) => px(e)).join(', ') || 'Market'}</Row>
              <Row label="Stop">{px(s.stop)}</Row>
              <Row label={s.plan?.exit === 'owner' && s.targets.length ? 'First level' : 'Target'}>{s.targets.length ? targetText(s) : 'Yours'}</Row>
              <Row label="Stands until">{s.expiresAt ? dayText(s.expiresAt) : 'No end'}</Row>
            </dl>
            <dl className="m-0 flex flex-col gap-3">
              <Row label="Waits for">{spaced(waitsFor(s))}</Row>
              {s.plan?.waits && s.plan.condition && <Row label="In its own words">{spaced(s.plan.condition)}</Row>}
              <Row label="Why">{spaced(s.rationale)}</Row>
              {s.invalidation && <Row label="What proves it wrong">{spaced(s.invalidation)}</Row>}
              <Row label="Written">{`${ago(s.createdAt)} by ${s.by}`}</Row>
            </dl>
            {isLive(s) && (
              <div className="flex flex-wrap gap-2">
                {canArm && (
                  <PressButton tier="primary" waiting="Arming…" failed="Not armed" recheck={reload} onPress={async () => { await plansApi.arm(s.id); reload() }}
                    confirm={{ ask: 'The desk then decides on it when price gets there, by each account’s mode.', go: dropped ? 'Arm it anyway' : 'Arm it', keep: 'Not now' }}>
                    {dropped ? 'Arm it anyway' : 'Arm it'}
                  </PressButton>
                )}
                <PressButton tier="plain" waiting="Dropping…" failed="Not dropped" recheck={reload} onPress={async () => { await plansApi.drop(s.id); reload(); navigate(PLANS) }}
                  confirm={{ ask: 'It leaves the board and doesn’t come back at these prices.', go: 'Drop it' }}>
                  Drop it
                </PressButton>
              </div>
            )}
          </div>
        </PanelBody>
      </Panel>
      <Panel>
        <PanelHeader title="The checker">
          {c && <span className="text-sm text-text-secondary">{ago(c.at)}</span>}
        </PanelHeader>
        <PanelBody className="p-[var(--panel-pad)]">
          {c ? (
            <dl className="m-0 flex flex-col gap-3 text-sm max-w-[110ch]">
              <Row label="It says">{c.call === 'drop' ? `Drop it${c.owner ? '. You armed it anyway' : ''}` : 'Keep it'}</Row>
              <Row label="The strongest thing against it">{spaced(c.objection)}</Row>
              <Row label="Why">{spaced(c.why)}</Row>
              <Row label="The last times this happened">{spaced(c.past)}</Row>
              {c.found.length > 0 && <Row label="What it found"><Lines of={c.found} /></Row>}
              {c.unknown.length > 0 && <Row label="What it couldn’t read"><Lines of={c.unknown} /></Row>}
              {c.sources.length > 0 && (
                <Row label="Sources">
                  <span className="flex flex-wrap gap-3">{c.sources.map((u) => <a key={u} className="link-btn" href={u} target="_blank" rel="noreferrer">{new URL(u).hostname.replace(/^www\./, '')}</a>)}</span>
                </Row>
              )}
            </dl>
          ) : (
            <p className="m-0 text-sm text-text-secondary">{isLive(s) ? 'No answer yet.' : 'It ended before the checker answered.'}</p>
          )}
        </PanelBody>
      </Panel>
      {old.length > 0 && (
        <Panel>
          <PanelHeader title="Earlier versions" />
          <PanelBody className="p-[var(--panel-pad)]">
            <ul className="m-0 p-0 list-none flex flex-col gap-3 text-sm tabular">
              {old.map((x) => (
                <li key={x.id} className="flex flex-col gap-0.5">
                  <span><Link className="link-btn" to={`${PLANS}/${x.id}`}>{ago(x.createdAt)}</Link>{`: entry ${x.entries.map((e) => px(e)).join(', ')}, stop ${px(x.stop)}, target ${targetText(x)}`}</span>
                  {x.check && <span className="text-text-secondary">Against it: {spaced(x.check.objection)}</span>}
                </li>
              ))}
            </ul>
          </PanelBody>
        </Panel>
      )}
    </>
  )
}
