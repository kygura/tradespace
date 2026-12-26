// Orders proposed while an account asks first. Approve asks once with what it does, then sends through the server's own checks.
import { useState, type ReactNode } from 'react'
import { proprApi, type AccountMode, type ProprChangeProposal, type ProprProposal } from '../../lib/api'
import { plainReasons } from '../../../../src/engine/words.ts'
import { ticketOf } from '../../lib/agents'
import { approveAsk } from '../../lib/approve'
import { reasonText } from '../../lib/errors'
import { useDesk } from '../../lib/desk'
import { useVisiblePoll } from '../../lib/hooks'
import { ago, fmt, px, usd, when } from '../../lib/num'
import { tradePath } from '../../lib/trade'
import { useNavigate } from 'react-router'
import { Button, PressButton } from './Button'
import { Panel, PanelHeader } from './Panel'
import { Tag } from './Tag'
import { ErrorBlock } from './state'

const PROPOSAL_STATUS: Record<ProprProposal['status'], { label: string; tone: 'gray' | 'green' | 'red' | 'amber' }> = {
  pending: { label: 'Waiting', tone: 'amber' },
  sending: { label: 'Sending', tone: 'amber' },
  placed: { label: 'Sent', tone: 'green' },
  failed: { label: 'Failed', tone: 'red' },
  refused: { label: 'Refused', tone: 'gray' },
  rejected: { label: 'Rejected', tone: 'gray' },
  expired: { label: 'Expired', tone: 'gray' },
  superseded: { label: 'Replaced', tone: 'gray' },
  unknown: { label: 'Not known', tone: 'red' },
}

/** The orders waiting for his answer, and the last few answered. */
export function Approvals({ data, error, onChange, hideEmpty = false }: { data: { modes: Record<string, AccountMode>; items: ProprProposal[] } | null; error: string | null; onChange: () => void; /** No panel when nothing waits and nothing was answered lately. */ hideEmpty?: boolean }) {
  const pending = (data?.items ?? []).filter((p) => p.status === 'pending')
  const names = useVisiblePoll(() => proprApi.accounts().then((r) => r.accounts), 300_000)
  const recent = (data?.items ?? []).filter((p) => p.status !== 'pending').slice(0, 5)
  if (hideEmpty && data && !pending.length && !recent.length) return null
  return (
    <Panel>
      <PanelHeader title="Waiting for your OK">{pending.length > 0 && <Tag tone="amber">{pending.length} waiting</Tag>}</PanelHeader>
      {!data && error && <ErrorBlock message={error} onRetry={onChange} />}
      {data && !pending.length && <p className="m-0 p-[var(--panel-pad)] text-text-muted">Nothing is waiting for you.</p>}
      {pending.map((p) => (
        <ProposalRow key={p.id} p={p} account={names.data?.find((a) => a.id === p.accountId)?.label ?? null} first={p === pending[0]} onChange={onChange} />
      ))}
      {recent.length > 0 && (
        <details className="fill-from px-[var(--panel-pad)] border-t border-border py-1">
          <summary>Answered lately ({recent.length})</summary>
          <ul className="m-0 p-0 list-none grid gap-2 pb-2">
            {recent.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <b className="font-semibold">{p.source === 'change' ? p.text : `${p.coin} ${p.side}`}</b>
                <Tag tone={PROPOSAL_STATUS[p.status].tone}>{PROPOSAL_STATUS[p.status].label}</Tag>
                <span className="text-text-secondary">{ago(p.decidedAt)}</span>
                {p.reasons.length > 0 && <span className="basis-full text-text-muted">{plainReasons(p.reasons).map((r) => reasonText(r, 'a check couldn’t be read')).join(' ')}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Panel>
  )
}

/** The order as its sender wrote it, whichever of the three sent it. */
function orderOf(p: Exclude<ProprProposal, ProprChangeProposal>) {
  if (p.source === 'agent') {
    const l = p.ladder
    return { from: p.caller.name, legs: l.rungs.map((r) => ({ px: r.px, qty: r.qty })), avg: l.avgEntry, stop: l.stop, targets: l.targets, riskUsd: l.riskUsd, riskPct: l.riskPct, rr: null, lev: l.leverage, why: p.input.reason ?? null }
  }
  if (p.source === 'engine') {
    const z = p.sized
    return { from: p.label ?? 'The engine', legs: z.legs.map((l) => ({ px: l.price, qty: l.qty })), avg: null, stop: z.stop, targets: z.targets, riskUsd: z.riskUsd, riskPct: z.riskPct, rr: z.rr, lev: z.setLeverage, why: p.intent.reason ?? null }
  }
  const l = p.plan
  return { from: 'The scan', legs: (l.rungs ?? []).map((r) => ({ px: r.px, qty: r.qty })), avg: l.avgEntry, stop: l.stop, targets: [l.target], riskUsd: l.riskUsd, riskPct: l.riskPct, rr: l.rrAvg || l.rr, lev: l.proprLeverage, why: p.setup.replace(/_/g, ' ') }
}

export function ProposalRow({ p, first, account, onChange }: { p: ProprProposal; first: boolean; account: string | null; onChange: () => void }) {
  // One answer per order: while one button waits, the other is locked too.
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null)
  const { writePlan } = useDesk()
  const navigate = useNavigate()
  const ticket = ticketOf(p)
  /** Its numbers in the ticket on Trade. The one that waits is left alone. */
  const change = () => {
    if (!ticket) return
    writePlan({ account: 'propr', ...ticket })
    navigate(tradePath(p.coin), { state: { ticket: true } })
  }
  const act = async (what: 'approve' | 'reject') => {
    setBusy(what)
    try {
      await (what === 'approve' ? proprApi.approve(p.id) : proprApi.reject(p.id))
    } finally {
      setBusy(null)
      onChange()
    }
  }
  // Asked once more with what it does, and only the second press sends.
  const buttons = (ask: string) => (
    <>
      <div className="answers">
        <PressButton tier={first ? 'primary' : 'plain'} waiting="Checking and sending…" failed="Not sent" recheck={onChange} disabled={busy === 'reject'} confirm={{ ask, go: 'Send it', keep: 'Not yet' }} onPress={() => act('approve')}>
          Approve
        </PressButton>
        <PressButton waiting="Refusing…" failed="Not refused" recheck={onChange} disabled={busy === 'approve'} onPress={() => act('reject')}>
          Refuse
        </PressButton>
        {ticket && (
          <Button disabled={busy != null} onClick={change}>
            Change it
          </Button>
        )}
      </div>
      <p className="m-0 text-xs text-text-secondary">It’s checked again when you send it. If a check fails, nothing goes out.{ticket && ' Change it opens it in the ticket, and this one waits until you refuse it.'}</p>
    </>
  )
  const meta = (from: string) => (
    <p className="m-0 text-text-secondary">
      {from}{account ? `, for ${account}` : ''}, until {when(p.expires)}
    </p>
  )
  if (p.source === 'change')
    return (
      <div className="p-[var(--panel-pad)] grid gap-2.5 border-b border-border last:border-b-0">
        <div>
          <p className="m-0 text-lg font-semibold">{p.text}</p>
          {meta('Asked for by you')}
        </div>
        {buttons(`${p.text}${account ? ` on ${account}` : ''}?`)}
      </div>
    )
  const o = orderOf(p)
  const qty = o.legs.reduce((t, l) => t + (Number(l.qty) || 0), 0)
  const facts: [string, ReactNode][] = [
    ['Size', qty ? `${fmt(qty, 6)} ${p.coin}` : '—'],
    ['Stop', <span className="text-red-text">{px(o.stop)}</span>],
    [o.targets.length > 1 ? 'Targets' : 'Target', o.targets.length ? <span className="text-green-text">{o.targets.map((t) => px(t)).join(' / ')}</span> : 'None'],
    ['If it fails', `−${usd(o.riskUsd)}, ${fmt(o.riskPct)}%`],
    ...(o.rr != null ? [['Reward to risk', fmt(o.rr)] as [string, ReactNode]] : []),
    ['Leverage', `${fmt(o.lev, 1)}x`],
  ]
  return (
    <div className="p-[var(--panel-pad)] grid gap-2.5 border-b border-border last:border-b-0">
      <div>
        <p className="m-0 text-lg font-semibold">
          {p.coin} {p.side}, {o.legs.length > 1 ? `${o.legs.length} limits from ${px(o.legs[0]?.px)} to ${px(o.legs[o.legs.length - 1]?.px)}` : `limit ${px(o.legs[0]?.px ?? o.avg)}`}
          {p.source === 'engine' && p.intent.postOnly && ', post-only'}
        </p>
        {meta(o.from)}
      </div>
      <dl className="kv kv--two">
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {o.why && <p className="m-0 text-text-muted">{o.why}</p>}
      {buttons(approveAsk({ coin: p.coin, side: p.side, qty, account, riskUsd: o.riskUsd }))}
    </div>
  )
}
