import { useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { EmptyBlock, ErrorBlock, Panel, PanelBody, PanelHeader, PressButton, SkeletonRows } from '..'
import { boardApi, errText, goalsApi } from '../../../lib/api'
import { CHART_NAME, VIEW_NAME, type DraftView, type WaitingRow } from '../../../lib/board'
import { useVisiblePoll } from '../../../lib/hooks'
import { ago, dayText } from '../../../lib/num'
import { SETUPS } from '../../../lib/places'
import { viewOfChart } from '../../../../../src/desk/views.ts'
import type { Timeframe } from '../../../../../src/timeframe.ts'
import { GoalChat } from '../GoalChat'
import { Waiting } from './Waiting'
import { PlanLog, PlanSteps, PlanTop, PlanWhy, WithPrices } from '../GoalPlan'

// A setup with several steps (docs/plans.md): one that runs, with its log and the talk that changes it, or one a view
// suggests, which does nothing until it is started.

const inWords = (tf: string) => (CHART_NAME[tf as Timeframe] ?? tf).toLowerCase()

export function LongPlan({ id, crumb, waiting, onRemoved }: { id: string; crumb: (where: string) => ReactNode; /** Every instruction that waits; the ones for this trade show under its steps. */ waiting: readonly WaitingRow[]; onRemoved: () => void }) {
  const q = useVisiblePoll(() => goalsApi.get(id), null, [id])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await work()
      return true
    } catch (e) {
      setError(errText(e))
      return false
    } finally {
      setBusy(false)
      q.refetch()
    }
  }
  const act = (reason: string, ops: unknown[]) => run(() => goalsApi.revise(id, reason, ops))
  const goal = q.data?.goal
  if (!goal?.plan) {
    return (
      <>
        {crumb('')}
        <Panel>
          <PanelBody>{q.error && q.status !== 404 ? <ErrorBlock message={q.error} onRetry={q.refetch} /> : q.error || goal ? <EmptyBlock label="This setup is no longer kept here. What came of it is in the Journal." /> : <SkeletonRows rows={6} />}</PanelBody>
        </Panel>
      </>
    )
  }
  const p = goal.plan
  const { chat, chatEnabled, ask, stop } = q.data!
  const view = viewOfChart(p.timeframe)
  const mine = waiting.filter((w) => p.positionId && w.positionId === p.positionId)
  return (
    <WithPrices key={id} goal={goal}>
      {(prices) => (
        <>
          {crumb(p.view ? `Suggested by the ${VIEW_NAME[p.view.frame]} on ${dayText(p.view.at)}, ${inWords(p.timeframe)}` : `${view ? VIEW_NAME[view] : ''}, ${inWords(p.timeframe)}`)}
          <div className="plan-page">
            <Panel>
              <PanelHeader title={goal.goal.title} />
              <PanelBody>
                {error && <ErrorBlock message={error} />}
                <PlanTop goal={goal} stop={stop ?? null} prices={prices} busy={busy} act={act} say={chatEnabled && ask?.state !== 'running' ? (text) => void run(() => goalsApi.chat(id, text)) : null} />
              </PanelBody>
            </Panel>
            <div className="plan-cols">
              <PlanSteps goal={goal} busy={busy} act={act}>
                {mine.length > 0 && (
                  <section className="plan-ends plan-also" aria-label="Also waits">
                    <h3>You also asked for</h3>
                    {mine.map((w) => (
                      <Waiting key={w.id} w={w} onRemoved={onRemoved} />
                    ))}
                  </section>
                )}
              </PlanSteps>
              <div>
                <PlanWhy goal={goal} prices={prices} busy={busy} act={act} />
                <GoalChat id={id} plan over={p.state === 'ended'} asked={p.view ? undefined : goal.goal.statement} turns={chat} ask={ask ?? null} enabled={chatEnabled} onChanged={q.refetch} />
              </div>
              <PlanLog goal={goal} />
            </div>
          </div>
        </>
      )}
    </WithPrices>
  )
}

export function SuggestedPlan({ d, reload, crumb }: { d: DraftView; reload: () => void; crumb: (where: string) => ReactNode }) {
  const navigate = useNavigate()
  const goal = d.goal
  const none = async () => false
  return (
    <WithPrices key={d.id} goal={goal}>
      {(prices) => (
        <>
          {crumb(`Suggested by the ${VIEW_NAME[d.frame]} ${ago(d.at)}, ${inWords(goal.plan!.timeframe)}`)}
          <div className="plan-page">
            <Panel>
              <PanelHeader title={goal.goal.title} />
              <PanelBody>
                <PlanTop
                  goal={goal}
                  stop={null}
                  prices={prices}
                  busy={false}
                  act={none}
                  say={null}
                  draft={
                    <div className="flex flex-wrap gap-2 items-center">
                      <PressButton
                        tier="primary"
                        waiting="Starting…"
                        failed="Not started"
                        recheck={reload}
                        confirm={{ ask: 'It then runs by itself, on the paper account.', go: 'Start it', keep: 'Not now' }}
                        onPress={async () => {
                          const r = await boardApi.start(d.id)
                          navigate(`${SETUPS}/${r.id}`, { replace: true })
                          reload()
                        }}
                      >
                        Start on paper
                      </PressButton>
                      <PressButton
                        tier="quiet"
                        waiting="Dropping…"
                        failed="Not dropped"
                        recheck={reload}
                        onPress={async () => {
                          await boardApi.dropDraft(d.id)
                          navigate(SETUPS)
                          reload()
                        }}
                      >
                        Drop it
                      </PressButton>
                    </div>
                  }
                />
              </PanelBody>
            </Panel>
            <div className="plan-cols plan-cols--two">
              <PlanSteps goal={goal} busy={false} act={null} />
              <PlanWhy goal={goal} prices={prices} busy={false} act={null} />
            </div>
          </div>
        </>
      )}
    </WithPrices>
  )
}
