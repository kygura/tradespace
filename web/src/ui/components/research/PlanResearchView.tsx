import { useDesk } from '../../../lib/desk'
import { spaced } from '../../../lib/num'
import { allSources, planResearchView, stanceLabel } from '../../../lib/research'
import type { Plan, PlanResearch } from '../../../lib/types'
import { AskWait } from '../AskWait'
import { SourceList } from './DeskNotePanel'
import { WrittenBy } from './ResearchState'

// A plan's research (docs/research-spec.md, "research per plan"): Claude's read of one coin and side, written once
// after the plan is saved. Advice only: it never blocks, places or delays anything. The plan form shows it open under
// the plan just saved; the plans list shows it collapsed. A plan from an older server (no research fields) shows
// nothing.

export function PlanResearchView({ planId, plan, collapsed = false }: { planId: string; plan: Plan | undefined; collapsed?: boolean }) {
  const { researchPending, researchMessage, researchPlan } = useDesk()
  const view = planResearchView(plan, !!researchPending[planId], researchMessage[planId] ?? null)

  switch (view.kind) {
    case 'hidden':
      return null
    case 'running':
      return (
        plan?.research_until ? <AskWait doing="Claude is researching this ticket." /> : <p role="status" className="m-0 text-sm text-text-secondary">Researching this ticket…</p>
      )
    case 'message':
      return <p className="m-0 text-sm text-text-secondary">{view.text}</p>
    case 'failed':
      return (
        <p className="m-0 text-sm text-text-secondary">
          Research didn’t finish: {view.error}
          {view.retry && (
            <>
              {' '}
              <button type="button" className="link-btn" onClick={() => researchPlan(planId)}>
                Try again
              </button>
            </>
          )}
        </p>
      )
    case 'done': {
      const r = plan!.research!
      return collapsed ? (
        <details className="text-sm">
          <summary className="cursor-pointer select-none text-text-secondary hover:text-text-primary w-fit">{stanceLabel(r.stance)}</summary>
          <ResearchBody r={r} className="mt-2" />
        </details>
      ) : (
        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium text-text-primary">{stanceLabel(r.stance)}</span>
          <ResearchBody r={r} />
        </div>
      )
    }
  }
}

function ResearchBody({ r, className = '' }: { r: PlanResearch; className?: string }) {
  const sources = allSources(r.sources)
  return (
    <div className={`flex flex-col gap-2 max-w-[110ch] ${className}`}>
      {r.summary && <p className="m-0 text-sm text-text-primary">{spaced(r.summary)}</p>}
      {r.since_thesis && (
        <div className="flex flex-col gap-1">
          <span className="label">Since your thesis</span>
          <p className="m-0 text-sm text-text-muted">{spaced(r.since_thesis)}</p>
        </div>
      )}
      {r.against?.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="label">What would prove it wrong</span>
          <ul className="m-0 pl-5 list-disc text-sm text-text-muted">
            {r.against.map((x, i) => (
              <li key={i}>{spaced(x)}</li>
            ))}
          </ul>
        </div>
      )}
      {r.positioning && (
        <div className="flex flex-col gap-1">
          <span className="label">Positioning</span>
          <p className="m-0 text-sm text-text-muted">{spaced(r.positioning)}</p>
        </div>
      )}
      {sources.length > 0 && <SourceList sources={sources} />}
      <WrittenBy created={r.created} model={r.model} />
      <p className="m-0 text-xs text-text-secondary">Advice only, written by Claude and may be wrong. It never blocks or places a ticket.</p>
    </div>
  )
}
