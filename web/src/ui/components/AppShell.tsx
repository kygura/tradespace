import { useState, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router'
import { Button } from './Button'
import { EasedNumber } from './EasedNumber'
import { StatusDot, type DotStatus } from './Badge'
import { ThemeSwitcher } from './ThemeSwitcher'
import { api, errText } from '../../lib/api'
import { useDesk } from '../../lib/desk'
import { useMids } from '../../lib/hooks'
import { ago } from '../../lib/num'
import type { DeskState } from '../../lib/types'

// Ported from hypertrade (src/ui/components/AppShell.tsx).
// AppShell — docs/design/README.md §5. TopBar (>=768) / TopStrip + bottom tab bar
// (<768) via CSS breakpoints only, no JS matchMedia. NAV is one cell per screen;
// every cell shows in the tab bar. Trimmed for the desk: no ASK drawer and no
// collector heartbeat; the freshness cluster is the Propr read (state, age and
// a Sync button), with a short mids ticker beside it on wide screens.

export const NAV = [
  { to: '/today', label: 'Today', tab: 'Today', glyph: '≋' },
  { to: '/regime', label: 'Regime', tab: 'Regime', glyph: '◐' },
  { to: '/five-year', label: 'Five-year', tab: '5-yr', glyph: '⌁' },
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
  /** The full error, for the tooltip. */
  title?: string
}

/** The Propr dot: quiet when sync is off, red with the error when the last read failed, green with its age otherwise. */
export function proprStatus(p: DeskState['propr'] | undefined, now = Date.now()): ProprStatus {
  if (!p) return { status: 'unknown', label: 'Propr —' }
  if (!p.enabled) return { status: 'unknown', label: 'Propr not connected', title: 'PROPR_API_KEY is not set on the server; the accounts use the journal’s own numbers.' }
  if (p.error) return { status: 'down', label: 'Propr error', title: p.error }
  if (!p.readAt) return { status: 'unknown', label: 'Reading Propr…' }
  const stale = now - Date.parse(p.readAt) > 10 * 60_000
  return { status: stale ? 'degraded' : 'ok', label: `Propr read ${ago(p.readAt, now)}` }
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

  return (
    <div className="min-h-dvh flex flex-col">
      <header className="app-topbar sticky top-0 z-40 h-[var(--topbar-h)] flex items-center justify-between gap-2 px-3 border-b border-border bg-topbar">
        <Link to="/today" className="app-wordmark flex items-center gap-1.5 text-sm uppercase font-semibold tracking-wider font-display">
          Tradespace
          <span className="app-wordmark-dot inline-block w-1.5 h-1.5 bg-accent" />
        </Link>

        <nav className="app-nav hidden md:flex items-center gap-3">
          {NAV.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              aria-current={isActive(pathname, item.to) ? 'page' : undefined}
              className={`app-nav-link text-xs font-control [text-transform:var(--control-case)] tracking-[var(--control-tracking)] font-[number:var(--control-weight)] pb-1 ${
                isActive(pathname, item.to) ? 'tab-active' : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              {item.label}
            </Link>
          ))}
        </nav>

        <div className="flex items-center gap-1.5 md:gap-3 min-w-0">
          {mids && (
            <span className="hidden 2xl:flex items-center gap-3 text-xs tabular text-text-secondary" title="Hyperliquid mid prices, refreshed every 15 seconds">
              {TICKER.map((c) => (
                <span key={c} className="whitespace-nowrap">
                  {c} <EasedNumber className="text-text-primary" value={mids[c]} />
                </span>
              ))}
            </span>
          )}
          <span className="flex items-center gap-1.5 min-w-0" title={syncError ?? propr.title}>
            <StatusDot status={syncError ? 'down' : propr.status} />
            <span className={`hidden lg:inline text-xs truncate ${syncError || propr.status === 'down' ? 'text-red-text' : 'text-text-secondary'}`}>{syncing ? 'Reading Propr…' : syncError ? 'Propr: sync failed' : propr.label}</span>
            <span className="lg:hidden max-[420px]:hidden text-xs text-text-secondary">Propr</span>
          </span>
          {state?.propr.enabled && (
            <Button tier="ghost" onClick={sync} disabled={syncing} className="whitespace-nowrap">
              Sync
            </Button>
          )}
          <ThemeSwitcher />
          {passwordRequired && (
            <Button tier="ghost" onClick={() => void signOut()} className="whitespace-nowrap">
              Sign out
            </Button>
          )}
        </div>
      </header>

      <main className="flex-1 pb-[calc(56px+env(safe-area-inset-bottom))] md:pb-0">{children}</main>

      <nav
        aria-label="primary"
        className="app-tabbar md:hidden fixed bottom-0 left-0 right-0 z-40 flex bg-topbar border-t border-border"
        style={{ height: 'calc(56px + env(safe-area-inset-bottom))', paddingBottom: 'env(safe-area-inset-bottom)' }}
      >
        {NAV.map((item) => {
          const active = isActive(pathname, item.to)
          return (
            <Link
              key={item.to}
              to={item.to}
              aria-current={active ? 'page' : undefined}
              className={`app-tab flex-1 flex flex-col items-center justify-center gap-0.5 border-t-2 ${
                active ? 'border-accent text-text-primary' : 'border-transparent text-text-secondary'
              }`}
            >
              <span className="text-md leading-none">{item.glyph}</span>
              <span className="text-2xs font-control [text-transform:var(--control-case)] tracking-[min(var(--control-tracking),0.02em)] font-[number:var(--control-weight)]">{item.tab}</span>
            </Link>
          )
        })}
      </nav>
    </div>
  )
}
