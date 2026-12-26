import { useRef, useState, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router'
import { StatusDot, type DotStatus } from './Tag'
import { AccountStrip } from './AccountStrip'
import { AppMenu } from './AppMenu'
import { Said } from './Said'
import { Sheet } from './Sheet'
import { api, errText, proprApi } from '../../lib/api'
import { reasonText } from '../../lib/errors'
import { useDesk } from '../../lib/desk'
import { useVisiblePoll } from '../../lib/hooks'
import { ProposalsCtx } from '../../lib/proposals'
import { ago } from '../../lib/num'
import type { DeskState } from '../../lib/types'

// AppShell: the menu, the account strip under it, and on a phone a tab bar at the bottom. Four pages have a place of
// their own; the ones read now and then are under More.

const ICON = {
  trade: 'M4 3v3m0 5v2M4 6h0a1 1 0 0 1 1 1v3a1 1 0 0 1-2 0V7a1 1 0 0 1 1-1M12 2v2m0 6v3M12 4h0a1 1 0 0 1 1 1v4a1 1 0 0 1-2 0V5a1 1 0 0 1 1-1',
  today: 'M8 1.5v1M8 13.5v1M1.5 8h1M13.5 8h1M3.4 3.4l.7.7M11.9 11.9l.7.7M12.6 3.4l-.7.7M4.1 11.9l-.7.7M11 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  journal: 'M4 2h8a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1M6 5h4M6 8h4M6 11h2',
  accounts: 'M2 5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1zM11 8.5h1M2 6.5h12',
  more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
}

export const NAV = [
  { to: '/trade', label: 'Trade', icon: ICON.trade },
  { to: '/today', label: 'Today', icon: ICON.today },
  { to: '/journal', label: 'Journal', icon: ICON.journal },
  { to: '/accounts', label: 'Accounts', icon: ICON.accounts },
]
export const MORE = [
  { to: '/regime', label: 'Regime' },
  { to: '/theses', label: 'Theses' },
  { to: '/goals', label: 'Goals' },
  { to: '/performance', label: 'Performance' },
  { to: '/simulate', label: 'Simulate' },
]

function Icon({ d, bold = false }: { d: string; bold?: boolean }) {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={bold ? 2.4 : 1.3} strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  )
}

export function isActive(pathname: string, to: string): boolean {
  return pathname === to || pathname.startsWith(`${to}/`)
}

export interface ProprStatus {
  status: DotStatus
  label: string
  /** The chip's short form, beside the word Propr. */
  short: string
  /** What went wrong, for the tooltip. */
  title?: string
}

/** The Propr dot: quiet when sync is off, red with the error when the last read failed, green with its age otherwise. */
export function proprStatus(p: DeskState['propr'] | undefined, now = Date.now()): ProprStatus {
  if (!p) return { status: 'unknown', label: 'Propr —', short: '—' }
  if (!p.enabled) return { status: 'unknown', label: 'Propr not connected', short: 'off', title: 'The accounts use the journal’s own numbers.' }
  if (p.error) return { status: 'down', label: 'Propr error', short: 'error', title: reasonText(p.error, 'The last read of Propr failed.') }
  if (!p.readAt) return { status: 'unknown', label: 'Reading Propr…', short: 'reading…' }
  const stale = now - Date.parse(p.readAt) > 10 * 60_000
  return { status: stale ? 'degraded' : 'ok', label: `Propr read ${ago(p.readAt, now)}`, short: ago(p.readAt, now) }
}

export function AppShell({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  const { state, setState, signOut, passwordRequired } = useDesk()
  const proposals = useVisiblePoll(() => proprApi.proposals(), 60_000)
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState<string | null>(null)
  const propr = proprStatus(state?.propr)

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

  const tone = syncError || propr.status === 'down' ? 'down' : propr.status
  const chipLabel = syncing ? 'syncing…' : syncError ? 'sync failed' : propr.short
  const canSync = !!state?.propr.enabled

  return (
    <ProposalsCtx.Provider value={proposals}>
      <div className="min-h-dvh flex flex-col">
        <header className="app-topbar sticky top-0 z-40 h-[var(--topbar-h)] flex items-center gap-4 px-3 border-b border-border bg-panel">
          <Link to="/trade" className="app-wordmark flex-shrink-0 text-base font-semibold text-text-primary no-underline">
            Tradespace
          </Link>

          <nav aria-label="Main" className="hidden lg:flex items-center gap-1 min-w-0">
            {NAV.map((item) => (
              <Link key={item.to} to={item.to} aria-current={isActive(pathname, item.to) ? 'page' : undefined} className="app-nav-link">
                {item.label}
              </Link>
            ))}
            <More pathname={pathname} className="app-nav-link">
              More <span aria-hidden="true">▾</span>
            </More>
          </nav>

          <div className="ml-auto flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={canSync && !syncing ? sync : undefined}
              aria-disabled={!canSync || syncing}
              aria-label={canSync ? `Propr: ${propr.label}. Sync now` : propr.label}
              title={[syncError ?? propr.title, canSync ? 'Sync now.' : null].filter(Boolean).join(' ')}
              className={`btn btn--quiet whitespace-nowrap ${canSync ? '' : '!cursor-default'}`}
            >
              <StatusDot status={tone} />
              <span className={tone === 'down' ? 'text-red-text' : 'text-text-secondary'}>Propr {chipLabel}</span>
            </button>
            <AppMenu passwordRequired={passwordRequired} onSignOut={() => void signOut()} />
          </div>
        </header>

        <AccountStrip />

        <main className="flex-1 min-w-0 pb-[calc(var(--tabbar-h)+env(safe-area-inset-bottom))] lg:pb-0">{children}</main>

        <nav aria-label="Main" className="app-tabbar lg:hidden">
          {NAV.map((item) => (
            <Link key={item.to} to={item.to} aria-current={isActive(pathname, item.to) ? 'page' : undefined}>
              <Icon d={item.icon} />
              {item.label}
            </Link>
          ))}
          <More pathname={pathname}>
            <Icon d={ICON.more} bold />
            More
          </More>
        </nav>
        <Said />
      </div>
    </ProposalsCtx.Provider>
  )
}

/** The pages under More, in a sheet beside its button. */
function More({ pathname, className = '', children }: { pathname: string; className?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const here = MORE.some((m) => isActive(pathname, m.to))
  return (
    <>
      <button ref={button} type="button" className={className} aria-haspopup="dialog" aria-expanded={open} aria-current={here ? 'true' : undefined} onClick={() => setOpen(true)}>
        {children}
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} anchor={button} label="More pages" width={200}>
        <nav aria-label="More pages" className="p-2 grid">
          {MORE.map((m) => (
            <Link key={m.to} to={m.to} onClick={() => setOpen(false)} aria-current={isActive(pathname, m.to) ? 'page' : undefined} className="app-nav-link">
              {m.label}
            </Link>
          ))}
        </nav>
      </Sheet>
    </>
  )
}
