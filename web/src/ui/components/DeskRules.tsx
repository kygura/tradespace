// Mandates and the exit record, on Agents beside the account modes. The server holds one copy of each, which the desk and
// the routine read. Nothing here has a default: a field is empty until he fills it or a record holds a value.
import { useCallback, useEffect, useState } from 'react'
import { api, errText } from '../../lib/api'
import { withFingerprint } from '../../lib/fingerprint'
import { usd } from '../../lib/num'
import { Button } from './Button'
import { FoldPanel } from './Panel'

type Mandate = import('../../../../src/desk/mandate.ts').MandateView
type Exits = import('../../../../src/desk/exit-policy.ts').ExitPolicy & { current: boolean }
type Rules = { mandates: Mandate[]; accounts: Array<{ id: string; label: string }>; exits: Exits | null }
type Form = Record<string, string>

const MANDATE_FIELDS = [
  { key: 'coins', label: 'Coins (BTC,ETH)', mode: 'text' },
  { key: 'lossUsd', label: 'Loss budget $', mode: 'decimal' },
  { key: 'maxRiskPct', label: 'Most risk per trade %', mode: 'decimal' },
  { key: 'maxOpenTrades', label: 'Most open trades', mode: 'numeric' },
] as const
const TFS = ['15m', '1h', '4h', '1d', '1w'] as const

export function DeskRules() {
  const [rules, setRules] = useState<Rules | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(() => api<Rules>('/api/desk-rules').then(setRules, (e) => setError(errText(e))), [])
  useEffect(() => {
    load()
  }, [load])
  return (
    <>
      <Mandates rules={rules} error={error} reload={load} />
      {rules && <ExitRecord key={rules.exits?.setAt ?? 'none'} exits={rules.exits} reload={load} />}
    </>
  )
}

/** One write, then the records read again. */
function useSave(reload: () => void) {
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null)
  const run = async (write: () => Promise<unknown>, done: string) => {
    setBusy(true)
    setStatus(null)
    try {
      await write()
      setStatus({ text: done })
      reload()
    } catch (e) {
      setStatus({ text: `Not saved: ${errText(e)}`, error: true })
    } finally {
      setBusy(false)
    }
  }
  return { busy, run, line: <span aria-live="polite" className={`text-sm ${status?.error ? 'text-red-text' : 'text-text-secondary'}`}>{status?.text}</span> }
}

function Input({ form, set, name, label, mode = 'text', type }: { form: Form; set: (f: Form) => void; name: string; label: string; mode?: 'text' | 'decimal' | 'numeric'; type?: 'date' }) {
  return (
    <label className="field">
      <span className="label">{label}</span>
      <input type={type} inputMode={mode} value={form[name] ?? ''} onChange={(e) => set({ ...form, [name]: e.target.value })} />
    </label>
  )
}

function Mandates({ rules, error, reload }: { rules: Rules | null; error: string | null; reload: () => void }) {
  const [form, set] = useState<Form>({})
  const save = useSave(reload)
  return (
    <FoldPanel title="Mandates" defaultOpen={false}>
      <div className="p-[var(--panel-pad)] flex flex-col gap-3">
        <p className="m-0 text-sm text-text-muted max-w-[90ch]">
          A mandate lets the routine’s checked plans arm on one account without asking you. The account’s mode still decides whether anything is sent. Saving again restarts the loss budget from today’s equity.
        </p>
        {!rules && <p className="m-0 text-sm text-text-muted">{error ?? 'Loading…'}</p>}
        {rules && !rules.mandates.length && <p className="m-0 text-sm text-text-muted">No mandate. Every plan waits for you.</p>}
        {rules?.mandates.map((m) => (
          <div key={m.account} className="flex flex-wrap items-center gap-3 text-sm">
            <span>
              {m.account}: {m.coins.join(', ')} until {m.until}, {m.lossLeftUsd == null ? 'loss left unknown' : `${usd(m.lossLeftUsd)} loss left`}, {m.maxRiskPct}% a trade, {m.openTrades}/{m.maxOpenTrades} open.{' '}
              {m.live ? 'Live.' : `Not live: ${m.why}.`}
            </span>
            <Button disabled={save.busy} onClick={() => save.run(() => api('/api/desk-rules/mandate', { method: 'DELETE', body: { account: m.account } }), 'Mandate ended.')}>
              End
            </Button>
          </div>
        ))}
        <div className="field-grid">
          <label className="field">
            <span className="label">Account</span>
            <select value={form.account ?? ''} onChange={(e) => set({ ...form, account: e.target.value })}>
              <option value="">Choose</option>
              {rules?.accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
          </label>
          {MANDATE_FIELDS.map((f) => (
            <Input key={f.key} form={form} set={set} name={f.key} label={f.label} mode={f.mode} />
          ))}
          <Input form={form} set={set} name="until" label="Last day" type="date" />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={save.busy || !form.account} onClick={() => save.run(() => withFingerprint('/api/desk-rules/mandate', { method: 'PUT', body: form }), 'Mandate saved.')}>
            Save mandate
          </Button>
          {save.line}
        </div>
      </div>
    </FoldPanel>
  )
}

function ExitRecord({ exits, reload }: { exits: Exits | null; reload: () => void }) {
  const [form, set] = useState<Form>(() =>
    exits
      ? { close: exits.close, trail: exits.trail, until: exits.until, note: exits.note, ...Object.fromEntries(exits.hold.map((t) => [`hold${t}`, '1'])), ...Object.fromEntries(Object.entries(exits.fallbackR).map(([t, r]) => [`r${t}`, String(r)])) }
      : {},
  )
  const save = useSave(reload)
  const body = () => ({
    hold: (['1d', '1w'] as const).filter((t) => form[`hold${t}`]).join(',') || 'none',
    close: form.close,
    trail: form.trail,
    fallback: TFS.filter((t) => form[`r${t}`]?.trim()).map((t) => `${t}:${form[`r${t}`]!.trim()}`).join(',') || 'none',
    until: form.until,
    note: form.note ?? '',
  })
  const select = (name: 'close' | 'trail', label: string, options: Array<[string, string]>) => (
    <label className="field">
      <span className="label">{label}</span>
      <select value={form[name] ?? ''} onChange={(e) => set({ ...form, [name]: e.target.value })}>
        <option value="">Choose</option>
        {options.map(([v, text]) => (
          <option key={v} value={v}>
            {text}
          </option>
        ))}
      </select>
    </label>
  )
  return (
    <FoldPanel title="Exits" defaultOpen={false}>
      <div className="p-[var(--panel-pad)] flex flex-col gap-3">
        <p className="m-0 text-sm text-text-muted max-w-[90ch]">
          How the desk’s own daily and weekly trades are held and ended. A held trade sells nothing at a target.{' '}
          {exits ? (exits.current ? `New trades take this until ${exits.until}.` : `It ended after ${exits.until}; trades already held still follow it.`) : 'Nothing is set, so targets take profit as usual.'}
        </p>
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          {(['1d', '1w'] as const).map((t) => (
            <label key={t} className="inline-flex items-center gap-2 text-base">
              <input type="checkbox" checked={!!form[`hold${t}`]} onChange={(e) => set({ ...form, [`hold${t}`]: e.target.checked ? '1' : '' })} /> Hold {t === '1d' ? 'daily' : 'weekly'} trades
            </label>
          ))}
        </div>
        <div className="field-grid">
          {select('close', 'Close past the thesis level', [['1d', 'On a daily close'], ['1w', 'On a weekly close'], ['own', 'On the trade’s own chart'], ['none', 'Never, only the stop']])}
          {select('trail', 'Move the stop behind', [['1d', 'Daily swings'], ['1w', 'Weekly swings'], ['1M', 'Monthly swings'], ['none', 'Nothing']])}
          <Input form={form} set={set} name="until" label="Last day for new trades" type="date" />
          {TFS.map((t) => (
            <Input key={t} form={form} set={set} name={`r${t}`} label={`Fallback target ${t} (× risk)`} mode="decimal" />
          ))}
          <Input form={form} set={set} name="note" label="Note" />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={save.busy} onClick={() => save.run(() => withFingerprint('/api/desk-rules/exits', { method: 'PUT', body: body() }), 'Exits saved.')}>
            Save exits
          </Button>
          {exits?.current && (
            <Button disabled={save.busy} onClick={() => save.run(() => api('/api/desk-rules/exits', { method: 'DELETE', body: {} }), 'Ended for new trades.')}>
              End
            </Button>
          )}
          {save.line}
        </div>
      </div>
    </FoldPanel>
  )
}
