import { useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { Tag, Button, DataTable, ErrorBlock, HowToRead, PageContainer, Panel, PanelBody, PanelHeader, Segmented, SkeletonRows, StatCell, type Column } from '../components'
import { BranchCalendar } from './BranchCalendar'
import { CashOut } from './CashOut'
import { SaveButton } from './SaveButton'
import { DrawdownChart } from '../components/charts/DrawdownChart'
import { PathChart } from '../components/charts/PathChart'
import { ProjectionChart } from '../components/charts/ProjectionChart'
import { AskWait } from '../components/AskWait'
import { useAskDone } from '../../lib/asks'
import { ApiError, errText } from '../../lib/api'
import { dayText, fixed, fmt, pct, signClass, usd } from '../../lib/num'
import { prefersReducedMotion } from '../../lib/ease'
import { SIMULATE } from '../../lib/places'
import { MONTHS } from '../../lib/calendar'
import { EXAMPLES, legsText, loadThread, moveRows, pathsOf, returnPct, simChat, storeThread, type ChatTurn, type SimAnswer, type SimBranch, type SimRun } from '../../lib/sim'

// Simulate: he describes a portfolio idea in words, Claude turns it into 1-4 branches, the engine replays them on daily
// candles (src/branches/chat.ts). Each answer carries its runs: the paths side by side, then one path in full (curve
// against holding BTC and USDC, drawdown, moves, months, warnings). SAVE AS BRANCH keeps a path; nothing else writes.

const LETTERS = 'ABCD'
/** Signed percent, one decimal: +12.3%, −20.1%. */
const pct1 = (n: number) => pct(n, 1)
/** Unsigned percent for magnitudes such as volatility. */
const plain = (n: number) => `${fmt(n, 1)}%`

const COLUMNS: Column<SimBranch & { letter: string }>[] = [
  { key: 'name', label: 'Path', priority: 1, render: (b) => `${b.letter} · ${b.name}` },
  { key: 'final', label: 'Final', priority: 3, align: 'right', render: (b) => (b.result ? usd(b.result.stats.finalValue) : '—') },
  { key: 'ret', label: 'Return', priority: 1, align: 'right', render: (b) => (b.result ? <span className={signClass(returnPct(b))}>{pct1(returnPct(b))}</span> : '—'), list: 'end' },
  { key: 'dd', label: 'Deepest drop', priority: 1, align: 'right', render: (b) => (b.result ? pct1(-b.result.stats.maxDrawdownPct) : '—') },
  { key: 'vol', label: 'Moves a year', priority: 3, align: 'right', render: (b) => (b.result ? plain(b.result.stats.volPct) : '—') },
  { key: 'sharpe', label: 'Sharpe', priority: 3, align: 'right', render: (b) => (b.result ? fixed(b.result.stats.sharpe) : '—') },
  { key: 'ldd', label: 'Longest below a high', priority: 3, align: 'right', render: (b) => (b.result ? `${b.result.stats.longestDrawdownDays} days` : '—') },
  { key: 'btc', label: 'Against BTC', priority: 3, align: 'right', render: (b) => (b.result ? <span className={signClass(b.result.stats.vsBtcPct)}>{pct1(b.result.stats.vsBtcPct)}</span> : '—') },
]

function BranchDetail({ branch }: { branch: SimBranch }) {
  const r = branch.result
  const c = branch.config
  const moves = moveRows(c, r?.moves)
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1 text-sm">
        <div className="text-text-primary">
          {moves.length ? 'Start: ' : ''}
          {legsText(c.allocations)}
        </div>
        {moves.length > 0 && (
          <ol className="flex flex-col gap-1">
            {moves.map((m, i) => (
              <li key={i} className="flex flex-wrap items-baseline gap-x-2">
                <span className={`tabular ${m.filled ? 'text-text-primary' : 'text-text-muted line-through'}`}>{m.when}</span>
                {m.note && <span className="text-text-secondary">{m.note}</span>}
                <span className="text-text-primary">→ {m.holdings}</span>
                {m.valueUsd !== undefined && <span className="text-xs text-text-secondary tabular">{usd(m.valueUsd)}</span>}
                {m.window && <span className="text-xs text-text-muted">{m.window}</span>}
              </li>
            ))}
          </ol>
        )}
        <div className="text-xs text-text-secondary">
          From {dayText(c.startDate)}
          {c.endDate ? ` to ${dayText(c.endDate)}` : ' to today'} · {usd(c.initialCapitalUsd)}
          {c.cashflow && ` ${c.cashflow.amountUsd > 0 ? '+' : '−'}${usd(Math.abs(c.cashflow.amountUsd))} ${c.cashflow.every}`} · rebalance {c.rebalance} ·{' '}
          {c.costs ? `fees ${c.costs.feeBps} bps${c.costs.fundingAprPct !== undefined ? `, funding ${c.costs.fundingAprPct}% a year` : ''}` : 'no fees or funding'}
        </div>
      </div>
      {branch.error && <ErrorBlock message={branch.error} />}
      {r && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <StatCell label="A year">
              <span className={signClass(r.stats.cagrPct)}>{pct1(r.stats.cagrPct)}</span>
            </StatCell>
            <StatCell label="Moves a year">{plain(r.stats.volPct)}</StatCell>
            <StatCell label="Sharpe / Sortino">
              {fixed(r.stats.sharpe)} / {fixed(r.stats.sortino)}
            </StatCell>
            <StatCell label="Calmar">{fixed(r.stats.calmar)}</StatCell>
            <StatCell label="Longest below a high">{r.stats.longestDrawdownDays} days</StatCell>
            {c.cashflow && (
              <>
                <StatCell label="Time-weighted">
                  <span className={signClass(r.stats.twrPct ?? 0)}>{pct1(r.stats.twrPct ?? 0)}</span>
                </StatCell>
                <StatCell label="Net cash in">{usd(r.stats.netFlowUsd ?? 0)}</StatCell>
              </>
            )}
            {c.costs && (
              <>
                <StatCell label="Fees">{usd(r.stats.feesUsd ?? 0)}</StatCell>
                <StatCell label="Funding">{usd(r.stats.fundingUsd ?? 0)}</StatCell>
              </>
            )}
          </div>
          <PathChart result={r} />
          <div>
            <div className="text-xs text-text-secondary mb-1">Below its high, {pct1(-r.stats.maxDrawdownPct)} at the deepest</div>
            <DrawdownChart equity={r.equity} height={110} />
          </div>
          {r.montecarlo && c.scenario && (
            <div className="flex flex-col gap-2">
              <div className="text-xs text-text-secondary">
                Projection · {r.montecarlo.summary?.method === 'bootstrap' ? `resampling this path's own daily returns in ${c.scenario.blockDays ?? 10}-day blocks` : 'from the typed return and volatility assumptions'} ·{' '}
                {c.scenario.horizonDays}d from the end of the replay · {Math.min(c.scenario.paths, 500)} paths. A spread of outcomes, not a forecast.
              </div>
              <ProjectionChart mc={r.montecarlo} />
              {r.montecarlo.summary && (
                <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
                  <StatCell label="p10 / median / p90">
                    {usd(r.montecarlo.summary.finalP10)} / {usd(r.montecarlo.summary.finalMedian)} / {usd(r.montecarlo.summary.finalP90)}
                  </StatCell>
                  <StatCell label="Put in by then">{usd(r.montecarlo.summary.investedUsd)}</StatCell>
                  <StatCell label="Ends below that">{plain(r.montecarlo.summary.lossPct)}</StatCell>
                  {r.montecarlo.summary.targetPct !== undefined && (
                    <StatCell label={`Reaches ${usd(c.scenario.targetUsd ?? 0)}`}>{plain(r.montecarlo.summary.targetPct)}</StatCell>
                  )}
                  {r.montecarlo.summary.depletedPct !== undefined && <StatCell label="Runs out">{plain(r.montecarlo.summary.depletedPct)}</StatCell>}
                </div>
              )}
            </div>
          )}
          {r.rolling && (
            <div className="flex flex-col gap-2">
              <div className="text-xs text-text-secondary">
                Rolling starts · the same path started on {r.rolling.summary.n} past dates (every {r.rolling.stepDays}d), each held {r.rolling.windowDays}d
              </div>
              <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
                <StatCell label="Median">
                  <span className={signClass(r.rolling.summary.median)}>{pct1(r.rolling.summary.median)}</span>
                </StatCell>
                <StatCell label="Worst / best">
                  <span className={signClass(r.rolling.summary.worst)}>{pct1(r.rolling.summary.worst)}</span> / <span className={signClass(r.rolling.summary.best)}>{pct1(r.rolling.summary.best)}</span>
                </StatCell>
                <StatCell label="p10 / p90">
                  {pct1(r.rolling.summary.p10)} / {pct1(r.rolling.summary.p90)}
                </StatCell>
                <StatCell label="Made money">{plain(r.rolling.summary.positivePct)}</StatCell>
                <StatCell label="Beat BTC">{plain(r.rolling.summary.beatBtcPct)}</StatCell>
              </div>
            </div>
          )}
          {r.monthly.length > 0 && (
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs tabular">
              {r.monthly.map((m) => (
                <span key={m.month}>
                  <span className="text-text-secondary">{MONTHS[+m.month.slice(5) - 1]} {m.month.slice(0, 4)}</span> <span className={signClass(m.returnPct)}>{pct1(m.returnPct)}</span>
                </span>
              ))}
            </div>
          )}
        </>
      )}
      {branch.warnings.length > 0 && (
        <ul className="flex flex-col gap-1 text-xs text-text-secondary list-disc pl-4">
          {branch.warnings.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      )}
      {!branch.error && (
        <div>
          <SaveButton branch={branch} />
        </div>
      )}
    </div>
  )
}

function RunCard({ run }: { run: SimRun }) {
  const [pick, setPick] = useState(0)
  const rows = run.branches.map((b, i) => ({ ...b, letter: LETTERS[i]! }))
  const branch = run.branches[pick] ?? run.branches[0]!
  return (
    <Panel>
      <PanelHeader title={run.title}>
        <Tag tone="gray">Historical simulation</Tag>
      </PanelHeader>
      <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-3">
        {run.assumptions.length > 0 && (
          <ul className="flex flex-col gap-1 text-xs text-text-secondary list-disc pl-4">
            {run.assumptions.map((a, i) => (
              <li key={i}>{a}</li>
            ))}
          </ul>
        )}
        {rows.length > 1 && (
          <DataTable columns={COLUMNS} rows={rows} rowKey={(b) => b.letter} onRowClick={(b) => setPick(LETTERS.indexOf(b.letter))} isSelected={(b) => b.letter === LETTERS[pick]} />
        )}
        {rows.length > 1 && (
          <Segmented className="seg--wrap" label="path" value={pick} onChange={setPick} options={rows.map((b, i) => ({ value: i, label: b.letter, title: b.name }))} />
        )}
        {rows.length === 1 && (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <StatCell label="Final">{branch.result ? usd(branch.result.stats.finalValue) : '—'}</StatCell>
            <StatCell label="Return">{branch.result ? <span className={signClass(returnPct(branch))}>{pct1(returnPct(branch))}</span> : '—'}</StatCell>
            <StatCell label="Deepest drop">{branch.result ? pct1(-branch.result.stats.maxDrawdownPct) : '—'}</StatCell>
            <StatCell label="Against BTC">{branch.result ? <span className={signClass(branch.result.stats.vsBtcPct)}>{pct1(branch.result.stats.vsBtcPct)}</span> : '—'}</StatCell>
          </div>
        )}
        <BranchDetail key={pick} branch={branch} />
      </PanelBody>
    </Panel>
  )
}

const TABS = [
  { value: 'chat', label: 'Describe it' },
  { value: 'calendar', label: 'Calendar' },
  { value: 'cashout', label: 'Cash out' },
] as const
type View = (typeof TABS)[number]['value']

/** Simulate has three views: a portfolio in words, the calendar of one branch replayed Jan 2025 to Dec 2026, and one
 * perp trade's paper gain against what the volume would have let him cash out. */
export function Simulate() {
  const { tab } = useParams()
  const navigate = useNavigate()
  const view: View = tab === 'calendar' || tab === 'cashout' ? tab : 'chat'
  return (
    <PageContainer title="Simulate" quiet className="flex flex-col gap-[var(--gutter)]">
      <Segmented<View> label="Simulate" value={view} options={TABS} onChange={(v) => navigate(v === 'chat' ? SIMULATE : `${SIMULATE}/${v}`)} />
      {view === 'calendar' ? <BranchCalendar /> : view === 'cashout' ? <CashOut /> : <SimulateChat />}
    </PageContainer>
  )
}

function SimulateChat() {
  const [turns, setTurns] = useState<ChatTurn[]>(loadThread)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const busy = sending || !!turns.at(-1)?.ask
  const [error, setError] = useState<{ message: string; off: boolean } | null>(null)
  const end = useRef<HTMLDivElement>(null)

  useEffect(() => {
    storeThread(turns)
  }, [turns])
  // Only once something was asked: the page opens at its top.
  const asked = useRef(false)
  if (busy) asked.current = true
  useEffect(() => {
    if (asked.current) end.current?.scrollIntoView({ block: 'end', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }, [turns.length, busy])

  const waiting = turns.at(-1)?.ask
  useAskDone(waiting ? { id: waiting, state: 'running' } : null, (a) => {
    const thread = turns.map(({ ask: _, ...t }) => t)
    if (a?.state === 'done') answered(thread, a.result as SimAnswer)
    else {
      setTurns(thread)
      setError({ message: a?.error ?? 'The desk no longer has this question. Ask again.', off: false })
    }
  })
  const answered = (thread: ChatTurn[], out: SimAnswer) => setTurns([...thread, { role: 'assistant', text: out.reply, runs: out.runs, paths: pathsOf(out.runs) }])

  async function ask(thread: ChatTurn[]) {
    setSending(true)
    setError(null)
    try {
      const out = await simChat(thread)
      if ('ask' in out) setTurns([...thread.slice(0, -1), { ...thread.at(-1)!, ask: out.ask.id }])
      else answered(thread, out)
    } catch (e) {
      setError({ message: errText(e), off: e instanceof ApiError && e.status === 503 })
    } finally {
      setSending(false)
    }
  }

  function send(text = draft) {
    const q = text.trim()
    if (!q || busy) return
    // A failed question is replaced, not stacked: the thread must alternate.
    const base = turns.at(-1)?.role === 'user' ? turns.slice(0, -1) : turns
    const thread: ChatTurn[] = [...base, { role: 'user', text: q }]
    setTurns(thread)
    setDraft('')
    void ask(thread)
  }

  const pending = !busy && turns.at(-1)?.role === 'user'

  return (
    <>
      {turns.map((t, i) =>
        t.role === 'user' ? (
          <div key={i} className="self-end max-w-[85%] rounded-control border border-border px-3 py-2 text-sm text-text-primary whitespace-pre-wrap">
            {t.text}
          </div>
        ) : (
          <div key={i} className="flex flex-col gap-[var(--gutter)]">
            {(t.runs ?? []).map((r) => (
              <RunCard key={r.id} run={r} />
            ))}
            {t.text && <div className="text-sm text-text-primary whitespace-pre-wrap leading-relaxed">{t.text}</div>}
          </div>
        ),
      )}

      {busy && (
        <Panel>
          <PanelHeader title="Simulating…" />
          <PanelBody className="p-[var(--panel-pad)]">
            {waiting ? <AskWait doing="Claude is setting up the paths and running them." /> : <SkeletonRows rows={3} />}
          </PanelBody>
        </Panel>
      )}
      {error && (
        <ErrorBlock message={error.message} onRetry={pending && !error.off ? () => void ask(turns) : undefined} />
      )}
      <Panel>
        <PanelHeader title={turns.length ? 'Follow up' : 'Describe a portfolio'}>
          {turns.length > 0 && (
            <Button tier="plain" disabled={sending} onClick={() => (setTurns([]), setError(null))}>
              Start again
            </Button>
          )}
        </PanelHeader>
        <PanelBody>
          <HowToRead>
            Say it in words: starting size, coins, leverage, when you’d enter and exit. Claude turns it into paths and the desk replays them on daily candles. Funding is a flat rate, not history; perp legs
            liquidate only at 100% margin loss; there is no slippage. Follow-ups change the last paths.
          </HowToRead>
          <div className={turns.length ? 'p-[var(--panel-pad)]' : 'sim-ask'}>
            <form
              className="flex flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                send()
              }}
            >
              <textarea
                aria-label="The portfolio, in words"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault()
                    send()
                  }
                }}
                rows={turns.length ? 3 : 6}
                maxLength={4000}
                className="w-full"
                placeholder={turns.length ? 'Same but 2x, add a mid-April entry, end in September…' : 'Start with $2.5M in cash in 2025, buy the April bottom with 2-3x on BTC and ETH…'}
                disabled={busy}
              />
              <div className="flex justify-end">
                <Button tier="primary" type="submit" disabled={busy || !draft.trim()}>
                  {busy ? 'Simulating…' : 'Simulate'}
                </Button>
              </div>
            </form>
            {turns.length === 0 && (
              <section aria-label="Examples">
                <h3 className="label m-0">Or try one</h3>
                {EXAMPLES.map((e) => (
                  <button key={e} type="button" onClick={() => send(e)} disabled={busy}>
                    {e}
                  </button>
                ))}
              </section>
            )}
          </div>
        </PanelBody>
      </Panel>
      <div ref={end} />
    </>
  )
}
