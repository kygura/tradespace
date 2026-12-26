// Closing a position, or moving its stop and target: what it would do first, then the button. No press sends an order.
// It asks for approval, or is only written down, and the panel says which before it is pressed.
import { useEffect, useRef, useState } from 'react'
import { ago, fmt, px } from '../../../lib/num'
import { useVisiblePoll } from '../../../lib/hooks'
import { askedText, ordersApi, widens, type Exits, type ExitsPreview } from '../../../lib/orders'
import { useBook } from '../../../lib/depth'
import { useProposals } from '../../../lib/proposals'
import { errText, type AccountMode } from '../../../lib/api'
import { take } from '../../../lib/slippage'
import { nudge, num } from '../../../lib/ticket'
import type { Side } from '../../../lib/types'
import { Button, PressButton } from '..'
import { Sheet } from '../Sheet'

/** One position on the exchange, as the panels need it. */
export interface HeldPosition {
  id: string
  account: string
  coin: string
  /** Its name on Hyperliquid, for the order book. */
  market: string
  side: Side
  stop: number | null
  target: number | null
}

const money = (x: number | null | undefined) => (x == null ? '—' : `${x < 0 ? '−' : ''}$${Math.abs(x).toFixed(2)}`)
const signed = (x: number | null | undefined) => (x == null ? '—' : `${x < 0 ? '−' : '+'}$${Math.abs(x).toFixed(2)}`)
const tone = (x: number | null | undefined) => (x == null ? '' : x < 0 ? 'text-red-text' : 'text-green-text')

/** What pressing does on this account, said before it is pressed. */
function Where({ mode, first = '\u00a0' }: { mode: AccountMode | undefined; /** What to do before there is anything to say. */ first?: string }) {
  if (!mode) return <p className="note m-0">{first}</p>
  return <p className="note m-0">{mode === 'dry' ? 'Test account: this is written down and nothing is sent.' : mode === 'approve' ? 'This account can’t close or move a stop from here yet. It is written down and nothing is sent: do it at the exchange.' : 'It waits for your OK first. Nothing is sent before you approve it.'}</p>
}

/** Close, Move stop or Move target. Its panel stands over the page beside the button, since the table it is in is only a
 * few rows high on a laptop. */
export function ManageButton({ p, what }: { p: HeldPosition; what: 'close' | 'stop' | 'target' }) {
  const [open, setOpen] = useState(false)
  const [moved, setMoved] = useState<Moved>({})
  const button = useRef<HTMLButtonElement>(null)
  const close = () => setOpen(false)
  const name = what === 'close' ? 'Close' : `Move ${what}`
  const whole = what === 'close' ? `Close the ${p.coin} ${p.side}` : `Move the ${p.coin} ${p.side}’s ${what}`
  // The row under it opens and closes on a press: one in here isn't for the row.
  return (
    <span onClick={(e) => e.stopPropagation()}>
      <Button ref={button} aria-haspopup="dialog" aria-expanded={open} aria-label={whole} onClick={() => (setMoved({}), setOpen(true))}>
        {name}
      </Button>
      <Sheet open={open} onClose={close} anchor={button} label={whole} width={440}>
        <div className="manage-sheet">
          <h2 className="panel-title">{whole}</h2>
          {what === 'close' ? <ClosePanel p={p} onClose={close} /> : <MovePanel p={p} value={moved} onChange={setMoved} only={what} onClose={close} />}
        </div>
      </Sheet>
    </span>
  )
}

const SHARES = [25, 50, 75, 100] as const

export function ClosePanel({ p, onClose }: { p: HeldPosition; onClose: () => void }) {
  const { refetch } = useProposals()
  const [share, setShare] = useState<(typeof SHARES)[number]>(100)
  const q = useVisiblePoll(() => ordersApi.closePreview(p.id, p.account, share), 15_000, [p.id, share])
  const v = q.data
  const all = share === 100
  const facts: [string, string, string?][] = [
    ['Size', v ? `${fmt(v.size, 6)} ${p.coin}` : '—'],
    ['At about', px(v?.price)],
    ['Fee', money(v?.fee)],
    ['Result after fees', signed(v?.result), tone(v?.result)],
    ['Stays open', v ? (v.stays_open > 0 ? `${fmt(v.stays_open, 6)} ${p.coin}` : 'Nothing') : '—'],
    ['Under the stop at', v ? (v.stays_open > 0 ? (v.stop == null ? 'No stop' : px(v.stop)) : 'Goes with it') : '—', v && v.stays_open > 0 && v.stop == null ? 'text-red-text' : undefined],
  ]
  return (
    <div role="group" aria-label={`Close the ${p.coin} ${p.side}`} className="manage">
      <div role="group" aria-label="How much to close" className="quarters">
        {SHARES.map((s) => (
          <button key={s} type="button" aria-pressed={s === share} onClick={() => setShare(s)}>
            {s === 100 ? 'All' : `${s}%`}
          </button>
        ))}
      </div>
      <dl className="kv kv--two">
        {facts.map(([k, x, t]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd className={t}>{x}</dd>
          </div>
        ))}
        <Slippage coin={p.market} side={p.side} size={v?.size ?? null} />
      </dl>
      {q.error && <p role="alert" className="note note--warn m-0">{v ? `These figures are from ${ago(new Date(q.readAt ?? Date.now()).toISOString())}. ` : ''}{q.error}</p>}
      {v?.blocked ? <p className="note note--warn m-0">{v.blocked}</p> : <Where mode={v?.mode} />}
      <div className="flex flex-wrap items-center gap-2">
        <PressButton
          key={share}
          tier="danger"
          waiting="Asking…"
          failed="Not asked for"
          recheck={refetch}
          disabled={!v || !!v.blocked || !!q.error}
          onPress={async (request) => {
            const r = await ordersApi.close(p.id, p.account, share, request)
            refetch()
            return askedText(r)
          }}
        >
          {all ? 'Close all of it' : `Close ${share}%`}
        </PressButton>
        <Button onClick={onClose}>Not now</Button>
      </div>
    </div>
  )
}

function Slippage({ coin, side, size }: { coin: string; side: Side; size: number | null }) {
  const book = useBook(coin, 5).data
  const out: Side = side === 'long' ? 'short' : 'long'
  const t = book && size ? take(out, [{ price: out === 'long' ? Number.MAX_SAFE_INTEGER : Number.MIN_VALUE, size }], book) : null
  return (
    <div>
      <dt>Slippage now</dt>
      <dd>{t ? `${t.thin ? 'over ' : ''}${fmt(t.pct, 3)}%, ${money(t.usd)}` : '—'}</dd>
    </div>
  )
}

export interface Moved {
  stop?: string
  target?: string
}

/** Moves the stop, the target or both. `value` is held outside when the chart moves them too. */
export function MovePanel({ p, value, onChange, onClose, only }: { p: HeldPosition; value: Moved; onChange: (v: Moved) => void; onClose: () => void; only?: 'stop' | 'target' }) {
  const { refetch } = useProposals()
  const [stop, target] = [num(value.stop ?? ''), num(value.target ?? '')]
  const x: Exits = { ...(stop && stop !== p.stop ? { stop } : {}), ...(target && target !== p.target ? { take_profit: target } : {}) }
  const wide = x.stop != null && widens(p.side, p.stop, x.stop)
  const [seen, setSeen] = useState<{ key: string; view: ExitsPreview | null; error: string | null } | null>(null)
  const key = wide || (x.stop == null && x.take_profit == null) ? '' : JSON.stringify(x)
  const seq = useRef(0)
  useEffect(() => {
    const n = ++seq.current
    if (!key) return
    const t = setTimeout(async () => {
      const [view, error] = await ordersApi.exitsPreview(p.id, p.account, JSON.parse(key) as Exits).then((v) => [v, null] as const, (e: unknown) => [null, errText(e)] as const)
      if (n === seq.current) setSeen({ key, view, error })
    }, 300)
    return () => clearTimeout(t)
  }, [key, p.id, p.account])
  const now = key && seen?.key === key ? seen : null
  const v = now?.view
  const first = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (only) first.current?.focus()
  }, [only])
  const row = (box: 'stop' | 'target', name: string, was: number | null, at: { price: number; result: number } | undefined) => (
    <div className="move-row">
      <label className="field-in">
        <span>{name}</span>
        <input
          ref={only === box ? first : undefined}
          value={value[box] ?? ''}
          onChange={(e) => onChange({ ...value, [box]: e.target.value })}
          onKeyDown={(e) => {
            const n = num(value[box] ?? '')
            if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || n == null) return
            e.preventDefault()
            onChange({ ...value, [box]: nudge(n, (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 100 : 10)) })
          }}
          inputMode="decimal"
          autoComplete="off"
          placeholder={was == null ? 'None' : px(was)}
        />
      </label>
      <span className="tabular">
        {was == null ? 'None now' : `${px(was)} now`}
        {at && (
          <>
            , <b className={tone(at.result)}>{signed(at.result)}</b> there
          </>
        )}
      </span>
    </div>
  )
  const what = [x.stop != null ? 'stop' : '', x.take_profit != null ? 'target' : ''].filter(Boolean).join(' and ')
  return (
    <div role="group" aria-label={`Move the ${p.coin} ${p.side}’s stop or target`} className="manage">
      {only !== 'target' && row('stop', 'Stop', p.stop, v?.stop)}
      {only !== 'stop' && row('target', 'Target', p.target, v?.take_profit)}
      {wide && <p role="alert" className="note note--warn m-0">A stop only gets tighter. It is at {px(p.stop)} now.</p>}
      {now?.error && <p role="alert" className="note note--warn m-0">{now.error}</p>}
      <Where mode={v?.mode} first="Type the new price to see what it would come to." />
      <div className="flex flex-wrap items-center gap-2">
        <PressButton
          key={key}
          tier="primary"
          waiting="Asking…"
          failed="Not asked for"
          recheck={refetch}
          disabled={!v}
          onPress={async (request) => {
            const r = await ordersApi.exits(p.id, p.account, x, request)
            refetch()
            return askedText(r)
          }}
        >
          {what ? `Move the ${what}` : 'Move it'}
        </PressButton>
        <Button onClick={onClose}>Leave as it is</Button>
      </div>
    </div>
  )
}
