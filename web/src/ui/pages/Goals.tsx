import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { Tag, Button, EmptyBlock, ErrorBlock, PageContainer, Panel, PanelBody, PanelHeader, SkeletonRows, type Tone } from '../components'
import { ApiError, errText, goalsApi, type GoalChatTurn, type GoalIndexRow, type GoalNode, type GoalView, type NodeCheck } from '../../lib/api'
import { useAskDone, type AskView } from '../../lib/asks'
import { AskPr, AskWait } from '../components/AskWait'
import { PlanLog, PlanSteps, PlanTop, PlanWhy, WithPrices, type Prices } from '../components/GoalPlan'
import { ago, dayText, px, spaced } from '../../lib/num'
import { prefersReducedMotion } from '../../lib/ease'
import { GOALS, THESES } from '../../lib/places'

// Goals (src/goals): any goal as a live tree on three horizons. It holds no orders or price levels; old ones show as history. Checks are written by code
// (tape every 15 minutes, macro gate daily); a flip or a review coming due reaches him on the desk channel. He changes
// the tree here directly (choose an option, mark reviewed, met or dropped) or by talking to the goal: Claude answers
// and revises the tree itself, at once or a few minutes later (lib/asks.ts). Nothing here places orders, but a goal that is
// a plan has steps the desk carries out on paper (GoalPlan, docs/plans.md), and its own layout: the top across the page, then steps, log and talk side by side.

const HORIZON_TITLE = { long: 'Long term', mid: 'Mid term', short: 'Now' } as const
const KIND_TEXT: Record<GoalNode['kind'], string> = { objective: 'Goal', milestone: 'Step', thesis: 'Thesis', proposal: 'Trade idea', action: 'To do' }
const STATUS_TEXT: Record<string, string> = { active: 'Active', met: 'Done', dropped: 'Dropped', blocked: 'Blocked', done: 'Done', paused: 'Paused', archived: 'Archived' }
const KIND_TONE: Record<GoalNode['kind'], Tone> = { objective: 'gray', milestone: 'gray', thesis: 'amber', proposal: 'green', action: 'gray' }
const STATE: Record<NodeCheck['state'], { text: string; tone: Tone }> = {
  true: { text: 'Yes', tone: 'green' },
  false: { text: 'Not yet', tone: 'gray' },
  unknown: { text: 'Not read', tone: 'gray' },
}

function depthOf(nodes: GoalNode[], n: GoalNode, horizon: string): number {
  let d = 0
  let p = n.parent ? nodes.find((x) => x.id === n.parent) : undefined
  while (p && p.horizon === horizon && d < 8) {
    d++
    p = p.parent ? nodes.find((x) => x.id === p!.parent) : undefined
  }
  return d
}

/** Nodes of one horizon in tree order: each node after its parent when the parent is on the same horizon. */
function ordered(nodes: GoalNode[], horizon: GoalNode['horizon']): GoalNode[] {
  const mine = nodes.filter((n) => n.horizon === horizon)
  const ids = new Set(mine.map((n) => n.id))
  const out: GoalNode[] = []
  const walk = (parent: string | null) => {
    for (const n of mine) if ((parent === null ? !n.parent || !ids.has(n.parent) : n.parent === parent) && !out.includes(n)) (out.push(n), walk(n.id))
  }
  walk(null)
  return out
}

function NodeCard({ node, goal, depth, busy, act }: { node: GoalNode; goal: GoalView; depth: number; busy: boolean; act: (reason: string, ops: unknown[]) => unknown }) {
  const due = goal.due.includes(node.id)
  const next = goal.nextReview[node.id]
  const parent = node.parent ? goal.nodes.find((x) => x.id === node.parent) : null
  const quiet = node.status === 'met' || node.status === 'dropped'
  return (
    <li className={`goal-node ${quiet ? 'opacity-60' : ''}`} style={{ paddingLeft: `${depth * 14}px` }}>
      <div className="flex flex-wrap items-center gap-2">
        <Tag tone={KIND_TONE[node.kind]}>{KIND_TEXT[node.kind]}</Tag>
        <span className="text-sm font-medium text-text-primary">{node.title}</span>
        {node.status !== 'active' && <Tag tone={node.status === 'met' ? 'green' : node.status === 'blocked' ? 'red' : 'gray'}>{STATUS_TEXT[node.status] ?? node.status}</Tag>}
        {due && <Tag tone="amber">Review due</Tag>}
      </div>
      <div className="text-xs text-text-secondary tabular-nums">
        {[
          node.cadence === 'tick' ? 'Checked live' : `Reviewed ${node.cadence}`,
          node.due && `due ${dayText(node.due)}`,
          next && !due && `next review ${dayText(next)}`,
          node.lastReviewedAt && `last ${ago(node.lastReviewedAt)}`,
        ]
          .filter(Boolean)
          .join(', ')}
        {parent && parent.horizon !== node.horizon ? `. Part of “${parent.title}”` : ''}
        {node.thesisRef && (
          <>
            {'. '}
            <Link className="link-btn" to={`${THESES}/${node.thesisRef.replace(':', '/')}`}>
              {node.thesisRef.split(':').pop()} thesis
            </Link>
          </>
        )}
      </div>
      {node.body && <p className="m-0 text-xs text-text-secondary leading-relaxed whitespace-pre-wrap">{node.body}</p>}
      {node.retired?.map((r) => (
        <p key={r.at} className="m-0 text-xs text-text-muted tabular-nums">
          {`Retired ${dayText(r.at)}, not in use. `}
          {r.proposal
            ? `It was a ${r.proposal.side} on ${r.proposal.asset}, ${r.proposal.timeframe}: ${[`entry ${spaced(r.proposal.entry)}`, r.proposal.stop && `stop ${px(r.proposal.stop)}`, r.proposal.targets.length > 0 && `target ${r.proposal.targets.map(px).join(', ')}`].filter(Boolean).join(', ')}.`
            : r.checks.length > 0 ? `Price checks: ${r.checks.map((c) => c.text).join('; ')}.` : ''}
        </p>
      ))}
      {node.checks.length > 0 && (
        <ul className="m-0 pl-0 list-none flex flex-col gap-1 text-xs">
          {node.checks.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-2">
              <Tag tone={STATE[c.state].tone}>{STATE[c.state].text}</Tag>
              <span className="text-text-primary">{c.text}</span>
              <span className="text-text-muted tabular-nums">
                {[c.value != null && (typeof c.value === 'number' ? px(c.value) : c.value), c.checkedAt && ago(c.checkedAt)].filter(Boolean).join(', ')}
              </span>
            </li>
          ))}
        </ul>
      )}
      {node.options.length > 0 && (
        <ul className="m-0 pl-0 list-none flex flex-col gap-1 text-xs">
          {node.options.map((o) => (
            <li key={o.id} className="flex items-center gap-2">
              {o.chosen ? (
                <Tag tone="green">Chosen</Tag>
              ) : (
                <button type="button" className="link-btn" disabled={busy} onClick={() => act(`Chose "${o.text}"`, [{ op: 'choose_option', node: node.id, option: o.id }])}>
                  Choose
                </button>
              )}
              <span className={o.chosen ? 'text-text-primary' : 'text-text-secondary'}>{o.text}</span>
            </li>
          ))}
        </ul>
      )}
      {!quiet && (
        <div className="flex flex-wrap gap-2">
          {node.cadence !== 'tick' && (
            <Button tier="plain" disabled={busy} onClick={() => act('Reviewed on the page', [{ op: 'review', node: node.id }])}>
              Reviewed
            </Button>
          )}
          <Button tier="plain" disabled={busy} onClick={() => act('Marked met on the page', [{ op: 'update_node', node: node.id, status: 'met' }])}>
            Done
          </Button>
          <Button tier="plain" disabled={busy} onClick={() => act('Dropped on the page', [{ op: 'update_node', node: node.id, status: 'dropped' }])}>
            Drop
          </Button>
        </div>
      )}
      {quiet && node.kind !== 'proposal' && (
        <div>
          <Button tier="plain" disabled={busy} onClick={() => act('Reopened on the page', [{ op: 'update_node', node: node.id, status: 'active' }])}>
            Reopen
          </Button>
        </div>
      )}
    </li>
  )
}

function Chat({ id, plan, over = false, asked: first, turns, ask, enabled, onChanged }: { id: string; plan: boolean; /** A plan that has ended can't be changed. */ over?: boolean; /** What he asked for when the plan was written. */ asked?: string; turns: GoalChatTurn[]; ask: AskView | null; enabled: boolean; onChanged: () => void }) {
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [local, setLocal] = useState<GoalChatTurn[]>([])
  const [error, setError] = useState<string | null>(null)
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => setLocal([]), [turns])
  const running = ask?.state === 'running'
  const busy = sending || running
  useAskDone(ask, onChanged)
  // Asked and not in the talk yet: the server adds both turns with the answer.
  const open: GoalChatTurn[] = ask && ask.state !== 'done' && ask.question ? [{ role: 'user', text: ask.question, at: ask.createdAt }] : []
  // In braces: newer Chrome returns a promise from scrollIntoView, and React would call it as the effect's cleanup.
  // Only once something was asked: the page opens at its top, not at the chat.
  const asked = useRef(false)
  if (busy) asked.current = true
  useEffect(() => {
    if (asked.current) void end.current?.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }, [turns.length, local.length, busy])
  const all = [...turns, ...(local.length ? local : open)]

  async function send(what = draft) {
    const text = what.trim()
    if (!text || busy) return
    setSending(true)
    setError(null)
    setLocal([{ role: 'user', text, at: new Date().toISOString() }])
    setDraft('')
    try {
      await goalsApi.chat(id, text)
      onChanged()
    } catch (e) {
      setError(e instanceof ApiError && e.status === 503 ? 'Chat is switched off on the desk.' : errText(e))
      setDraft(text)
      setLocal([])
      onChanged()
    } finally {
      setSending(false)
    }
  }

  return (
    <Panel>
      <PanelHeader title={over ? 'Ask about it' : plan ? 'Change the plan' : 'Talk to this goal'} />
      <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-2">
        {all.length === 0 && !plan && <p className="m-0 text-xs text-text-secondary">Tell it what changed: a level you moved, a thesis, a decision, a step done. Claude answers and changes the steps itself.</p>}
        <div className="flex flex-col gap-2 max-h-[28rem] overflow-y-auto">
          {first && (
            <div className="grid gap-1">
              <small className="text-xs text-text-secondary">You asked</small>
              <p className="m-0 whitespace-pre-wrap">{first}</p>
            </div>
          )}
          {all.slice(-30).map((t, i) =>
            t.role === 'user' ? (
              <div key={i} className="self-end max-w-[85%] rounded-control border border-border px-3 py-2 text-sm text-text-primary whitespace-pre-wrap">
                {t.text}
              </div>
            ) : (
              <div key={i} className="flex flex-col gap-1">
                <div className="text-sm text-text-primary whitespace-pre-wrap leading-relaxed">{t.text}</div>
                {t.changes?.length ? (
                  <ul className="m-0 pl-4 text-xs text-text-secondary">
                    {t.changes.map((c, j) => (
                      <li key={j}>{c}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ),
          )}
          {running ? <AskWait doing="Claude is working on it." /> : sending && <SkeletonRows rows={2} />}
          {ask?.state === 'done' && <AskPr ask={ask} />}
          <div ref={end} />
        </div>
        {!busy && (error ?? (ask?.state === 'failed' ? ask.error : null)) && <ErrorBlock message={error ?? ask!.error!} onRetry={!error && ask?.question ? () => void send(ask.question!) : undefined} />}
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                void send()
              }
            }}
            rows={3}
            maxLength={4000}
            className="w-full"
            placeholder={over ? 'Why did it end?' : plan ? 'Take half off at 8% up instead; run it a month longer…' : 'Move the short zone up; add a SOL short on the 4h if it loses last week’s low…'}
            disabled={busy || !enabled}
          />
          <div className="flex justify-end">
            <Button tier={plan ? 'plain' : 'primary'} type="submit" disabled={busy || !enabled || !draft.trim()}>
              {busy ? 'Working…' : 'Send'}
            </Button>
          </div>
        </form>
      </PanelBody>
    </Panel>
  )
}

function NewGoal({ onCreated }: { onCreated: (id: string) => void }) {
  const [title, setTitle] = useState('')
  const [statement, setStatement] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <form
      className="flex flex-col gap-2 p-[var(--panel-pad)]"
      onSubmit={async (e) => {
        e.preventDefault()
        if (!title.trim() || busy) return
        setBusy(true)
        setError(null)
        try {
          const out = await goalsApi.create(title.trim(), statement.trim(), true)
          if (out.error && !out.ask) setError(`The goal is saved, but not broken down: ${out.error}`)
          else onCreated(out.goal.goal.id)
        } catch (err) {
          setError(errText(err))
        } finally {
          setBusy(false)
        }
      }}
    >
      <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} placeholder="Goal, in a few words" disabled={busy} />
      <textarea value={statement} onChange={(e) => setStatement(e.target.value)} rows={3} maxLength={1500} placeholder="What, by when, with what. Claude breaks it down into horizons, theses and proposals." disabled={busy} />
      {error && <ErrorBlock message={error} />}
      <div className="flex justify-end">
        <Button tier="primary" type="submit" disabled={busy || !title.trim()}>
          {busy ? 'Breaking it down…' : 'Create and break down'}
        </Button>
      </div>
    </form>
  )
}

export function Goals() {
  const { id } = useParams()
  const navigate = useNavigate()
  const [list, setList] = useState<GoalIndexRow[] | null>(null)
  const [data, setData] = useState<{ goal: GoalView; stop?: number | null; chat: GoalChatTurn[]; chatEnabled: boolean; ask?: AskView | null } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)

  const loadList = () =>
    goalsApi
      .list()
      .then((r) => setList(r.goals))
      .catch((e) => setError(errText(e)))
  useEffect(() => void loadList(), [])
  const current = id ?? list?.[0]?.id
  const load = () => {
    if (!current) return
    setError(null)
    goalsApi
      .get(current)
      .then(setData)
      .catch((e) => setError(errText(e)))
  }
  useEffect(load, [current])

  async function act(reason: string, ops: unknown[]) {
    if (!current) return false
    setBusy(true)
    try {
      await goalsApi.revise(current, reason, ops)
      load()
      return true
    } catch (e) {
      setError(errText(e))
      return false
    } finally {
      setBusy(false)
    }
  }

  async function say(text: string) {
    if (!current) return
    setBusy(true)
    try {
      await goalsApi.chat(current, text)
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
      load()
    }
  }

  const goal = data && data.goal.goal.id === current ? data.goal : null
  const plan = goal?.plan ? goal : null
  const horizons = goal &&
    (['long', 'mid', 'short'] as const).map((h) => {
      const nodes = ordered(goal.nodes, h).filter((n) => !goal.plan || (!n.step && n.id !== goal.plan.thesisNode))
      return nodes.length ? (
        <section key={h} aria-label={HORIZON_TITLE[h]} className="goal-part">
          <h3>{HORIZON_TITLE[h]}</h3>
          <ul>
            {nodes.map((n) => (
              <NodeCard key={n.id} node={n} goal={goal} depth={depthOf(goal.nodes, n, h)} busy={busy} act={act} />
            ))}
          </ul>
        </section>
      ) : null
    })
  const chat = goal && data && <Chat key={goal.goal.id} id={goal.goal.id} plan={!!plan} over={plan?.plan?.state === 'ended'} asked={plan?.goal.statement} turns={data.chat} ask={data.ask ?? null} enabled={data.chatEnabled} onChanged={load} />
  const top = (prices: Prices | null) => (
    <Panel>
      <div className="panel-header">
        {/* The title is also how to get to another goal. */}
        {list && list.length > 1 ? (
          <select className="goal-pick" aria-label="Goal" value={current ?? ''} onChange={(e) => navigate(`${GOALS}/${e.target.value}`)}>
            {list.map((g) => (
              <option key={g.id} value={g.id}>
                {g.title}
              </option>
            ))}
          </select>
        ) : (
          <h2 className="panel-title">{goal?.goal.title ?? 'Goals'}</h2>
        )}
        <div className="panel-aside">
          {goal && !plan && goal.due.length > 0 && <Tag tone="amber">{goal.due.length} to review</Tag>}
          {goal && !plan && goal.goal.status !== 'active' && <Tag tone="gray">{STATUS_TEXT[goal.goal.status] ?? goal.goal.status}</Tag>}
          <Button tier="quiet" onClick={() => setAdding((a) => !a)}>
            {adding ? 'Cancel' : 'New goal'}
          </Button>
        </div>
      </div>
      <PanelBody>
        {adding && (
          <NewGoal
            onCreated={(gid) => {
              setAdding(false)
              void loadList()
              navigate(`${GOALS}/${gid}`)
            }}
          />
        )}
        {list === null ? (
          error ? <ErrorBlock message={error} onRetry={loadList} /> : <SkeletonRows rows={2} />
        ) : list.length === 0 && !current ? (
          <EmptyBlock label="No goals yet. Write one and it’s broken down into steps with live checks." />
        ) : !goal ? (
          error ? <ErrorBlock message={error} onRetry={load} /> : <SkeletonRows rows={6} />
        ) : (
          <>
            {error && <ErrorBlock message={error} />}
            {plan && prices ? (
              <PlanTop goal={plan} stop={data?.stop ?? null} prices={prices} busy={busy} act={act} say={data?.chatEnabled && data.ask?.state !== 'running' ? (text) => void say(text) : null} />
            ) : (
              <>
                {goal.goal.statement && <p className="m-0 p-[var(--panel-pad)] pb-0 text-base text-text-primary whitespace-pre-wrap">{goal.goal.statement}</p>}
                {horizons}
              </>
            )}
          </>
        )}
      </PanelBody>
    </Panel>
  )
  return (
    <PageContainer title="Goals" quiet>
      {plan ? (
        <WithPrices key={plan.goal.id} goal={plan}>
          {(prices) => (
            <div className="plan-page">
              {top(prices)}
              <div className="plan-cols">
                <PlanSteps goal={plan} busy={busy} act={act}>
                  {horizons}
                </PlanSteps>
                <div>
                  <PlanWhy goal={plan} prices={prices} busy={busy} act={act} />
                  {chat}
                </div>
                <PlanLog goal={plan} />
              </div>
            </div>
          )}
        </WithPrices>
      ) : (
        <div className={goal ? 'cols cols--wide' : undefined}>
          <div>{top(null)}</div>
          {goal && (
            <div>
              {chat}
              <Panel>
                <PanelHeader title="What changed" />
                <PanelBody>
                  <ol className="rows">
                    {goal.revisions.slice(0, 25).map((r) => (
                      <li key={r.rev}>
                        <small>
                          {r.author === 'operator' ? 'You' : r.author === 'agent' ? 'Claude' : 'The desk'}, {ago(r.at)}
                        </small>
                        <span>{r.reason}</span>
                        {r.changes.length > 0 && <p>{r.changes.slice(0, 8).join('. ')}{r.changes.length > 8 ? `, and ${r.changes.length - 8} more` : ''}</p>}
                      </li>
                    ))}
                  </ol>
                </PanelBody>
              </Panel>
            </div>
          )}
        </div>
      )}
    </PageContainer>
  )
}
