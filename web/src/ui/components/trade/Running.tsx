// What is working without the page: orders the server works over time, the ones resting at the exchange, and what waits
// for his OK. Pausing or stopping only takes orders off, so that acts at once. Everything else asks first.
import { useHold } from '../../../lib/build'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { proprApi } from '../../../lib/api'
import { useDesk } from '../../../lib/desk'
import { useVisiblePoll, type Loaded } from '../../../lib/hooks'
import { clock, fmt, px, when } from '../../../lib/num'
import { algoState, algoWord, askedText, isOnlyStop, orderWord, ordersApi, type RestingOrder, type RunningOrder, type RunningView } from '../../../lib/orders'
import { sayApi } from '../../../lib/say'
import { useProposals } from '../../../lib/proposals'
import { num } from '../../../lib/ticket'
import { tradePath } from '../../../lib/trade'
import type { Side } from '../../../lib/types'
import { Button, EmptyBlock, ErrorBlock, PressButton, SkeletonRows, Tag } from '..'
import { Meter } from '../Meter'
import { ProposalRow } from '../Approvals'

export type Running = Loaded<RunningView>
export const useRunning = (): Running => useVisiblePoll(ordersApi.running, 30_000)
/** An older server doesn't know these: its pages still work, without the buttons. */
export const tooOld = (r: Running) => !r.data && r.status === 404
const OLD_SERVER = 'This shows once the server is updated.'

export const useNames = () => {
  const q = useVisiblePoll(() => proprApi.accounts().then((r) => r.accounts), 300_000)
  return (id: string) => q.data?.find((a) => a.id === id)?.label ?? null
}
const Side = ({ side }: { side: Side }) => <Tag tone={side === 'long' ? 'green' : 'red'}>{side === 'long' ? 'Long' : 'Short'}</Tag>

function Head({ r, what }: { r: Running; what: string }) {
  if (tooOld(r)) return <EmptyBlock label={OLD_SERVER} />
  if (!r.data) return r.error ? <ErrorBlock message={r.error} onRetry={r.refetch} /> : <SkeletonRows rows={3} />
  return (
    <>
      {r.error && <ErrorBlock since={r.readAt} message={r.error} onRetry={r.refetch} />}
      {r.data.orders == null && <p className="note note--warn m-0 px-[var(--panel-pad)] py-2">The exchange couldn’t be read, so {what} may be missing.</p>}
      {r.data.unread.length > 0 && <p className="note note--warn m-0 px-[var(--panel-pad)] py-2">{r.data.unread.length === 1 ? 'One account' : `${r.data.unread.length} accounts`} couldn’t be read, so {what} may be missing.</p>}
    </>
  )
}

export function RunningList({ running: r }: { running: Running }) {
  const proposals = useProposals()
  const nameOf = useNames()
  const waiting = (proposals.data?.items ?? []).filter((p) => p.status === 'pending')
  const algos = r.data?.algos ?? []
  const ended = r.data?.ended ?? []
  return (
    <>
      <Head r={r} what="an order" />
      {algos.length > 0 && (
        <>
          <ul className="row-list">
            {algos.map((a) => (
              <Algo key={a.id} a={a} on={r.data!.on} account={nameOf(a.account)} refetch={r.refetch} />
            ))}
          </ul>
          <p className="note m-0 px-[var(--panel-pad)] py-2">These run on the server and go on with this page closed.</p>
        </>
      )}
      {waiting.map((p) => (
        <ProposalRow key={p.id} p={p} account={nameOf(p.accountId)} first={p === waiting[0]} onChange={() => (proposals.refetch(), r.refetch())} />
      ))}
      {r.data && !algos.length && !waiting.length && <EmptyBlock label="No order is running and nothing waits for your OK." />}
      <StandingList account={nameOf} />
      {ended.length > 0 && (
        <details className="fill-from px-[var(--panel-pad)] border-t border-border py-1">
          <summary>Ended lately ({ended.length})</summary>
          <ul className="m-0 p-0 list-none grid gap-1 pb-2">
            {ended.map((a) => (
              <li key={a.id}>
                <b className="font-semibold">
                  {a.symbol} {a.side} {algoWord(a.type)}
                </b>
                , {fmt(a.filled, 6)} of {fmt(a.quantity, 6)} {a.symbol}. <span className="text-text-secondary">{a.note ?? ENDED[a.status] ?? 'Ended.'}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  )
}

/** What waits for something to happen (an order in words, "if ..., close ..."). Removing one touches nothing else. */
function StandingList({ account }: { account: (id: string) => string | null }) {
  const q = useVisiblePoll(sayApi.standing, 60_000)
  const { waiting = [], ended = [] } = q.data ?? {}
  return (
    <>
      {q.error && q.status !== 404 && <ErrorBlock since={q.readAt} message={q.error} onRetry={q.refetch} />}
      {waiting.length > 0 && (
        <ul className="row-list" aria-label="Waiting for something to happen">
          {waiting.map((s) => (
            <li key={s.id}>
              <b className="font-semibold">{s.words}</b> <span className="text-text-secondary">{account(s.account)}</span>
              <p className="m-0">When {s.when}. Nothing is sent without your OK.</p>
              <p className="m-0 text-text-secondary">
                You wrote “{s.text}”. {s.saw ? `Last seen: ${s.saw}. ` : ''}Ends {when(s.expires)}.
              </p>
              <div className="pt-1.5">
                <PressButton waiting="Removing…" failed="Not removed" recheck={q.refetch} onPress={async (request) => void (await sayApi.remove(s.id, s.account, request), q.refetch())}>
                  Remove
                </PressButton>
              </div>
            </li>
          ))}
        </ul>
      )}
      {ended.length > 0 && (
        <details className="fill-from px-[var(--panel-pad)] border-t border-border py-1">
          <summary>Instructions that ended ({ended.length})</summary>
          <ul className="m-0 p-0 list-none grid gap-1 pb-2">
            {ended.map((s) => (
              <li key={s.id}>
                <b className="font-semibold">{s.words}</b>, {when(s.ended)}. <span className="text-text-secondary">{s.why}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  )
}

const ENDED: Record<string, string> = { filled: 'Filled.', cancelled: 'Stopped by you.', error: 'Stopped by a problem.', ended: 'Its time ran out.' }

function Algo({ a, on, account, refetch }: { a: RunningOrder; on: boolean; account: string | null; refetch: () => void }) {
  const { writePlan } = useDesk()
  const navigate = useNavigate()
  const later = () => {
    refetch()
    // The server's loop acts within seconds.
    setTimeout(refetch, 4_000)
  }
  const stays = a.reduce_only ? 'What is still open stays open.' : a.filled > 0 ? `${fmt(a.filled, 6)} ${a.symbol} has filled and stays open${a.stop ? ` under the stop at ${px(a.stop)}` : ''}.` : 'Nothing has filled, so nothing stays open.'
  const paused = a.status === 'paused'
  const left = Math.max(0, a.quantity - a.filled)
  const steer = (act: 'pause' | 'resume' | 'stop') => async (request: string) => {
    const r = await ordersApi.steer(a.id, act, request)
    later()
    if (r.status === 'proposed' || r.status === 'recorded') return askedText({ status: r.status, text: r.text ?? '', note: r.note, expiresAt: r.expiresAt })
    return on ? undefined : 'Asked. The server acts on it when its order loop is back.'
  }
  return (
    <li>
      <div className="row-line">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <b className="font-semibold">{a.symbol}</b>
          <Side side={a.side} />
          <b className="font-semibold">{a.trail ? `Trailing stop${a.triggers_at != null ? ` at ${px(a.triggers_at)}` : ''}` : algoWord(a.type)}</b>
          <span className="text-text-secondary">{account}</span>
        </div>
        <span className="row-end tabular">
          {fmt(a.filled, 6)} of {fmt(a.quantity, 6)} {a.symbol}
        </span>
      </div>
      <Meter className="my-1.5" value={a.filled} max={a.quantity} tone="act" label="Filled" />
      <p className="m-0 text-text-secondary tabular">
        {[a.trail && on && a.status === 'waiting' && !a.asked_to ? 'Following the price' : algoState(a, on, (iso) => clock(Date.parse(iso))), a.average_price != null ? `average ${px(a.average_price)}` : null, a.ends_at ? `ends ${clock(Date.parse(a.ends_at))}` : null, a.reduce_only ? 'only closes' : null].filter(Boolean).join(' · ')}
      </p>
      {a.words && <p className="m-0 text-text-secondary">{a.words}</p>}
      {a.note && <p className="m-0 text-text-muted">{a.note}</p>}
      <div className="flex flex-wrap items-center gap-2 pt-1.5">
        <PressButton key={String(paused)} waiting={paused ? 'Asking…' : 'Pausing…'} failed={paused ? 'Not asked for' : 'Not paused'} recheck={refetch} disabled={!!a.asked_to && a.asked_to !== 'run' && !paused} onPress={steer(paused ? 'resume' : 'pause')}>
          {paused ? 'Go on' : 'Pause'}
        </PressButton>
        {!a.reduce_only && (
          <PressButton
            waiting="Stopping…"
            failed="Not stopped"
            recheck={refetch}
            confirm={{ ask: `Stop it and put the ${fmt(left, 6)} ${a.symbol} left in the ticket as a new draft? ${stays}`, go: 'Stop and change it' }}
            onPress={async (request) => {
              await ordersApi.steer(a.id, 'stop', request)
              later()
              writePlan({ account: 'propr', pair: a.symbol, side: a.side, ladder: [{ price: a.limit ?? null, size: left }], stop: a.stop ?? null, target: a.targets?.[0] ?? null })
              void navigate(tradePath(a.symbol), { state: { ticket: true } })
            }}
          >
            Change
          </PressButton>
        )}
        <PressButton tier="danger" waiting="Stopping…" failed="Not stopped" recheck={refetch} confirm={{ ask: `Stop it? ${stays}`, go: 'Stop it' }} onPress={steer('stop')}>
          Stop
        </PressButton>
      </div>
    </li>
  )
}

export function RestingList({ running: r }: { running: Running }) {
  const nameOf = useNames()
  const orders = r.data?.orders ?? []
  return (
    <>
      <Head r={r} what="a resting order" />
      {orders.length > 0 && (
        <ul className="row-list">
          {orders.map((o) => (
            <Resting key={`${o.account}${o.order_id}`} o={o} account={nameOf(o.account)} orders={orders} refetch={r.refetch} />
          ))}
        </ul>
      )}
      {r.data?.orders && !orders.length && <EmptyBlock label="No order is resting at the exchange." />}
    </>
  )
}

function Resting({ o, account, orders, refetch }: { o: RestingOrder; account: string | null; orders: RestingOrder[]; refetch: () => void }) {
  const { writePlan } = useDesk()
  const proposals = useProposals()
  const navigate = useNavigate()
  const [changing, setChanging] = useState(false)
  useHold(changing)
  const at = o.price ?? o.trigger
  const [to, setTo] = useState(at == null ? '' : String(at))
  const side: Side = o.position_side === 'short' ? 'short' : 'long'
  const price = num(to)
  const left = o.qty == null ? null : Math.max(0, o.qty - (o.filled ?? 0))
  const cancel = async (request: string) => {
    const a = await ordersApi.cancel(o.order_id, o.account, request)
    proposals.refetch()
    refetch()
    return a
  }
  const onlyStop = isOnlyStop(o, orders)
  // The stop and target that came with it, for the new draft.
  const own = (kind: string) => (o.group_id ? orders.find((x) => x.group_id === o.group_id && x.order_id !== o.order_id && x.type.startsWith(kind))?.trigger ?? null : null)
  return (
    <li>
      <div className="row-line">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <b className="font-semibold">{o.symbol}</b>
          <Side side={side} />
          <b className="font-semibold tabular">
            {orderWord(o.type)} {px(at)}
          </b>
          <span className="text-text-secondary">{account}</span>
        </div>
        <span className="row-end tabular">
          {o.filled ? `${fmt(o.filled, 6)} of ` : ''}
          {fmt(o.qty, 6)} {o.symbol}
        </span>
      </div>
      {changing ? (
        <div className="manage pt-2">
          <div className="move-row">
            <label className="field-in">
              <span>New price</span>
              <input autoFocus value={to} onChange={(e) => setTo(e.target.value)} inputMode="decimal" autoComplete="off" />
            </label>
            <span className="tabular">{px(at)} now</span>
          </div>
          <p className="note m-0">It leaves the book for a moment: this asks to cancel the order and puts it in the ticket as a draft at the new price. Place that when the cancel has gone through.</p>
          <div className="flex flex-wrap items-center gap-2">
            <PressButton
              tier="primary"
              waiting="Asking…"
              failed="Not asked for"
              recheck={proposals.refetch}
              disabled={!price || price === at}
              onPress={async (request) => {
                const a = await cancel(request)
                writePlan({ account: 'propr', pair: o.symbol, side, ladder: [{ price, size: left }], stop: own('stop'), target: own('take_profit') })
                void navigate(tradePath(o.symbol), { state: { ticket: true } })
                return askedText(a)
              }}
            >
              Change the price
            </PressButton>
            <Button onClick={() => setChanging(false)}>Leave as it is</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 pt-1.5">
          {!onlyStop && (
            <PressButton tier="danger" waiting="Asking…" failed="Not asked for" recheck={proposals.refetch} onPress={async (request) => askedText(await cancel(request))}>
              Cancel
            </PressButton>
          )}
          {!o.reduce_only && o.type === 'limit' && <Button onClick={() => setChanging(true)}>Change price</Button>}
          {o.reduce_only && <span className="text-text-secondary">{onlyStop ? 'The position’s only stop, so it can’t be cancelled.' : 'The way out of a position.'} Move it from Positions.</span>}
        </div>
      )}
    </li>
  )
}
