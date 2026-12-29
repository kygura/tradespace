import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { AccountMenu } from './AccountMenu'
import { BottomLine } from './BottomLine'
import { SayOrder } from './SayOrder'
import { Find } from './Find'
import { KeysHelp } from './KeysHelp'
import { LimitsLine } from './LimitsLine'
import { Said } from './Said'
import { proprApi } from '../../lib/api'
import { recentCoins } from '../../lib/coins'
import { useVisiblePoll } from '../../lib/hooks'
import { keyAction } from '../../lib/keys'
import { MENU, pageOf, sectionOf } from '../../lib/places'
import { ProposalsCtx, useProposals } from '../../lib/proposals'
import { tradePath } from '../../lib/trade'

// AppShell: the menu, the account line under it, the page, and a line of prices along the bottom. On a phone the menu is
// the same five words at the bottom, and the account line is the button at the top. Find and the keyboard live here.

const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || (t.matches('input, textarea, select') && !t.matches('[type=checkbox], [type=radio], [type=button]')))

export function AppShell({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const proposals = useVisiblePoll(() => proprApi.proposals(), 60_000)
  const [over, setOver] = useState<'find' | 'keys' | { say: string } | null>(null)
  const section = sectionOf(pathname)
  const page = section?.pages && pageOf(pathname, section.pages)
  const menu = MENU.map((item) => (
    <Link key={item.label} to={item.to} aria-current={item === section ? 'page' : undefined} className="app-nav-link">
      {item.label}
    </Link>
  ))
  const newPlan = () => navigate(tradePath(recentCoins()[0] ?? 'BTC'), { state: { ticket: true } })

  const onKey = (e: KeyboardEvent) => {
    const a = keyAction(e, { typing: typing(e.target), dialog: !!document.querySelector('dialog[open]') })
    if (!a || e.defaultPrevented) return
    e.preventDefault()
    if (a.do === 'find') setOver('find')
    else if (a.do === 'help') setOver('keys')
    else if (a.do === 'page') navigate(MENU[a.n - 1]!.to)
    else if (a.do === 'plan') newPlan()
    else {
      // On Trade the first of the list is the coin on the chart already.
      const coin = recentCoins()[section?.to === '/trade' ? 1 : 0]
      if (coin) navigate(tradePath(coin))
    }
  }
  const key = useRef(onKey)
  key.current = onKey
  useEffect(() => {
    const listen = (e: KeyboardEvent) => key.current(e)
    document.addEventListener('keydown', listen)
    return () => document.removeEventListener('keydown', listen)
  }, [])

  return (
    <ProposalsCtx.Provider value={proposals}>
      <div className="app">
        <header className="app-topbar">
          <Link to="/trade" className="app-wordmark">
            Tradespace
          </Link>
          <nav aria-label="Main" className="app-nav">
            {menu}
          </nav>
          <div className="app-right">
            <Waiting />
            <button type="button" className="find-btn" aria-label="Find" aria-haspopup="dialog" aria-keyshortcuts="Control+K" onClick={() => setOver('find')}>
              <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <circle cx="7" cy="7" r="4.25" />
                <path d="m10.25 10.25 3.25 3.25" />
              </svg>
              <span>Find</span>
              <kbd>Ctrl K</kbd>
            </button>
            <AccountMenu className="who--bar" />
          </div>
        </header>

        <LimitsLine account={<AccountMenu className="who--line" />} />
        {section?.pages && (
          <nav aria-label="Pages here" className="app-subnav">
            {section.pages.map((p) => (
              <Link key={p.to} to={p.to} aria-current={p === page ? 'page' : undefined} className="app-nav-link">
                {p.label}
              </Link>
            ))}
          </nav>
        )}

        <main className="app-main">{children}</main>
        <BottomLine />

        <nav aria-label="Main" className="app-tabbar">
          {menu}
        </nav>
        <Said />
        {over === 'find' && <Find onClose={() => setOver((o) => (o === 'find' ? null : o))} onPlan={newPlan} onKeys={() => setOver('keys')} onSay={(say) => setOver({ say })} />}
        {over && typeof over === 'object' && <SayOrder start={over.say} onClose={() => setOver((o) => (o && typeof o === 'object' ? null : o))} />}
        {over === 'keys' && <KeysHelp onClose={() => setOver((o) => (o === 'keys' ? null : o))} />}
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
