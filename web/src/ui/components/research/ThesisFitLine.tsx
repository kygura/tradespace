import { Link } from 'react-router'
import { Badge } from '../Badge'
import { coinOf, PLAN_FIT_LABEL, planThesisFit, thesisFor } from '../../../lib/research'
import type { DeskState, Side, ThesisCheck } from '../../../lib/types'

// The plan form's thesis line (docs/research-spec.md): how the plan sits against his own thesis for the coin. Advice,
// never a block: it reads like the other notes under the numbers, not like an error. The server's line wins; on an
// older server that sends none, the same words are worked out here from state.theses.

export function ThesisFitLine({ state, pair, side, server, now }: { state: DeskState; pair: string; side: Side; server: ThesisCheck | null | undefined; now: number }) {
  if (!pair.trim()) return null
  const check = server ?? (state.theses ? planThesisFit(thesisFor(state.theses, pair), pair, side, now) : null)
  if (!check?.note) return null
  const label = PLAN_FIT_LABEL[check.fit] ?? 'Thesis'
  const to = `/theses/asset/${encodeURIComponent(coinOf(pair))}`
  return (
    <p className="m-0 text-sm text-text-secondary flex flex-wrap items-baseline gap-x-2 gap-y-1">
      <Badge tone={check.fit === 'against' || check.fit === 'stale' ? 'info' : 'gray'}>{label}</Badge>
      <span className={check.fit === 'against' ? 'text-text-primary' : undefined}>{check.note}</span>
      <Link to={to} className="link-btn text-xs">
        {check.fit === 'none' ? 'Write one' : 'See the thesis'}
      </Link>
    </p>
  )
}
