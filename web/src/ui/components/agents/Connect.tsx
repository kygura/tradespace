// Connecting an agent in three steps: make a key, copy the address, give it both. The key is shown once, right after it
// is made; the server keeps only its hash. A key that can trade is chosen on purpose, for one account.
import { useState, type FormEvent } from 'react'
import { makeKey } from '../../../lib/agentKey'
import { KINDS, type Kind } from '../../../lib/agents'
import { agentKeys, errText } from '../../../lib/api'
import { useHold } from '../../../lib/build'
import { copyText } from '../../../lib/said'
import { Button } from '../Button'
import { Panel, PanelHeader } from '../Panel'
import { Segmented } from '../Segmented'
import { ErrorBlock } from '../state'
import { AccountSelect, type Account } from './Connected'

const OPTIONS = (Object.keys(KINDS) as Kind[]).map((value) => ({ value, label: KINDS[value].label }))

export function Connect({ accounts, accountsError, onMade, none }: { accounts: Account[]; accountsError: string | null; onMade: () => void; /** Nobody is connected yet. */ none: boolean }) {
  const [name, setName] = useState('')
  const [kind, setKind] = useState<Kind>('read')
  const [account, setAccount] = useState('')
  const [sure, setSure] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [made, setMade] = useState<{ key: string; name: string } | null>(null)
  // It isn't shown again, and he may be away pasting it.
  useHold(!!made)
  const trades = kind === 'trade'
  const address = `${location.origin}/api/mcp`

  const create = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const r = await makeKey(agentKeys, { name, scopes: KINDS[kind].scopes, ...(account ? { account } : {}), ...(trades ? { confirm_execute: sure } : {}) })
      setMade({ key: r.key, name: r.record.name })
      setName('')
      setAccount('')
      setKind('read')
      setSure(false)
    } catch (err) {
      setError(errText(err))
    } finally {
      setBusy(false)
      onMade() // also after a failure: a key that couldn't be tied is in the list, revoked or still to revoke
    }
  }

  return (
    <Panel>
      <PanelHeader title="Connect an agent">{none && <span className="text-text-secondary">No agent yet</span>}</PanelHeader>
      <ol className="steps">
        <li>
          <h3>Make a key</h3>
          {made ? (
            <>
              <p>The key for {made.name}. Copy it now, it isn’t shown again.</p>
              <code className="steps-code">{made.key}</code>
              <div className="flex flex-wrap gap-2">
                <Button tier="primary" onClick={() => void copyText(made.key)}>
                  Copy key
                </Button>
                <Button onClick={() => setMade(null)}>Done</Button>
              </div>
            </>
          ) : (
            <form onSubmit={create}>
              <label className="field-in">
                <span>Name</span>
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder="claude" maxLength={40} required autoComplete="off" />
              </label>
              <Segmented label="What it may do" options={OPTIONS} value={kind} onChange={(k) => (setKind(k), setSure(false))} />
              <p>{KINDS[kind].does}</p>
              <label className="field-in">
                <span>Account</span>
                <AccountSelect value={account} onChange={setAccount} accounts={accounts} empty={trades ? 'Choose one' : 'Every account'} />
              </label>
              {accountsError && <p className="text-red-text">{accountsError}</p>}
              {trades && (
                <label className="inline-flex items-center gap-2">
                  <input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} /> I want this key to trade
                </label>
              )}
              {error && <ErrorBlock message={error} />}
              <Button tier={trades ? 'danger' : 'primary'} type="submit" disabled={busy || !name.trim() || (trades && (!sure || !account))}>
                {busy ? 'Making…' : 'Make key'}
              </Button>
            </form>
          )}
        </li>
        <li>
          <h3>Copy the address</h3>
          <code className="steps-code">{address}</code>
          <Button onClick={() => void copyText(address)}>Copy address</Button>
        </li>
        <li>
          <h3>Give both to your agent</h3>
          <p>In its settings, add a remote MCP server with this address, and the key as the Authorization header:</p>
          <code className="steps-code">Authorization: Bearer {made ? made.key : 'your key'}</code>
          <p>Then ask it to read your goals. Its first call shows up under Activity.</p>
        </li>
      </ol>
    </Panel>
  )
}
