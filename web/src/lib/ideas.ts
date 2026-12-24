// Today's ideas and the accounts plan, as the old desk page worked them out. Pure.
import type { Account, AcctId, Decision, FeedRegime, Idea, IdeaNarrativeTag, IdeaNarratives, LadderPlan, Preview, Run } from './types'

export interface IdeaRow {
  key: string
  idea: Idea
  at: string
  preview?: Preview
  decision?: Decision
  mode?: string
}

/** Ideas from the 24 hours before the newest run, newest first, one per coin, side and setup. */
export function todayIdeas(runs: readonly Run[]): IdeaRow[] {
  const newest = runs[0] ? Date.parse(runs[0].generated_at) : 0
  const seen = new Set<string>()
  const out: IdeaRow[] = []
  for (const run of runs) {
    if (newest - Date.parse(run.generated_at) > 24 * 3600_000) break
    const ex = run.report?.execution
    for (const i of run.report?.ideas ?? []) {
      const key = `${i.coin}|${i.side}|${i.setup}`
      if (seen.has(key)) continue
      seen.add(key)
      const match = (d: { coin: string; side: string; setup: string }) => d.coin === i.coin && d.side === i.side && d.setup === i.setup
      out.push({ key, idea: i, at: run.generated_at, preview: (ex?.previews ?? []).find(match), decision: (ex?.decisions ?? []).find(match), mode: ex?.mode })
    }
  }
  return out
}

/** The ladder's entry prices, in order; the idea's single entry when the executor planned none. */
export function ladderRungs(idea: Idea, plan?: LadderPlan): number[] {
  const rungs = (plan?.rungs ?? []).map((r) => r.px).filter((p) => Number.isFinite(p) && p > 0)
  return rungs.length ? rungs : [idea.entry]
}

/** The narrative column: the idea's overall stance, or null when no open narrative touches its coin. */
export function narrativeBadge(n: IdeaNarratives | null | undefined): { label: string; tone: 'green' | 'red' | 'gray' } | null {
  if (!n?.tags?.length) return null
  const odds = n.tags.length === 1 ? ` ${Math.round(n.tags[0]!.odds * 100)}%` : ''
  if (n.alignment === 'with') return { label: `With narrative${odds}`, tone: 'green' }
  if (n.alignment === 'against') return { label: `Against narrative${odds}`, tone: 'red' }
  return { label: n.tags.length > 1 ? 'Narratives split' : 'Narrative, no view', tone: 'gray' }
}

/** One line per narrative on the idea's detail: stance, title, odds, expected move and date, and the crowd. */
export function narrativeLine(t: IdeaNarrativeTag): string {
  const stance = t.alignment === 'with' ? 'With' : t.alignment === 'against' ? 'Against' : 'No view from'
  const move = t.expected ? `, expects ${t.expected}` : ''
  const by = t.expectedBy ? ` by ${t.expectedBy}` : ''
  const long = t.expected === 'up'
  const crowd = t.crowd === 'with' ? `. Crowd already ${long ? 'long' : 'short'} for it` : t.crowd === 'against' ? `. Crowd ${long ? 'short' : 'long'} against it` : ''
  return `${stance} “${t.title}” (${Math.round(t.odds * 100)}%${move}${by})${crowd}`
}

export const REGIME_LABEL: Record<string, string> = { range: 'Range', trend_up: 'Uptrend', trend_down: 'Downtrend', stress: 'Breaking to a new extreme', rebuilding: 'Rebuilding after an extreme', unclear: 'No clear structure' }

export function regimeTitle(r: Pick<FeedRegime, 'label' | 'zone'>): string {
  return (REGIME_LABEL[r.label] ?? r.label) + (r.label === 'range' && r.zone ? `, ${r.zone} part` : '')
}

// The plan from the accounts doc (14 Nov): each stage adds one account, paid from payouts.
export const PLAN: { buy: string; fee: number; funded: number; net: number; has: (a: Record<AcctId, Account>) => boolean }[] = [
  { buy: 'Breakout Pro $10K + Propr $10K', fee: 110, funded: 20, net: 256, has: (a) => a.breakout.size >= 10000 },
  { buy: 'Breakout Pro $50K, 90/10 split', fee: 336, funded: 70, net: 976, has: (a) => a.breakout.size >= 50000 },
  { buy: 'Propr Pro $25K', fee: 185, funded: 95, net: 1296, has: (a) => a.propr.size >= 25000 },
  { buy: 'Breakout Pro $100K, 90/10 split', fee: 654, funded: 195, net: 2736, has: (a) => a.breakout.size >= 100000 },
  { buy: 'Propr Pro $50K', fee: 355, funded: 245, net: 3376, has: (a) => a.propr.size >= 50000 },
  { buy: 'Propr Pro $100K', fee: 699, funded: 345, net: 4656, has: (a) => a.propr.size >= 100000 },
]

/** The plan stage the accounts are on, 1-based. */
export function planStage(a: Record<AcctId, Account>): number {
  return PLAN.reduce((s, p, i) => (p.has(a) ? i + 1 : s), 1)
}

/** P&L so far against a stop, in % of the account, from the room the server reports: room = stop + P&L − open risk. */
export function pnlFromRoom(roomPct: number, stopPct: number, openRiskPct: number): number {
  return Math.round((roomPct - stopPct + openRiskPct) * 100) / 100
}

/** A P&L as a share of its stop for a bipolar meter: −1 at the stop, +1 at the same distance in profit. */
export function stopLean(pnlPct: number, stopPct: number): number {
  if (!(stopPct > 0) || !Number.isFinite(pnlPct)) return 0
  return Math.max(-1, Math.min(1, pnlPct / stopPct))
}

/** The scan's one-line volatility read for a coin; null when the newest run has none. */
export function volatilityLine(runs: readonly Run[], coin: string): string | null {
  return runs[0]?.report?.dayVol?.[coin] ?? null
}
