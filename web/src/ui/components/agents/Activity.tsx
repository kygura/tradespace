// What the agents did, newest first, in plain sentences the server writes from its log.
import { Fragment, useEffect, useRef, useState } from 'react'
import { dayOf } from '../../../lib/agents'
import { agentKeys, errText, type AgentActivity, type AgentKeyView } from '../../../lib/api'
import { statusOf } from '../../../lib/hooks'
import { clock } from '../../../lib/num'
import { reasonText } from '../../../lib/errors'
import { Button } from '../Button'
import { Panel, PanelHeader } from '../Panel'
import { Segmented } from '../Segmented'
import { EmptyBlock, ErrorBlock, SkeletonRows } from '../state'

const SHOW = [
  { value: 'all', label: 'All' },
  { value: 'refused', label: 'Refused' },
] as const

/** Rows shown before he asks for more, so the list doesn't push the rest of the page away. */
const FIRST = 10
const MORE = 25

export function Activity({ keys, round }: { keys: AgentKeyView[]; /** Goes up when something was done on the page, to read again. */ round: number }) {
  const [show, setShow] = useState<'all' | 'refused'>('all')
  const [agent, setAgent] = useState('')
  const [items, setItems] = useState<AgentActivity[] | null>(null)
  const [next, setNext] = useState<string | null>(null)
  const [shown, setShown] = useState(FIRST)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ text: string; status: number | null } | null>(null)
  const seq = useRef(0)

  /** The first page again, or the one after what is shown. Older rows go under the others, so nothing on screen moves. */
  const load = (cursor: string | null) => {
    const n = ++seq.current
    setBusy(true)
    setError(null)
    agentKeys
      .activity({ agent: agent || null, refused: show === 'refused', cursor })
      .then((r) => {
        if (n !== seq.current) return
        setItems((was) => (cursor && was ? [...was, ...r.items.filter((x) => !was.some((y) => y.id === x.id))] : r.items))
        setNext(r.next)
      })
      .catch((e) => n === seq.current && setError({ text: errText(e), status: statusOf(e) }))
      .finally(() => n === seq.current && setBusy(false))
  }
  useEffect(() => {
    setItems(null)
    setNext(null)
    setShown(FIRST)
    load(null)
    return () => void seq.current++
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show, agent, round])

  const old = error?.status === 404
  return (
    <Panel>
      <PanelHeader title="Activity">
        {keys.length > 1 && (
          <select aria-label="Agent" className="min-w-0 max-w-full" value={agent} onChange={(e) => setAgent(e.target.value)}>
            <option value="">Every agent</option>
            {keys.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name}
              </option>
            ))}
          </select>
        )}
        <Segmented label="Show" options={SHOW} value={show} onChange={setShow} />
      </PanelHeader>
      {error && !old && <ErrorBlock message={error.text} onRetry={() => load(items ? next : null)} />}
      {old && <EmptyBlock label="What your agents do shows here after the server’s next update." />}
      {!items && !error && <SkeletonRows rows={6} />}
      {items?.length === 0 && <EmptyBlock label={show === 'refused' ? 'Nothing was refused in the last 30 days.' : 'No agent has done anything in the last 30 days.'} />}
      {items && items.length > 0 && (
        <ul className="did">
          {items.slice(0, shown).map((x, i) => (
            <Fragment key={x.id}>
              {(i === 0 || dayOf(items[i - 1]!.at) !== dayOf(x.at)) && <li className="did-day">{dayOf(x.at)}</li>}
              <li className="did-row">
                <time dateTime={x.at}>{clock(Date.parse(x.at))}</time>
                <span className="did-who">{x.agent}</span>
                <span className="did-what">
                  {reasonText(x.text, 'Used a tool.')}
                  {!x.ok && <span className="text-red-text"> {reasonText(x.why, 'It didn’t go through.')}</span>}
                </span>
              </li>
            </Fragment>
          ))}
        </ul>
      )}
      {items && (next || items.length > shown) && (
        <div className="did-more">
          <Button disabled={busy} onClick={() => {
              setShown(shown + MORE)
              if (next && items.length < shown + MORE) load(next)
            }}>
            {busy ? 'Reading…' : 'Show older'}
          </Button>
        </div>
      )}
    </Panel>
  )
}
