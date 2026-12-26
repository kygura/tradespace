// The timing layer on the desk (docs/timing-spec.md section 5). Read only, quiet: gray badges and plain words, no
// colour alarms (docs/calm-desk-spec.md). Each panel reads once when its page opens and hides on a failure or when
// there is nothing to show.
import { useEffect, useState } from 'react'
import { Tag, DataTable, FoldPanel, HowToRead, Panel, PanelBody, PanelHeader, type Column, type Term } from '.'
import { timingApi } from '../../lib/api'
import { checkText } from '../../lib/thesis'
import { ago, fmt } from '../../lib/num'
import {
  calLabel, calibrationRows, forcedRows, pressureLine, timedSetups, topPressure, unbackedLine, verdictCalls, verdictOutcome,
  type CalGroup, type CalibrationReport, type ForcedFlow, type ForcedView, type ManualSetup, type VerdictRow,
} from '../../lib/timing'

function useOnce<T>(read: () => Promise<T>): T | null {
  const [v, setV] = useState<T | null>(null)
  useEffect(() => {
    let live = true
    read().then((x) => live && setV(x), () => undefined)
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return v
}

const share = (x: number | null) => (x == null ? '—' : `${Math.round(x * 100)}%`)

// ---- Per coin: the trapped side ----

const FORCED_COLS: Column<ForcedFlow>[] = [
  { key: 'coin', label: 'Coin', priority: 1, render: (f) => <span className="font-medium text-text-primary">{f.coin}</span> },
  { key: 'side', label: 'Trapped', priority: 1, render: (f) => (f.trappedSide === 'none' ? <span className="text-text-muted">none</span> : `${f.trappedSide}s, crowding ${fmt(f.crowding, 2)}`) },
  { key: 'pressure', label: 'Nearest pressure', priority: 2, render: (f) => <PressureList f={f} />, list: 'line' },
  { key: 'breaking', label: 'Breaking', priority: 1, render: (f) => (f.breaking ? <Evidence f={f} /> : <span className="text-text-muted">no</span>) },
]

function PressureList({ f }: { f: ForcedFlow }) {
  const top = topPressure(f)
  if (!top.length) return <span className="text-text-muted">—</span>
  return (
    <div className="flex flex-col gap-1">
      {top.map((p, i) => (
        <span key={i} className="tabular">{pressureLine(p)}</span>
      ))}
    </div>
  )
}

function Evidence({ f }: { f: ForcedFlow }) {
  return (
    <div className="flex flex-col gap-1">
      <span>
        <Tag tone="gray">breaking</Tag> <span className="text-text-muted">over {f.window}</span>
      </span>
      {f.evidence.map((e, i) => (
        <span key={i} className="text-text-secondary">{e}</span>
      ))}
    </div>
  )
}

const FORCED_TERMS: readonly Term[] = [
  ['Trapped', 'the side positioned against what forces it out: funding, its percentile, the flow, the account ratio and OI built with price. Crowding 0 to 1.'],
  ['Nearest pressure', 'up to three levels that force the trapped side out (estimated liquidations, stop pools, funding cost, OI built at a level), with the distance from the mark in 1h ATR.'],
  ['Breaking', 'the forcing has started inside the trigger window, one line per fact. Information only: it gates a setup only when the setup asks for it.'],
]

export function TrappedSidePanel() {
  const v = useOnce<ForcedView>(timingApi.forced)
  const rows = forcedRows(v)
  if (!v || !rows.length) return null
  return (
    <FoldPanel defaultOpen title="Trapped side" aside={v.at ? <span className="text-text-muted text-sm">{ago(v.at)}</span> : undefined}>
      <PanelBody>
        <DataTable columns={FORCED_COLS} rows={rows} rowKey={(f) => f.coin} />
        <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={FORCED_TERMS}>
          What the watch last measured. Who is trapped and what could force them out; it never fires anything by itself.
        </HowToRead>
      </PanelBody>
    </FoldPanel>
  )
}

// ---- Per setup: armed, triggered or stale, with the checks ----

function SetupTiming({ s }: { s: ManualSetup }) {
  const t = s.timingState
  return (
    <div className="px-[var(--panel-pad)] py-2 border-t border-border first:border-t-0 flex flex-col gap-1 text-sm">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="font-medium text-text-primary">
          {s.coin} {s.side}
        </span>
        <Tag tone="gray">{t?.state ?? 'not read yet'}</Tag>
        <span className="text-text-muted">
          {t ? `since ${ago(t.since)}` : ''}
        </span>
      </div>
      {t?.reason && <p className="m-0 text-text-secondary max-w-[110ch]">{t.reason}</p>}
      {(t?.checks ?? s.timing?.checks.map((check) => ({ check, status: 'unknown' as const, value: null, away: null })) ?? []).map((c, i) => (
        <p key={i} className="m-0 tabular text-text-secondary">
          {checkText(c.check)}: {c.status === 'supported' ? 'met' : c.status === 'contradicted' ? 'not yet' : 'unknown'}
          {c.value != null ? ` (now ${typeof c.value === 'number' ? fmt(c.value, 4) : c.value})` : ''}
          {c.away ? `, ${c.away}` : ''}
        </p>
      ))}
      {t?.forced && (
        <p className="m-0 text-text-secondary">
          Trapped {t.forced.need === 'long' ? 'shorts' : 'longs'} breaking: {t.forced.met ? 'met' : 'not yet'}
          {t.forced.evidence.length ? ` (${t.forced.evidence.join('; ')})` : ''}
        </p>
      )}
      {!t?.forced && s.timing?.forced && <p className="m-0 text-text-secondary">Waits for the trapped side to break.</p>}
      {unbackedLine(s) && <p className="m-0 text-text-muted max-w-[110ch]">Read: {unbackedLine(s)}</p>}
    </div>
  )
}

export function SetupTimingPanel() {
  const v = useOnce(timingApi.inbox)
  const rows = timedSetups(v?.items ?? [])
  if (!rows.length) return null
  return (
    <Panel>
      <PanelHeader title="Setup timing" />
      <PanelBody>
        {rows.slice(0, 12).map((s) => (
          <SetupTiming key={s.id} s={s} />
        ))}
        <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={[
          ['armed', 'the thesis is open and the price may be there, but a check or the trapped side is not yet. The desk does not ask the decider.'],
          ['triggered', 'every check met (and the trapped side breaking, when asked): the price trigger then goes to the decider as before.'],
          ['stale', 'its thesis was invalidated or closed. It never reaches the decider.'],
        ]}>
          The watch sets the state on each pass from the thesis ledger and the trapped-side map. No model sets it.
        </HowToRead>
      </PanelBody>
    </Panel>
  )
}

// ---- Calibration ----

const CAL_COLS: Column<CalGroup>[] = [
  { key: 'group', label: 'Group', priority: 1, render: (g) => <span className="text-text-primary">{calLabel(g)}</span> },
  { key: 'n', label: 'n', priority: 1, align: 'right', render: (g) => `${g.n} · ${g.clusters} d` },
  { key: 'brier', label: 'Brier / base', priority: 1, align: 'right', render: (g) => (g.brier == null ? '—' : `${fmt(g.brier, 3)} / ${fmt(g.brierBase, 3)}`) },
  { key: 'rel', label: 'Said vs hit', priority: 2, align: 'right', render: (g) => g.reliability.filter((b) => b.n).map((b) => `${share(b.predicted)}→${share(b.realized)}`).join(' · ') || '—' },
  { key: 'note', label: '', priority: 2, render: (g) => (g.insufficient ? <span className="text-text-muted">thin</span> : '') },
]

export function CalibrationPanel() {
  const r = useOnce<CalibrationReport>(timingApi.calibration)
  const rows = calibrationRows(r)
  if (!r || !rows.length) return null
  return (
    <FoldPanel title="Calibration" aside={<span className="text-text-muted text-sm">90 days</span>}>
      <PanelBody>
        <DataTable columns={CAL_COLS} rows={rows} rowKey={(g) => `${g.by}:${g.group}`} />
        <p className="m-0 px-[var(--panel-pad)] py-2 border-t border-border text-sm text-text-secondary">
          A record of the model’s guesses. It gates and sizes nothing.
        </p>
        <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={[
          ['Brier / base', 'the routine’s p_target against what happened (lower is better), next to always saying the base rate. Above the base means its numbers add nothing.'],
          ['Said vs hit', 'per band of p_target: the mean it said, then how often the target came first.'],
          ['thin', 'under 30 days with a scored call. A thin group never changes size.'],
        ]}>
          Size only shrinks, never grows: a setup and side whose Brier is worse than its base rate trades smaller, down to a quarter.
        </HowToRead>
      </PanelBody>
    </FoldPanel>
  )
}

// ---- Per verdict, in the journal ----

const OUTCOME: Record<ReturnType<typeof verdictOutcome>, string> = { target: 'Target first', kill: 'Stop first', open: 'Still open', neither: 'Neither', 'not graded': 'Not graded', 'no kill': 'No stop given' }

const CALL_COLS: Column<VerdictRow>[] = [
  { key: 'when', label: 'When', priority: 1, render: (v) => ago(v.at), list: 'end' },
  { key: 'call', label: 'Call', priority: 1, render: (v) => <span className="text-text-primary">{v.verdict === 'take' ? 'Take' : 'Watch'} the {v.coin} {v.side}</span>, list: 'head' },
  { key: 'crowd', label: 'Crowd', priority: 2, render: (v) => (v.consensus ? `${v.consensus.side}${v.againstConsensus ? ', against it' : v.againstConsensus === false ? ', with it' : ''}` : '—') },
  { key: 'p', label: 'Chance it gave', priority: 1, align: 'right', render: (v) => share(v.pTarget ?? null) },
  { key: 'out', label: 'Outcome', priority: 1, render: (v) => OUTCOME[verdictOutcome(v)] },
]

export function VerdictCallsPanel() {
  const v = useOnce(() => timingApi.verdicts(30))
  const rows = verdictCalls(v?.verdicts)
  if (!rows.length) return null
  return (
    <FoldPanel defaultOpen title="The routine’s calls">
      <PanelBody>
        <DataTable columns={CALL_COLS} rows={rows} rowKey={(x) => x.id} />
        <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={[
          ['Crowd', 'the side the routine read the crowd on, and whether the call went against it.'],
          ['Chance it gave', 'the chance it gave the target before the kill within 72 hours.'],
          ['Outcome', 'which level the 1h candles touched first; open while under 72 hours, neither when both stayed untouched.'],
        ]}>
          Take and watch calls of the last 30 days. Calibration scores them together.
        </HowToRead>
      </PanelBody>
    </FoldPanel>
  )
}
