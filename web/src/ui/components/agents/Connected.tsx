// The agents that hold a key: what each may do, its limits, and the buttons that stop it.
import { useState } from 'react'
import { canAct, isOver, limitsBody, limitsForm, limitsText, limitsWrong, mayDo, resultText } from '../../../lib/agents'
import { agentKeys, type AgentKeyView, type AgentKeysView } from '../../../lib/api'
import { ago, fmt } from '../../../lib/num'
import { say } from '../../../lib/said'
import { Button, PressButton } from '../Button'
import { Panel, PanelHeader } from '../Panel'
import { Tag } from '../Tag'
import { EmptyBlock, ErrorBlock, SkeletonRows } from '../state'

export type Account = { id: string; label: string }

export function AccountSelect({ value, onChange, accounts, empty, label = 'Account' }: { value: string; onChange: (id: string) => void; accounts: Account[]; empty: string; label?: string }) {
  return (
    <select aria-label={label} className="min-w-0 max-w-full" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{empty}</option>
      {accounts.map((a) => (
        <option key={a.id} value={a.id}>
          {a.label}
        </option>
      ))}
    </select>
  )
}

export function Connected({ data, error, onRetry, accounts, onChange }: { data: AgentKeysView | null; error: string | null; onRetry: () => void; accounts: Account[]; onChange: (v: Partial<AgentKeysView>) => void }) {
  const live = data?.keys.filter((k) => !k.revoked_at) ?? []
  const gone = data?.keys.filter((k) => k.revoked_at) ?? []
  // A server from before the pause leaves it out, and then no button offers it.
  const paused = data?.paused
  const all = async (on: boolean) => {
    onChange(await agentKeys.pause('all', on))
    say(on ? 'Every agent is paused' : 'The agents go on')
  }
  return (
    <Panel>
      <PanelHeader title="Connected agents">
        {paused && !paused.all && (live.length > 0 || data?.routine) && (
          <PressButton waiting="Pausing…" failed="Not paused" confirm={{ ask: 'Every agent stops at its next call, the research routine too. Orders already out stay.', go: 'Pause all', keep: 'Not now' }} onPress={() => all(true)}>
            Pause all
          </PressButton>
        )}
      </PanelHeader>
      {paused?.all && (
        <div className="agents-held" role="status">
          <span>Every agent has been paused since {ago(paused.all)}. Their calls are refused.</span>
          <PressButton waiting="Starting…" failed="Still paused" onPress={() => all(false)}>
            Let them go on
          </PressButton>
        </div>
      )}
      {error && <ErrorBlock message={error} onRetry={onRetry} />}
      {!data && !error && <SkeletonRows rows={3} />}
      {data && !live.length && !data.routine && <EmptyBlock label="No agent is connected yet. The three steps show how." />}
      {live.map((k) => (
        <Agent key={k.id} k={k} result={data?.results?.[k.id]} accounts={accounts} canPause={!!paused} onChange={onChange} />
      ))}
      {data?.routine && paused && (
        <div className="agent">
          <div className="agent-what">
            <p className="agent-name">
              Research routine {paused.routine && <Tag tone="amber">Paused</Tag>}
            </p>
            <p>Reads the desk, writes views and hands in ideas. It can’t place orders itself. Its key is on the server.</p>
          </div>
          <div className="agent-do">
            <Pause name="the research routine" on={!!paused.routine} press={(on) => agentKeys.pause('routine', on).then(onChange)} />
          </div>
        </div>
      )}
      {gone.length > 0 && (
        <details className="fill-from px-[var(--panel-pad)] border-t border-border py-1">
          <summary>Revoked ({gone.length})</summary>
          <ul className="m-0 p-0 list-none grid gap-1 pb-2 text-text-secondary">
            {gone.map((k) => (
              <li key={k.id}>
                {k.name}, {ago(k.revoked_at)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Panel>
  )
}

function Pause({ name, on, press }: { name: string; on: boolean; press: (on: boolean) => Promise<unknown> }) {
  return (
    <PressButton
      waiting={on ? 'Starting…' : 'Pausing…'}
      failed={on ? 'Still paused' : 'Not paused'}
      aria-label={on ? `Let ${name} go on` : `Pause ${name}`}
      onPress={async () => {
        await press(!on)
        say(on ? `Let ${name} go on` : `Paused ${name}`)
      }}
    >
      {on ? 'Go on' : 'Pause'}
    </PressButton>
  )
}

function Agent({ k, result, accounts, canPause, onChange }: { k: AgentKeyView; result?: NonNullable<AgentKeysView['results']>[string]; accounts: Account[]; canPause: boolean; onChange: (v: Partial<AgentKeysView>) => void }) {
  const [open, setOpen] = useState(false)
  const limits = limitsText(k.limits)
  const most = k.limits?.lossUsd
  const lost = most == null ? undefined : result?.lost
  const revoke = async () => {
    onChange(await agentKeys.revoke(k.id))
    say('Key revoked')
  }
  return (
    <div className="agent">
      <div className="agent-what">
        <p className="agent-name">
          {k.name} {k.paused_at && <Tag tone="amber">Paused</Tag>} {isOver(k.limits) && <Tag tone="amber">Ended</Tag>} {most != null && lost != null && lost >= most && <Tag tone="amber">Loss limit reached</Tag>}
        </p>
        <p>
          {mayDo(k.scopes)}, on {k.account ? (accounts.find((a) => a.id === k.account)?.label ?? 'one account') : 'every account'}.
        </p>
        {limits && <p>{limits}.</p>}
        {result?.real && <p>{resultText(result.real)}.</p>}
        {result?.paper && <p>On paper: {resultText(result.paper)}.</p>}
        {most != null && lost != null && <p>Lost ${fmt(lost)} of the ${fmt(most)} it may lose.</p>}
        <p className="agent-when">{k.last_used_at ? `Last call ${ago(k.last_used_at)}` : 'Not used yet'}</p>
        {!k.account && k.scopes.includes('trade:execute') && <Tie k={k} accounts={accounts} onChange={onChange} />}
      </div>
      <div className="agent-do">
        {canPause && <Pause name={k.name} on={!!k.paused_at} press={(on) => agentKeys.pause(k.id, on).then(onChange)} />}
        {canPause && canAct(k) && (
          <Button aria-expanded={open} aria-label={`Limits of ${k.name}`} onClick={() => setOpen((o) => !o)}>
            Limits
          </Button>
        )}
        <PressButton tier="danger" waiting="Revoking…" failed="Not revoked" confirm={{ ask: 'It stops working at once, for good. What it left waiting won’t open. Orders at the exchange and open positions stay.', go: 'Revoke key' }} aria-label={`Revoke ${k.name}`} onPress={revoke}>
          Revoke
        </PressButton>
      </div>
      {open && (
        <Limits
          k={k}
          onSaved={(v) => {
            onChange(v)
            setOpen(false)
          }}
        />
      )}
    </div>
  )
}

/** What this key may do inside its account's own rules. An empty box is no limit. */
function Limits({ k, onSaved }: { k: AgentKeyView; onSaved: (v: Partial<AgentKeysView>) => void }) {
  const [f, setF] = useState(() => limitsForm(k.limits))
  const wrong = limitsWrong(f)
  const box = (key: keyof typeof f, label: string, placeholder: string, unit?: string) => (
    <label className="field-in">
      <span>{label}</span>
      <input value={f[key]} placeholder={placeholder} autoComplete="off" inputMode={key === 'coins' ? 'text' : key === 'entries' ? 'numeric' : 'decimal'} onChange={(e) => setF({ ...f, [key]: e.target.value })} />
      {unit && <span>{unit}</span>}
    </label>
  )
  return (
    <div className="agent-limits" role="group" aria-label={`Limits of ${k.name}`}>
      {box('coins', 'Coins', 'Every coin')}
      {box('risk', 'Most at risk on a trade', 'No limit', '%')}
      {box('entries', 'Entries a day', 'No limit')}
      {box('loss', 'Most it may lose in all', 'No limit', '$')}
      <label className="field-in">
        <span>Last day (UTC)</span>
        <input type="date" value={f.until} onChange={(e) => setF({ ...f, until: e.target.value })} />
      </label>
      <p>These only tighten what the account allows. The account’s own limits always count. Losses count after fees from when you set the amount, and a higher amount starts the count again. Once the amount is lost or the last day is over, the agent opens nothing and what it left waiting won’t open. Orders at the exchange and open positions stay.</p>
      <PressButton
        key={JSON.stringify(f)}
        waiting="Saving…"
        failed="Not saved"
        disabled={!!wrong}
        onPress={async () => {
          onSaved(await agentKeys.setLimits(k.id, limitsBody(f)))
          say('Limits saved')
        }}
      >
        Save limits
      </PressButton>
      {wrong && <p role="alert" className="text-red-text">{wrong}</p>}
    </div>
  )
}

/** A trading key from before keys had an account: it reaches every account until one is chosen, which can't be undone. */
function Tie({ k, accounts, onChange }: { k: AgentKeyView; accounts: Account[]; onChange: (v: Partial<AgentKeysView>) => void }) {
  const [account, setAccount] = useState('')
  return (
    <div className="flex flex-wrap items-center gap-2 pt-1">
      <span className="text-red-text">It trades on every account. Keep it to one:</span>
      <AccountSelect value={account} onChange={setAccount} accounts={accounts} empty="Choose one" label={`Account for ${k.name}`} />
      <PressButton
        key={account}
        disabled={!account}
        waiting="Saving…"
        failed="Not saved"
        confirm={{ ask: 'This can’t be changed later.', go: 'Keep it to this one', keep: 'Not now' }}
        onPress={async () => {
          onChange(await agentKeys.setAccount(k.id, account))
          say('Key kept to one account')
        }}
      >
        Save
      </PressButton>
    </div>
  )
}
