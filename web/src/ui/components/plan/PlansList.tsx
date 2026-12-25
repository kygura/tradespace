// Recent plans, placed or not, with their numbers and their research (collapsed). A draft can be placed (if it
// passes the checks now) or deleted.
import { useState } from 'react'
import { EmptyBlock, Panel, PanelBody, PanelHeader, PressButton, Tag } from '..'
import { plans as plansApi } from '../../../lib/api'
import { say } from '../../../lib/said'
import { useDesk } from '../../../lib/desk'
import { fmt, px, when } from '../../../lib/num'
import { needsResearch } from '../../../lib/research'
import { lockFor, timeLeft } from '../../../lib/position'
import type { DeskState, Plan, PlanStatus } from '../../../lib/types'
import { planMath } from '../../../../../src/journal/plan-math.ts'
import { FIRM, PlanNumbers, mathCtx, withShares } from './PlanForm'
import { PlanResearchView } from '../research/PlanResearchView'

const STATUS: Record<PlanStatus, string> = {
  draft: 'Draft',
  placed: 'Placed',
  refused: 'Not placed',
}

const SHOWN = 15

export function PlansList({ state, now }: { state: DeskState; now: number }) {
  const list = state.plans ?? []
  const [all, setAll] = useState(false)
  return (
    <Panel>
      <PanelHeader title="Plans">
        <span className="text-xs text-text-secondary tabular">{list.length}</span>
      </PanelHeader>
      <PanelBody>
        {state.plans === undefined ? (
          <EmptyBlock label="This server doesn’t keep plans yet." />
        ) : list.length === 0 ? (
          <EmptyBlock label="No plans written yet. A plan you write above is kept here, placed or not." />
        ) : (
          <ul className="m-0 p-0 list-none">
            {(all ? list : list.slice(0, SHOWN)).map((p) => (
              <PlanItem key={p.id} p={p} state={state} now={now} />
            ))}
          </ul>
        )}
        {list.length > SHOWN && (
          <div className="px-[var(--panel-pad)] py-2 border-t border-border-subtle">
            <button type="button" className="link-btn text-sm" onClick={() => setAll((v) => !v)}>
              {all ? 'Show fewer' : `Show all ${list.length}`}
            </button>
          </div>
        )}
      </PanelBody>
    </Panel>
  )
}

function PlanItem({ p, state, now }: { p: Plan; state: DeskState; now: number }) {
  const { refresh, setState, researchPlan } = useDesk()
  const m = p.checks?.math ? withShares(p.checks.math) : planMath(p, mathCtx(state, p.account))
  const st = STATUS[p.status] ?? STATUS.draft
  const open = p.status !== 'placed'
  const lock = open ? lockFor(state.cooldown, p.pair, now) : null
  const lockLeft = lock ? timeLeft(lock.until, now) : null

  // While one button waits for its answer the other is locked, so a plan can't be deleted halfway through placing.
  const [doing, setDoing] = useState<'place' | 'remove' | null>(null)
  const only = (what: 'place' | 'remove', work: () => Promise<string | void>) => async () => {
    setDoing(what)
    try {
      return await work()
    } finally {
      setDoing(null)
    }
  }
  const place = async () => {
    const r = await plansApi.place(p.id)
    setState(r.state)
    // Research once per plan, never awaited: a draft saved before research existed gets it when placed.
    if (r.saved === 'placed' && needsResearch(r.plan ?? p)) researchPlan(p.id)
    if (r.saved !== 'placed') return `Not placed. ${(r.checks?.blocks ?? r.plan?.checks?.blocks ?? []).join(' ')}`
    say('Plan placed. It’s in the journal as planned.')
  }
  const remove = async () => {
    setState((await plansApi.remove(p.id)).state)
    say('Plan deleted')
  }

  return (
    <li className="px-[var(--panel-pad)] py-3 border-t border-border-subtle flex flex-col gap-2 first:border-t-0">
      <div className="flex flex-wrap items-center gap-2">
        <Tag>{st}</Tag>
        <span className="text-base text-text-primary">
          {FIRM[p.account] ?? p.account} · {p.pair} {p.side}
        </span>
        {p.created && <span className="text-xs text-text-secondary">{when(p.created)}</span>}
      </div>
      <div className="text-sm tabular text-text-muted">
        {p.ladder.map((r) => `${px(r.price)} × ${fmt(r.size, 6)}`).join(' · ')} → stop {px(p.stop)} · target {px(p.target)}
      </div>
      {m && <PlanNumbers m={m} pair={p.pair} />}
      {p.note && <p className="m-0 text-sm text-text-secondary">{p.note}</p>}
      <PlanResearchView planId={p.id} plan={p} collapsed />
      {p.status === 'refused' && (p.checks?.blocks ?? []).length > 0 && <p className="m-0 text-sm text-text-secondary">Why it wasn’t placed: {p.checks!.blocks.join(' ')}</p>}
      {open && (
        <div className="flex flex-wrap items-center gap-2">
          <PressButton waiting="Placing…" failed="Not placed" recheck={refresh} disabled={!!lock || doing === 'remove'} onPress={only('place', place)}>
            {p.status === 'refused' ? 'Try placing again' : 'Place plan'}
          </PressButton>
          <PressButton tier="danger" waiting="Deleting…" failed="Not deleted" recheck={refresh} disabled={doing === 'place'} confirm={{ ask: `Delete the ${p.pair} ${p.side} plan?`, go: 'Delete plan' }} onPress={only('remove', remove)}>
            Delete
          </PressButton>
          {lock && <span className="text-sm text-text-secondary">Resting{lockLeft ? ` for ${lockLeft}` : ''} after a loss.</span>}
        </div>
      )}
    </li>
  )
}
