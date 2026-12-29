import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { Tag, Button, Meter, Panel, PanelBody, PanelHeader, PressButton, SkeletonRows } from '.'
import { PlanChart } from './charts/PlanChart'
import type { GoalNode, GoalView } from '../../lib/api'
import type { Interval } from '../../lib/hl'
import { useCandles } from '../../lib/hooks'
import { useMarkets } from '../../lib/live'
import { ago, datesIn, dayText, fmt, pct, px, signClass, spaced } from '../../lib/num'
import { planLines, priceOf, toCome } from '../../lib/planLines'

// A goal that is a plan (docs/plans.md). The top answers four things in this order: is it in the trade and how is it doing,
// does it need the owner, what happens next, and where that is on the chart. What a step does and waits for is written by
// the server from the rules, not by Claude. The result is a percent since the entry, never dollars (docs/calm-desk-spec.md).

type Plan = NonNullable<GoalView['plan']>
type Act = (reason: string, ops: unknown[]) => Promise<boolean>
const alive = (p: Plan) => p.state === 'running' || p.state === 'paused'

/** How far one condition is from holding, as a figure and, where it has a start, as a bar. */
function Condition({ node, check, goal, mark, daily, lead = '' }: { /** "When" before what a step waits for. */ lead?: string; node: GoalNode; check: GoalNode['checks'][number]; goal: GoalView; mark: number | null; daily: Prices['daily'] }) {
  const p = goal.plan!
  const c = check.check
  const words = goal.plain?.checks[`${node.id}.${check.id}`] ?? check.text
  const at = priceOf(c, p, daily, Date.now())
  const met = check.state === 'true'
  const up = p.entry && mark ? (mark / p.entry - 1) * 100 * (p.side === 'long' ? 1 : -1) : null
  const away = at && mark ? Math.abs(at / mark - 1) * 100 : null
  return (
    <li>
      <div className="plan-cond">
        <span>
          {lead}
          {words}
        </span>
        <span className="tabular">
          {met ? 'Yes' : c.kind === 'since_entry' && up != null ? `${pct(up, 1)} now` : away != null ? `${px(Number(at!.toPrecision(5)))}, ${fmt(away, 1)}% away` : check.value != null ? `${spaced(String(check.value))}, ${check.checkedAt ? ago(check.checkedAt) : ''}` : 'Not read yet'}
        </span>
      </div>
      {c.kind === 'since_entry' && c.pct > 0 && c.op.startsWith('>') && up != null && <Meter value={up} max={c.pct} label={`${fmt(up, 1)}% of the ${c.pct}% it waits for`} />}
    </li>
  )
}

function Waits({ node, goal, mark, daily }: { node: GoalNode; goal: GoalView; mark: number | null; daily: Prices['daily'] }) {
  const s = node.step!
  if (s.actingAt) return <p className="m-0 text-text-secondary">Being done now.</p>
  if (!node.checks.length && !s.wait_days) return <p className="m-0 text-text-secondary">Right after the step before.</p>
  return (
    <ul className="plan-conds">
      {s.wait_days > 0 && (
        <li>
          {s.wait_days} day{s.wait_days === 1 ? '' : 's'} after the step before
        </li>
      )}
      {node.checks.map((c, i) => (
        <Condition key={c.id} lead={i || s.wait_days ? 'and ' : 'When '} node={node} check={c} goal={goal} mark={mark} daily={daily} />
      ))}
    </ul>
  )
}

function usePrices(p: Plan) {
  const markets = useMarkets([p.coin])
  const day = useCandles(p.coin, '1d')
  // The chart's own candles; a weekly plan reads better on daily ones. The levels always come from the days.
  const own = useCandles(p.coin, p.timeframe === '1w' ? '1d' : (p.timeframe as Interval))
  return { mark: markets.data?.find((m) => m.coin === p.coin)?.px ?? null, daily: day.bars, bars: own.bars, loading: own.loading }
}
export type Prices = ReturnType<typeof usePrices>
/** The plan's prices, read once for the whole page. */
export const WithPrices = ({ goal, children }: { goal: GoalView; children: (prices: Prices) => ReactNode }) => children(usePrices(goal.plan!))

export function PlanTop({ goal, stop, prices, busy, act, say, draft }: { goal: GoalView; stop: number | null; prices: Prices; busy: boolean; act: Act; /** On a plan a view suggests, which hasn't started: what can be done with it. */ draft?: ReactNode; /** Sends a yes to one of Claude's suggestions into the talk with the plan, which makes the change. */ say: ((text: string) => void) | null }) {
  const p = goal.plan!
  const { mark, daily } = prices
  const live = alive(p)
  const why = goal.nodes.find((n) => n.id === p.thesisNode)!
  const next = toCome(goal)[0]
  const open = live ? why.options.filter((o) => !o.chosen) : []
  const held = live && !!p.positionId && !!p.entry
  const up = held && mark ? (mark / p.entry! - 1) * 100 * (p.side === 'long' ? 1 : -1) : null
  const lines = planLines(goal, stop, daily, Date.now())
  const first = next?.step!.do.act === 'open'
  return (
    <div className="plan-top">
      <div className="plan-now">
        <section aria-label="Now" className="grid gap-1">
          <span className="text-text-secondary">
            <Link className="link-btn" to={`/trade/${p.coin}`}>
              {p.coin}
            </Link>{' '}
            {p.side}{draft ? '' : ' on paper'}, {live ? `until ${dayText(p.until)}` : p.endedAt ? `ended ${dayText(p.endedAt)}` : 'ending'}
          </span>
          <b className={`plan-big ${up != null ? signClass(Number(up.toFixed(1))) : ''}`}>{!live ? (p.state === 'ended' ? 'Over' : 'Ending') : draft ? 'Suggested' : up != null ? pct(up, 1) : held ? 'In the trade' : p.lastStepAt ? 'Out of the trade' : 'Not in yet'}</b>
          {held && (
            <span className="tabular">
              since the entry at {px(p.entry)}
              {stop != null && (Math.abs(stop / p.entry! - 1) < 0.0005 ? ', where the stop is too' : `, stop at ${px(stop)}`)}
            </span>
          )}
          {live && !held && <span className="tabular">{mark ? `${p.coin} is at ${px(mark)}` : ''}</span>}
        </section>

        {p.why && (live ? p.state === 'paused' : true) && (
          <p className={live ? 'note note--warn m-0' : 'm-0'}>
            {live && <b>Paused. </b>}
            {spaced(p.why)}
          </p>
        )}

        {open.map((o) => (
          <section key={o.id} className="plan-ask" aria-label="For you to decide">
            <h3>Claude suggests</h3>
            <p>{o.text}</p>
            <div className="flex flex-wrap gap-2">
              <Button tier="primary" disabled={busy || !say} onClick={() => say?.(`Yes, do this: ${o.text}`)}>
                Yes, do this
              </Button>
              <Button tier="quiet" disabled={busy} onClick={() => void act('Turned down on the page', [{ op: 'set_options', node: why.id, options: why.options.filter((x) => x.id !== o.id).map((x) => x.text) }])}>
                No
              </Button>
            </div>
          </section>
        ))}

        {live && next && (
          <section aria-label="Next" className="plan-next">
            <h3>{first ? 'Gets in' : 'Next'}</h3>
            <p>{goal.plain?.does[next.id]}</p>
            <Waits node={next} goal={goal} mark={mark} daily={daily} />
          </section>
        )}
        {live && !next && <p className="m-0">Every step is done. The trade runs until its stop, or until the plan ends.</p>}

        {draft}
        {live && !draft && (
          <div className="flex flex-wrap gap-2 items-center">
            {p.state === 'running' ? (
              <Button disabled={busy} onClick={() => void act('Paused on the page', [{ op: 'update_plan', state: 'paused' }])}>
                Pause
              </Button>
            ) : (
              <Button tier={open.length ? 'plain' : 'primary'} disabled={busy} onClick={() => void act('Went on, on the page', [{ op: 'update_plan', state: 'running' }])}>
                Go on
              </Button>
            )}
            <PressButton
              tier="quiet"
              waiting="Ending…"
              failed="Not ended"
              confirm={{ ask: !held ? 'No step runs after this.' : p.on_end === 'close' ? 'No step runs after this, and the trade is closed.' : 'No step runs after this. The trade stays, with its stop.', go: 'End it', keep: 'Keep it' }}
              onPress={async () => {
                if (!(await act('Ended on the page', [{ op: 'update_plan', state: 'ended' }]))) throw new Error('Not ended')
              }}
            >
              End the plan
            </PressButton>
          </div>
        )}
      </div>
      <div className="plan-pic">
        {prices.bars.length > 1 ? <PlanChart goal={goal} bars={prices.bars} lines={lines} mark={mark} /> : prices.loading ? <SkeletonRows rows={6} /> : <p className="m-0 text-text-secondary">No candles for {p.coin} now.</p>}
      </div>
    </div>
  )
}

export function PlanSteps({ goal, busy, act, children }: { goal: GoalView; busy: boolean; /** Null on a plan that hasn't started. */ act: Act | null; children?: ReactNode }) {
  const p = goal.plan!
  const live = alive(p)
  const steps = goal.nodes.filter((n) => n.step)
  const next = live ? toCome(goal)[0] : undefined
  return (
    <Panel>
      <PanelHeader title="Steps" />
      <PanelBody>
        <ol className="plan-steps">
          {steps.map((n, i) => {
            const s = n.step!
            const over = n.status === 'dropped'
            const later = live && !s.ran && !over
            const waits = later ? [...(s.wait_days ? [`${s.wait_days} day${s.wait_days === 1 ? '' : 's'} after the step before`] : []), ...n.checks.map((c) => goal.plain?.checks[`${n.id}.${c.id}`] ?? c.text)] : []
            return (
              <li key={n.id} className="plan-step" data-done={!!s.ran || undefined}>
                <i>{i + 1}</i>
                <span className="grid gap-0.5 min-w-0">
                  <b>{n.title}</b>
                  <span className={`tabular ${later ? '' : 'text-text-secondary'}`}>{s.ran ? s.ran.words : goal.plain?.does[n.id]}</span>
                  {waits.length > 0 && <span className="text-text-secondary">When {waits.join(', and ')}</span>}
                </span>
                <span className="plan-when">
                  {s.ran ? dayText(s.ran.at) : over ? (live ? 'Skipped' : 'Not reached') : n.status === 'blocked' ? <Tag tone="red">Stopped here</Tag> : n.id === next?.id ? <Tag tone="gray">Next</Tag> : ''}
                  {later && act && !s.actingAt && (
                    <Button tier="quiet" disabled={busy} aria-label={`Skip ${n.title}`} onClick={() => void act(`Skipped "${n.title}" on the page`, [{ op: 'update_node', node: n.id, status: 'dropped' }])}>
                      Skip
                    </Button>
                  )}
                </span>
              </li>
            )
          })}
        </ol>
        {children}
      </PanelBody>
    </Panel>
  )
}

/** The idea behind the plan, and what ends it. */
export function PlanWhy({ goal, prices, busy, act }: { goal: GoalView; prices: Prices; busy: boolean; act: Act | null }) {
  const p = goal.plan!
  const live = alive(p)
  const why = goal.nodes.find((n) => n.id === p.thesisNode)!
  return (
    <Panel>
      <PanelHeader title="Why" />
      <PanelBody>
        <section className="plan-ends" aria-label="Why">
          <p className="m-0 whitespace-pre-wrap">{why.body}</p>
          {live && act && goal.due.includes(why.id) ? (
            <div className="flex flex-wrap items-center gap-2">
              <Tag tone="amber">Review due</Tag>
              <Button disabled={busy} onClick={() => void act('Reviewed on the page', [{ op: 'review', node: why.id }])}>
                Reviewed
              </Button>
            </div>
          ) : (
            live && act && goal.nextReview[why.id] && <p className="m-0 text-text-secondary">Claude reviews it {dayText(goal.nextReview[why.id])}.</p>
          )}
        </section>
        {live && (
          <section className="plan-ends" aria-label="What ends it">
            <h3>What ends it</h3>
            <ul className="plan-conds">
              {why.checks.map((c) => (
                <Condition key={c.id} node={why} check={c} goal={goal} mark={prices.mark} daily={prices.daily} />
              ))}
              <li>Its last day, {dayText(p.until)}</li>
            </ul>
            <p className="m-0 text-text-secondary">The trade then {p.on_end === 'close' ? 'closes' : 'stays open, with its stop'}.</p>
          </section>
        )}
      </PanelBody>
    </Panel>
  )
}

/** The plan's log: who, when, why, and what is different. */
export function PlanLog({ goal }: { goal: GoalView }) {
  return (
    <Panel>
      <PanelHeader title="What changed" />
      <PanelBody>
        <ol className="rows">
          {goal.revisions.slice(0, 25).map((r) => (
            <li key={r.rev}>
              <small>
                {r.author === 'operator' ? 'You' : r.author === 'agent' ? 'Claude' : 'The desk'}, {ago(r.at)}
              </small>
              <span>{spaced(datesIn(r.reason))}</span>
              {/* What the desk did is said in full above; the step's own rule would repeat it. */}
              {r.author !== 'system' && r.changes.map((c, i) => <p key={i}>{datesIn(c)}</p>)}
            </li>
          ))}
        </ol>
      </PanelBody>
    </Panel>
  )
}
