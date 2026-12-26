// The trade record: every trade idea with what came of it, the ones that made money and the ones that lost, traded or
// not. The desk writes it; before a new trade the model is shown the closest past ideas from it. Read only.
import { useState } from 'react'
import { casesApi, type CaseView } from '../../lib/api'
import { useVisiblePoll } from '../../lib/hooks'
import { ago, px, rMult, signClass, when } from '../../lib/num'
import { DataTable, type Column } from './DataTable'
import { Tag, type Tone } from './Tag'
import { EmptyBlock, SkeletonRows } from './state'
import { HowToRead, type Term } from './HowToRead'
import { Panel, PanelBody, PanelHeader } from './Panel'
import { Segmented } from './Segmented'

type Taken = 'real' | 'paper' | 'passed'
const OUTCOME: Record<CaseView['result']['outcome'], { label: string; tone: Tone }> = {
  made_money: { label: 'Made money', tone: 'green' },
  lost: { label: 'Lost', tone: 'red' },
  not_filled: { label: 'Never filled', tone: 'gray' },
  running: { label: 'Running', tone: 'gray' },
  unknown: { label: 'Not graded', tone: 'gray' },
}
/** An idea nobody traded made or lost nothing: its grade is what would have happened. */
const labelOf = (x: CaseView) => (x.taken === 'passed' && x.result.outcome === 'made_money' ? 'Would have made money' : x.taken === 'passed' && x.result.outcome === 'lost' ? 'Would have lost' : OUTCOME[x.result.outcome].label)
const SOURCE: Record<string, string> = { conjecture: 'Model’s own trade', routine: 'Claude routine', rules: 'Radar rules', agent: 'Desk agent', manual: 'A plan' }
const PARTS = [['pricedIn', 'Priced in'], ['notPricedIn', 'Not priced'], ['confirmation', 'Confirmed'], ['kill', 'Kill level']] as const

const TERMS: readonly Term[] = [
  ['Real', 'on a firm’s account; the result is the firm’s own record.'],
  ['Paper', 'followed by the desk with no order sent.'],
  ['Passed', 'skipped, refused or withdrawn; graded on what price did next, as if it had been placed.'],
  ['R', 'the result in units of the entry-to-stop distance: −1R is a full stop.'],
  ['Held or broke', 'for the model’s own trades, code checks each of the four parts of the idea. The reason underneath is the model’s.'],
]

const COLS: Column<CaseView>[] = [
  { key: 'coin', label: 'Coin', priority: 1, sortValue: (x) => x.coin, render: (x) => <span className="font-medium text-text-primary">{x.coin}</span>, list: 'head' },
  { key: 'side', label: 'Side', priority: 1, sortValue: (x) => x.inputs.side, render: (x) => <Tag tone={x.inputs.side === 'long' ? 'green' : 'red'}>{x.inputs.side === 'long' ? 'Long' : 'Short'}</Tag>, list: 'head' },
  { key: 'tf', label: 'Time frame', priority: 3, render: (x) => x.inputs.timeframe ?? '—' },
  { key: 'result', label: 'Result', priority: 1, sortValue: (x) => x.result.outcome, render: (x) => <Tag tone={OUTCOME[x.result.outcome].tone}>{labelOf(x)}</Tag> },
  { key: 'r', label: 'R', priority: 1, align: 'right', sortValue: (x) => x.result.r ?? -Infinity, render: (x) => <span className={signClass(x.result.r)}>{rMult(x.result.r)}</span>, list: 'end' },
  { key: 'entry', label: 'Entry', priority: 2, align: 'right', render: (x) => (x.entry != null ? px(x.entry) : 'Market') },
  { key: 'stop', label: 'Stop', priority: 2, align: 'right', render: (x) => px(x.stop) },
  { key: 'target', label: 'Target', priority: 2, align: 'right', render: (x) => px(x.target) },
  { key: 'from', label: 'From', priority: 3, sortValue: (x) => x.source, render: (x) => SOURCE[x.source] ?? x.source },
  { key: 'at', label: 'When', priority: 1, align: 'right', sortValue: (x) => x.at, render: (x) => <span title={when(x.at)}>{ago(x.at)}</span> },
]

/** What a row opens to: what happened, and which parts of the idea held. */
function CaseDetail({ x }: { x: CaseView }) {
  const says: [string, string][] = [
    ['Happened', `${x.line}${x.ideas.length > 1 ? ` (raised ${x.ideas.length} times)` : ''}`],
    ...(x.result.basis !== 'as_written' && x.written?.netR != null ? [['As written', `${rMult(x.written.netR)} if left exactly as it was written`] as [string, string]] : []),
    ...(x.passedWhy ? [['Passed on', x.passedWhy] as [string, string]] : []),
    ...(x.parts ? PARTS.map(([k, label]) => [label, `${x.parts![k].state}: ${x.parts![k].note}`] as [string, string]) : []),
    ...(x.past?.different ? [['Different', x.past.different] as [string, string]] : []),
    ...(x.review ? [['Why', x.review.text] as [string, string]] : x.review_due ? [['Why', 'The model has not written the reason yet.'] as [string, string]] : []),
  ]
  return (
    <dl className="says text-sm">
      {says.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  )
}

export function TradeRecord() {
  const [taken, setTaken] = useState<Taken>('real')
  const q = useVisiblePoll(() => casesApi.list({ taken, limit: 30 }), 300_000, [taken])
  const n = q.data?.counts, t = n?.[taken]
  // Nothing of any kind yet: the Journal says what will come, so an empty table adds nothing.
  if (!q.data ? q.error : !n!.real.ideas && !n!.paper.ideas && !n!.passed.ideas) return null
  const label = (k: Taken, name: string) => `${name}${n ? ` ${n[k].ideas}` : ''}`
  return (
    <Panel>
      <PanelHeader title="Trade record">
        <Segmented<Taken> className="seg--wrap" value={taken} onChange={setTaken} label="Which ideas" options={[{ value: 'real', label: label('real', 'Real') }, { value: 'paper', label: label('paper', 'Paper') }, { value: 'passed', label: label('passed', 'Passed') }]} />
      </PanelHeader>
      <PanelBody>
        {t && t.ideas > 0 && (
          <p className="m-0 px-[var(--panel-pad)] py-2 text-sm text-text-secondary tabular">
            {taken === 'passed' ? 'If they had been placed: ' : ''}{t.made_money} made money · {t.lost} lost ({t.stopped_out} stopped out) · {t.not_filled} never filled · {t.running} running
          </p>
        )}
        {!q.data ? (
          <SkeletonRows rows={3} />
        ) : !q.data.items.length ? (
          <EmptyBlock label={taken === 'real' ? 'No trade on a firm’s account yet.' : 'Nothing here yet.'} />
        ) : (
          <DataTable columns={COLS} rows={q.data.items} rowKey={(x) => x.id} sortable openLabel={(x) => `${x.coin} ${x.inputs.side} idea`} renderOpen={(x) => <CaseDetail x={x} />} />
        )}
        <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={TERMS}>
          Every trade idea and what came of it. Before a new trade the model is shown the closest past ideas, winners and losers. They inform it: nothing here blocks, sizes or ranks a trade.
        </HowToRead>
      </PanelBody>
    </Panel>
  )
}
