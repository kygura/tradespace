import type { ReactNode } from 'react'
import { Link, useParams } from 'react-router'
import { EmptyBlock, ErrorBlock, FoldPanel, HowToRead, MarkdownLite, PageContainer, Panel, PanelBody, PanelHeader, SkeletonRows, Tag, type Term } from '../components'
import { CheckerPanel, OneStep } from '../components/setups/OneStep'
import { LongPlan, SuggestedPlan } from '../components/setups/LongPlan'
import { Waiting } from '../components/setups/Waiting'
import { useNames } from '../components/trade/Running'
import { boardApi, setupsApi, thesisApi } from '../../lib/api'
import { CHART_NAME, dataWords, glassnodeWords, sortBoard, storyNames, VIEW_NAME, type Asset, type AssetInfo, type Board, type Row } from '../../lib/board'
import { frameGlance } from '../../lib/frames'
import { useVisiblePoll } from '../../lib/hooks'
import { nameOf } from '../../lib/markets'
import { ago, dayText, spaced } from '../../lib/num'
import { PLANS, THESES } from '../../lib/places'
import { hasWarning, orderItems, STANCE_TEXT, subjectLabel, subjectPath } from '../../lib/thesis'
import { leanOf, plainWords } from '../../lib/words'
import { VIEW_CHARTS, viewOfChart } from '../../../../src/desk/views.ts'
import { FRAMES, type Frame, type FrameView } from '../../../../src/desk/frames.ts'

// Plans (docs/setups.md): coin by coin, its own research on each of the two views, what follows from it, whatever store
// runs it, and the narratives behind it. The code calls a plan of one step a setup; the page calls both plans. The list says where each one stands and what it waits for;
// its own page has the rest.

const TERMS: readonly Term[] = [
  ['HTF and LTF', 'two views of a coin, each on its own charts and each with its own research. A plan follows the view of its chart, and one view never overrules the other.'],
  ['Checked', 'the last time the research was found to still hold. Its words change only when something about the coin did.'],
  ['One trade a coin', 'an account holds one trade on a coin. While one plan is in its trade, the others on that coin wait, whichever way they go.'],
  ['From', 'the open narratives a plan comes from. They say why it exists. They never open, change or end it.'],
  ['Waits for you', 'something only you can answer: a change to approve, or a plan the checker says to drop.'],
  ['Waits for the checker', 'a second agent tries to kill each new or changed plan. Until it answers, the plan can’t go on.'],
  ['Kept', 'the checker found no reason to drop it. Nothing happens until you arm it.'],
  ['Suggested', 'a plan of several steps that follows from the view. It does nothing until you start it, on paper.'],
  ['Sized by the scan', 'ready to take on Trade.'],
]
/** Ended ones shown; the Journal has them all. */
const OVER_SHOWN = 30

export function Plans() {
  const { id } = useParams()
  const board = useVisiblePoll(() => boardApi.read(), 60_000)
  return id ? <One id={id} board={board} /> : <All board={board} />
}
type BoardPoll = ReturnType<typeof useVisiblePoll<Awaited<ReturnType<typeof boardApi.read>>>>

function One({ id, board }: { id: string; board: BoardPoll }) {
  const one = board.data?.setups.find((s) => s.id === id)
  const draft = board.data?.drafts.find((d) => d.id === id)
  const named = one ?? draft?.goal.plan ?? board.data?.plans.find((p) => p.goal.id === id)?.plan
  const from = storyNames(board.data?.assets.find((a) => a.coin === named?.coin), named?.narratives)
  const crumb = (where: string) => (
    <nav className="crumb" aria-label="Where this plan comes from">
      <Link className="link-btn" to={PLANS}>
        All plans
      </Link>
      {where && <span>{where}</span>}
      {from.length > 0 && <span>From {from.map((t) => `“${t}”`).join(' and ')}</span>}
    </nav>
  )
  // The inbox numbers its setups S…; a goal's id is words. So a plan's page needn't wait for the list.
  const plan = !id.startsWith('draft-') && (board.data ? board.data.plans.some((p) => p.goal.id === id) : !/^S\d/.test(id))
  const view = one && viewOfChart(one.timeframe)
  return (
    <PageContainer title="Plan" quiet className="flex flex-col gap-[var(--gutter)]">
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
              <PanelBody>{board.data ? <EmptyBlock label={id.startsWith('draft-') ? 'This suggestion is gone: its research was rewritten, or it was started or dropped.' : 'This plan is no longer kept here. What came of it is in the Journal.'} /> : board.error ? <ErrorBlock message={`Couldn’t read the plan. ${board.error}`} onRetry={board.refetch} /> : <SkeletonRows />}</PanelBody>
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
  const theses = useVisiblePoll(() => thesisApi.list('open').then((r) => r.items), 300_000)
  const names = useNames()
  if (!board.data) {
    return (
      <PageContainer title="Plans" quiet>
        <Panel>
          <PanelBody>{board.error ? <ErrorBlock message={board.status === 404 ? 'The server is older than this page. Plans show here once it is updated.' : `Couldn’t read the plans. ${board.error}`} onRetry={board.refetch} /> : <SkeletonRows rows={8} />}</PanelBody>
        </Panel>
      </PageContainer>
    )
  }
  const { assets, quiet, over } = sortBoard(board.data, sized.data ?? [])
  const account = (id: string) => names(id) ?? (/paper/.test(id) ? 'Paper' : null)
  const warned = new Set((theses.data ?? []).filter((t) => t.thesis.subject.kind === 'asset' && hasWarning(t.claims)).map((t) => t.thesis.subject.key))
  return (
    <PageContainer title="Plans" quiet className="flex flex-col gap-[var(--gutter)]">
      {board.error && <ErrorBlock since={board.readAt} message={board.error} onRetry={board.refetch} />}
      {assets.map((a) => (
        <OnCoin key={a.coin} a={a} warned={warned.has(a.coin)} account={account} onRemoved={board.refetch} />
      ))}
      {assets.length === 0 && (
        <Panel>
          <PanelBody>
            <EmptyBlock label="No plans yet. Ask the desk for one in your own words, or wait for the next read of the charts." />
          </PanelBody>
        </Panel>
      )}
      <Panel>
        <PanelHeader title="The whole market" />
        <PanelBody>
          <div className="views">
            {board.data.views.map((v) => (
              <View key={v.frame} v={v} />
            ))}
          </div>
          {board.data.glassnode && <OnChain g={board.data.glassnode} />}
        </PanelBody>
      </Panel>
      {quiet.length > 0 && (
        <FoldPanel title="No plans" aside={<span className="text-text-secondary">{quiet.length === 1 ? '1 market' : `${quiet.length} markets`}</span>}>
          {quiet.map((x) => (
            <div key={x.coin} className="asset-quiet">
              <b>{nameOf(x.coin)}</b>
              <Behind x={x} warned={warned.has(x.coin)} used={[]} open />
              <Measured x={x} />
              {(x.research?.htf || x.research?.ltf) && FRAMES.map((f) => <OnView key={f} x={x} coin={x.coin} frame={f} />)}
            </div>
          ))}
        </FoldPanel>
      )}
      {over.length > 0 && (
        <FoldPanel title="Over" aside={<span className="text-text-secondary">{over.length}</span>}>
          <Rows rows={over.slice(0, OVER_SHOWN)} coin account={account} onRemoved={board.refetch} />
        </FoldPanel>
      )}
      <ThemeTheses q={theses} />
      {score.data && <CheckerPanel v={score.data} />}
      <HowToRead className="px-[var(--panel-pad)]" terms={TERMS}>
        Any number of plans can stand on one coin, long and short, on any chart. Bitcoin comes first, then the coin with something for you.
      </HowToRead>
    </PageContainer>
  )
}

/** One coin: what is behind it, then what each view leads to. */
function OnCoin({ a, warned, account, onRemoved }: { a: Asset; warned: boolean; account: Names; onRemoved: () => void }) {
  const t = a.info?.trade
  const rows = [...a.views.flatMap((v) => v.rows), ...a.loose]
  return (
    <Panel>
      <PanelHeader title={nameOf(a.coin)}>{t && <Tag tone={t.side === 'long' ? 'green' : 'red'}>{t.side === 'long' ? 'Long on paper' : 'Short on paper'}</Tag>}</PanelHeader>
      <PanelBody>
        {a.info && <Behind x={a.info} warned={warned} used={rows.flatMap((r) => r.from)} />}
        {a.info && <Measured x={a.info} />}
        {a.views.map(({ frame, rows }) => (
          <OnView key={frame} x={a.info} coin={a.coin} frame={frame} none={!rows.length}>
            {rows.length > 0 && <Rows rows={rows} account={account} onRemoved={onRemoved} />}
          </OnView>
        ))}
        {(a.loose.length > 0 || a.alone.length > 0) && (
          <section className="asset-view" aria-label={`${nameOf(a.coin)}, no chart`}>
            <h3>No chart given</h3>
            {a.loose.length > 0 && <Rows rows={a.loose} account={account} onRemoved={onRemoved} />}
            {a.alone.length > 0 && (
              <ul className="setup-rows" aria-label="Instructions that wait">
                {a.alone.map((w) => (
                  <li key={w.id} className="setup-row">
                    <span className="setup-what">
                      <b>You asked for</b>
                    </span>
                    <Waiting w={w} account={account(w.account)} onRemoved={onRemoved} />
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </PanelBody>
    </Panel>
  )
}
const LEAN = { long: 'Long', short: 'Short', flat: 'No side' } as const

/** One view of one coin: the bias, the read behind it, and what follows from it. `none`: nothing does. */
function OnView({ x, coin, frame, none = false, children }: { x: AssetInfo | undefined; coin: string; frame: Frame; none?: boolean; children?: ReactNode }) {
  const r = x?.research?.[frame]
  const bias = x?.views[frame]
  const lean = bias === 'flat' ? null : bias
  return (
    <section className="asset-view" aria-label={`${nameOf(coin)}, ${VIEW_NAME[frame]}`}>
      <h3>
        {VIEW_NAME[frame]}
        <span>{[bias ? `${LEAN[bias]} on ${nameOf(coin)}` : !r && 'No research yet', none && 'No plans'].filter(Boolean).join('. ')}</span>
      </h3>
      {r && (
        <div className="view">
          <p>{plainWords(frameGlance(r.markdown).read, lean)}</p>
          <details>
            <summary>{r.counts ? `Read all of it, checked ${ago(r.checked)}` : `Too old to count, checked ${ago(r.checked)}`}</summary>
            <p className="text-text-secondary">
              Written {ago(r.at)}{r.asOf ? `, on data from ${dayText(r.asOf)}` : ''}. {plainWords(r.reason, lean)}
            </p>
            <MarkdownLite text={plainWords(r.markdown, lean)} />
          </details>
        </div>
      )}
      {children}
    </section>
  )
}

/** The readings the last run held the research against. */
function Measured({ x }: { x: AssetInfo }) {
  const words = x.data && dataWords(x.data)
  if (!words) return null
  return (
    <p className="measured">
      {words}
      <small>
        Measured {ago(x.data!.at)}.{x.looked ? ` Compared with the research ${ago(x.looked)}.` : ''}
      </small>
    </p>
  )
}

/** The coin's thesis and its narratives. The ones a setup comes from always show; the rest are one press away. */
function Behind({ x, warned, used, open = false }: { x: AssetInfo; warned: boolean; used: readonly string[]; open?: boolean }) {
  const shown = open ? x.narratives : x.narratives.filter((n) => used.includes(n.title))
  const rest = x.narratives.filter((n) => !shown.includes(n))
  const list = (of: AssetInfo['narratives']) => (
    <ul>
      {of.map((n) => (
        <li key={n.slug}>
          {n.title}
          <small>{n.open ? `${nameOf(x.coin)} ${n.ifYes} if it happens.${n.by ? ` ${/^\d{4}-/.test(n.by) ? `By ${dayText(n.by)}` : n.by}.` : ''}` : 'Over. What came from it goes on by its own steps.'}</small>
          {n.open && n.note && <small>{n.note}</small>}
        </li>
      ))}
    </ul>
  )
  if (!x.thesis && !x.narratives.length) return null
  return (
    <div className="behind">
      {x.thesis && (
        <p>
          <Link className="link-btn" to={subjectPath({ kind: 'asset', key: x.coin })}>
            Thesis
          </Link>
          <span>{STANCE_TEXT[x.thesis]}</span>
          {warned && <Tag tone="amber">Check it</Tag>}
        </p>
      )}
      {shown.length > 0 && list(shown)}
      {rest.length > 0 && (
        <details>
          <summary>{shown.length ? `${rest.length} more open ${rest.length === 1 ? 'narrative' : 'narratives'}` : `${rest.length} open ${rest.length === 1 ? 'narrative' : 'narratives'}`}</summary>
          {list(rest)}
        </details>
      )}
    </div>
  )
}

/** What a view says about the whole market: its read in a sentence or two, and the whole of it one press away. */
function View({ v }: { v: FrameView }) {
  const text = v.doc?.markdown
  const read = text ? frameGlance(text).read : null
  return (
    <section className="view" aria-label={VIEW_NAME[v.frame]}>
      <h3>
        {VIEW_NAME[v.frame]}
        {v.due ? <Tag tone="amber">{v.doc ? `Written ${ago(v.doc.at)}, due again` : 'Not written yet'}</Tag> : <span>Written {ago(v.doc?.at)}</span>}
      </h3>
      <p>{read && text ? plainWords(read, leanOf(text)) : 'The next routine run writes it.'}</p>
      {text && (
        <details>
          <summary>Read all of it</summary>
          <p className="text-text-secondary">
            Covers {VIEW_CHARTS[v.frame].map((c) => CHART_NAME[c].toLowerCase()).join(', ')}.{v.doc!.asOf ? ` On data from ${dayText(v.doc!.asOf)}.` : ''} {plainWords(v.doc!.reason)}
          </p>
          <MarkdownLite text={plainWords(text)} />
        </details>
      )}
    </section>
  )
}

/** The Glassnode report the HTF facts lean on. Old or missing, it says so. */
function OnChain({ g }: { g: NonNullable<Board['glassnode']> }) {
  const { read, note } = glassnodeWords(g, dayText, ago)
  return (
    <p className="onchain">
      <b>{g.doc ? <a href={g.doc.url} target="_blank" rel="noreferrer">Glassnode</a> : 'Glassnode'}</b>
      <span>{read}</span>
      {note && <small>{note}</small>}
    </p>
  )
}

type Names = (id: string) => string | null
/** `coin`: the rows are of several coins, so each says its own. */
function Rows({ rows, account, onRemoved, coin = false }: { rows: readonly Row[]; account: Names; onRemoved: () => void; coin?: boolean }) {
  return (
    <ul className="setup-rows">
      {rows.map((r) => (
        <li key={r.key} className="setup-row">
          <span className="setup-what">
            <Link to={r.to}>{r.title}</Link>
            <span className="setup-kind">
              {coin && <span>{nameOf(r.coin)}</span>}
              <Tag tone={r.side === 'long' ? 'green' : 'red'}>{r.side === 'long' ? 'Long' : 'Short'}</Tag>
              {r.chart && <span>{CHART_NAME[r.chart]}</span>}
            </span>
          </span>
          <span className="setup-stands">
            {r.step && <small>{r.step}</small>}
            <Tag tone={r.stands.tone}>{r.stands.text}</Tag>
          </span>
          <span className="setup-next">
            {r.held && <b>{r.held}</b>}
            <span>{spaced(r.next)}</span>
            {r.from.length > 0 && <small>From {r.from.map((t) => `“${t}”`).join(' and ')}</small>}
          </span>
          {r.waiting.map((w) => (
            <Waiting key={w.id} w={w} account={null} onRemoved={onRemoved} />
          ))}
        </li>
      ))}
    </ul>
  )
}

/** Theses on a theme and not on one coin. A coin's own shows with the coin. */
function ThemeTheses({ q }: { q: ReturnType<typeof useVisiblePoll<Awaited<ReturnType<typeof thesisApi.list>>['items']>> }) {
  const items = orderItems(q.data ?? []).filter((x) => x.thesis.subject.kind === 'theme')
  return (
    <Panel>
      <PanelHeader title="Theme theses">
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
