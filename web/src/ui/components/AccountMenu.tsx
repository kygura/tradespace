import { useRef, useState } from 'react'
import { Link } from 'react-router'
import { accountLine, accountName, modeWord, nextReset, oldRead, openAccounts } from '../../lib/accountLine'
import { api, errText } from '../../lib/api'
import { connection } from '../../lib/connection'
import { useDesk } from '../../lib/desk'
import { useInstall } from '../../lib/install'
import { LOOKS, THEMES, useLook, useTheme } from '../../lib/look'
import { ago, fmt, usd } from '../../lib/num'
import { ACCOUNTS } from '../../lib/places'
import { useProposals } from '../../lib/proposals'
import type { DeskState } from '../../lib/types'
import { Button } from './Button'
import { Segmented } from './Segmented'
import { Sheet } from './Sheet'
import { Tag } from './Tag'

// AccountMenu: which account the desk works on, its limits on a phone, reading Propr again, the theme, dark or light, and signing out.

/** One sentence on Propr's own numbers: when they were read, or why they weren't. */
export function proprLine(p: DeskState['propr'], now = Date.now()): { text: string; failed?: boolean } {
  if (!p.enabled) return { text: 'Propr isn’t connected. The accounts use the journal’s own numbers.' }
  // The firm's own answer is a request line and a code; what matters is that it isn't showing the account.
  if (p.error) return { text: `Propr isn’t showing this account right now.${p.readAt ? ` Last read ${ago(p.readAt, now)}.` : ''}`, failed: true }
  if (!p.readAt) return { text: 'Reading Propr…' }
  return { text: `Propr read ${ago(p.readAt, now)}.` }
}

/** The account's button: in the account line on a desktop, in the top bar on a phone. */
export function AccountMenu({ className = '' }: { className?: string }) {
  const desk = useDesk()
  const { state, setState, account, setAccount, passwordRequired, signOut } = desk
  const proposals = useProposals()
  const [open, setOpen] = useState(false)
  const [look, setLook] = useLook()
  const [theme, setTheme] = useTheme()
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState<string | null>(null)
  const install = useInstall()
  const button = useRef<HTMLButtonElement>(null)
  const close = () => setOpen(false)
  const mode = state && modeWord(state, account, proposals.data?.modes)
  const line = state && accountLine(state, account)
  const answers = connection(desk)

  const sync = async () => {
    setSyncing(true)
    setSyncError(null)
    try {
      setState((await api<{ state: DeskState }>('/api/propr/sync', { method: 'POST', body: {} })).state)
    } catch (e) {
      setSyncError(errText(e))
    } finally {
      setSyncing(false)
    }
  }
  const propr = state && proprLine(state.propr)
  const trouble = !!syncError || !!propr?.failed
  const old = state && oldRead(state, account)
  const room = !line ? null : line.old ? `Read ${ago(line.old)}` : line.noStop.length ? 'A trade has no stop' : `${usd(line.leftToday)} left today`

  return (
    <>
      <button ref={button} type="button" className={`who ${className}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
        <span className="min-w-0">
          <span className="block truncate">{state ? accountName(state, account) : 'Account'}</span>
          {answers.tone === 'down' ? (
            <span className="who-left who-left--down">{answers.text}</span>
          ) : (
            room && <span className="who-left">{room}</span>
          )}
        </span>
        {old ? <Tag>Not read lately</Tag> : trouble ? <Tag tone="amber">Not synced</Tag> : mode && <Tag tone="amber">{mode}</Tag>}
        <span className="chev" aria-hidden="true" />
      </button>
      <Sheet open={open} onClose={close} anchor={button} label="Account" width={320}>
        <div className="p-3 flex flex-col gap-3">
          {state && line && (
            <>
              <div role="radiogroup" aria-label="Account" className="menu-list">
                {openAccounts(state).map((id) => (
                  <button key={id} type="button" role="radio" aria-checked={id === account} className="menu-row" onClick={() => setAccount(id)}>
                    {accountName(state, id)}
                    <span className="text-text-muted">{usd(accountLine(state, id).balance)}</span>
                  </button>
                ))}
              </div>
              <dl className="kv lg:hidden">
                {(
                  [
                    ['Left today', line.known ? `${usd(line.leftToday)} of ${usd(line.dayLimit)}` : '—'],
                    ['Above the floor', line.known ? usd(line.aboveFloor) : '—'],
                    ['At risk now', line.old ? '—' : line.noStop.length ? `No stop: ${line.noStop.join(', ')}` : `${fmt(line.riskPct)}% of ${fmt(state.limits.openRisk)}%`],
                    ...(line.target != null ? [['To target', `${usd(line.toTarget)} of ${usd(line.targetUsd)}`]] : []),
                    ['Day starts again', nextReset(account, Date.now())],
                  ] as [string, string][]
                ).map(([k, v]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
              <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
                <span role="status" className={`min-w-0 break-words ${trouble && !old ? 'text-amber' : 'text-text-muted'}`}>
                  {syncError ?? propr!.text}
                </span>
                {state.propr.enabled && (
                  <Button disabled={syncing} onClick={() => void sync()}>
                    {syncing ? 'Reading…' : 'Read again'}
                  </Button>
                )}
              </div>
            </>
          )}
          <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
            <span className="text-text-muted">Theme</span>
            <Segmented label="Theme" options={THEMES} value={theme} onChange={setTheme} />
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-text-muted">Brightness</span>
            <Segmented label="Brightness" options={LOOKS} value={look} onChange={setLook} />
          </div>
          <div className="menu-list border-t border-border pt-2 -mb-1">
            <Link to={ACCOUNTS} className="menu-row" onClick={close}>
              Accounts and limits
            </Link>
            {install && (
              <button
                type="button"
                className="menu-row"
                onClick={() => {
                  close()
                  install()
                }}
              >
                Install app
              </button>
            )}
            {passwordRequired && (
              <button
                type="button"
                className="menu-row"
                onClick={() => {
                  close()
                  void signOut()
                }}
              >
                Sign out
              </button>
            )}
          </div>
        </div>
      </Sheet>
    </>
  )
}
