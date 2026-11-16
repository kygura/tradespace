// The desk's own API (src/journal/app.ts): JSON, same origin, session cookie. Any 401 means signed out.

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

let onSignedOut: (() => void) | null = null
/** Called on any 401, so the app can show the sign-in screen. */
export function setSignedOutHandler(fn: (() => void) | null) {
  onSignedOut = fn
}

export async function api<T>(path: string, opts: { method?: string; body?: unknown; form?: FormData } = {}): Promise<T> {
  let r: Response
  try {
    r = await fetch(path, {
      method: opts.method ?? (opts.body !== undefined || opts.form ? 'POST' : 'GET'),
      credentials: 'same-origin',
      headers: opts.form ? undefined : { 'content-type': 'application/json' },
      body: opts.form ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
    })
  } catch {
    throw new ApiError("Can't reach the desk's API. Check the connection and try again.", 0)
  }
  if (r.status === 204) return undefined as T
  // The function answers in plain text when it can't start (no JOURNAL_PASSWORD, no storage): keep its words.
  const raw = await r.text().catch(() => '')
  let body: { error?: string } = {}
  try {
    body = raw ? (JSON.parse(raw) as { error?: string }) : {}
  } catch {
    if (!r.ok && raw.length < 300 && !raw.trimStart().startsWith('<')) body = { error: raw.trim() }
  }
  if (r.status === 401 && path !== '/api/login') onSignedOut?.()
  if (!r.ok) throw new ApiError(body.error || r.statusText || `Request failed (${r.status})`, r.status)
  return body as T
}

export const errText = (e: unknown) => (e instanceof Error && e.message ? e.message : 'Request failed')
