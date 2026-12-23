import { useEffect, useState } from 'react'
import { Badge, Button, EmptyBlock, FoldPanel, HowToRead, LeanBar, MetricStat, PageContainer, Panel, PanelBody, PanelHeader, Reveal, SetupsLog, type Term } from '../components'
import { api, errText } from '../../lib/api'
import { useDesk } from '../../lib/desk'
import { PLAN, planStage, pnlFromRoom, stopLean } from '../../lib/ideas'
import { shortPropr } from '../../lib/accounts'
import { ago, fmt, pct, signClass, usd, when } from '../../lib/num'
import type { Account, AcctId, AcctState, DeskBalance, DeskState, Limits } from '../../lib/types'

// Accounts: each desk account's balance from the desk ledger (the one home for balances), then where each firm stands
// against its target and its stops in the journal's own estimate (legacy), the $10K to $100K plan, payouts and the
// limits the gate enforces. Each firm's size, plan, split, stage and firm rules are edited on its card.

const IDS: AcctId[] = ['propr', 'breakout']
const FIRM: Record<AcctId, string> = { breakout: 'Breakout', propr: 'Propr' }
const STAGE: Record<Account['stage'], string> = { eval: 'In evaluation', passed: 'Passed, funding pending', funded: 'Funded' }
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1)

const ACCT_TERMS: readonly Term[] = [
  ['Desk balance', 'each account’s value as the desk ledger holds it, the one home for balances. Before the desk writes its ledger: the owner’s last dashboard read, else the starting size. The line under it says which.'],
  ['Balance (journal)', 'the firm card’s own estimate, kept as legacy: Propr’s own figure when it has been read, otherwise the size plus the journal’s closed trades.'],
  ['Progress to target', 'profit so far against the profit the plan asks for. The bar fills as it gets closer.'],
  ['Day and week P&L', 'closed P&L for the firm’s day and for the week (from Monday 00:00 UTC), in percent of the account. The bar runs from your own stop on the left to the same distance in profit on the right; the tick is zero.'],
  ['Open risk', 'what every open trade on the account loses if all their stops fill, against your cap.'],
  ['Room to daily limit', 'dollars the account can still lose today before the firm’s own daily loss limit, after open stops. Read from Propr it moves with open trades, so it shows on tap and hides again after a few seconds.'],
  ['Room to floor', 'dollars above the firm’s maximum-loss floor, after open stops.'],
]

export function Accounts({ state }: { state: DeskState }) {
  const a = state.accounts
  const passed = IDS.filter((id) => a[id].stage === 'passed')
  const paid = state.payouts.reduce((t, p) => t + (Number(p.net_usd) || 0), 0)
  const stage = planStage(a)
  const next = PLAN[stage]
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

      <DeskBalances desk={state.desk} />

      <ProprAccounts accounts={p.accounts} />

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-[var(--gutter)] items-start">
        {IDS.map((id) => (
          <AccountCard key={id} id={id} s={state.stats[id]} acct={a[id]} limits={state.limits} />
        ))}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-[var(--gutter)] items-start">
        {IDS.map((id) => (
          <SetupsLog key={id} account={id} title={`${FIRM[id]} setups`} limit={15} />
        ))}
      </div>
      <Panel>
        <HowToRead className="p-[var(--panel-pad)]" terms={ACCT_TERMS}>
          Each account against the firm’s rules and your own stops. The gate uses these same numbers to say GO or BLOCK.
        </HowToRead>
      </Panel>

      <RolesPanel />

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

      <Payouts state={state} />

      <LimitsPanel state={state} />
    </PageContainer>
  )
}

// ---------- desk balances ----------

const SOURCE: Record<DeskBalance['source'], string> = { ledger: 'Desk ledger', seed: 'Dashboard read', size: 'Starting size' }

/** Every desk account's balance from the desk ledger, with where each number came from. */
function DeskBalances({ desk }: { desk: DeskState['desk'] }) {
  if (!desk) return null
  return (
    <Panel>
      <PanelHeader title="Balances" />
      <PanelBody>
        {desk.error && (
          <p role="alert" className="m-0 px-[var(--panel-pad)] pt-2 text-sm text-red-text">
            The desk’s account list wasn’t read: {desk.error}
          </p>
        )}
        {desk.accounts.length === 0 && !desk.error ? (
          <EmptyBlock label="No desk accounts." />
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-3">
            {desk.accounts.map((b) => (
              <div key={b.id} className="flex flex-col min-w-0">
                <MetricStat
                  label={`${b.label}${b.enabled ? '' : ' (off)'}`}
                  value={usd(b.balance)}
                  delta={`${pct(((b.balance - b.size) / b.size) * 100)} on ${usd(b.size)}${b.openPositions ? ` · equity ${usd(b.equity)} · ${b.openPositions} open` : ''}`}
                  deltaPositive={b.balance === b.size ? null : b.balance > b.size}
                />
                <span className="px-3 pb-3 text-xs text-text-secondary" title={b.from}>
                  {SOURCE[b.source]}
                  {b.at ? `, ${ago(b.at)}` : ''}
                </span>
              </div>
            ))}
          </div>
        )}
        <p className="m-0 px-[var(--panel-pad)] pb-2 text-sm text-text-muted max-w-[100ch]">
          The desk ledger is the one home for balances. Set a new figure with the desk’s balance command; the firm cards below are the journal’s own estimate from logged trades.
        </p>
      </PanelBody>
    </Panel>
  )
}

/** Each live Propr account as the journal's sync read it, once there is more than one (one alone is the firm card). */
function ProprAccounts({ accounts }: { accounts: DeskState['propr']['accounts'] }) {
  if (!accounts || accounts.length < 2) return null
  return (
    <Panel>
      <PanelHeader title="Propr accounts" />
      <PanelBody>
        <div className="table-scroll">
          <table className="dt w-full text-sm tabular border-collapse" style={{ minWidth: 560 }}>
            <thead>
              <tr className="border-b border-border">
                <th className="px-2 py-1.5 label text-left">Account</th>
                <th className="px-2 py-1.5 label text-right">Size</th>
                <th className="px-2 py-1.5 label text-right">Balance</th>
                <th className="px-2 py-1.5 label text-right">Open risk</th>
                <th className="px-2 py-1.5 label text-left">Read</th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((x) => (
                <tr key={x.accountId} className="border-b border-border-subtle" style={{ height: 'var(--row-h)' }}>
                  <td className="px-2 text-left">
                    {shortPropr(x.accountId)}
                    {x.primary ? ' · firm card' : ''}
                  </td>
                  <td className="px-2 text-right">{x.live ? usd(x.live.startingBalance) : '—'}</td>
                  <td className="px-2 text-right">{x.live ? usd(x.live.balance) : '—'}</td>
                  <td className="px-2 text-right">{!x.live ? '—' : x.live.openRiskUsd == null ? `no stop: ${x.live.unprotected.join(', ')}` : usd(x.live.openRiskUsd)}</td>
                  <td className={`px-2 text-left ${x.error ? 'text-red-text' : ''}`}>{x.error ? `failed: ${x.error}` : x.live ? ago(x.live.readAt) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="m-0 p-[var(--panel-pad)] text-sm text-text-muted max-w-[100ch]">The Propr firm card and the plan form’s gate stand on the account marked “firm card”.</p>
      </PanelBody>
    </Panel>
  )
}

// ---------- roles ----------

// The account plan (docs/account-plan.md, 25 Nov 2026): what each account is for. No sizing rules here; those come
// from the profile, the regime and the setup.
const ROLES: Array<[AcctId, string, string]> = [
  ['breakout', 'The big swings, held for days. Profit stays here to compound.', 'Left to build; taken when the next rung or a need calls for it.'],
  ['propr', 'Control trades: leverage chosen per position, laddered entries at dislocations.', 'Taken early and often, never left to build. Each one needs every position closed.'],
]

function RolesPanel() {
  return (
    <Panel>
      <PanelHeader title="What each account is for" />
      <PanelBody>
        <div className="table-scroll">
          <table className="dt w-full text-sm border-collapse" style={{ minWidth: 560 }}>
            <thead>
              <tr className="border-b border-border">
                <th className="px-2 py-1.5 label text-left">Account</th>
                <th className="px-2 py-1.5 label text-left">Role</th>
                <th className="px-2 py-1.5 label text-left">Payouts</th>
              </tr>
            </thead>
            <tbody>
              {ROLES.map(([id, role, payouts]) => (
                <tr key={id} className="border-b border-border-subtle" style={{ height: 'var(--row-h)' }}>
                  <td className="px-2 text-left">{FIRM[id]}</td>
                  <td className="px-2 text-left">{role}</td>
                  <td className="px-2 text-left">{payouts}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="p-[var(--panel-pad)] flex flex-col gap-2 text-sm">
          <p className="m-0 text-text-primary max-w-[100ch]">
            “It’s a double bind really, but it’s what we have, so we’ll have to run with it.” Propr lets you pick the leverage, but its reserve is
            thin and unpublished, so profit leaves Propr fast and stays on Breakout.
          </p>
          <ul className="m-0 pl-5 list-disc text-text-muted">
            <li>Longs and shorts on equal footing on both accounts.</li>
            <li>Never opposite positions across the two accounts or against any outside venue: both firms ban it, correlated assets included.</li>
            <li>
              Propr Max: no core slot. Its daily limit caps a multi-day index hold near 0.5x Nasdaq or 0.75x S&amp;P, the regular challenges already
              trade indices at 10x, and it can’t hedge the crypto book. Only a small weekend-dislocation account would fit.
            </li>
          </ul>
        </div>
      </PanelBody>
    </Panel>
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

function AccountCard({ id, s, acct, limits }: { id: AcctId; s: AcctState; acct: Account; limits: Limits }) {
  const [editing, setEditing] = useState(false)
  const prog = s.target_usd > 0 ? Math.max(0, Math.min(1, s.progress_usd / s.target_usd)) : 0
  const dayPnl = pnlFromRoom(s.own_day_room, limits.dayLossPct, s.open_risk)
  const weekPnl = pnlFromRoom(s.week_room, limits.weekLossPct, s.open_risk)
  return (
    <Panel>
      <PanelHeader title={s.firm}>
        <Badge tone={acct.stage === 'funded' ? 'green' : acct.stage === 'passed' ? 'info' : 'gray'}>{STAGE[acct.stage]}</Badge>
        <Badge tone="gray">{s.source === 'propr' ? 'From Propr' : 'Journal estimate (legacy)'}</Badge>
        <Button tier="ghost" aria-expanded={editing} onClick={() => setEditing((v) => !v)}>
          {editing ? 'Done' : 'Edit'}
        </Button>
      </PanelHeader>
      <PanelBody>
        <div className="grid grid-cols-2 md:grid-cols-3">
          <MetricStat label="Balance (journal)" value={usd(s.balance_usd)} delta={pct(s.bal_pct)} deltaPositive={s.bal_pct === 0 ? null : s.bal_pct > 0} />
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
          {/* From Propr these rooms are equity-based, so they move with open trades' unrealized P&L: shown on tap only (calm desk §1). */}
          <MetricStat label="Room to daily limit" value={s.source === 'propr' ? <Reveal label="Room to daily limit">{usd(s.daily_room_usd)}</Reveal> : usd(s.daily_room_usd)} delta={`firm’s ${fmt(s.daily)}% a day`} />
          <MetricStat label={`Room to the ${s.dd}% floor`} value={s.source === 'propr' ? <Reveal label={`Room to the ${s.dd}% floor`}>{usd(s.floor_room_usd)}</Reveal> : usd(s.floor_room_usd)} delta={`floor at ${usd(s.floor_usd)}`} />
        </div>
        {editing && (
          <div className="p-[var(--panel-pad)] border-t border-border">
            <AccountForm id={id} acct={acct} s={s} />
          </div>
        )}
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

const RULES: { key: 'target_pct' | 'floor_pct' | 'daily_pct'; label: string; now: (s: AcctState) => number; range: string }[] = [
  { key: 'target_pct', label: 'Profit target %', now: (s) => s.tgt, range: '1 to 100' },
  { key: 'floor_pct', label: 'Max loss (floor) %', now: (s) => s.dd, range: '0.5 to 50' },
  { key: 'daily_pct', label: 'Daily loss limit %', now: (s) => s.daily, range: '0.5 to 50' },
]

type AcctFormState = { size: string; plan: Account['plan']; split: string; stage: Account['stage']; target_pct: string; floor_pct: string; daily_pct: string }
const formOf = (a: Account): AcctFormState => ({
  size: String(a.size),
  plan: a.plan,
  split: String(a.split),
  stage: a.stage,
  target_pct: a.target_pct != null ? String(a.target_pct) : '',
  floor_pct: a.floor_pct != null ? String(a.floor_pct) : '',
  daily_pct: a.daily_pct != null ? String(a.daily_pct) : '',
})

/** Everything the card above states about the account: its size, plan, split and stage, and the firm's rules for it. */
function AccountForm({ id, acct, s }: { id: AcctId; acct: Account; s: AcctState }) {
  const { setState } = useDesk()
  const [form, setForm] = useState(() => formOf(acct))
  const [dirty, setDirty] = useState(false)
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const key = JSON.stringify(formOf(acct))
  useEffect(() => {
    if (!dirty) setForm(formOf(acct))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const edit = (patch: Partial<AcctFormState>) => {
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
      const saved = formOf(res.state.accounts[id])
      // The server keeps the old value when one is out of range, so say which rather than "Saved".
      const num = (x: string) => (x.trim() === '' ? '' : String(Number(x.trim().replace(',', '.'))))
      const kept = (['size', 'split', 'target_pct', 'floor_pct', 'daily_pct'] as const).filter((k) => num(form[k]) !== num(saved[k]))
      setForm(saved)
      setStatus(
        kept.length
          ? { text: `Saved, except ${kept.map((k) => k.replace('_pct', ' %').replace('_', ' ')).join(', ')}: out of range, so left as it was. Size is $1,000 to $500,000, split 50 to 100, target 1 to 100, floor and daily limit 0.5 to 50.`, error: true }
          : { text: 'Saved. The card and the gate use these now.' },
      )
    } catch (e) {
      setStatus({ text: `Not saved: ${errText(e)}`, error: true })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-3">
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
          <span className="label">Profit split %</span>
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
        {RULES.map((r) => (
          <label key={r.key} className="field">
            <span className="label">{r.label}</span>
            <input value={form[r.key]} onChange={(e) => edit({ [r.key]: e.target.value })} inputMode="decimal" placeholder={form[r.key] === '' && acct[r.key] == null ? `${fmt(r.now(s))} (plan default)` : 'plan default'} title={`${r.range}. Empty uses the plan’s default.`} />
          </label>
        ))}
      </div>
      <p className="m-0 text-sm text-text-muted max-w-[80ch]">
        Target, floor and daily limit are the firm’s rules for this account. Leave one empty to use the {cap(form.plan)} plan’s usual figure; type your
        firm’s own when it differs. The gate blocks against these.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <Button tier="neutral" onClick={save} disabled={busy || !dirty}>
          {busy ? 'Saving…' : `Save ${FIRM[id]}`}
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
  { key: 'sameSideRisk', label: 'One direction %', mode: 'decimal' },
  { key: 'dayLossPct', label: 'Day stop %', mode: 'decimal' },
  { key: 'dayLosses', label: 'Losses a day', mode: 'numeric' },
  { key: 'weekLossPct', label: 'Week stop %', mode: 'decimal' },
  { key: 'minRR', label: 'Full-size R:R', mode: 'decimal' },
  { key: 'rrFloor', label: 'R:R floor', mode: 'decimal' },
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
