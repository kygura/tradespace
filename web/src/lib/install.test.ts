import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { canInstall, initInstall, takeOffer } from './install'

const at = (p: string) => join(import.meta.dir, '../..', p)
const ORIGIN = 'https://tradespace.example'

/** The service worker in a made-up browser. Any use of a store, or of a request kept for later, throws. */
function worker(o: { onLine: boolean; fetch?: () => Promise<Response> }) {
  const on: Record<string, (e: unknown) => void> = {}
  const fetched: string[] = []
  const never = (what: string) => new Proxy({}, { get: () => { throw new Error(`the service worker touched ${what}`) } })
  const self = { addEventListener: (n: string, f: (e: unknown) => void) => (on[n] = f), skipWaiting() {}, clients: { claim: async () => {} }, location: { origin: ORIGIN }, navigator: { onLine: o.onLine }, registration: never('its registration') }
  const net = async (r: { url: string }) => (fetched.push(r.url), o.fetch ? o.fetch() : new Response('live'))
  new Function('self', 'caches', 'indexedDB', 'fetch', readFileSync(at('public/sw.js'), 'utf8'))(self, never('the cache'), never('a database'), net)
  /** What it answers; null when it leaves the request to the browser. */
  const send = async (path: string, init: { method?: string; mode?: string } = {}): Promise<Response | null> => {
    let answer: Promise<Response> | Response | null = null
    on.fetch!({ request: { url: new URL(path, ORIGIN).href, method: 'GET', mode: 'cors', ...init }, respondWith: (r: Promise<Response>) => (answer = r) })
    return await answer
  }
  return { send, fetched, on }
}

describe('service worker', () => {
  test('nothing under /api is read, answered or kept by it', async () => {
    const w = worker({ onLine: true })
    for (const p of ['/api/state', '/api/propr/proposals', '/api/session']) expect(await w.send(p)).toBeNull()
    expect(await w.send('/api/propr/proposals/x/approve', { method: 'POST' })).toBeNull()
    expect(await w.send('/api/state', { mode: 'navigate' })).toBeNull()
    expect(w.fetched).toEqual([])
  })
  test('a press with no connection sends nothing, now or later', async () => {
    const w = worker({ onLine: false })
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const r = await w.send('/api/propr/proposals/x/approve', { method })
      expect(r!.status).toBe(503)
      expect(await r!.json()).toEqual({ error: "Can't reach Tradespace. Nothing was sent." })
    }
    expect(w.fetched).toEqual([])
    expect(Object.keys(w.on)).not.toContain('sync')
  })
  test('a page opened with no connection says so; with one it is the live page', async () => {
    const down = await worker({ onLine: false, fetch: () => Promise.reject(new TypeError('Failed to fetch')) }).send('/today', { mode: 'navigate' })
    expect(await down!.text()).toContain("Can't reach Tradespace. Nothing was sent.")
    expect(await (await worker({ onLine: true }).send('/today', { mode: 'navigate' }))!.text()).toBe('live')
  })
  test('scripts, pictures and other sites are left to the browser', async () => {
    const w = worker({ onLine: true })
    expect(await w.send('/assets/index.js')).toBeNull()
    expect(await w.send('https://api.hyperliquid.xyz/info', { method: 'POST' })).toBeNull()
  })
})

describe('alerts', () => {
  const START = Date.now()
  /** The push and click handlers, with the notifications shown and the pages opened. */
  function phone(pages: { visibilityState: string; focus: () => Promise<void>; navigate: (u: string) => Promise<void> }[] = []) {
    const on: Record<string, (e: unknown) => void> = {}
    const shown: [string, NotificationOptions][] = []
    const opened: string[] = []
    const self = {
      addEventListener: (n: string, f: (e: unknown) => void) => (on[n] = f), skipWaiting() {}, location: { origin: ORIGIN },
      registration: { showNotification: async (t: string, o: NotificationOptions) => void shown.push([t, o]) },
      clients: { claim: async () => {}, matchAll: async () => pages, openWindow: async (u: string) => void opened.push(u) },
    }
    new Function('self', readFileSync(at('public/sw.js'), 'utf8'))(self)
    const fire = async (name: string, e: object) => {
      let done: unknown
      on[name]!({ ...e, waitUntil: (p: unknown) => (done = p) })
      await done
    }
    return { shown, opened, push: (note: unknown) => fire('push', { data: { json: () => note } }), tap: () => fire('notificationclick', { notification: { close() {} } }) }
  }

  test('it shows the words and the time left, with no button on it', async () => {
    const p = phone()
    await p.push({ title: 'BTC long needs your OK.', tag: 'a', until: START + (3 * 60 + 40) * 60_000 + 30_000 })
    await p.push({ title: 'ETH is close to its stop.', tag: 'b' })
    await p.push({ title: 'BTC long needs your OK.', tag: 'c', until: START + 2 * 3_600_000 + 30_000 })
    await p.push({ title: 'BTC long needs your OK.', tag: 'd', until: START - 1 })
    expect(p.shown.map(([t, o]) => [t, o.body, o.tag])).toEqual([
      ['BTC long needs your OK.', '3 h 40 min left.', 'a'],
      ['ETH is close to its stop.', undefined, 'b'],
      ['BTC long needs your OK.', '2 h left.', 'c'],
      ['BTC long needs your OK.', 'Its time is up.', 'd'],
    ])
    for (const [, o] of p.shown) expect(o).not.toHaveProperty('actions')
  })
  test('a tap goes to what waits, in the page that is open or a new one', async () => {
    const closed = phone()
    await closed.tap()
    expect(closed.opened).toEqual([`${ORIGIN}/today#waiting`])
    const went: string[] = []
    const open = phone([{ visibilityState: 'hidden', focus: async () => {}, navigate: async (u) => void went.push(u) }])
    await open.tap()
    expect([went, open.opened]).toEqual([[`${ORIGIN}/today#waiting`], []])
  })
})

describe('installing', () => {
  test('the manifest is linked and its icons are the sizes it says', () => {
    expect(readFileSync(at('index.html'), 'utf8')).toContain('<link rel="manifest" href="/manifest.webmanifest" />')
    const m = JSON.parse(readFileSync(at('public/manifest.webmanifest'), 'utf8')) as { id: string; start_url: string; display: string; icons: { src: string; sizes: string; purpose: string }[] }
    expect([m.id, m.start_url, m.display]).toEqual(['/tradespace', '/today', 'standalone'])
    expect(m.icons.map((i) => `${i.sizes} ${i.purpose}`)).toEqual(['192x192 any', '512x512 any', '512x512 maskable'])
    for (const i of m.icons) {
      expect(existsSync(at(`public${i.src}`))).toBe(true)
      const png = readFileSync(at(`public${i.src}`))
      expect(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`).toBe(i.sizes)
    }
  })
  test('the offer is there only once Chrome makes it, and works once', () => {
    const on: Record<string, (e: unknown) => void> = {}
    const asked: string[] = []
    initInstall({ addEventListener: (n: string, f: (e: unknown) => void) => (on[n] = f), navigator: { serviceWorker: { register: async (p: string) => void asked.push(p) } } } as unknown as Window, false)
    expect(asked).toEqual([])
    expect(canInstall()).toBe(false)
    let kept = false
    on.beforeinstallprompt!({ preventDefault: () => (kept = true), prompt: async () => {} })
    expect(kept && canInstall()).toBe(true)
    expect(takeOffer()).not.toBeNull()
    expect(canInstall()).toBe(false)
    on.beforeinstallprompt!({ preventDefault() {}, prompt: async () => {} })
    on.appinstalled!({})
    expect(canInstall()).toBe(false)
  })
})
