import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../lib/api'
import { useAskDone } from '../../lib/asks'
import { SETUPS } from '../../lib/places'
import { useDesk } from '../../lib/desk'
import { dayText, fmt, usdCompact, weekday } from '../../lib/num'
import { useProposals } from '../../lib/proposals'
import { sayApi, sentText, type DeskAnswer, type DeskStep, type DeskTurn, type PlanCard, type SayAnswer } from '../../lib/say'
import { sendAccounts } from '../../lib/send'
import { Button, PressButton } from '.'
import { AskWait } from './AskWait'
import { Dialog } from './Dialog'

// One box for a question, an order or a plan in words. An order the rules can read is read at once, without Claude. For
// anything else, and always on paper, the desk's agent picks the tools (src/say/agent.ts). On a real account nothing is
// asked for until a press here; on paper the agent acts by itself.

const PAPER = { id: 'paper', label: 'Paper' }

export function SayOrder({ start, onClose }: { start: string; onClose: () => void }) {
  const { state } = useDesk()
  const proposals = useProposals()
  const accounts = [...sendAccounts(state ?? { desk: undefined }, proposals.data?.modes), PAPER]
  const [chosen, setChosen] = useState<string | null>(null)
  // Until the accounts are here, paper isn't taken for the first of them.
  const account = accounts.find((a) => a.id === chosen) ?? (accounts.length > 1 || proposals.data ? accounts[0] : undefined)
  const [text, setText] = useState(start)
  const [read, setRead] = useState<{ of: string; answer: SayAnswer | null; error: string | null } | null>(null)
  const [thread, setThread] = useState<DeskTurn[]>([])
  const [waiting, setWaiting] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [reading, setReading] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const seq = useRef(0)
  const key = `${account?.id} ${text.trim()}`
  // An answer to another sentence or account is never shown beside this one.
  const now = read?.of === key ? read : null
  const busy = reading || !!waiting

  const answered = (a: DeskAnswer) => setThread((t) => [...t, { role: 'assistant', text: a.reply, steps: a.steps }])
  useAskDone(waiting ? { id: waiting, state: 'running' } : null, (a) => {
    setWaiting(null)
    if (a?.state === 'done') answered(a.result as DeskAnswer)
    else setFailed(a?.error ?? 'The desk no longer has this question. Ask again.')
  })

  /** True when the agent took it; false when the desk has no Claude to ask. */
  const askAgent = async (q: string, on: string, n: number): Promise<boolean> => {
    // A question that failed is replaced: the thread has to alternate.
    const turns: DeskTurn[] = [...(thread.at(-1)?.role === 'user' ? thread.slice(0, -1) : thread), { role: 'user', text: q }]
    try {
      const out = await sayApi.desk(turns, on)
      if (n !== seq.current) return true
      setThread(turns)
      setText('')
      if ('ask' in out) setWaiting(out.ask.id)
      else answered(out)
    } catch (e) {
      if (e instanceof ApiError && e.status === 503) return false
      if (n === seq.current) setFailed(e instanceof Error ? e.message : String(e))
    }
    return true
  }
  const ask = async () => {
    const q = text.trim()
    if (!account || !q || busy) return
    const n = ++seq.current
    setReading(true)
    setDone(null)
    setFailed(null)
    let r: typeof read = null
    if (account.id !== PAPER.id && !thread.length)
      r = await sayApi.read(q, account.id).then(
        (answer) => ({ of: key, answer, error: null }),
        (e: unknown) => ({ of: key, answer: null, error: e instanceof Error ? e.message : String(e) }),
      )
    if (n !== seq.current) return
    if (!r || r.answer?.status === 'unclear') {
      if (await askAgent(q, account.id, n)) r = null
      else if (!r) setFailed('Claude is switched off on the desk, so only an order in plain words on a real account can be read.')
    }
    if (n !== seq.current) return
    setRead(r)
    setReading(false)
  }
  // Opened with a sentence from Find: read it as soon as the account is known.
  const first = useRef(false)
  useEffect(() => {
    if (first.current || !account || !start.trim()) return
    first.current = true
    void ask()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    void ask()
  }
  const clear = () => {
    seq.current++
    setThread([])
    setWaiting(null)
    setFailed(null)
    setReading(false)
  }

  return (
    <Dialog onClose={onClose} label="Ask the desk" width={560}>
      <div className="p-4 grid gap-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="m-0 text-base font-semibold">Ask the desk</h2>
          <div className="flex gap-2">
            {thread.length > 0 && <Button tier="quiet" onClick={clear}>Start again</Button>}
            <Button tier="quiet" onClick={onClose}>Close</Button>
          </div>
        </div>
        {thread.map((t, i) =>
          t.role === 'user' ? (
            <p key={i} className="say-you">
              {t.text}
            </p>
          ) : (
            <div key={i} className="grid gap-3">
              <p className="m-0 whitespace-pre-wrap">{t.text}</p>
              {!!t.steps?.length && <Steps steps={t.steps} account={account?.label ?? ''} onDone={() => proposals.refetch()} onLeave={onClose} />}
            </div>
          ),
        )}
        {waiting && <AskWait doing="Claude is working on it." />}
        <form onSubmit={submit} className="grid gap-3">
          <label className="say-in">
            <span className={thread.length ? 'sr-only' : ''}>{thread.length ? 'Your answer' : 'A question, an order or a plan'}</span>
            <textarea
              autoFocus
              rows={2}
              maxLength={2000}
              value={text}
              placeholder={thread.length ? 'Answer, or ask something else' : undefined}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
                e.preventDefault()
                void ask()
              }}
            />
          </label>
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 mr-auto">
              <span className="text-text-secondary">Account</span>
              <select
                value={account?.id ?? ''}
                disabled={busy}
                onChange={(e) => {
                  // A plan made for one account is never pressed on another.
                  clear()
                  setChosen(e.target.value)
                }}
              >
                {!account && <option value="">Reading…</option>}
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
            </label>
            <Button tier="primary" type="submit" disabled={busy || !text.trim() || !account}>
              {reading ? <span className="busy-label">Working…</span> : 'Ask'}
            </Button>
          </div>
        </form>
        {account && (
          <p className="m-0 text-text-secondary">
            {account.id === PAPER.id ? 'On paper it acts at once. No real money.' : 'Nothing is sent until you press.'}
          </p>
        )}
        <div aria-live="polite">
          {failed && <p className="note note--warn m-0">{failed}</p>}
          {now?.error && <p className="note note--warn m-0">{now.error}</p>}
          {now?.answer && !reading && <Answer a={now.answer} account={account!.label} done={done} onDone={(m) => (setDone(m), proposals.refetch())} />}
        </div>
      </div>
    </Dialog>
  )
}

/** A plan it started or changed, short: the rest is on the plan's page. */
function Card({ c, id, changed, onLeave }: { c: PlanCard; id: string; changed: boolean; onLeave: () => void }) {
  return (
    <section className="say-plan" aria-label={c.title}>
      <header>
        <b>{c.title}</b>
        <span className="text-text-secondary">
          {changed ? 'Changed' : 'Started'} on paper, until {dayText(c.until)}
        </span>
      </header>
      <ol>
        {c.steps.map((s, i) => (
          <li key={i} className="tabular">
            <i>{i + 1}</i>
            <span>
              {s.does}
              {s.waits.length > 0 && <small>When {s.waits.join(', and ')}</small>}
            </span>
          </li>
        ))}
      </ol>
      {c.ends.length > 0 && <p className="m-0 text-text-secondary">Ends if {c.ends.join(', or if ')}.</p>}
      <Link className="btn btn--plain justify-self-start" to={`${SETUPS}/${id}`} onClick={onLeave}>
        Open the plan
      </Link>
    </section>
  )
}

/** What the agent did on paper, or the plan it made, which one press asks for, step by step in order. */
function Steps({ steps, account, onDone, onLeave }: { steps: DeskStep[]; account: string; onDone: () => void; onLeave: () => void }) {
  const [sent, setSent] = useState<Record<number, string>>({})
  const planned = steps.flatMap((s, i) => (s.kind === 'planned' ? [{ s, i }] : []))
  const left = planned.filter(({ i }) => !(i in sent))
  return (
    <div className="grid gap-3">
      <ol className="m-0 p-0 list-none grid gap-3">
        {steps.map((s, i) => (
          <li key={i} className="grid gap-1">
            {!(s.kind === 'done' && s.card) && <b className="say-words">{s.words}</b>}
            {s.kind === 'done' && s.card ? (
              <Card c={s.card} id={s.plan!} changed={s.tool === 'plan_revise'} onLeave={onLeave} />
            ) : s.kind === 'done' ? (
              <>
                {s.cut && <span className="note note--warn">{s.cut}</span>}
                <span className="text-text-secondary">On paper: {s.status}</span>
              </>
            ) : (
              <>
                {s.gets && (
                  <span className="tabular">
                    {usdCompact(s.gets.notional_usd)} on {account}. At the stop it loses {usdCompact(s.gets.risk_usd)}, with fees.
                  </span>
                )}
                {s.cut && <span className="note note--warn">{s.cut}</span>}
                {(s.notes ?? []).map((n) => (
                  <span key={n} className="text-text-secondary">
                    {n}
                  </span>
                ))}
                {!s.asks && <span className="text-text-secondary">In this account’s mode it is only written down.</span>}
                {sent[i] && <span className="font-semibold">{sent[i]}</span>}
              </>
            )}
          </li>
        ))}
      </ol>
      {left.length > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          <PressButton
            tier="primary"
            waiting="Asking…"
            failed="Stopped here"
            onPress={async (request) => {
              // In order, and none after one that fails.
              for (const { s, i } of left) {
                const r = await sayApi.send(s.request, `${request}-${i}`)
                setSent((x) => ({ ...x, [i]: sentText(r, weekday) }))
              }
              onDone()
            }}
          >
            {planned.length === 1 ? 'Ask to send' : left.length < planned.length ? 'Ask to send the rest' : `Ask to send all ${planned.length}`}
          </PressButton>
        </div>
      )}
    </div>
  )
}

function Answer({ a, account, done, onDone }: { a: SayAnswer; account: string; done: string | null; onDone: (message: string) => void }) {
  return (
    <div className="grid gap-3">
      {a.words && (
        <p className="m-0 say-words">
          {a.when && <span className="text-text-secondary">When {a.when}: </span>}
          <b>{a.words}</b>
        </p>
      )}
      {a.gets && (
        <dl className="kv">
          <div>
            <dt>Size on {account}</dt>
            <dd className="tabular">
              {fmt(a.gets.quantity, 6)}, {usdCompact(a.gets.notional_usd)}
            </dd>
          </div>
          <div>
            <dt>Lost at the stop, with fees</dt>
            <dd className="tabular">{usdCompact(a.gets.risk_usd)}</dd>
          </div>
        </dl>
      )}
      {a.cut && <p className="note note--warn m-0">{a.cut}</p>}
      {a.assumptions.length > 0 && (
        <section>
          <h3 className="m-0 mb-1 font-semibold">You didn’t say, so check</h3>
          <ul className="m-0 p-0 list-none grid gap-1">
            {a.assumptions.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </section>
      )}
      {!!a.notes?.length && (
        <ul className="m-0 p-0 list-none grid gap-1 text-text-secondary">
          {a.notes.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
      )}
      {a.problem && <p className="note note--warn m-0">{a.problem}</p>}
      {done ? (
        <p className="m-0 font-semibold">{done}</p>
      ) : (
        a.request && (
          <div className="flex flex-wrap items-center gap-3">
            <PressButton
              tier="primary"
              waiting="Asking…"
              failed="Not asked for"
              onPress={async (request) => {
                onDone(sentText(await sayApi.send(a.request!, request), weekday))
              }}
            >
              {a.when ? 'Let it wait' : a.asks ? 'Ask to send' : 'Write it down'}
            </PressButton>
            <span className="text-text-secondary">{a.when ? (a.asks ? 'When it happens, it waits for your OK.' : 'When it happens you get an alert. In this account’s mode you act on it yourself.') : a.asks ? 'It then waits for your OK.' : 'Nothing is sent in this account’s mode.'}</span>
          </div>
        )
      )}
    </div>
  )
}
