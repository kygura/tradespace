import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { Badge, Button, EmptyBlock, ErrorBlock, PageContainer, Panel, PanelBody, PanelHeader, SkeletonRows, type Tone } from '../components'
import { ApiError, errText, goalsApi, type GoalChatTurn, type GoalIndexRow, type GoalNode, type GoalView, type NodeCheck } from '../../lib/api'
import { ago } from '../../lib/num'

// Goals (src/goals): any goal as a live tree on three horizons, down to trade proposals. Checks are written by code
// (tape every 15 minutes, macro gate daily); a flip or a review coming due reaches him on the desk channel. He changes
// the tree here directly (choose an option, mark reviewed, met or dropped) or by talking to the goal: Claude answers
// and revises the tree in the same turn. Nothing here places orders.

const HORIZON_TITLE = { long: 'Long horizon', mid: 'Mid horizon', short: 'Short horizon' } as const
const KIND_TONE: Record<GoalNode['kind'], Tone> = { objective: 'info', milestone: 'neutral', thesis: 'amber', proposal: 'green', action: 'gray' }
const STATE: Record<NodeCheck['state'], { text: string; tone: Tone }> = {
  true: { text: 'True', tone: 'info' },
  false: { text: 'False', tone: 'gray' },
  unknown: { text: 'Not read', tone: 'neutral' },
}
const num = (n: number) => n.toLocaleString('en-US')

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

function NodeCard({ node, goal, depth, busy, act }: { node: GoalNode; goal: GoalView; depth: number; busy: boolean; act: (reason: string, ops: unknown[]) => void }) {
  const due = goal.due.includes(node.id)
  const next = goal.nextReview[node.id]
  const parent = node.parent ? goal.nodes.find((x) => x.id === node.parent) : null
  const quiet = node.status === 'met' || node.status === 'dropped'
  return (
    <li className={`border-t border-border-subtle py-2.5 flex flex-col gap-1.5 ${quiet ? 'opacity-60' : ''}`} style={{ paddingLeft: `${depth * 14}px` }}>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge tone={KIND_TONE[node.kind]}>{node.kind}</Badge>
        <span className="text-sm font-medium text-text-primary">{node.title}</span>
        {node.status !== 'active' && <Badge tone={node.status === 'met' ? 'green' : node.status === 'blocked' ? 'red' : 'gray'}>{node.status}</Badge>}
        {due && <Badge tone="amber">review due</Badge>}
      </div>
      <div className="text-xs text-text-secondary tabular-nums">
        {node.id} · {node.cadence === 'tick' ? 'live' : node.cadence}
        {node.due ? ` · by ${node.due}` : ''}
        {next && !due ? ` · next review ${next.slice(0, 10)}` : ''}
        {node.lastReviewedAt ? ` · reviewed ${ago(node.lastReviewedAt)}` : ''}
        {parent && parent.horizon !== node.horizon ? ` · under "${parent.title}"` : ''}
        {node.thesisRef && (
          <>
            {' · '}
            <Link className="hover:underline" to={`/theses/${node.thesisRef.replace(':', '/')}`}>
              thesis {node.thesisRef}
            </Link>
          </>
        )}
      </div>
      {node.body && <p className="m-0 text-xs text-text-secondary leading-relaxed whitespace-pre-wrap">{node.body}</p>}
      {node.proposal && (
        <p className="m-0 text-xs text-text-primary tabular-nums">
          <span className={node.proposal.side === 'long' ? 'text-green' : 'text-red'}>{node.proposal.side}</span> {node.proposal.asset} · {node.proposal.timeframe} · {node.proposal.entry}
          {node.proposal.stop ? ` · stop ${num(node.proposal.stop)}` : ''}
          {node.proposal.targets.length ? ` · targets ${node.proposal.targets.map(num).join(' / ')}` : ''}
          {node.proposal.size ? ` · ${node.proposal.size}` : ''}
          {node.proposal.expires ? ` · until ${node.proposal.expires}` : ''}
        </p>
      )}
      {node.checks.length > 0 && (
        <ul className="m-0 pl-0 list-none flex flex-col gap-0.5 text-xs">
          {node.checks.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-1.5">
              <Badge tone={STATE[c.state].tone}>{STATE[c.state].text}</Badge>
              <span className="text-text-primary">{c.text}</span>
              <span className="text-text-muted tabular-nums">
                {c.value != null ? `${typeof c.value === 'number' ? num(c.value) : c.value}` : ''}
                {c.checkedAt ? ` · ${ago(c.checkedAt)}` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
      {node.options.length > 0 && (
        <ul className="m-0 pl-0 list-none flex flex-col gap-0.5 text-xs">
          {node.options.map((o) => (
            <li key={o.id} className="flex items-center gap-1.5">
              {o.chosen ? (
                <Badge tone="green">chosen</Badge>
              ) : (
                <button type="button" className="text-text-secondary hover:text-text-primary underline-offset-2 hover:underline disabled:opacity-50" disabled={busy} onClick={() => act(`Chose "${o.text}"`, [{ op: 'choose_option', node: node.id, option: o.id }])}>
                  choose
                </button>
              )}
              <span className={o.chosen ? 'text-text-primary' : 'text-text-secondary'}>{o.text}</span>
            </li>
          ))}
        </ul>
      )}
      {!quiet && (
        <div className="flex flex-wrap gap-1.5">
          {node.cadence !== 'tick' && (
            <Button tier="ghost" disabled={busy} onClick={() => act('Reviewed on the page', [{ op: 'review', node: node.id }])}>
              Reviewed
            </Button>
          )}
          <Button tier="ghost" disabled={busy} onClick={() => act('Marked met on the page', [{ op: 'update_node', node: node.id, status: 'met' }])}>
            Met
          </Button>
          <Button tier="ghost" disabled={busy} onClick={() => act('Dropped on the page', [{ op: 'update_node', node: node.id, status: 'dropped' }])}>
            Drop
          </Button>
        </div>
      )}
      {quiet && (
        <div>
          <Button tier="ghost" disabled={busy} onClick={() => act('Reopened on the page', [{ op: 'update_node', node: node.id, status: 'active' }])}>
            Reopen
          </Button>
        </div>
      )}
    </li>
  )
}

function Chat({ id, turns, enabled, onChanged }: { id: string; turns: GoalChatTurn[]; enabled: boolean; onChanged: () => void }) {
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [local, setLocal] = useState<GoalChatTurn[]>([])
  const [error, setError] = useState<string | null>(null)
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => setLocal([]), [turns])
  useEffect(() => end.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), [turns.length, local.length, busy])
  const all = [...turns, ...local]

  async function send() {
    const text = draft.trim()
    if (!text || busy) return
    setBusy(true)
    setError(null)
    setLocal([{ role: 'user', text, at: new Date().toISOString() }])
    setDraft('')
    try {
      await goalsApi.chat(id, text)
      onChanged()
    } catch (e) {
      setError(e instanceof ApiError && e.status === 503 ? 'Chat is off: ANTHROPIC_API_KEY is not set on the server.' : errText(e))
      setDraft(text)
      setLocal([])
    } finally {
      setBusy(false)
    }
  }

  return (
    <Panel>
      <PanelHeader title="Talk to this goal" />
      <PanelBody className="p-3 flex flex-col gap-2">
        {all.length === 0 && <p className="m-0 text-xs text-text-secondary">Tell it what changed: a level you moved, a thesis, a decision, a step done. Claude answers and revises the tree in the same turn.</p>}
        <div className="flex flex-col gap-2 max-h-[28rem] overflow-y-auto">
          {all.slice(-30).map((t, i) =>
            t.role === 'user' ? (
              <div key={i} className="self-end max-w-[85%] border border-border px-3 py-2 text-sm text-text-primary whitespace-pre-wrap">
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
          {busy && <SkeletonRows rows={2} />}
          <div ref={end} />
        </div>
        {error && <ErrorBlock message={error} />}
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
            placeholder="Move the short zone to 63-67K; add a SOL short on the 4h if it loses 70…"
            disabled={busy || !enabled}
          />
          <div className="flex justify-end">
            <Button tier="neutral" type="submit" disabled={busy || !enabled || !draft.trim()}>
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
      className="flex flex-col gap-2 p-3"
      onSubmit={async (e) => {
        e.preventDefault()
        if (!title.trim() || busy) return
        setBusy(true)
        setError(null)
        try {
          const out = await goalsApi.create(title.trim(), statement.trim(), true)
          onCreated(out.goal.goal.id)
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
        <Button tier="neutral" type="submit" disabled={busy || !title.trim()}>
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
  const [data, setData] = useState<{ goal: GoalView; chat: GoalChatTurn[]; chatEnabled: boolean } | null>(null)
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
    if (!current) return
    setBusy(true)
    try {
      await goalsApi.revise(current, reason, ops)
      load()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const goal = data && data.goal.goal.id === current ? data.goal : null
  return (
    <PageContainer className="py-3 flex flex-col gap-[var(--gutter)]">
      <Panel>
        <PanelHeader title="Goals">
          <Button tier="ghost" onClick={() => setAdding((a) => !a)}>
            {adding ? 'Cancel' : 'New goal'}
          </Button>
        </PanelHeader>
        <PanelBody>
          {adding && (
            <NewGoal
              onCreated={(gid) => {
                setAdding(false)
                void loadList()
                navigate(`/goals/${gid}`)
              }}
            />
          )}
          {list === null ? (
            error ? <ErrorBlock message={error} onRetry={loadList} /> : <SkeletonRows rows={2} />
          ) : list.length === 0 ? (
            <EmptyBlock label="No goals yet." />
          ) : (
            <div className="flex flex-wrap gap-1.5 p-[var(--panel-pad)]">
              {list.map((g) => (
                <Link key={g.id} to={`/goals/${g.id}`} className={`border px-2.5 py-1 text-xs ${g.id === current ? 'border-text-primary text-text-primary' : 'border-border text-text-secondary hover:text-text-primary'}`}>
                  {g.title}
                  {g.status !== 'active' ? ` (${g.status})` : ''}
                </Link>
              ))}
            </div>
          )}
        </PanelBody>
      </Panel>

      {current && !goal && (error ? <ErrorBlock message={error} onRetry={load} /> : <SkeletonRows rows={6} />)}

      {goal && data && (
        <>
          <Panel>
            <PanelHeader title={goal.goal.title}>
              {goal.due.length > 0 && <Badge tone="amber">{goal.due.length} due for review</Badge>}
              {goal.goal.status !== 'active' && <Badge tone="gray">{goal.goal.status}</Badge>}
            </PanelHeader>
            <PanelBody>
              <div className="p-[var(--panel-pad)] flex flex-col gap-1.5 text-sm">
                {goal.goal.statement && <p className="m-0 text-text-primary">{goal.goal.statement}</p>}
                <p className="m-0 text-xs text-text-secondary">
                  {goal.nodes.length} nodes · {goal.nodes.reduce((s, n) => s + n.checks.length, 0)} live checks · revision {goal.goal.headRev}, {ago(goal.goal.updatedAt)}
                </p>
                {error && <ErrorBlock message={error} />}
              </div>
            </PanelBody>
          </Panel>

          <div className="grid gap-[var(--gutter)] lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)]">
            <div className="flex flex-col gap-[var(--gutter)]">
              {(['long', 'mid', 'short'] as const).map((h) => {
                const nodes = ordered(goal.nodes, h)
                return (
                  <Panel key={h}>
                    <PanelHeader title={HORIZON_TITLE[h]} />
                    <PanelBody>
                      {nodes.length ? (
                        <ul className="m-0 list-none px-[var(--panel-pad)] pb-1">
                          {nodes.map((n) => (
                            <NodeCard key={n.id} node={n} goal={goal} depth={depthOf(goal.nodes, n, h)} busy={busy} act={act} />
                          ))}
                        </ul>
                      ) : (
                        <EmptyBlock label="Nothing on this horizon yet." />
                      )}
                    </PanelBody>
                  </Panel>
                )
              })}
            </div>
            <div className="flex flex-col gap-[var(--gutter)]">
              <Chat id={goal.goal.id} turns={data.chat} enabled={data.chatEnabled} onChanged={load} />
              <Panel>
                <PanelHeader title="Revisions" />
                <PanelBody>
                  <ol className="m-0 list-none p-[var(--panel-pad)] flex flex-col gap-2 text-xs">
                    {goal.revisions.slice(0, 25).map((r) => (
                      <li key={r.rev}>
                        <span className="text-text-primary tabular-nums">
                          {r.rev} · {r.author === 'operator' ? 'you' : r.author === 'agent' ? 'Claude' : 'system'} · {ago(r.at)}
                        </span>
                        <span className="text-text-secondary"> · {r.reason}</span>
                        {r.changes.length > 0 && (
                          <ul className="m-0 mt-0.5 pl-4 text-text-secondary">
                            {r.changes.slice(0, 8).map((c, i) => (
                              <li key={i}>{c}</li>
                            ))}
                            {r.changes.length > 8 && <li>and {r.changes.length - 8} more</li>}
                          </ul>
                        )}
                      </li>
                    ))}
                  </ol>
                </PanelBody>
              </Panel>
            </div>
          </div>
        </>
      )}
    </PageContainer>
  )
}
