// Where the made-up copy reads its settings from: ?data=, ?theme= and ?look= in the address, before the # or after it.
// A viewer that passes on only a plain #name can still say all of it: #research-ideas--empty--muted--dark.
import { SCENARIOS } from './scenario'

const PAGES = ['/trade', '/today', '/research/setups', '/research/setups/theses', '/research/regime', '/research/ideas', '/research/simulate', '/research/simulate/calendar', '/research/simulate/cashout', '/journal', '/journal/goals', '/agents', '/accounts', '/accounts/keys']

/** The route and settings a plain #name stands for; null when it isn't one. */
export function plainName(hash: string): string | null {
  const [name = '', ...words] = hash.replace(/^#/, '').split('--')
  if (!/^[a-z][a-z0-9-]*$/i.test(name)) return null
  const page = PAGES.find((p) => p.slice(1).replace(/\//g, '-') === name.toLowerCase())
  if (!page) return null
  const q = new URLSearchParams()
  for (const w of words) {
    if ((SCENARIOS as readonly string[]).includes(w)) q.set('data', w)
    else if (w === 'dark' || w === 'light') q.set('look', w)
    else if (w) q.set('theme', w)
  }
  return `#${page}${q.size ? `?${q}` : ''}`
}

/** One setting: from the address itself, else from after the #. */
export function setting(name: 'data' | 'theme' | 'look'): string | null {
  const inHash = location.hash.split('?')[1] ?? ''
  return new URLSearchParams(location.search).get(name) ?? new URLSearchParams(inHash).get(name)
}

/** Turns a plain #name into its route, now and whenever the viewer changes it. */
export function readPlainNames() {
  const to = plainName(location.hash)
  if (to) location.replace(to)
  addEventListener('hashchange', () => {
    const next = plainName(location.hash)
    if (!next) return
    location.replace(next)
    location.reload()
  })
}
