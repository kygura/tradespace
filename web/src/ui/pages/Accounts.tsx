import { useEffect, useState } from 'react'
import { Badge, Button, EmptyBlock, FoldPanel, HowToRead, LeanBar, MetricStat, PageContainer, Panel, PanelBody, PanelHeader, type Term } from '../components'
import { api, errText } from '../../lib/api'
import { useDesk } from '../../lib/desk'
import { PACE, PLAN, paceKey, planStage, pnlFromRoom, regimeTitle, stopLean } from '../../lib/ideas'
import { ago, fmt, pct, signClass, usd, when } from '../../lib/num'
import type { Account, AcctId, AcctState, DeskState, Limits } from '../../lib/types'

// Accounts: where each account stands against its target and its stops, the $10K to $100K plan, the regime pace,
// payouts, account settings and the limits the gate enforces.

const IDS: AcctId[] = ['propr', 'breakout']
const FIRM: Record<AcctId, string> = { breakout: 'Breakout', propr: 'Propr' }
const STAGE: Record<Account['stage'], string> = { eval: 'In evaluation', passed: 'Passed, funding pending', funded: 'Funded' }
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1)

const ACCT_TERMS: readonly Term[] = [
  ['Balance', 'the account’s value: Propr’s own figure when it has been read, otherwise the size plus the journal’s closed trades.'],
  ['Progress to target', 'profit so far against the profit the plan asks for. The bar fills as it gets closer.'],
  ['Day and week P&L', 'closed P&L for the firm’s day and for the week (from Monday 00:00 UTC), in percent of the account. The bar runs from your own stop on the left to the same distance in profit on the right; the tick is zero.'],
  ['Open risk', 'what every open trade on the account loses if all their stops fill, against your cap.'],
  ['Room to daily limit', 'dollars the account can still lose today before the firm’s own daily loss limit, after open stops.'],
  ['Room to floor', 'dollars above the firm’s maximum-loss floor, after open stops.'],
]

export function Accounts({ state }: { state: DeskState }) {
  const { today, loadToday } = useDesk()
  // The pace table places the regime from the scan feed; one read when the screen opens (no polling).
  useEffect(() => {
    loadToday()
  }, [loadToday])

  const a = state.accounts
  const passed = IDS.filter((id) => a[id].stage === 'passed')
  const paid = state.payouts.reduce((t, p) => t + (Number(p.net_usd) || 0), 0)
  const stage = planStage(a)
  const next = PLAN[stage]
  const feedRegime = today?.runs[0]?.report?.regime ?? null
  const pace = paceKey(feedRegime)
  const p = state.propr

  return (
    <PageContainer className="py-3 flex flex-col gap-[var(--gutter)]">
      {/* Propr sync status */}
      <Panel>
        <div className="p-[var(--panel-pad)] flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="label">Propr sync</span>
          {!p.enabled ? (
            <span className="text-md text-text-primary">Propr isn’t connected, so its numbers below come from the journal. To connect it, set PROPR_API_KEY on the server.</span>
          ) : p.error ? (
            <span role="alert" className="text-md text-red-text">
              The last read failed: {p.error}. {p.readAt ? `Showing the read from ${ago(p.readAt)}.` : 'Showing the journal’s own numbers.'} Use Sync in the top bar to try again.
            </span>
          ) : p.readAt ? (
            <span className="text-md text-text-primary">
              Read {ago(p.readAt)} ({when(p.readAt)}). Balance, equity, positions and stops are Propr’s own; the desk only reads them.
            </span>
          ) : (
            <span className="text-md text-text-secondary">Reading Propr…</span>
          )}
        </div>
      </Panel>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-[var(--gutter)] items-start">
        {IDS.map((id) => (
          <AccountCard key={id} s={state.stats[id]} acct={a[id]} limits={state.limits} />
        ))}
      </div>
      <Panel>
        <HowToRead className="p-[var(--panel-pad)]" terms={ACCT_TERMS}>
          Each account against the firm’s rules and your own stops. The gate uses these same numbers to say GO or BLOCK.
        </HowToRead>
      </Panel>

      {/* Where you are + plan */}
      <Panel>
        <PanelHeader title="$10K to $100K on both firms" />
        <PanelBody>
          <p className="m-0 px-[var(--panel-pad)] pt-3 text-md text-text-primary">
            {passed.length
              ? passed.map((id) => `${FIRM[id]} ${cap(a[id].plan)} ${usd(a[id].size)} passed its evaluation; funding waits on your KYC and the agreement.`).join(' ')
              : IDS.every((id) => a[id].stage === 'funded')
                ? 'Both accounts are funded.'
                : 'Evaluations under way.'}
          </p>
          <div className="grid grid-cols-2 md:grid-cols-4">
            {IDS.map((id) => (
              <MetricStat key={id} label={FIRM[id]} value={usd(a[id].size)} delta={`${cap(a[id].plan)} · ${STAGE[a[id].stage].toLowerCase()} · ${a[id].split}% split`} />
            ))}
            <MetricStat label="Paid out so far" value={usd(paid)} />
            <MetricStat label="Plan stage" value={`${stage} of ${PLAN.length}`} delta={next ? `next: ${next.buy}` : 'plan complete'} />
          </div>
          <p className="m-0 px-[var(--panel-pad)] pb-2 text-sm text-text-muted max-w-[100ch]">
            Each rung after the first is paid from payouts, never savings. Funded accounts keep running, so capital stacks. The long run: max out both
            firms, about $400K funded.
          </p>
          <div className="table-scroll">
            <table className="dt w-full text-sm tabular border-collapse">
              <thead>
                <tr className="border-b border-border">
                  <th className="px-2 py-1.5 label text-left">Stage</th>
                  <th className="px-2 py-1.5 label text-left">Buy</th>
                  <th className="px-2 py-1.5 label text-right">Fee</th>
                  <th className="px-2 py-1.5 label text-right">Funded total</th>
                  <th className="px-2 py-1.5 label text-right">Net a month at 1.6%</th>
                </tr>
              </thead>
              <tbody>
                {PLAN.map((row, i) => {
                  const here = i + 1 === stage
                  const done = i + 1 < stage
                  return (
                    <tr key={row.buy} className={`border-b border-border-subtle ${here ? 'bg-green-bg' : ''}`} style={{ height: 'var(--row-h)' }} aria-current={here ? 'step' : undefined}>
                      <td className={`px-2 text-left ${done ? 'text-text-secondary' : ''}`}>
                        {i + 1}
                        {here ? ' · now' : done ? ' · done' : ''}
                      </td>
                      <td className={`px-2 text-left ${done ? 'text-text-secondary' : ''}`}>{row.buy}</td>
                      <td className={`px-2 text-right ${done ? 'text-text-secondary' : ''}`}>{usd(row.fee)}</td>
                      <td className={`px-2 text-right ${done ? 'text-text-secondary' : ''}`}>${row.funded}K</td>
                      <td className={`px-2 text-right ${done ? 'text-text-secondary' : ''}`}>{usd(row.net)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <div className="p-[var(--panel-pad)] flex flex-col gap-2 text-sm">
            <p className="m-0 text-text-primary">
              {next
                ? `Stage ${stage + 1} (${next.buy}) is due once unspent payouts reach ${usd(next.fee * 2)}, twice its ${usd(next.fee)} fee. Paid out so far: ${usd(paid)}.`
                : 'Every rung is bought. Next is topping both firms up to their caps.'}
            </p>
            <span className="label">Moving up</span>
            <ul className="m-0 pl-5 list-disc text-text-muted">
              <li>Buy the next rung only when unspent payouts cover twice its fee.</li>
              <li>A failed evaluation is retried once at the same rung, from payouts, before moving on.</li>
              <li>A breached funded account is rebought at the same size before the next rung.</li>
              <li>Propr rungs go ahead only while its reserve holds and payouts aren’t capped; otherwise that money goes to the next Breakout rung.</li>
              <li>Use the cheaper routes below on every purchase.</li>
            </ul>
          </div>
        </PanelBody>
      </Panel>

      {/* Regime and pace */}
      <Panel>
        <PanelHeader title="Regime and pace" />
        <PanelBody>
          <p className="m-0 px-[var(--panel-pad)] py-2 text-sm text-text-muted">
            {feedRegime
              ? `Now: ${regimeTitle(feedRegime)}${pace ? '' : ' (no row for it; trade smaller and only the cleanest extremes)'}.`
              : state.regime
                ? `Now: ${state.regime.headline}`
                : 'The regime hasn’t been read yet, so no row is marked.'}
          </p>
          <div className="table-scroll">
            <table className="dt w-full text-sm border-collapse" style={{ minWidth: 760 }}>
              <thead>
                <tr className="border-b border-border">
                  {['Regime', 'Evaluations', 'Propr leverage', 'Breakout', 'Higher-timeframe exposure'].map((h) => (
                    <th key={h} className="px-2 py-1.5 label text-left">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {PACE.map((row) => (
                  <tr key={row.key} className={`border-b border-border-subtle align-top ${row.key === pace ? 'bg-green-bg' : ''}`} aria-current={row.key === pace ? 'true' : undefined}>
                    <td className="px-2 py-1.5 font-medium text-text-primary">
                      {row.regime}
                      {row.key === pace ? ' · now' : ''}
                    </td>
                    <td className="px-2 py-1.5">{row.evals}</td>
                    <td className="px-2 py-1.5">{row.propr}</td>
                    <td className="px-2 py-1.5">{row.breakout}</td>
                    <td className="px-2 py-1.5">{row.htf}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="m-0 p-[var(--panel-pad)] text-sm text-text-muted max-w-[100ch]">
            Pace: Propr passes at about 60 trades, Breakout at about 110. At about 20 trades a month that’s 3 months on Propr and 5 to 6 on Breakout.
            The lever is more range-low trades a month, not more risk.
          </p>
        </PanelBody>
      </Panel>

      {/* Budget route */}
      <FoldPanel title="Budget route">
        <div className="table-scroll">
          <table className="dt w-full text-sm tabular border-collapse" style={{ minWidth: 640 }}>
            <thead>
              <tr className="border-b border-border">
                <th className="px-2 py-1.5 label text-left">Pair</th>
                <th className="px-2 py-1.5 label text-right">Fee</th>
                <th className="px-2 py-1.5 label text-right">Funded</th>
                <th className="px-2 py-1.5 label text-left">Why</th>
              </tr>
            </thead>
            <tbody>
              {[
                ['Breakout Pro $10K + Propr Pro $10K', '$150', '$20K', 'The pick: same rules on both (12% target, 5% floor)', true],
                ['Breakout Pro $25K + Propr Pro $5K', '$195', '$30K', 'Best value per dollar at $200', false],
                ['Breakout Pro $10K + Propr Turbo $10K', '$115', '$20K', 'Cheapest; Propr side fragile (3% floor)', false],
              ].map(([pair, fee, funded, why, pick]) => (
                <tr key={String(pair)} className={`border-b border-border-subtle ${pick ? 'bg-green-bg' : ''}`} style={{ height: 'var(--row-h)' }}>
                  <td className="px-2 text-left">{pair}</td>
                  <td className="px-2 text-right">{fee}</td>
                  <td className="px-2 text-right">{funded}</td>
                  <td className="px-2 text-left">{why}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="p-[var(--panel-pad)] flex flex-col gap-2 text-sm">
          <span className="label">Cheaper routes</span>
          <ul className="m-0 pl-5 list-disc text-text-muted">
            <li>Breakout’s 5% first-order code, on base fees.</li>
            <li>Propr 10% through Voltrade Proof of Trader, until 30 Nov.</li>
            <li>Breakout Spark waitlist.</li>
            <li>Propr code drops of 20–25% every few weeks.</li>
          </ul>
        </div>
      </FoldPanel>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-[var(--gutter)] items-start">
        <Payouts state={state} />
        <Panel>
          <PanelHeader title="Account settings" />
          <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-4">
            {IDS.map((id) => (
              <AccountForm key={id} id={id} acct={a[id]} />
            ))}
          </PanelBody>
        </Panel>
      </div>

      <LimitsPanel state={state} />
    </PageContainer>
  )
}

// ---------- one account ----------

function Meter({ label, pnl, stop, note }: { label: string; pnl: number; stop: number; note: string }) {
  return (
    <div className="flex flex-col gap-1 p-3 min-w-0">
      <span className="label">{label}</span>
      <div className="flex items-center gap-2">
        <span className={`text-md tabular shrink-0 ${signClass(pnl)}`}>{pct(pnl)}</span>
        <LeanBar lean={stopLean(pnl, stop)} width="auto" className="!shrink flex-1 min-w-0" />
      </div>
      <span className="text-xs text-text-secondary tabular">{note}</span>
    </div>
  )
}

function AccountCard({ s, acct, limits }: { s: AcctState; acct: Account; limits: Limits }) {
  const prog = s.target_usd > 0 ? Math.max(0, Math.min(1, s.progress_usd / s.target_usd)) : 0
  const dayPnl = pnlFromRoom(s.own_day_room, limits.dayLossPct, s.open_risk)
  const weekPnl = pnlFromRoom(s.week_room, limits.weekLossPct, s.open_risk)
  return (
    <Panel>
      <PanelHeader title={s.firm}>
        <Badge tone={acct.stage === 'funded' ? 'green' : acct.stage === 'passed' ? 'info' : 'gray'}>{STAGE[acct.stage]}</Badge>
        <Badge tone="gray">{s.source === 'propr' ? 'Live from Propr' : 'From the journal'}</Badge>
      </PanelHeader>
      <PanelBody>
        <div className="grid grid-cols-2 md:grid-cols-3">
          <MetricStat label="Balance" value={usd(s.balance_usd)} delta={pct(s.bal_pct)} deltaPositive={s.bal_pct === 0 ? null : s.bal_pct > 0} />
          <MetricStat label={`Target ${s.tgt}%`} value={usd(s.progress_usd)} delta={`of ${usd(s.target_usd)} · ${fmt(prog * 100, 0)}% of the way`} />
          <MetricStat label="Plan" value={`${usd(s.size)} ${cap(s.plan)}`} delta={`${acct.split}% split · ${s.dd}% floor`} />
        </div>
        <div className="px-3 pb-3">
          <div className="progress" role="progressbar" aria-label={`Progress to the ${s.tgt}% target`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(prog * 100)}>
            <i style={{ width: `${(prog * 100).toFixed(1)}%` }} />
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 border-t border-border">
          <Meter label={`Day P&L against your −${limits.dayLossPct}% stop`} pnl={dayPnl} stop={limits.dayLossPct} note={`${fmt(s.own_day_room)}% room · ${s.today_losses} of ${limits.dayLosses} losses today`} />
          <Meter label={`Week P&L against your −${limits.weekLossPct}% stop`} pnl={weekPnl} stop={limits.weekLossPct} note={`${fmt(s.week_room)}% room`} />
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 border-t border-border">
          <MetricStat label="Open risk" value={`${fmt(s.open_risk)}%`} delta={`cap ${limits.openRisk}%`} deltaPositive={s.open_risk > limits.openRisk ? false : null} />
          <MetricStat label="Room to daily limit" value={usd(s.daily_room_usd)} delta="firm’s 3% a day" />
          <MetricStat label={`Room to the ${s.dd}% floor`} value={usd(s.floor_room_usd)} delta={`floor at ${usd(s.floor_usd)}`} />
        </div>
        {(s.unprotected.length > 0 || s.halved) && (
          <div className="px-3 py-2 border-t border-border flex flex-col gap-1 text-sm text-red-text" role="alert">
            {s.unprotected.length > 0 && <span>No stop on {s.unprotected.join(', ')}.</span>}
            {s.halved && <span>Down 4% or more: risk caps are halved.</span>}
          </div>
        )}
      </PanelBody>
    </Panel>
  )
}

// ---------- payouts ----------

function Payouts({ state }: { state: DeskState }) {
  const { setState } = useDesk()
  const [account, setAccount] = useState<AcctId>('breakout')
  const [net, setNet] = useState('')
  const [date, setDate] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (fn: () => Promise<{ state: DeskState }>, after?: () => void) => {
    setBusy(true)
    setError(null)
    try {
      setState((await fn()).state)
      after?.()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Panel>
      <PanelHeader title="Payouts" />
      <PanelBody>
        <form
          className="p-[var(--panel-pad)] flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void run(() => api('/api/payouts', { body: { account, net_usd: net, date: date || undefined } }), () => setNet(''))
          }}
        >
          <div className="field-grid">
            <label className="field">
              <span className="label">Account</span>
              <select value={account} onChange={(e) => setAccount(e.target.value as AcctId)}>
                <option value="breakout">Breakout</option>
                <option value="propr">Propr</option>
              </select>
            </label>
            <label className="field">
              <span className="label">Net USD received</span>
              <input value={net} onChange={(e) => setNet(e.target.value)} inputMode="decimal" required />
            </label>
            <label className="field">
              <span className="label">Date (empty = today)</span>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button tier="neutral" type="submit" disabled={busy || !net.trim()}>
              Add payout
            </Button>
            {error && (
              <span role="alert" className="text-sm text-red-text">
                {error}
              </span>
            )}
          </div>
        </form>
        {state.payouts.length === 0 ? (
          <EmptyBlock label="No payouts yet. Add one when a firm pays you; the plan above counts them." />
        ) : (
          <div className="table-scroll">
            <table className="dt w-full text-sm tabular border-collapse">
              <tbody>
                {state.payouts.map((p) => (
                  <tr key={p.id} className="border-t border-border-subtle" style={{ height: 'var(--row-h)' }}>
                    <td className="px-2 text-left">{p.date.slice(0, 10)}</td>
                    <td className="px-2 text-left">{FIRM[p.account]}</td>
                    <td className="px-2 text-right">{usd(p.net_usd)}</td>
                    <td className="px-2 text-right">
                      <button type="button" className="link-btn" disabled={busy} onClick={() => void run(() => api(`/api/payouts/${p.id}`, { method: 'DELETE' }))}>
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </PanelBody>
    </Panel>
  )
}

// ---------- account settings ----------

function AccountForm({ id, acct }: { id: AcctId; acct: Account }) {
  const { setState } = useDesk()
  const [form, setForm] = useState({ size: String(acct.size), plan: acct.plan, split: String(acct.split), stage: acct.stage })
  const [dirty, setDirty] = useState(false)
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!dirty) setForm({ size: String(acct.size), plan: acct.plan, split: String(acct.split), stage: acct.stage })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [acct.size, acct.plan, acct.split, acct.stage])
  const edit = (patch: Partial<typeof form>) => {
    setForm((f) => ({ ...f, ...patch }))
    setDirty(true)
    setStatus(null)
  }
  const save = async () => {
    setBusy(true)
    try {
      const res = await api<{ state: DeskState }>(`/api/accounts/${id}`, { method: 'PUT', body: form })
      setDirty(false)
      setState(res.state)
      const now = res.state.accounts[id]
      // The server keeps the old value when one is out of range, so say so rather than "Saved".
      const kept = String(now.size) !== form.size.trim() || String(now.split) !== form.split.trim()
      setForm({ size: String(now.size), plan: now.plan, split: String(now.split), stage: now.stage })
      setStatus(kept ? { text: 'Saved, but size must be $1,000 to $500,000 and split 50 to 100; the out-of-range value was left as it was.', error: true } : { text: 'Saved.' })
    } catch (e) {
      setStatus({ text: `Not saved: ${errText(e)}`, error: true })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <span className="text-md font-medium text-text-primary">{FIRM[id]}</span>
      <div className="field-grid">
        <label className="field">
          <span className="label">Size $</span>
          <input value={form.size} onChange={(e) => edit({ size: e.target.value })} inputMode="numeric" />
        </label>
        <label className="field">
          <span className="label">Plan</span>
          <select value={form.plan} onChange={(e) => edit({ plan: e.target.value as Account['plan'] })}>
            <option value="classic">Classic</option>
            <option value="pro">Pro</option>
            <option value="turbo">Turbo</option>
          </select>
        </label>
        <label className="field">
          <span className="label">Split %</span>
          <input value={form.split} onChange={(e) => edit({ split: e.target.value })} inputMode="numeric" />
        </label>
        <label className="field">
          <span className="label">Stage</span>
          <select value={form.stage} onChange={(e) => edit({ stage: e.target.value as Account['stage'] })}>
            <option value="eval">Evaluation</option>
            <option value="passed">Passed, funding pending</option>
            <option value="funded">Funded</option>
          </select>
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button tier="ghost" onClick={save} disabled={busy}>
          Save {FIRM[id]}
        </Button>
        <span aria-live="polite" className={`text-sm ${status?.error ? 'text-red-text' : 'text-text-secondary'}`}>
          {status?.text}
        </span>
      </div>
    </div>
  )
}

// ---------- limits ----------

const LIMIT_FIELDS: { key: Exclude<keyof Limits, 'oneAlt'>; label: string; mode: 'decimal' | 'numeric' }[] = [
  { key: 'riskBreakout', label: 'Risk Breakout %', mode: 'decimal' },
  { key: 'riskPropr', label: 'Risk Propr %', mode: 'decimal' },
  { key: 'openRisk', label: 'Open risk %', mode: 'decimal' },
  { key: 'dayLossPct', label: 'Day stop %', mode: 'decimal' },
  { key: 'dayLosses', label: 'Losses a day', mode: 'numeric' },
  { key: 'weekLossPct', label: 'Week stop %', mode: 'decimal' },
  { key: 'minRR', label: 'Min R:R', mode: 'decimal' },
  { key: 'cooldownMin', label: 'Cooldown min', mode: 'numeric' },
]

function LimitsPanel({ state }: { state: DeskState }) {
  const { setState } = useDesk()
  const fromLimits = (l: Limits) => ({ nums: Object.fromEntries(LIMIT_FIELDS.map((f) => [f.key, String(l[f.key])])) as Record<string, string>, oneAlt: l.oneAlt })
  // The form shows what he asked for: the pending (looser) values when a change is waiting its 24 hours.
  const shown = state.pending?.limits ?? state.limits
  const [form, setForm] = useState(() => fromLimits(shown))
  const [dirty, setDirty] = useState(false)
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const key = JSON.stringify(shown)
  useEffect(() => {
    if (!dirty) setForm(fromLimits(shown))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const edit = (patch: Partial<typeof form>) => {
    setForm((f) => ({ ...f, ...patch }))
    setDirty(true)
    setStatus(null)
  }
  const save = async () => {
    setBusy(true)
    try {
      const res = await api<{ applied: 'now' | 'in 24h'; state: DeskState }>('/api/limits', { method: 'PUT', body: { ...form.nums, oneAlt: form.oneAlt } })
      setDirty(false)
      setState(res.state)
      setStatus({ text: res.applied === 'now' ? 'Saved. In force now.' : `Tighter values apply now; the looser ones from ${when(res.state.pending?.effectiveAt)}.` })
    } catch (e) {
      setStatus({ text: `Not saved: ${errText(e)}`, error: true })
    } finally {
      setBusy(false)
    }
  }
  const pend = state.pending
  const changed = pend ? LIMIT_FIELDS.filter((f) => pend.limits[f.key] !== state.limits[f.key]) : []
  return (
    <Panel>
      <PanelHeader title="Limits: what blocks a trade">{pend && <Badge tone="amber">Looser limits pending</Badge>}</PanelHeader>
      <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-3">
        <ul className="m-0 pl-5 list-disc text-md text-text-primary">
          {state.rules.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
        {pend && (
          <div className="px-3 py-2 text-sm bg-amber-bg rounded-control text-text-primary" role="status">
            <span className="text-amber font-medium">Pending: </span>
            looser limits take effect {when(pend.effectiveAt)}. Until then the rules above are in force.
            {changed.length > 0 && (
              <span className="tabular">
                {' '}
                {changed.map((f) => `${f.label} ${state.limits[f.key]} → ${pend.limits[f.key]}`).join(' · ')}
                {pend.limits.oneAlt !== state.limits.oneAlt ? ` · One alt at a time ${state.limits.oneAlt ? 'on → off' : 'off → on'}` : ''}
              </span>
            )}
          </div>
        )}
        <p className="m-0 text-sm text-text-muted">Tighter values apply at once. Anything looser waits 24 hours, so a limit can’t be talked down in the heat of a trade.</p>
        <div className="field-grid">
          {LIMIT_FIELDS.map((f) => (
            <label key={f.key} className="field">
              <span className="label">{f.label}</span>
              <input inputMode={f.mode} value={form.nums[f.key] ?? ''} onChange={(e) => edit({ nums: { ...form.nums, [f.key]: e.target.value } })} />
            </label>
          ))}
        </div>
        <label className="inline-flex items-center gap-2 text-md">
          <input type="checkbox" checked={form.oneAlt} onChange={(e) => edit({ oneAlt: e.target.checked })} /> One alt at a time
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <Button tier="neutral" onClick={save} disabled={busy}>
            Save limits
          </Button>
          <span aria-live="polite" className={`text-sm ${status?.error ? 'text-red-text' : 'text-text-secondary'}`}>
            {status?.text}
          </span>
        </div>
      </PanelBody>
    </Panel>
  )
}
