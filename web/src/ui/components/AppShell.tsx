import { useRef, useState, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router'
import { AccountMenu } from './AccountMenu'
import { BottomLine, Prices } from './BottomLine'
import { LimitsLine } from './LimitsLine'
import { Said } from './Said'
import { Sheet } from './Sheet'
import { proprApi } from '../../lib/api'
import { useVisiblePoll } from '../../lib/hooks'
import { ProposalsCtx, useProposals } from '../../lib/proposals'

// AppShell: the menu, the account's limits in one line under it, the page, and a line of prices along the bottom. On a
// phone the menu is a row of five words at the bottom and the limits are in the account button.

interface Place {
  to: string
  label: string
}
/** The pages of a menu item that has more than one. */
const RESEARCH: Place[] = [
  { to: '/regime', label: 'Regime' },
  { to: '/theses', label: 'Theses' },
  { to: '/simulate', label: 'Simulate' },
]
const JOURNAL: Place[] = [
  { to: '/journal', label: 'Trades' },
  { to: '/performance', label: 'Performance' },
  { to: '/goals', label: 'Goals' },
]
const ACCOUNTS: Place[] = [
  { to: '/accounts', label: 'Accounts' },
  { to: '/exchange-keys', label: 'Exchange keys' },
]
const NAV: (Place & { pages?: Place[] })[] = [
  { to: '/trade', label: 'Trade' },
  { to: '/today', label: 'Today' },
  { to: '/journal', label: 'Journal', pages: JOURNAL },
  { to: '/accounts', label: 'Accounts', pages: ACCOUNTS },
  { to: '/regime', label: 'Research', pages: RESEARCH },
  { to: '/keys', label: 'Agents' },
]
/** The phone's fifth word opens the rest. */
const PHONE = NAV.slice(0, 4)
const MORE: Place[] = [...RESEARCH, { to: '/keys', label: 'Agents' }]

const isActive = (pathname: string, to: string) => pathname === to || pathname.startsWith(`${to}/`)
const isUp = (pathname: string, item: (typeof NAV)[number]) => (item.pages ?? [item]).some((p) => isActive(pathname, p.to))

export function AppShell({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  const proposals = useVisiblePoll(() => proprApi.proposals(), 60_000)
  const pages = NAV.find((item) => isUp(pathname, item))?.pages

  return (
    <ProposalsCtx.Provider value={proposals}>
      <div className="app">
        <header className="app-topbar">
          <Link to="/trade" className="app-wordmark">
            Tradespace
          </Link>
          <nav aria-label="Main" className="app-nav">
            {NAV.map((item) => (
              <Link key={item.label} to={item.to} aria-current={isUp(pathname, item) ? 'page' : undefined} className="app-nav-link">
                {item.label}
              </Link>
            ))}
          </nav>
          <Prices />
          <div className="app-right">
            <Waiting />
            <AccountMenu />
          </div>
        </header>

        {/* Accounts shows every limit in full. */}
        {!isActive(pathname, '/accounts') && <LimitsLine />}
        {pages && (
          <nav aria-label="Pages here" className="app-subnav">
            {pages.map((p) => (
              <Link key={p.to} to={p.to} aria-current={isActive(pathname, p.to) ? 'page' : undefined} className="app-nav-link">
                {p.label}
              </Link>
            ))}
          </nav>
        )}

        <main className="app-main">{children}</main>
        <BottomLine />

        <nav aria-label="Main" className="app-tabbar">
          {PHONE.map((item) => (
            <Link key={item.label} to={item.to} aria-current={isUp(pathname, item) ? 'page' : undefined}>
              {item.label}
            </Link>
          ))}
          <More pathname={pathname} />
        </nav>
        <Said />
      </div>
    </ProposalsCtx.Provider>
  )
}

/** Orders that wait for his yes, in sight on every page. */
function Waiting() {
  const n = useProposals().data?.items.filter((p) => p.status === 'pending').length ?? 0
  if (!n) return null
  return (
    <Link to="/today#waiting" className="waiting">
      {n} to approve
    </Link>
  )
}

/** The pages the phone's tab bar has no room for. */
function More({ pathname }: { pathname: string }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button ref={button} type="button" aria-haspopup="dialog" aria-expanded={open} aria-current={MORE.some((m) => isActive(pathname, m.to)) ? 'true' : undefined} onClick={() => setOpen(true)}>
        More
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} anchor={button} label="More pages" width={200}>
        <nav aria-label="More pages" className="menu-list p-2">
          {MORE.map((m) => (
            <Link key={m.to} to={m.to} onClick={() => setOpen(false)} aria-current={isActive(pathname, m.to) ? 'page' : undefined} className="menu-row">
              {m.label}
            </Link>
          ))}
        </nav>
      </Sheet>
    </>
  )
}
