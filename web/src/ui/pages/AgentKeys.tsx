import { useEffect, useState } from 'react'
import { Tag, Button, EmptyBlock, ErrorBlock, PageContainer, Panel, PanelBody, PanelHeader, PressButton, SkeletonRows } from '../components'
import { DeskSettingsPanels } from '../components/DeskSettings'
import { agentKeys, errText, proprApi, type AgentKeyView, type AgentScope } from '../../lib/api'
import { makeKey } from '../../lib/agentKey'
import { ago, fmtUtcStamp } from '../../lib/num'
import { copyText, say } from '../../lib/said'

// Agent keys: the bearer keys (tsk_…) that the agent API (/api/v1) and the MCP connector (/api/mcp) take. The same
// create, list and revoke as `bun run agent key`, against the same store. The plain key shows once, right after it is
// made; the server keeps only its hash. A key that can place trades is opt-in, alone on its key, and confirmed first.

const SCOPE_TEXT: Record<AgentScope, string> = {
  'journal:read': 'Read the journal',
  'journal:write': 'Write to the journal, and submit and arm setups the desk can trade',
  'trade:read': 'Read accounts, positions and orders',
  'trade:execute': 'Place and cancel real orders',
}

const SCOPE_SHORT: Record<AgentScope, string> = {
  'journal:read': 'Reads the journal',
  'journal:write': 'Writes the journal',
  'trade:read': 'Reads accounts',
  'trade:execute': 'Places orders',
}

const READ_WRITE: AgentScope[] = ['journal:read', 'journal:write', 'trade:read']

type Account = { id: string; label: string }
const PAPER: Account = { id: 'propr-paper', label: 'Paper' }

function AccountSelect({ value, onChange, accounts, empty }: { value: string; onChange: (id: string) => void; accounts: Account[]; empty: string }) {
  return (
    <select aria-label="Account" className="min-w-0 max-w-full" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{empty}</option>
      {accounts.map((a) => (
        <option key={a.id} value={a.id}>
          {a.label === a.id ? a.id : `${a.label} (${a.id})`}
        </option>
      ))}
    </select>
  )
}

export function AgentKeys() {
  const [keys, setKeys] = useState<AgentKeyView[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = () => {
    setError(null)
    agentKeys
      .list()
      .then((r) => setKeys(r.keys))
      .catch((e) => setError(errText(e)))
  }
  useEffect(load, [])
  const [accounts, setAccounts] = useState<Account[]>([PAPER])
  const [accountsError, setAccountsError] = useState<string | null>(null)
  const loadAccounts = () => {
    setAccountsError(null)
    proprApi
      .accounts()
      .then((r) => setAccounts([...r.accounts, PAPER]))
      .catch((e) => setAccountsError(`Accounts not loaded: ${errText(e)}`))
  }
  useEffect(loadAccounts, [])

  return (
    <PageContainer title="Agent keys" className="py-3 flex flex-col gap-3 max-w-[880px]">
      {accountsError && <ErrorBlock message={accountsError} onRetry={loadAccounts} />}
      <CreateKey onMade={load} accounts={accounts} />
      <Panel>
        <PanelHeader title="Keys" />
        <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-2">
          {error && <ErrorBlock message={error} onRetry={load} />}
          {!keys && !error && <SkeletonRows rows={3} />}
          {keys && keys.length === 0 && <EmptyBlock label="No agent keys yet." />}
          {keys && keys.length > 0 && <KeyList keys={keys} accounts={accounts} onChange={setKeys} />}
        </PanelBody>
      </Panel>
      <DeskSettingsPanels />
    </PageContainer>
  )
}

function CreateKey({ onMade, accounts }: { onMade: () => void; accounts: Account[] }) {
  const [account, setAccount] = useState('')
  const [name, setName] = useState('')
  const [scopes, setScopes] = useState<AgentScope[]>(['journal:read', 'journal:write'])
  const [execute, setExecute] = useState(false)
  const [confirmExecute, setConfirmExecute] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [made, setMade] = useState<{ key: string; name: string } | null>(null)
  const [copied, setCopied] = useState(false)

  // trade:execute goes on its own key, with trade:read only (src/core/auth.ts checkScopes).
  const chosen: AgentScope[] = execute ? ['trade:read', 'trade:execute'] : scopes
  const toggle = (s: AgentScope, on: boolean) => setScopes((xs) => (on ? [...new Set([...xs, s])] : xs.filter((x) => x !== s)))

  const create = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    setCopied(false)
    try {
      const r = await makeKey(agentKeys, { name, scopes: chosen, ...(account ? { account } : {}), ...(execute ? { confirm_execute: confirmExecute } : {}) })
      setMade({ key: r.key, name: r.record.name })
      setName('')
      setAccount('')
      setExecute(false)
      setConfirmExecute(false)
      onMade()
    } catch (err) {
      setError(errText(err))
      onMade() // a key that couldn't be tied is in the list: revoked, or still to revoke
    } finally {
      setBusy(false)
    }
  }

  const copy = async () => {
    if (!made) return
    setCopied(await copyText(made.key))
  }

  return (
    <Panel>
      <PanelHeader title="New agent key" />
      <PanelBody className="p-[var(--panel-pad)]">
        {made ? (
          <div className="flex flex-col gap-2">
            <p className="m-0 text-base">
              Key for <span className="font-medium">{made.name}</span>. Copy it now: it won’t be shown again.
            </p>
            <code className="block p-2 text-xs break-all bg-elevated rounded-control select-all">{made.key}</code>
            <div className="flex flex-wrap items-center gap-2">
              <Button tier="primary" type="button" onClick={copy}>
                {copied ? 'Copied' : 'Copy key'}
              </Button>
              <Button tier="plain" type="button" onClick={() => setMade(null)}>
                Done
              </Button>
            </div>
          </div>
        ) : (
          <form onSubmit={create} className="flex flex-col gap-3">
            <label className="field">
              <span className="label">Name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="claude" maxLength={40} required autoComplete="off" />
            </label>
            <fieldset className="flex flex-col gap-2 border-0 p-0 m-0">
              <legend className="label mb-1">What it can do</legend>
              {READ_WRITE.map((s) => (
                <label key={s} className={`inline-flex items-center gap-2 text-base ${execute ? 'text-text-disabled' : ''}`}>
                  <input type="checkbox" disabled={execute} checked={chosen.includes(s)} onChange={(e) => toggle(s, e.target.checked)} />
                  <span className={execute ? '' : 'text-text-primary'}>{SCOPE_TEXT[s]}</span>
                </label>
              ))}
              <label className="inline-flex items-center gap-2 text-base mt-1">
                <input
                  type="checkbox"
                  checked={execute}
                  onChange={(e) => {
                    setExecute(e.target.checked)
                    setConfirmExecute(false)
                  }}
                />
                <span className="text-text-primary">{SCOPE_TEXT['trade:execute']}</span>
              </label>
            </fieldset>
            <label className="field">
              <span className="label">Account</span>
              <AccountSelect value={account} onChange={setAccount} accounts={accounts} empty={execute ? 'Choose one' : 'Every account'} />
            </label>
            {execute && (
              <div role="alert" className="flex flex-col gap-2 px-3 py-2 text-base text-red-text bg-red-bg">
                <span>This key can place and cancel real orders on the account you choose, and on no other. It can’t read or write the journal, so make a separate key for that.</span>
                <label className="inline-flex items-center gap-2">
                  <input type="checkbox" checked={confirmExecute} onChange={(e) => setConfirmExecute(e.target.checked)} /> I want this key to trade
                </label>
              </div>
            )}
            {error && <ErrorBlock message={error} />}
            <div>
              <Button tier={execute ? 'danger' : 'primary'} type="submit" disabled={busy || !name.trim() || chosen.length === 0 || (execute && (!confirmExecute || !account))}>
                {busy ? 'Creating…' : 'Create key'}
              </Button>
            </div>
          </form>
        )}
      </PanelBody>
    </Panel>
  )
}

function KeyList({ keys, accounts, onChange }: { keys: AgentKeyView[]; accounts: Account[]; onChange: (k: AgentKeyView[]) => void }) {
  const revoke = async (id: string) => {
    onChange((await agentKeys.revoke(id)).keys)
    say('Key revoked')
  }
  const tie = async (id: string, account: string) => {
    onChange((await agentKeys.setAccount(id, account)).keys)
    say('Key tied to its account')
  }

  return (
    <div className="flex flex-col">
      {keys.map((k) => (
        <div key={k.id} className="flex flex-wrap items-center justify-between gap-2 py-2 border-b border-border-subtle last:border-b-0">
          <div className="flex flex-col gap-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`font-medium ${k.revoked_at ? 'text-text-secondary line-through' : ''}`}>{k.name}</span>
              <code className="text-xs text-text-secondary">tsk_{k.id}_…</code>
              {k.revoked_at ? <Tag tone="gray">Revoked</Tag> : null}
              <span className="text-xs text-text-secondary">{k.account ? (accounts.find((a) => a.id === k.account)?.label ?? k.account) : 'Every account'}</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {k.scopes.map((s) => (
                <Tag key={s} tone={s === 'trade:execute' ? 'red' : 'gray'}>
                  {SCOPE_SHORT[s]}
                </Tag>
              ))}
            </div>
            <span className="text-xs text-text-secondary">
              Created {fmtUtcStamp(k.created_at)}
              {' · '}
              {k.last_used_at ? `last used ${ago(k.last_used_at)}` : 'not used yet'}
              {k.revoked_at && ` · revoked ${fmtUtcStamp(k.revoked_at)}`}
            </span>
            {!k.revoked_at && !k.account && k.scopes.includes('trade:execute') && <TieKey name={k.name} accounts={accounts} onTie={(a) => tie(k.id, a)} />}
          </div>
          {!k.revoked_at && (
            <PressButton tier="danger" waiting="Revoking…" failed="Not revoked" confirm={{ ask: 'Whatever uses it stops working at once.', go: 'Revoke key' }} aria-label={`Revoke ${k.name}`} onPress={() => revoke(k.id)}>
              Revoke
            </PressButton>
          )}
        </div>
      ))}
    </div>
  )
}

/** A trading key from before keys had an account: it reaches every account until one is chosen, which can't be undone. */
function TieKey({ name, accounts, onTie }: { name: string; accounts: Account[]; onTie: (account: string) => Promise<void> }) {
  const [account, setAccount] = useState('')
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-red-text">Trades on every account. Tie it to one:</span>
      <AccountSelect value={account} onChange={setAccount} accounts={accounts} empty="Choose one" />
      <PressButton key={account} tier="plain" disabled={!account} waiting="Tying…" failed="Not tied" confirm={{ ask: 'This can’t be changed later.', go: 'Tie key', keep: 'Not now' }} aria-label={`Tie ${name}`} onPress={() => onTie(account)}>
        Tie key
      </PressButton>
    </div>
  )
}
