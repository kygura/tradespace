import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { Button, ErrorBlock, Field, Notice, PageContainer, Panel, PanelBody, PanelHeader, PressButton, SkeletonRows, Tag } from '../components'
import { errText, exchangeKeys, type ExchangeKeyFound, type ExchangeProvider } from '../../lib/api'

// Exchange keys: paste a provider's key, see whose it is and what it reaches, then save it. The key stays in this
// page's memory until it is saved or dropped, and the server never sends it back.

const MODE_TEXT = { dry: 'Practice: sends no orders', approve: 'Asks you first', auto: 'Sends orders by itself' } as const
const usd = (x: number) => x.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })

export function ExchangeKeys() {
  const [providers, setProviders] = useState<ExchangeProvider[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const load = () => {
    setError(null)
    exchangeKeys
      .list()
      .then((r) => setProviders(r.providers))
      .catch((e) => setError(errText(e)))
  }
  useEffect(load, [])
  const changed = (what: string, r: { providers: ExchangeProvider[]; restarting: boolean }) => {
    setProviders(r.providers)
    setDone(`${what} ${r.restarting ? 'The server is restarting to use the change, which takes a few seconds.' : 'Restart the server for the change to take effect.'}`)
  }

  return (
    <PageContainer title="Exchange keys" quiet className="flex flex-col gap-[var(--gutter)]">
      {done && <Notice>{done}</Notice>}
      {error && <ErrorBlock message={error} onRetry={load} />}
      {!providers && !error && <SkeletonRows rows={4} />}
      {providers && (
        <div className="cols">
        <div><AddKey providers={providers} onSaved={changed} onStart={() => setDone(null)} /></div>
        <div><Panel>
          <PanelHeader title="Your exchange keys" />
          <PanelBody className="p-[var(--panel-pad)] flex flex-col">
            {providers.map((p) => (
              <ProviderRow key={p.id} p={p} onRemoved={changed} />
            ))}
            <p className="m-0 pt-3 text-sm text-text-secondary">
              These let Tradespace reach your trading accounts. An agent reaches Tradespace with its own key, on <Link to="/agents" className="link-btn">Agents</Link>.
            </p>
          </PanelBody>
        </Panel></div>
        </div>
      )}
    </PageContainer>
  )
}

function AddKey({ providers, onSaved, onStart }: { providers: ExchangeProvider[]; onSaved: (what: string, r: { providers: ExchangeProvider[]; restarting: boolean }) => void; onStart: () => void }) {
  const [key, setKey] = useState('')
  const [found, setFound] = useState<ExchangeKeyFound | null>(null)
  const [choose, setChoose] = useState<{ id: string; name: string }[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const run = async (f: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    onStart()
    try {
      await f()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }
  const check = (provider?: string) =>
    run(async () => {
      const r = await exchangeKeys.check(key, provider)
      setChoose('choose' in r ? r.choose : null)
      setFound('choose' in r ? null : r)
    })
  const drop = () => {
    setKey('')
    setFound(null)
    setChoose(null)
    setError(null)
  }
  const save = async (f: ExchangeKeyFound) => {
    const r = await exchangeKeys.save(key, f.provider.id)
    drop()
    onSaved(`${f.provider.name} key saved.`, r)
  }

  return (
    <Panel>
      <PanelHeader title="Add a key" />
      <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-3">
        {found ? (
          <Confirm found={found} onSave={() => save(found)} onCancel={drop} />
        ) : (
          <>
            <form
              className="flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault()
                void check()
              }}
            >
              <Field label="Paste a key" note="Tradespace works out which provider it is from and shows you what it reaches before anything is saved.">
                <input
                  type="password"
                  value={key}
                  onChange={(e) => {
                    setKey(e.target.value)
                    setChoose(null)
                    setError(null)
                  }}
                  autoComplete="off"
                  spellCheck={false}
                />
              </Field>
              <div>
                <Button tier="primary" type="submit" disabled={busy || !key.trim()}>
                  {busy ? 'Checking…' : 'Check key'}
                </Button>
              </div>
            </form>
            {choose && (
              <div className="flex flex-wrap items-center gap-2 text-base">
                <span>Which provider is this key from?</span>
                {choose.map((p) => (
                  <Button key={p.id} type="button" disabled={busy} onClick={() => void check(p.id)}>
                    {p.name}
                  </Button>
                ))}
              </div>
            )}
            {providers.map((p) => (
              <details key={p.id} open={!p.set} className="text-base">
                <summary className="cursor-pointer min-h-[44px] content-center">How to get a {p.name} key</summary>
                <ol className="mt-2 mb-2 pl-5 flex flex-col gap-1 list-decimal text-text-secondary">
                  {p.steps.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ol>
                <a className="underline" href={p.link} target="_blank" rel="noreferrer">
                  Open {p.name} settings
                </a>
              </details>
            ))}
          </>
        )}
        {error && <ErrorBlock message={error} />}
      </PanelBody>
    </Panel>
  )
}

function Confirm({ found, onSave, onCancel }: { found: ExchangeKeyFound; onSave: () => Promise<void>; onCancel: () => void }) {
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-base">
        This is a <span className="font-medium">{found.provider.name}</span> key, and it works.
      </p>
      <div>
        <div className="label mb-1">It reaches</div>
        {found.accounts.length === 0 && <span className="text-base text-text-secondary">No active account</span>}
        {found.accounts.map((a) => (
          <div key={a.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 border-b border-border-subtle last:border-b-0">
            <span className="flex flex-wrap items-center gap-2 text-base">
              {a.label}
              {a.is_new && <Tag tone="gray">New</Tag>}
            </span>
            <span className={`text-xs ${a.mode === 'auto' ? 'text-red-text' : 'text-text-secondary'}`}>
              {a.balance != null && `${usd(a.balance)} · `}
              {MODE_TEXT[a.mode]}
            </span>
          </div>
        ))}
      </div>
      <div>
        <div className="label mb-1">It can</div>
        <ul className="m-0 pl-5 list-disc text-base text-text-secondary">
          {found.can.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      </div>
      {found.notes.length > 0 && (
        <ul className="m-0 pl-5 list-disc text-xs text-text-secondary">
          {found.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
      {found.dropped.length > 0 && (
        <p role="alert" className="m-0 px-3 py-2 text-base text-red-text bg-red-bg">
          This key doesn’t reach {found.dropped.map((a) => a.label).join(', ')}. After saving, Tradespace stops watching and trading there. Orders and positions already open stay open.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <PressButton tier={found.dropped.length ? 'danger' : 'primary'} waiting="Saving…" failed="Not saved" onPress={onSave}>
          {found.replaces ? 'Replace key' : 'Save key'}
        </PressButton>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  )
}

function ProviderRow({ p, onRemoved }: { p: ExchangeProvider; onRemoved: (what: string, r: { providers: ExchangeProvider[]; restarting: boolean }) => void }) {
  const remove = async () => onRemoved(`${p.name} key removed.`, await exchangeKeys.remove(p.id))
  const warning = `Tradespace stops watching and trading your ${p.name} accounts. Orders and positions already open stay open there. The key itself keeps working until you replace it at ${p.name}.${p.id === 'hyperliquid' ? ' Cancel resting entries first: Tradespace places the stop when one fills only in part.' : ''}`
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 py-2 border-b border-border-subtle last:border-b-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{p.name}</span>
        <Tag>{p.set ? 'Key saved' : 'No key'}</Tag>
        {p.pending && <span className="text-xs text-text-secondary">Takes effect when the server restarts</span>}
        {p.by_host && <span className="text-xs text-text-secondary">Set on the host. Change it there.</span>}
      </div>
      {p.set && !p.by_host && (
        <PressButton tier="danger" waiting="Removing…" failed="Not removed" confirm={{ ask: warning, go: 'Remove key' }} aria-label={`Remove the ${p.name} key`} onPress={remove}>
          Remove
        </PressButton>
      )}
    </div>
  )
}
