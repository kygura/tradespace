// Recent plans, placed or not, with their numbers and their research (collapsed). A draft can be placed (if it
// passes the checks now) or deleted.
import { useState } from 'react'
import { Badge, Button, EmptyBlock, Panel, PanelBody, PanelHeader } from '..'
import { errText, plans as plansApi } from '../../../lib/api'
import { useDesk } from '../../../lib/desk'
import { fmt, px, when } from '../../../lib/num'
import { needsResearch } from '../../../lib/research'
import { lockFor, timeLeft } from '../../../lib/position'
import type { DeskState, Plan, PlanStatus } from '../../../lib/types'
import { planMath } from '../../../../../src/journal/plan-math.ts'
import { FIRM, PlanNumbers, mathCtx, withShares } from './PlanForm'
import { PlanResearchView } from '../research/PlanResearchView'

const STATUS: Record<PlanStatus, { label: string; tone: 'gray' | 'info' | 'neutral' }> = {
  draft: { label: 'Draft', tone: 'gray' },
  placed: { label: 'Placed', tone: 'info' },
  refused: { label: 'Not placed', tone: 'neutral' },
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
  const { setState, researchPlan } = useDesk()
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null)
  const m = p.checks?.math ? withShares(p.checks.math) : planMath(p, mathCtx(state, p.account))
  const st = STATUS[p.status] ?? STATUS.draft
  const open = p.status !== 'placed'
  const lock = open ? lockFor(state.cooldown, p.pair, now) : null
  const lockLeft = lock ? timeLeft(lock.until, now) : null

  const place = async () => {
    setBusy(true)
    setMsg(null)
    try {
      const r = await plansApi.place(p.id)
      setState(r.state)
      // Research once per plan, never awaited: a draft saved before research existed gets it when placed.
      if (r.saved === 'placed' && needsResearch(r.plan ?? p)) researchPlan(p.id)
      if (r.saved !== 'placed') setMsg({ text: `Not placed. ${(r.checks?.blocks ?? r.plan?.checks?.blocks ?? []).join(' ')}` })
    } catch (e) {
      setMsg({ text: `Not placed: ${errText(e)}`, error: true })
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    setBusy(true)
    setMsg(null)
    try {
      setState((await plansApi.remove(p.id)).state)
    } catch (e) {
      setMsg({ text: `Not deleted: ${errText(e)}`, error: true })
      setBusy(false)
    }
  }

  return (
    <li className="px-[var(--panel-pad)] py-3 border-t border-border-subtle flex flex-col gap-2 first:border-t-0">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={st.tone}>{st.label}</Badge>
        <span className="text-md text-text-primary">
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
          <Button tier="neutral" disabled={busy || !!lock} onClick={() => void place()}>
            {p.status === 'refused' ? 'Try placing again' : 'Place plan'}
          </Button>
          <Button tier="ghost" disabled={busy} onClick={() => void remove()}>
            Delete
          </Button>
          {lock && <span className="text-sm text-text-secondary">Resting{lockLeft ? ` for ${lockLeft}` : ''} after a loss.</span>}
        </div>
      )}
      {msg && (
        <p role={msg.error ? 'alert' : 'status'} className={`m-0 text-sm ${msg.error ? 'text-red-text' : 'text-text-secondary'}`}>
          {msg.text}
        </p>
      )}
    </li>
  )
}
