// Where every page lives, what the menu calls it, and where an old address goes now.

export interface Place {
  to: string
  label: string
  /** Its old name, so Find still finds it. */
  was?: string
}
export interface Section extends Place {
  /** The pages of a menu item that has more than one. */
  pages?: readonly Place[]
}

export const RESEARCH = '/research'
/** Views, setups and plans on one page (docs/setups.md). Called Setups until the end of December 2026. */
export const PLANS = '/research/plans'
export const THESES = '/research/plans/theses'
export const SIMULATE = '/research/simulate'
export const GOALS = '/journal/goals'
export const ACCOUNTS = '/accounts'
export const AGENTS = '/agents'

/** The menu, in the order of the keys 1 to 5. */
export const MENU: readonly Section[] = [
  { to: '/trade', label: 'Trade' },
  { to: '/today', label: 'Today' },
  {
    to: RESEARCH,
    label: 'Research',
    pages: [
      { to: PLANS, label: 'Plans', was: 'setups' },
      { to: '/research/regime', label: 'Regime' },
      { to: '/research/ideas', label: 'Ideas' },
      { to: SIMULATE, label: 'Simulate' },
    ],
  },
  {
    to: '/journal',
    label: 'Journal',
    pages: [
      { to: '/journal', label: 'Trades' },
      { to: GOALS, label: 'Goals' },
    ],
  },
  { to: AGENTS, label: 'Agents' },
]
/** Opens from the account line, not from the menu. */
export const ACCOUNT: Section = {
  to: ACCOUNTS,
  label: 'Accounts',
  pages: [
    { to: ACCOUNTS, label: 'Accounts' },
    { to: '/accounts/keys', label: 'Exchange keys' },
  ],
}

const under = (pathname: string, to: string) => pathname === to || pathname.startsWith(`${to}/`)

/** The section a page belongs to. */
export const sectionOf = (pathname: string): Section | null => [...MENU, ACCOUNT].find((s) => under(pathname, s.to)) ?? null

/** Which of a section's pages is open: the closest address, so /journal/goals isn't also Trades. */
export const pageOf = (pathname: string, pages: readonly Place[]): Place | null =>
  pages.filter((p) => under(pathname, p.to)).sort((a, b) => b.to.length - a.to.length)[0] ?? null

/** Every page once, for Find. A page named like its section says so once. */
export const ALL_PAGES: readonly (Place & { section?: string })[] = [...MENU, ACCOUNT].flatMap((s) => (s.pages ? s.pages.map((p) => (p.label === s.label ? p : { ...p, section: s.label })) : [s])).concat({ to: THESES, label: 'Coin theses', section: 'Research' })

/** Addresses from before December 2026: the first part, and what took its place. The rest of the address stays. */
const MOVED: Record<string, string> = {
  regime: '/research/regime',
  theses: THESES,
  simulate: SIMULATE,
  goals: GOALS,
  keys: AGENTS,
  'exchange-keys': '/accounts/keys',
}

/** The new address of an old one, or null when it never was one. */
export function movedTo(pathname: string): string | null {
  // Performance is part of the Journal now, whichever account it was open on.
  if (/^\/(journal\/)?performance(\/|$)/.test(pathname)) return '/journal'
  // Plans was called Setups, and theses were a page of their own under Research.
  const folded = /^\/research\/(setups|theses)(\/.*)?$/.exec(pathname)
  if (folded) return `${folded[1] === 'setups' ? PLANS : THESES}${folded[2] ?? ''}`.replace(/\/+$/, '')
  const [first = '', ...rest] = pathname.replace(/^\/+|\/+$/g, '').split('/')
  const to = Object.hasOwn(MOVED, first) ? MOVED[first] : null
  return to ? [to, ...rest].join('/') : null
}
