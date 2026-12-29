import { type ReactNode } from 'react'
import { Link, useParams } from 'react-router'
import { EmptyBlock, ErrorBlock, FoldPanel, HowToRead, MarkdownLite, PageContainer, Panel, PanelBody, PanelHeader, SkeletonRows, Tag, type Term } from '../components'
import { CheckerPanel, OneStep } from '../components/setups/OneStep'
import { LongPlan, SuggestedPlan } from '../components/setups/LongPlan'
import { Waiting } from '../components/setups/Waiting'
import { useNames } from '../components/trade/Running'
import { boardApi, setupsApi, thesisApi } from '../../lib/api'
import { CHART_NAME, sortBoard, VIEW_NAME, type Row } from '../../lib/board'
import { frameGlance } from '../../lib/frames'
import { useVisiblePoll } from '../../lib/hooks'
import { nameOf } from '../../lib/markets'
import { ago, spaced } from '../../lib/num'
import { SETUPS, THESES } from '../../lib/places'
import { hasWarning, orderItems, STANCE_TEXT, subjectLabel, subjectPath } from '../../lib/thesis'
import { leanOf, plainWords } from '../../lib/words'
import { VIEW_CHARTS, viewOfChart } from '../../../../src/desk/views.ts'
import type { FrameView } from '../../../../src/desk/frames.ts'

// Setups (docs/setups.md): the two views and every setup that follows from each, whatever store runs it. A plan is a setup
// with several steps. The list says where each one stands and what it waits for; its own page has the rest.

const TERMS: readonly Term[] = [
  ['HTF and LTF', 'two views of the market, each on its own charts. A setup follows the view of its chart, and one view never overrules the other.'],
  ['Waits for you', 'something only you can answer: a suggestion on a plan, or a setup the checker says to drop.'],
  ['Waits for the checker', 'a second agent tries to kill each new or changed setup. Until it answers, the setup can’t go on.'],
  ['Kept', 'the checker found no reason to drop it. Nothing happens until you arm it.'],
  ['Suggested', 'a plan of several steps that follows from the view. It does nothing until you start it, on paper.'],
  ['Sized by the scan', 'ready to take on Trade.'],
]
/** Ended ones shown; the Journal has them all. */
const OVER_SHOWN = 30

export function Setups() {
  const { id } = useParams()
  const board = useVisiblePoll(() => boardApi.read(), 60_000)
  return id ? <One id={id} board={board} /> : <All board={board} />
}
type BoardPoll = ReturnType<typeof useVisiblePoll<Awaited<ReturnType<typeof boardApi.read>>>>

function One({ id, board }: { id: string; board: BoardPoll }) {
  const crumb = (where: string) => (
    <nav className="crumb" aria-label="Where this setup comes from">
      <Link className="link-btn" to={SETUPS}>
        All setups
      </Link>
      {where && <span>{where}</span>}
    </nav>
  )
  const one = board.data?.setups.find((s) => s.id === id)
  const draft = board.data?.drafts.find((d) => d.id === id)
  // The inbox numbers its setups S…; a goal's id is words. So a plan's page needn't wait for the list.
  const plan = !id.startsWith('draft-') && (board.data ? board.data.plans.some((p) => p.goal.id === id) : !/^S\d/.test(id))
  const view = one && viewOfChart(one.timeframe)
  return (
    <PageContainer title="Setup" quiet className="flex flex-col gap-[var(--gutter)]">
      {plan ? (
        <LongPlan id={id} crumb={crumb} waiting={board.data?.waiting ?? []} onRemoved={board.refetch} />
      ) : draft ? (
        <SuggestedPlan d={draft} reload={board.refetch} crumb={crumb} />
      ) : (
        <>
          {crumb(one?.timeframe && view ? `${VIEW_NAME[view]}, ${CHART_NAME[one.timeframe].toLowerCase()}` : '')}
          {one ? (
            <OneStep s={one} items={board.data!.setups} reload={board.refetch} />
          ) : (
            <Panel>
              <PanelBody>{board.data ? <EmptyBlock label={id.startsWith('draft-') ? 'This suggestion is gone: the view was rewritten, or it was started or dropped.' : 'This setup is no longer kept here. What came of it is in the Journal.'} /> : board.error ? <ErrorBlock message={`Couldn’t read the setup. ${board.error}`} onRetry={board.refetch} /> : <SkeletonRows />}</PanelBody>
            </Panel>
          )}
        </>
      )}
    </PageContainer>
  )
}

function All({ board }: { board: BoardPoll }) {
  const sized = useVisiblePoll(() => setupsApi.byState({ state: 'live' }), 120_000)
  const score = useVisiblePoll(() => boardApi.score(), 600_000)
  const names = useNames()
  if (!board.data) {
    return (
      <PageContainer title="Setups" quiet>
        <Panel>
          <PanelBody>{board.error ? <ErrorBlock message={board.status === 404 ? 'The server is older than this page. Setups show here once it is updated.' : `Couldn’t read the setups. ${board.error}`} onRetry={board.refetch} /> : <SkeletonRows rows={8} />}</PanelBody>
        </Panel>
      </PageContainer>
    )
  }
  const { views, loose, alone, over } = sortBoard(board.data, sized.data ?? [])
  const account = (id: string) => names(id) ?? (/paper/.test(id) ? 'Paper' : null)
  return (
    <PageContainer title="Setups" quiet className="flex flex-col gap-[var(--gutter)]">
      {board.error && <ErrorBlock since={board.readAt} message={board.error} onRetry={board.refetch} />}
      {views.map(({ view, rows }) => (
        <Panel key={view.frame}>
          <PanelHeader title={VIEW_NAME[view.frame]}>
            {view.due ? <Tag tone="amber">{view.doc ? `Written ${ago(view.doc.at)}, due again` : 'Not written yet'}</Tag> : <span className="text-text-secondary">Written {ago(view.doc?.at)}</span>}
          </PanelHeader>
          <PanelBody>
            <View v={view} />
            {rows.length ? <Rows rows={rows} account={account} onRemoved={board.refetch} /> : <p className="setup-none">Nothing follows from this view now.</p>}
          </PanelBody>
        </Panel>
      ))}
      {(loose.length > 0 || alone.length > 0) && (
        <Panel>
          <PanelHeader title="Not tied to a view" />
          <PanelBody>
            {loose.length > 0 && <Rows rows={loose} account={account} onRemoved={board.refetch} />}
            {alone.length > 0 && (
              <ul className="setup-rows" aria-label="Instructions that wait">
                {alone.map((w) => (
                  <li key={w.id} className="setup-row">
                    <span className="setup-what">
                      <b>{nameOf(w.coin)}</b>
                    </span>
                    <Waiting w={w} account={account(w.account)} onRemoved={board.refetch} />
                  </li>
                ))}
              </ul>
            )}
          </PanelBody>
        </Panel>
      )}
      {over.length > 0 && (
        <FoldPanel title="Over" aside={<span className="text-text-secondary">{over.length}</span>}>
          <Rows rows={over.slice(0, OVER_SHOWN)} account={account} onRemoved={board.refetch} />
        </FoldPanel>
      )}
      <CoinTheses />
      {score.data && <CheckerPanel v={score.data} />}
      <HowToRead className="px-[var(--panel-pad)]" terms={TERMS}>Each view leads to setups, and a plan is a setup with several steps. What needs you comes first, then the trades that are on.</HowToRead>
    </PageContainer>
  )
}

/** A view: its read in a sentence or two, and the whole of it one press away. */
function View({ v }: { v: FrameView }) {
  const text = v.doc?.markdown
  const read = text ? frameGlance(text).read : null
  return (
    <section className="view" aria-label={VIEW_NAME[v.frame]}>
      <p>{read && text ? plainWords(read, leanOf(text)) : 'The next routine run writes it.'}</p>
      {text && (
        <details>
          <summary>Read all of it</summary>
          <p className="text-text-secondary">
            Covers {VIEW_CHARTS[v.frame].map((c) => CHART_NAME[c].toLowerCase()).join(', ')}. {plainWords(v.doc!.reason)}
          </p>
          <MarkdownLite text={plainWords(text)} />
        </details>
      )}
    </section>
  )
}

type Names = (id: string) => string | null
function Rows({ rows, account, onRemoved }: { rows: readonly Row[]; account: Names; onRemoved: () => void }) {
  return (
    <ul className="setup-rows">
      {rows.map((r) => (
        <li key={r.key} className="setup-row">
          <span className="setup-what">
            <Link to={r.to}>{nameOf(r.coin)}</Link>
            <Tag tone={r.side === 'long' ? 'green' : 'red'}>{r.side === 'long' ? 'Long' : 'Short'}</Tag>
            {r.chart && <span className="text-text-secondary">{CHART_NAME[r.chart]}</span>}
          </span>
          <span className="setup-stands">
            {r.step && <small>{r.step}</small>}
            <Tag tone={r.stands.tone}>{r.stands.text}</Tag>
          </span>
          <span className="setup-next">{spaced(r.next)}</span>
          {r.waiting.map((w) => (
            <Waiting key={w.id} w={w} account={null} onRemoved={onRemoved} />
          ))}
        </li>
      ))}
    </ul>
  )
}

/** The theses behind both views, one a coin or theme. Each has its own page. */
function CoinTheses(): ReactNode {
  const q = useVisiblePoll(() => thesisApi.list('open').then((r) => r.items), 300_000)
  const items = orderItems(q.data ?? [])
  return (
    <Panel>
      <PanelHeader title="Coin theses">
        <Link className="link-btn" to={THESES}>
          All theses
        </Link>
      </PanelHeader>
      <PanelBody className="p-[var(--panel-pad)]">
        {q.error && !q.data ? (
          <ErrorBlock message={q.error} onRetry={q.refetch} />
        ) : !q.data ? (
          <SkeletonRows rows={1} />
        ) : items.length === 0 ? (
          <p className="m-0 text-text-secondary">None open. Write one from “All theses”.</p>
        ) : (
          <ul className="thesis-line">
            {items.map(({ thesis, claims }) => (
              <li key={thesis.id}>
                <Link className="link-btn" to={subjectPath(thesis.subject)}>
                  {subjectLabel(thesis.subject)}
                </Link>
                <span className="text-text-secondary">{STANCE_TEXT[thesis.stance]}</span>
                {hasWarning(claims) && <Tag tone="amber">Check it</Tag>}
              </li>
            ))}
          </ul>
        )}
      </PanelBody>
    </Panel>
  )
}
