import { useState, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router'
import { EasedNumber } from './EasedNumber'
import { StatusDot, type DotStatus } from './Badge'
import { AppMenu } from './AppMenu'
import { api, errText } from '../../lib/api'
import { reasonText } from '../../lib/errors'
import { useDesk } from '../../lib/desk'
import { useMids } from '../../lib/hooks'
import { ago } from '../../lib/num'
import type { DeskState } from '../../lib/types'

// Ported from hypertrade (src/ui/components/AppShell.tsx).
// AppShell — docs/design/README.md §5. TopBar (>=1200) / TopStrip + bottom tab bar
// (<1200: the eight links need that much beside the Propr button and the menu) via CSS breakpoints only, no JS matchMedia. NAV is one cell per screen;
// every cell shows in the tab bar. Trimmed for the desk: no ASK drawer and no
// collector heartbeat; the freshness cluster is the Propr read (state, age and
// a Sync button), with a short mids ticker beside it on wide screens.

export const NAV = [
  { to: '/today', label: 'Today', tab: 'Today', glyph: '≋' },
  { to: '/regime', label: 'Regime', tab: 'Regime', glyph: '◐' },
  { to: '/goals', label: 'Goals', tab: 'Goals', glyph: '⌁' },
  { to: '/theses', label: 'Theses', tab: 'Theses', glyph: '¶' },
  { to: '/journal', label: 'Journal', tab: 'Journal', glyph: '✎' },
  { to: '/performance', label: 'Performance', tab: 'Perf', glyph: '◢' },
  { to: '/simulate', label: 'Simulate', tab: 'Sim', glyph: '⑂' },
  { to: '/accounts', label: 'Accounts', tab: 'Accts', glyph: '◉' },
]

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

const TICKER = ['BTC', 'ETH', 'HYPE']

export function AppShell({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  const { state, setState, signOut, passwordRequired } = useDesk()
  const mids = useMids()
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
    <div className="min-h-dvh flex flex-col">
      <header className="app-topbar sticky top-0 z-40 h-[var(--topbar-h)] flex items-center gap-3 px-3 border-b border-border bg-topbar">
        <Link to="/today" className="app-wordmark flex-shrink-0 flex items-center gap-1.5 text-sm uppercase font-semibold tracking-wider font-display">
          Tradespace
          <span className="app-wordmark-dot inline-block w-1.5 h-1.5 bg-accent" />
        </Link>

        <nav aria-label="Main" className="app-nav hidden min-[1200px]:flex items-center gap-3 min-w-0">
          {NAV.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              aria-current={isActive(pathname, item.to) ? 'page' : undefined}
              className={`app-nav-link whitespace-nowrap text-xs font-control [text-transform:var(--control-case)] tracking-[var(--control-tracking)] font-[number:var(--control-weight)] pb-1 ${
                isActive(pathname, item.to) ? 'tab-active' : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              {item.label}
            </Link>
          ))}
        </nav>

        <div className="app-topbar-right ml-auto flex items-center gap-2 min-w-0">
          {mids && (
            <span className="app-ticker hidden 2xl:flex items-center text-xs tabular" title="Hyperliquid mid prices, refreshed every 15 seconds">
              {TICKER.map((c) => (
                <span key={c} className="app-ticker-cell whitespace-nowrap px-2.5 first:pl-0 border-l border-border-subtle first:border-l-0">
                  <span className="text-text-secondary">{c}</span> <EasedNumber className="text-text-primary" value={mids[c]} />
                </span>
              ))}
            </span>
          )}

          <button
            type="button"
            onClick={canSync && !syncing ? sync : undefined}
            aria-disabled={!canSync || syncing}
            aria-label={canSync ? `Propr: ${propr.label}. Sync now` : propr.label}
            title={[syncError ?? propr.title, canSync ? 'Sync now.' : null].filter(Boolean).join(' ')}
            className={`app-propr group inline-flex items-center gap-1.5 h-[var(--control-md)] px-2.5 rounded-control border text-xs whitespace-nowrap transition-colors duration-300 ${
              tone === 'down' ? 'border-red/40 bg-red-bg' : 'border-border'
            } ${canSync ? 'cursor-pointer hover:bg-hover' : 'cursor-default'}`}
          >
            <StatusDot status={tone} />
            <span className="font-medium text-text-primary">Propr</span>
            <span className={`hidden lg:inline ${tone === 'down' ? 'text-red-text' : 'text-text-secondary'}`}>{chipLabel}</span>
            {canSync && (
              <span aria-hidden className={`text-text-secondary group-hover:text-text-primary leading-none ${syncing ? 'opacity-40' : ''}`}>
                ↻
              </span>
            )}
          </button>

          <AppMenu passwordRequired={passwordRequired} onSignOut={() => void signOut()} />
        </div>
      </header>

      <main className="flex-1 pb-[calc(56px+env(safe-area-inset-bottom))] min-[1200px]:pb-0">{children}</main>

      <nav
        aria-label="Main"
        className="app-tabbar min-[1200px]:hidden fixed bottom-0 left-0 right-0 z-40 flex bg-topbar border-t border-border"
        style={{ height: 'calc(56px + env(safe-area-inset-bottom))', paddingBottom: 'env(safe-area-inset-bottom)' }}
      >
        {NAV.map((item) => {
          const active = isActive(pathname, item.to)
          return (
            <Link
              key={item.to}
              to={item.to}
              aria-current={active ? 'page' : undefined}
              className={`app-tab flex-1 basis-0 min-w-0 flex flex-col items-center justify-center gap-0.5 border-t-2 ${
                active ? 'border-accent text-text-primary' : 'border-transparent text-text-secondary'
              }`}
            >
              <span aria-hidden="true" className="text-md leading-none">{item.glyph}</span>
              <span className="text-2xs font-control [text-transform:var(--control-case)] whitespace-nowrap tracking-normal font-[number:var(--control-weight)]">{item.tab}</span>
            </Link>
          )
        })}
      </nav>
    </div>
  )
}
