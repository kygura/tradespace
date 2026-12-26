// What Chrome needs to install the site, what the installed app shows with no connection, and its alerts (docs/design.md,
// "As an app").
// It stores nothing: no page, no answer from /api and no press. A press with no connection is answered here and forgotten,
// so nothing goes out later. Written by hand and served as it is; the build never touches it.

const OFFLINE = "Can't reach Tradespace. Nothing was sent."

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<meta name="theme-color" content="#141210">
<title>Tradespace</title>
<style>
  body { margin: 0; min-height: 100dvh; display: grid; place-content: center; justify-items: center; gap: 16px; padding: 24px; box-sizing: border-box; background: #141210; color: #fff; font: 16px/1.5 system-ui, sans-serif; text-align: center }
  p { margin: 0 }
  button { min-height: 44px; padding: 0 20px; border: 0; border-radius: 8px; background: #fff; color: #141210; font: inherit; font-weight: 600 }
</style>
</head>
<body>
<p>${OFFLINE}</p>
<button type="button" onclick="location.reload()">Try again</button>
</body>
</html>`

// A new version takes over at once. There is no old store to clear.
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/')) {
    // The phone itself says it has no connection: refuse a press here. Everything else under /api is the browser's own
    // request, and this file never sees the answer.
    if (request.method !== 'GET' && !self.navigator.onLine) {
      event.respondWith(new Response(JSON.stringify({ error: OFFLINE }), { status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }))
    }
    return
  }
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(() => new Response(PAGE, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })))
  }
})

// ---- Alerts (src/push on the server) ----
// The words are the server's, short and fit for a lock screen. The time left is worked out here, when it is shown.

const left = (ms) => {
  const min = Math.max(1, Math.floor(ms / 60_000))
  const h = Math.floor(min / 60)
  return [h ? `${h} h` : '', min % 60 ? `${min % 60} min` : ''].filter(Boolean).join(' ') + ' left.'
}

self.addEventListener('push', (event) => {
  let note = {}
  try {
    note = event.data.json()
  } catch {}
  const body = typeof note.until !== 'number' ? undefined : note.until > Date.now() ? left(note.until - Date.now()) : 'Its time is up.'
  // The same alert sent twice is one: it takes the place of the first.
  event.waitUntil(self.registration.showNotification(note.title || 'Something needs a look.', { body, tag: note.tag, icon: '/icons/icon-192.png' }))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = new URL('/today#waiting', self.location.origin).href
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (pages) => {
      const page = pages.find((p) => p.visibilityState === 'visible') ?? pages[0]
      if (!page) return self.clients.openWindow(url)
      try {
        await page.focus()
        await page.navigate(url)
      } catch {
        await self.clients.openWindow(url)
      }
    }),
  )
})
