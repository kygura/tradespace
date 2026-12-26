// Under the ticket's numbers: what fills right away and at what slippage, and the same plan on the other account.
import { useEffect, useMemo, useRef, useState } from 'react'
import { plans, errText } from '../../../lib/api'
import { accountLine, accountName } from '../../../lib/accountLine'
import { useBook } from '../../../lib/depth'
import { fmt, px, usd } from '../../../lib/num'
import { take } from '../../../lib/slippage'
import { bodyOf, num, sized, type Form } from '../../../lib/ticket'
import type { AcctId, DeskState, PlanBody, PlanChecks } from '../../../lib/types'
import { SkeletonRows } from '..'

/** A limit past the price is an order that fills now. Says so, with what the live book makes of it. */
export function RightAway({ coin, form, ladder, set, onTooMuch }: { coin: string; form: Form; ladder: PlanBody['ladder']; set: (most: string) => void; onTooMuch: (over: boolean) => void }) {
  const book = useBook(coin, 5)
  const t = book.data ? take(form.side, ladder, book.data) : null
  const most = num(form.maxSlip ?? '')
  const over = t != null && most != null && t.pct > most
  useEffect(() => {
    onTooMuch(over)
    return () => onTooMuch(false)
  }, [over, onTooMuch])
  if (!t) return null
  const all = ladder.reduce((s, r) => s + r.size, 0)
  return (
    <div className="right-away">
      <p className={`note ${over ? 'note--warn' : ''}`}>
        {form.side === 'long' ? 'Above' : 'Below'} the last price, so {t.size >= all * 0.999 || t.thin ? 'it' : `${fmt(t.size, 4)} of it`} fills right away at about {px(t.avg)}.
        {t.thin && ' The order book shown is smaller than this, so it could be worse.'}
      </p>
      <div className="pair">
        <span className="slip tabular">
          Expected slippage{' '}
          <b>
            {fmt(t.pct, 3)}%, ${t.usd.toFixed(2)}
          </b>
        </span>
        <label className="field-in twin" title="Over this the button goes grey">
          <span>Most</span>
          <input value={form.maxSlip ?? ''} onChange={(e) => set(e.target.value)} inputMode="decimal" autoComplete="off" aria-label="Most slippage, percent" />
          <span>%</span>
        </label>
      </div>
      {over && <p className="note note--warn">More slippage than the {form.maxSlip}% you allow.</p>}
    </div>
  )
}

export interface Other {
  body: PlanBody
  ok: boolean
}

/** The same plan on another account: its own size from its own risk, its own room, and its own reason when refused. */
export function AlsoOn({ state, id, form, pair, startRisk, now, onReady }: { state: DeskState; id: AcctId; form: Form; pair: string; startRisk: number; now: number; onReady: (id: AcctId, other: Other | null) => void }) {
  const size = state.stats[id].size
  const body = useMemo(() => bodyOf(sized(form, size, startRisk), id, pair), [form, size, startRisk, id, pair])
  const [answer, setAnswer] = useState<{ for: PlanBody; checks: PlanChecks | null; error: string | null } | null>(null)
  const seq = useRef(0)
  const line = accountLine(state, id, now)
  useEffect(() => {
    const n = ++seq.current
    onReady(id, null)
    if (!body.ladder.length) return
    const t = setTimeout(async () => {
      const [checks, error] = await plans.check(body).then((r) => [r.checks, null] as const, (e: unknown) => [null, errText(e)] as const)
      if (n !== seq.current) return
      setAnswer({ for: body, checks, error })
      onReady(id, { body, ok: !!checks?.ok })
    }, 300)
    return () => clearTimeout(t)
  }, [body, id, onReady, state.rows])
  useEffect(() => () => onReady(id, null), [id, onReady])

  const seen = answer?.for === body ? answer : null
  const total = body.ladder.reduce((t, r) => t + r.size, 0)
  if (!total) return <p className="m-0 text-xs text-text-secondary">Its size follows once there is a stop.</p>
  if (!seen) return <SkeletonRows rows={1} />
  const loss = seen.checks?.math?.lossUsd ?? null
  return (
    <div className="also">
      <span className="tabular">
        {fmt(total, 4)} {pair}
        {loss != null && `, loses ${usd(loss)} at the stop`}
        {line.known && `, ${usd(line.leftToday)} left today`}
      </span>
      {seen.error && <p className="note note--warn">The check didn’t answer: {seen.error}</p>}
      {seen.checks && !seen.checks.ok && <p className="note note--warn">{seen.checks.blocks.join(' ')}</p>}
      {seen.checks?.ok && id === 'breakout' && <p className="m-0 text-xs text-text-secondary">Type this size in yourself at {accountName(state, id)}.</p>}
    </div>
  )
}
