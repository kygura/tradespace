import { Tag, Button, PressButton, type Tone } from '.'
import type { GoalNode, GoalView, NodeCheck } from '../../lib/api'
import { ago, dayText, px } from '../../lib/num'

// A goal that is a plan (docs/plans.md): what the desk carries out by itself on paper, what each step waits for and what
// ends it. The levels in it are read live, so what shows here is what was read last. The words of a step and of a
// condition are made from the rules on the server, not taken from Claude.

const STATE: Record<NonNullable<GoalView['plan']>['state'], { text: string; tone: Tone }> = {
  running: { text: 'Running on paper', tone: 'green' },
  paused: { text: 'Paused', tone: 'amber' },
  ending: { text: 'Ending', tone: 'amber' },
  ended: { text: 'Over', tone: 'gray' },
}

function Conditions({ node, goal, yes, no }: { node: GoalNode; goal: GoalView; yes: Tone; no: string }) {
  return (
    <ul className="plan-checks">
      {node.checks.map((c: NodeCheck) => (
        <li key={c.id}>
          <Tag tone={c.state === 'true' ? yes : 'gray'}>{c.state === 'true' ? 'Yes' : c.state === 'false' ? no : 'Not read yet'}</Tag>
          <span>{goal.plain?.checks[`${node.id}.${c.id}`] ?? c.text}</span>
          {c.value != null && <span className="text-text-muted tabular-nums">{typeof c.value === 'number' ? px(c.value) : c.value}, {c.checkedAt && ago(c.checkedAt)}</span>}
        </li>
      ))}
    </ul>
  )
}

export function GoalPlan({ goal, busy, act, say }: { goal: GoalView; busy: boolean; act: (reason: string, ops: unknown[]) => Promise<boolean>; /** Sends a yes to one of Claude's suggestions into the talk with the plan, which makes the change. */ say: ((text: string) => void) | null }) {
  const p = goal.plan!
  const why = goal.nodes.find((n) => n.id === p.thesisNode)!
  const steps = goal.nodes.filter((n) => n.step)
  const live = p.state === 'running' || p.state === 'paused'
  const next = steps.find((n) => n.status === 'active' || n.status === 'blocked')
  const review = goal.nextReview[why.id]
  const open = why.options.filter((o) => !o.chosen)
  return (
    <>
      <section className="plan-top" aria-label="The plan">
        <div className="flex flex-wrap items-center gap-2">
          <Tag tone={STATE[p.state].tone}>{STATE[p.state].text}</Tag>
          <b>
            {p.coin} {p.side}, {p.timeframe} chart
          </b>
          <span className="text-text-secondary tabular-nums">
            {live ? `Until ${dayText(p.until)}` : p.endedAt ? `Ended ${dayText(p.endedAt)}` : ''}, {p.riskPct}% of the account at risk in all
          </span>
        </div>
        {p.why && <p className={live && p.state === 'paused' ? 'note note--warn m-0' : 'm-0 text-text-secondary'}>{p.why}</p>}
        <p className="m-0 whitespace-pre-wrap">{why.body}</p>
        {live && (
          <div className="flex flex-wrap gap-2">
            {p.state === 'running' ? (
              <Button disabled={busy} onClick={() => void act('Paused on the page', [{ op: 'update_plan', state: 'paused' }])}>
                Pause
              </Button>
            ) : (
              <Button disabled={busy} onClick={() => void act('Went on, on the page', [{ op: 'update_plan', state: 'running' }])}>
                Go on
              </Button>
            )}
            <PressButton
              waiting="Ending…"
              failed="Not ended"
              confirm={{ ask: p.on_end === 'close' ? 'No step runs after this, and an open trade is closed.' : 'No step runs after this. An open trade stays, with its stop.', go: 'End it', keep: 'Keep it running' }}
              onPress={async () => {
                if (!(await act('Ended on the page', [{ op: 'update_plan', state: 'ended' }]))) throw new Error('Not ended')
              }}
            >
              End the plan
            </PressButton>
          </div>
        )}
      </section>

      {open.length > 0 && live && (
        <section className="goal-part" aria-label="For you to decide">
          <h3>For you to decide</h3>
          <ul>
            {open.map((o) => (
              <li key={o.id} className="goal-node">
                <span>Claude suggests: {o.text}</span>
                <div>
                  <Button tier="plain" disabled={busy || !say} onClick={() => say?.(`Yes, do this: ${o.text}`)}>
                    Yes, do this
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="goal-part" aria-label="Steps">
        <h3>Steps, in order</h3>
        <ol className="plan-steps">
          {steps.map((n, i) => {
            const s = n.step!
            const now = live && n.id === next?.id
            const tag: [string, Tone] = s.ran ? ['Done', 'green'] : n.status === 'dropped' ? [live ? 'Skipped' : 'Not reached', 'gray'] : n.status === 'blocked' ? ['Stopped here', 'red'] : s.actingAt ? ['Being done', 'amber'] : now ? ['Next', 'amber'] : ['Later', 'gray']
            return (
              <li key={n.id} className={`goal-node ${n.status === 'dropped' ? 'opacity-60' : ''}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <b className="tabular-nums">
                    {i + 1}. {n.title}
                  </b>
                  <Tag tone={tag[1]}>{tag[0]}</Tag>
                </div>
                {s.ran ? (
                  <span className="tabular-nums">
                    {s.ran.words}. <span className="text-text-muted">{ago(s.ran.at)}</span>
                  </span>
                ) : (
                  <>
                    <span>{goal.plain?.does[n.id]}</span>
                    {n.status !== 'dropped' && (n.checks.length > 0 || s.wait_days > 0) && (
                      <div className="grid gap-1">
                        <span className="text-text-secondary">
                          Waits for{s.wait_days > 0 ? ` ${s.wait_days} day${s.wait_days === 1 ? '' : 's'} to pass after the step before${n.checks.length ? ', and' : ''}` : ''}
                          {n.checks.length > 1 ? ' all of these:' : n.checks.length ? ':' : ''}
                        </span>
                        <Conditions node={n} goal={goal} yes="green" no="Not yet" />
                      </div>
                    )}
                    {live && n.status !== 'dropped' && !s.actingAt && (
                      <div>
                        <Button tier="plain" disabled={busy} onClick={() => void act(`Skipped "${n.title}" on the page`, [{ op: 'update_node', node: n.id, status: 'dropped' }])}>
                          Skip
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </li>
            )
          })}
        </ol>
      </section>

      <section className="goal-part" aria-label="What ends it">
        <h3>What ends it</h3>
        <div className="plan-ends">
          <Conditions node={why} goal={goal} yes="red" no="No" />
          <p className="m-0 text-text-secondary">
            An open trade is then {p.on_end === 'close' ? 'closed' : 'left with its stop'}.{live && review ? ` Next review ${dayText(review)}.` : ''}
          </p>
          {live && (
            <div>
              <Button tier="plain" disabled={busy} onClick={() => void act('Reviewed on the page', [{ op: 'review', node: why.id }])}>
                Reviewed
              </Button>
            </div>
          )}
        </div>
      </section>
    </>
  )
}
