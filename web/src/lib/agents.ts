import type { AgentKeyView, AgentScope, KeyLimits, KeyResult, ProprProposal } from './api'
import { dayText, fmt, usdSigned } from './num'

// The words and the small sums of the Agents page.

/** What a new key may do, as three plain choices. A key that trades holds nothing else (src/core/auth.ts checkScopes). */
export type Kind = 'read' | 'plans' | 'trade'
export const KINDS: Record<Kind, { label: string; does: string; scopes: AgentScope[] }> = {
  read: { label: 'Read', does: 'It reads your journal, accounts, positions and orders. It changes nothing.', scopes: ['journal:read', 'trade:read'] },
  plans: { label: 'Write tickets', does: 'It also writes in your journal and hands in tickets. What a ticket may do is up to the account’s mode.', scopes: ['journal:read', 'journal:write', 'trade:read'] },
  trade: { label: 'Trade', does: 'It asks for orders on one account. The account’s mode decides if you approve each one, and every check still runs.', scopes: ['trade:read', 'trade:execute'] },
}

/** "Reads the journal and the accounts, and places orders". */
export function mayDo(scopes: readonly AgentScope[]): string {
  const reads = [scopes.includes('journal:read') && 'the journal', scopes.includes('trade:read') && 'the accounts'].filter(Boolean).join(' and ')
  const does = [reads && `reads ${reads}`, scopes.includes('journal:write') && 'writes tickets and notes', scopes.includes('trade:execute') && 'places orders'].filter(Boolean).join(', and ')
  return does ? does.charAt(0).toUpperCase() + does.slice(1) : 'Does nothing'
}
/** Whether limits on a trade mean anything for this key. */
export const canAct = (k: Pick<AgentKeyView, 'scopes'>) => k.scopes.includes('trade:execute') || k.scopes.includes('journal:write')

/** Past its last day (UTC): it opens nothing more. */
export const isOver = (l: KeyLimits | undefined, now = Date.now()) => l?.until != null && now >= Date.parse(l.until) + 86_400_000

/** "Only BTC and ETH, up to 0.25% at risk, 3 entries a day", or null without any. */
export function limitsText(l: KeyLimits | undefined): string | null {
  if (!l) return null
  const said = [
    l.coins?.length ? `only ${l.coins.length < 2 ? l.coins[0] : `${l.coins.slice(0, -1).join(', ')} and ${l.coins.at(-1)}`}` : null,
    l.maxRiskPct != null ? `up to ${fmt(l.maxRiskPct)}% at risk on a trade` : null,
    l.entriesPerDay != null ? (l.entriesPerDay === 0 ? 'no new trades' : `${l.entriesPerDay} ${l.entriesPerDay === 1 ? 'entry' : 'entries'} a day`) : null,
    l.lossUsd != null ? `may lose $${fmt(l.lossUsd)} in all` : null,
    l.until ? `new trades until ${dayText(l.until)}` : null,
  ].filter((x): x is string => x != null)
  if (!said.length) return null
  const text = said.join(', ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** "7 closed trades, -$12.40 after fees, 1 open, 1 not attributed". */
export function resultText(r: KeyResult): string {
  return [
    `${r.closed} closed ${r.closed === 1 ? 'trade' : 'trades'}`,
    r.closed || r.net ? `${usdSigned(r.net)} after fees` : null,
    r.open ? `${r.open} open` : null,
    r.untied ? `${r.untied} not attributed` : null,
  ].filter((x) => x != null).join(', ')
}

export type LimitsForm = { coins: string; risk: string; entries: string; until: string; loss: string }
export const limitsForm = (l: KeyLimits | undefined): LimitsForm => ({ coins: (l?.coins ?? []).join(', '), risk: l?.maxRiskPct == null ? '' : String(l.maxRiskPct), entries: l?.entriesPerDay == null ? '' : String(l.entriesPerDay), until: l?.until ?? '', loss: l?.lossUsd == null ? '' : String(l.lossUsd) })
/** The form as the server takes it; an empty box is no limit. */
export const limitsBody = (f: LimitsForm): KeyLimits => ({
  ...(f.coins.trim() ? { coins: f.coins.split(/[\s,;]+/).map((c) => c.trim().toUpperCase()).filter(Boolean) } : {}),
  ...(f.risk.trim() ? { maxRiskPct: Number(f.risk.replace(',', '.').replace('%', '')) } : {}),
  ...(f.entries.trim() ? { entriesPerDay: Number(f.entries) } : {}),
  ...(f.until ? { until: f.until } : {}),
  ...(f.loss.trim() ? { lossUsd: Number(f.loss.replace(/[$,\s]/g, '')) } : {}),
})
/** What is wrong with the form, or null. */
export function limitsWrong(f: LimitsForm): string | null {
  const b = limitsBody(f)
  if (b.coins?.some((c) => !/^[A-Z0-9:]{1,20}$/.test(c))) return 'Write the coins like BTC, ETH.'
  if (b.maxRiskPct != null && !(b.maxRiskPct > 0 && b.maxRiskPct <= 10)) return 'The most at risk is above 0 and up to 10%.'
  if (b.entriesPerDay != null && !(Number.isInteger(b.entriesPerDay) && b.entriesPerDay >= 0 && b.entriesPerDay <= 50)) return 'Entries a day is a whole number from 0 to 50.'
  if (b.lossUsd != null && !(b.lossUsd > 0 && b.lossUsd <= 1_000_000)) return 'The most it may lose is an amount in dollars above 0.'
  if (isOver(b)) return 'The last day is today or later.'
  return null
}

/** "Today", "Yesterday" or the day, for the headings of a list by time. */
export function dayOf(iso: string, now = Date.now()): string {
  const d = new Date(iso)
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86_400_000)
  return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : d.toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'long' })
}

/** An order that waits, as the numbers of a ticket, for "Change it". A change to an open position has none. */
export function ticketOf(p: ProprProposal): { pair: string; side: 'long' | 'short'; ladder: { price: number; size: number | null }[]; stop: number; target: number | null; note: string } | null {
  if (p.source === 'change') return null
  const [legs, stop, target, why] =
    p.source === 'agent'
      ? [p.ladder.rungs.map((r) => [r.px, r.qty] as const), p.ladder.stop, p.ladder.targets[0], p.input.reason]
      : p.source === 'engine'
        ? [p.sized.legs.map((l) => [l.price, l.qty] as const), p.sized.stop, p.sized.targets[0], p.intent.reason]
        : [(p.plan.rungs ?? []).map((r) => [r.px, r.qty] as const), p.plan.stop, p.plan.target, p.setup.replace(/_/g, ' ')]
  return { pair: p.coin, side: p.side as 'long' | 'short', ladder: legs.map(([price, size]) => ({ price: Number(price), size: Number(size) || null })), stop: Number(stop), target: target == null ? null : Number(target), note: (why ?? '').slice(0, 200), ...(p.source === 'engine' && p.intent.postOnly ? { postOnly: true } : {}) }
}
