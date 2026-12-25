// The trade record: every trade idea with what came of it, the ones that made money and the ones that lost, traded or
// not. The desk writes it; before a new trade the model is shown the closest past ideas from it. Read only.
import { useState } from 'react'
import { casesApi, type CaseView } from '../../lib/api'
import { useVisiblePoll } from '../../lib/hooks'
import { ago, px, rMult, when } from '../../lib/num'
import { Badge, type Tone } from './Badge'
import { EmptyBlock } from './state'
import { HowToRead, type Term } from './HowToRead'
import { Panel, PanelBody, PanelHeader } from './Panel'
import { Segmented } from './Segmented'

type Taken = 'real' | 'paper' | 'passed'
const OUTCOME: Record<CaseView['result']['outcome'], { label: string; tone: Tone }> = {
  made_money: { label: 'Made money', tone: 'green' },
  lost: { label: 'Lost', tone: 'red' },
  not_filled: { label: 'Never filled', tone: 'gray' },
  running: { label: 'Running', tone: 'info' },
  unknown: { label: 'Not graded', tone: 'gray' },
}
/** An idea nobody traded made or lost nothing: its grade is what would have happened. */
const labelOf = (x: CaseView) => (x.taken === 'passed' && x.result.outcome === 'made_money' ? 'Would have made money' : x.taken === 'passed' && x.result.outcome === 'lost' ? 'Would have lost' : OUTCOME[x.result.outcome].label)
const SOURCE: Record<string, string> = { conjecture: 'Model’s own trade', routine: 'Claude routine', rules: 'Radar rules', agent: 'Desk agent', manual: 'A plan' }
const PARTS = [['pricedIn', 'Priced in'], ['notPricedIn', 'Not priced in'], ['confirmation', 'Confirmation'], ['kill', 'Kill level']] as const

const TERMS: readonly Term[] = [
  ['Real', 'on a firm’s account; the result is the firm’s own record.'],
  ['Paper', 'followed by the desk with no order sent.'],
  ['Passed', 'skipped, refused or withdrawn; graded on what price did next, as if it had been placed.'],
  ['R', 'the result in units of the entry-to-stop distance: −1R is a full stop.'],
  ['Held or broke', 'for the model’s own trades, code checks each of the four parts of the idea. The reason underneath is the model’s.'],
]

function Line({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex gap-2 text-sm">
      <span className="text-text-secondary shrink-0 w-[13ch]">{k}</span>
      <span className="text-text-primary min-w-0 break-words">{v}</span>
    </div>
  )
}

function CaseCard({ x }: { x: CaseView }) {
  const o = OUTCOME[x.result.outcome], side = x.inputs.side
  return (
    <li className="border-t border-border first:border-t-0 px-[var(--panel-pad)] py-2.5 flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Badge tone={side === 'long' ? 'green' : 'red'}>{side === 'long' ? '▲ Long' : '▼ Short'}</Badge>
        <span className="font-medium text-text-primary">{x.coin}{x.inputs.timeframe ? ` ${x.inputs.timeframe}` : ''}</span>
        <Badge tone={o.tone}>{labelOf(x)}</Badge>
        {x.result.r != null && <span className="text-sm text-text-primary tabular">{rMult(x.result.r)}</span>}
        <span className="text-xs text-text-secondary">
          {SOURCE[x.source] ?? x.source} · <span title={when(x.at)}>{ago(x.at)}</span>{x.ideas.length > 1 ? ` · raised ${x.ideas.length} times` : ''}
        </span>
      </div>
      <Line k="What happened" v={x.line} />
      <Line k="Levels" v={`${x.entry != null ? px(x.entry) : 'market'} → stop ${px(x.stop)}${x.target != null ? ` · target ${px(x.target)}` : ''}`} />
      {x.result.basis !== 'as_written' && x.written?.netR != null && <Line k="As written" v={`${rMult(x.written.netR)} if left exactly as it was written`} />}
      {x.passedWhy && <Line k="Passed because" v={x.passedWhy} />}
      {x.parts && PARTS.map(([k, label]) => <Line key={k} k={label} v={`${x.parts![k].state}: ${x.parts![k].note}`} />)}
      {x.past?.different && <Line k="Different" v={x.past.different} />}
      {x.review ? <Line k="Why" v={x.review.text} /> : x.review_due ? <Line k="Why" v="The model has not written the reason yet." /> : null}
    </li>
  )
}

export function TradeRecord() {
  const [taken, setTaken] = useState<Taken>('real')
  const q = useVisiblePoll(() => casesApi.list({ taken, limit: 30 }), 300_000, [taken])
  if (q.error && !q.data) return null
  const n = q.data?.counts, t = n?.[taken]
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
        {q.loading && !q.data ? (
          <EmptyBlock label="Reading the trade record…" />
        ) : !q.data?.items.length ? (
          <EmptyBlock label={taken === 'real' ? 'No trade on a firm’s account yet.' : 'Nothing here yet.'} />
        ) : (
          <ul className="m-0 p-0 list-none">{q.data.items.map((x) => <CaseCard key={x.id} x={x} />)}</ul>
        )}
        <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={TERMS}>
          Every trade idea and what came of it. Before a new trade the model is shown the closest past ideas, winners and losers. They inform it: nothing here blocks, sizes or ranks a trade.
        </HowToRead>
      </PanelBody>
    </Panel>
  )
}
