import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useDesk } from '../../lib/desk'
import { fmt, usdCompact, weekday } from '../../lib/num'
import { useProposals } from '../../lib/proposals'
import { sayApi, sentText, type SayAnswer } from '../../lib/say'
import { sendAccounts } from '../../lib/send'
import { Button, PressButton } from '.'
import { Dialog } from './Dialog'

// An order in words: he writes it, the server says what it comes to, and only then can he ask for it. What is missing is
// said in words and added in the same sentence, so there is one place to look.

export function SayOrder({ start, onClose }: { start: string; onClose: () => void }) {
  const { state } = useDesk()
  const proposals = useProposals()
  const accounts = sendAccounts(state ?? { desk: undefined }, proposals.data?.modes)
  const [chosen, setChosen] = useState<string | null>(null)
  const account = accounts.find((a) => a.id === chosen) ?? accounts[0]
  const [text, setText] = useState(start)
  const [read, setRead] = useState<{ of: string; answer: SayAnswer | null; error: string | null } | null>(null)
  const [reading, setReading] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const seq = useRef(0)
  const key = `${account?.id} ${text.trim()}`
  // An answer to another sentence or account is never shown beside this one.
  const now = read?.of === key ? read : null

  const ask = async () => {
    if (!account || !text.trim()) return
    const n = ++seq.current
    setReading(true)
    setDone(null)
    const r = await sayApi.read(text.trim(), account.id).then(
      (answer) => ({ of: key, answer, error: null }),
      (e: unknown) => ({ of: key, answer: null, error: e instanceof Error ? e.message : String(e) }),
    )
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

  return (
    <Dialog onClose={onClose} label="Order in words" width={560}>
      <div className="p-4 grid gap-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="m-0 text-lg font-semibold">Order in words</h2>
          <Button onClick={onClose}>Close</Button>
        </div>
        <form onSubmit={submit} className="grid gap-3">
          <label className="say-in">
            <span>What to do</span>
            <textarea
              autoFocus
              rows={2}
              maxLength={400}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
                e.preventDefault()
                void ask()
              }}
            />
          </label>
          <div className="flex flex-wrap items-center gap-3">
            {accounts.length > 1 && (
              <label className="flex items-center gap-2">
                <span className="text-text-secondary">Account</span>
                <select value={account?.id} onChange={(e) => setChosen(e.target.value)}>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <Button type="submit" disabled={reading || !text.trim() || !account}>
              {reading ? <span className="busy-label">Reading…</span> : 'Read it'}
            </Button>
          </div>
        </form>
        {!account && <p className="m-0 text-text-secondary">{proposals.data ? 'No account at the exchange is connected.' : 'Reading your accounts…'}</p>}
        {!text.trim() && account && <p className="m-0 text-text-secondary">Buy, sell, close, or move a stop. A new trade needs a stop, a target and a size or a risk. Nothing is sent when you read it.</p>}
        <div aria-live="polite">
          {now?.error && <p className="note note--warn m-0">{now.error}</p>}
          {now?.answer && !reading && <Answer a={now.answer} account={account!.label} done={done} onDone={(m) => (setDone(m), proposals.refetch())} />}
        </div>
      </div>
    </Dialog>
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
      {a.reread && <p className="m-0 text-text-secondary">Claude read it as “{a.reread}”.</p>}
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
