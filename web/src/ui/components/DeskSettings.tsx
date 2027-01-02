// Each account's mode, the auto-trader's settings and how Claude answers, on Agents.
import { useEffect, useState } from 'react'
import { AI_LABEL, aiNow } from '../../lib/ai-settings'
import { aiSettings, api, errText, proprApi, type AccountMode, type AiChoice, type AiSettings } from '../../lib/api'
import { useVisiblePoll } from '../../lib/hooks'
import { ago } from '../../lib/num'
import { useProposals } from '../../lib/proposals'
import type { DeskSettings, TodayFeed } from '../../lib/types'
import { useDesk } from '../../lib/desk'
import { Button } from './Button'
import { DeskRules } from './DeskRules'
import { FoldPanel } from './Panel'

/** All of them, read and saved with the rest of the desk. */
export function DeskSettingsPanels({ open = true }: { /** The account modes start open. */ open?: boolean }) {
  const { today, loadToday, setTodaySettings } = useDesk()
  const proposals = useProposals()
  useEffect(() => {
    loadToday()
  }, [loadToday])
  return (
    <>
      {proposals.data && <AccountModes key={String(open)} open={open} modes={proposals.data.modes} onChanged={proposals.refetch} />}
      <DeskRules />
      <AutoSettings
        doc={today?.settings ?? null}
        onSaved={(s) => {
          setTodaySettings(s)
          proposals.refetch()
        }}
      />
      <HowClaudeAnswers />
    </>
  )
}

/** The API, the Claude routine or the API first (src/ask/backend.ts). Saved as it is picked. */
function HowClaudeAnswers() {
  const [doc, setDoc] = useState<AiSettings | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    aiSettings.get().then(setDoc, (e) => setError(errText(e)))
  }, [])
  const set = async (choice: AiChoice) => {
    setBusy(true)
    setError(null)
    try {
      setDoc(await aiSettings.set(choice))
    } catch (e) {
      setError(`Not saved: ${errText(e)}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <FoldPanel title="How Claude answers">
      <div className="p-[var(--panel-pad)] flex flex-col gap-3">
        <p className="m-0 text-sm text-text-muted max-w-[90ch]">
          Who writes the notes, reviews, plan research and the regime, answers in Goals and Simulate, reads screenshots and edits journal entries. Trading and the desk’s own decisions don’t use this.
        </p>
        <label className="field">
          <span className="label">Answered by</span>
          <select value={doc?.choice ?? 'auto'} disabled={!doc || busy} onChange={(e) => set(e.target.value as AiChoice)}>
            {(['auto', 'routine', 'api'] as const).map((c) => (
              <option key={c} value={c}>
                {AI_LABEL[c]}
              </option>
            ))}
          </select>
        </label>
        <span aria-live="polite" className={`text-sm ${error ? 'text-red-text' : 'text-text-secondary'}`}>
          {error ?? (doc ? aiNow(doc) : 'Loading…')}
        </span>
      </div>
    </FoldPanel>
  )
}

const MODE_LABEL: Record<AccountMode, string> = { dry: 'Dry run', approve: 'Ask me first', auto: 'Automatic' }

/** One select per desk account: dry run (nothing sent), ask me first (queued on Today), automatic (sent). Automatic is the
 * owner's signed-in session only; the server refuses it otherwise. */
function AccountModes({ open, modes, onChanged }: { open: boolean; modes: Record<string, AccountMode>; onChanged: () => void }) {
  const accounts = useVisiblePoll(() => proprApi.accounts().then((r) => r.accounts), 300_000)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const set = async (id: string, mode: AccountMode) => {
    setBusy(id)
    setError(null)
    try {
      await proprApi.setMode(id, mode)
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(null)
      onChanged()
    }
  }
  const rows = accounts.data ?? []
  return (
    <FoldPanel title="Account modes" defaultOpen={open}>
      <div className="p-[var(--panel-pad)] flex flex-col gap-3">
        <p className="m-0 text-sm text-text-muted max-w-[90ch]">
          Each account has its own mode. Dry run sends nothing (the default). Ask me first queues each order on Today under Waiting for your OK. Automatic sends it; only your signed-in session can switch an account to it, and orders still need live trading to be switched on for the desk.
        </p>
        {!rows.length && <p className="m-0 text-sm text-text-muted">{accounts.data ? 'No account is listed on the desk.' : (accounts.error ?? 'Loading the accounts…')}</p>}
        {rows.map((a) => (
          <label key={a.id} className="field">
            <span className="label">{a.label}</span>
            <select value={modes[a.id] ?? 'dry'} disabled={busy === a.id} onChange={(e) => set(a.id, e.target.value as AccountMode)}>
              {(['dry', 'approve', 'auto'] as const).map((m) => (
                <option key={m} value={m}>
                  {MODE_LABEL[m]}
                </option>
              ))}
            </select>
          </label>
        ))}
        {error && <span className="text-red-text text-sm">{error}</span>}
      </div>
    </FoldPanel>
  )
}

const AS_NUM: { key: string; label: string; placeholder: string; mode: 'decimal' | 'numeric' }[] = [
  { key: 'riskPct', label: 'Risk per trade %', placeholder: 'default', mode: 'decimal' },
  { key: 'rungs', label: 'Orders per trade', placeholder: 'default', mode: 'numeric' },
  { key: 'leverage', label: 'Propr leverage (1–10x)', placeholder: 'default', mode: 'decimal' },
  { key: 'ladderLeverage', label: 'Ladder leverage cap', placeholder: 'none', mode: 'decimal' },
  { key: 'ttlHours', label: 'Orders live for (h)', placeholder: 'default', mode: 'decimal' },
  { key: 'maxEntriesPerDay', label: 'New trades a day (0–3)', placeholder: 'default', mode: 'numeric' },
]

function AutoSettings({ doc, onSaved }: { doc: TodayFeed['settings']; onSaved: (s: TodayFeed['settings']) => void }) {
  const fromDoc = (s: DeskSettings | undefined) => ({
    nums: Object.fromEntries(AS_NUM.map((f) => [f.key, s?.[f.key] != null ? String(s[f.key]) : ''])) as Record<string, string>,
    mode: typeof s?.ladderLeverageMode === 'string' ? s.ladderLeverageMode : '',
    firstAtMarket: s?.firstAtMarket !== false,
    paused: s?.paused === true,
  })
  const [form, setForm] = useState(() => fromDoc(doc?.settings))
  const [dirty, setDirty] = useState(false)
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null)
  const [saving, setSaving] = useState(false)

  // Take the server's values when they arrive or change, unless he's mid-edit.
  useEffect(() => {
    if (!dirty) setForm(fromDoc(doc?.settings))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc])

  const edit = (patch: Partial<typeof form>) => {
    setForm((f) => ({ ...f, ...patch }))
    setDirty(true)
    setStatus(null)
  }

  const save = async () => {
    const body: Record<string, unknown> = { ...form.nums, firstAtMarket: form.firstAtMarket, paused: form.paused }
    if (form.mode) body.ladderLeverageMode = form.mode
    setSaving(true)
    setStatus(null)
    try {
      const res = await api<{ settings: NonNullable<TodayFeed['settings']> }>('/api/desk-settings', { method: 'PUT', body })
      setDirty(false)
      setForm(fromDoc(res.settings.settings))
      onSaved(res.settings)
      setStatus({ text: 'Saved. The next scan uses these.' })
    } catch (e) {
      setStatus({ text: `Not saved: ${errText(e)}`, error: true })
    } finally {
      setSaving(false)
    }
  }

  return (
    <FoldPanel title="Auto-trader settings">
      <div className="p-[var(--panel-pad)] flex flex-col gap-3">
        <p className="m-0 text-sm text-text-muted max-w-[90ch]">
          These size the scan’s ladders and the auto-trader’s next run on Propr. Going live is set outside this page; pausing here can only stop it. Empty
          fields use the defaults.
        </p>
        <div className="field-grid">
          {AS_NUM.map((f) => (
            <label key={f.key} className="field">
              <span className="label">{f.label}</span>
              <input inputMode={f.mode} placeholder={f.placeholder} value={form.nums[f.key] ?? ''} onChange={(e) => edit({ nums: { ...form.nums, [f.key]: e.target.value } })} />
            </label>
          ))}
          <label className="field">
            <span className="label">Cap applies to</span>
            <select value={form.mode} onChange={(e) => edit({ mode: e.target.value })}>
              <option value="">Default</option>
              <option value="total">Whole ladder</option>
              <option value="per_rung">Each order</option>
            </select>
          </label>
        </div>
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <label className="inline-flex items-center gap-2 text-base">
            <input type="checkbox" checked={form.firstAtMarket} onChange={(e) => edit({ firstAtMarket: e.target.checked })} /> First order at market
          </label>
          <label className="inline-flex items-center gap-2 text-base">
            <input type="checkbox" checked={form.paused} onChange={(e) => edit({ paused: e.target.checked })} /> Pause the auto-trader
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={save} disabled={saving}>
            {saving ? 'Saving…' : 'Save settings'}
          </Button>
          <span aria-live="polite" className={`text-sm ${status?.error ? 'text-red-text' : 'text-text-secondary'}`}>
            {status?.text ?? (doc?.updatedAt ? `Saved ${ago(doc.updatedAt)}.` : 'Using the defaults.')}
          </span>
        </div>
      </div>
    </FoldPanel>
  )
}
