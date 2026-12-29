// Replaces fetch, localStorage and WebSocket before the app starts, so the page can't reach a server, keep anything or
// place, cancel or close an order. Reads answer from data.ts; every write is refused.
import { hyperliquid, streamed } from './hyperliquid'
import { answer } from './data'
import { readPlainNames, setting } from './address'
import { SCENARIOS, type Scenario } from './scenario'

const SLOW_MS = 3_000

export function scenario(): Scenario {
  const q = setting('data')
  // A sandboxed viewer has no storage at all.
  let kept: string | null = null
  try {
    kept = sessionStorage.getItem('fixtures.data')
  } catch {}
  const s = SCENARIOS.find((x) => x === (q ?? kept)) ?? 'ordinary'
  try {
    sessionStorage.setItem('fixtures.data', s)
  } catch {}
  return s
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** What a broken server really sends: driver text, setting names, commands. None of it may show on a page. */
const RAW = [
  'SQLITE_BUSY: database is locked at /srv/app/store.ts:118',
  'Set KV_REST_API_URL and KV_REST_API_TOKEN, then run: bun run journal',
  'fetch failed: connect ECONNREFUSED 10.0.0.7:6379',
]

function memoryStorage(): Storage {
  const m = new Map<string, string>()
  return {
    get length() {
      return m.size
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  }
}

/** Connects to nothing. It answers what is subscribed to once a second with made-up messages, or never (`?data=silent`). */
class FakeSocket extends EventTarget {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  readyState = 0
  onopen: ((e: Event) => void) | null = null
  onclose: ((e: Event) => void) | null = null
  onmessage: ((e: Event) => void) | null = null
  onerror: ((e: Event) => void) | null = null
  static quiet = false
  /** Open connections, for looking at from the console. */
  static open = 0
  private subs = new Map<string, Parameters<typeof streamed>[0]>()
  private beat: ReturnType<typeof setInterval> | null = null
  private say(sub: Parameters<typeof streamed>[0], first: boolean) {
    const msg = FakeSocket.quiet ? null : streamed(sub, first)
    if (msg) this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(msg) }))
  }
  constructor(readonly url: string) {
    super()
    setTimeout(() => {
      if (this.readyState !== 0) return
      this.readyState = 1
      FakeSocket.open++
      this.beat = setInterval(() => this.subs.forEach((x) => this.say(x, false)), 1_000)
      const e = new Event('open')
      this.onopen?.(e)
      this.dispatchEvent(e)
    }, 0)
  }
  send(text: string) {
    const m = JSON.parse(text) as { method?: string; subscription?: Parameters<typeof streamed>[0] }
    if (!m.subscription) return
    const key = JSON.stringify(m.subscription)
    if (m.method !== 'subscribe') return void this.subs.delete(key)
    this.subs.set(key, m.subscription)
    setTimeout(() => this.subs.has(key) && this.say(m.subscription!, true), 0)
  }
  close() {
    if (this.readyState === 1) FakeSocket.open--
    if (this.beat) clearInterval(this.beat)
    this.readyState = 3
  }
}

/** What addresses are read against: opened from a disk there is no server in the address, so a made-up one stands in. */
const BASE = location.protocol.startsWith('http') ? location.href : 'http://tradespace.invalid/'

export function install() {
  readPlainNames()
  const s = scenario()
  const look = setting('look')
  const store = memoryStorage()
  if (look) store.setItem('tradespace.theme', look)
  const theme = setting('theme')
  if (theme) store.setItem('tradespace.style', theme)
  // With nothing answering, a draft from before is still there.
  if (s === 'failed') store.setItem('tradespace.draft.BTC', JSON.stringify({ at: new Date().toISOString(), data: { side: 'long', stop: '62900', note: '', ladder: [{ price: '63980', size: '' }], target: '66200' } }))
  Object.defineProperty(window, 'localStorage', { value: store, configurable: true })
  FakeSocket.quiet = s === 'silent' || s === 'failed'
  // No service worker either: it would outlive the page.
  Object.defineProperty(navigator, 'serviceWorker', { value: undefined, configurable: true })
  window.WebSocket = FakeSocket as unknown as typeof WebSocket

  let n = 0
  let stateReads = 0
  window.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, BASE)
    const method = (init?.method ?? 'GET').toUpperCase()
    if (s === 'slow') await wait(SLOW_MS)
    if (url.hostname === 'api.hyperliquid.xyz') {
      if (url.pathname !== '/info') return json({ error: 'fixtures: only reads' }, 403)
      if (s === 'failed') return new Response('upstream connect error', { status: 500 })
      return json(hyperliquid(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>))
    }
    if (url.origin !== new URL(BASE).origin) return Promise.reject(new TypeError('fixtures: no network'))
    if (url.pathname === '/api/session') return json({ authed: true, passwordRequired: true })
    // Some posts only work something out and save nothing.
    const reads = method === 'GET' || (method === 'POST' && (url.pathname === '/api/plans/check' || url.pathname === '/api/orders/say' || url.pathname === '/api/desk-agent' || url.pathname === '/api/branches/calendar' || url.pathname === '/api/branches/chat' || url.pathname === '/api/screenshot' || url.pathname === '/api/branches/liquidity' || url.searchParams.get('preview') === '1'))
    if (!reads) return json({ error: 'This is a test copy with made-up data. Nothing is saved or sent.' }, 403)
    if (s === 'failed') return json({ error: RAW[n++ % RAW.length] }, 500)
    // One failed read of the desk's state, then a healthy server.
    if (s === 'blip' && url.pathname === '/api/state' && stateReads++ < 1) return json({ error: RAW[0] }, 500)
    const body = answer(url, s, typeof init?.body === 'string' ? (JSON.parse(String(init.body)) as unknown) : undefined)
    return body === undefined ? json({ error: 'not found' }, 404) : json(body)
  }
}
