// What a failed read or write says on screen. The server and the libraries under it answer with driver text, setting
// names and commands; none of that helps on a phone. Sentences written for a person (a refused plan, an empty field)
// pass through word for word. Anything technical becomes a plain sentence and goes to the browser console.

const TECHNICAL: readonly RegExp[] = [
  /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/, // a setting name or a driver code: PROPR_API_KEY, SQLITE_BUSY
  /\b(?:bun|npm|npx|pnpm|yarn)\s+[a-z]/,
  /https?:\/\//i,
  /\b[\w-]+\.(?:tsx?|m?js|json|sql|ya?ml)\b/,
  /\bHTTP\s*\/?[\d.]*\s*\d{3}\b|\b(?:answered|status(?: code)?|code)\s*:?\s*[45]\d{2}\b/i,
  /\b(?:ECONN\w+|ENOTFOUND|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENOENT)\b/,
  /\b(?:Type|Syntax|Range|Reference|Abort|Network)Error\b/,
  /\bfetch failed|failed to fetch|load failed|socket hang up|upstream|operation was aborted|unexpected (?:token|end of)|is not a function|cannot read propert|\bundefined\b|\[object /i,
  /\b(?:redis|upstash|sqlite|postgres|supabase)\b/i,
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/,
  /\b(?:GET|POST|PUT|PATCH|DELETE)\s+\//, // a request line
  /\burn:[\w-]+:/i,
  /(?:^|\s)\/(?:[\w:.-]+\/)+[\w:.-]*/, // a path
  /\b[45]\d{2}\b[^.]*\b(?:forbidden|unauthorized|not found|error|denied)\b/i,
  /[{[]\s*"|<\/?[a-z]+[\s>]/i,
  /^\s*(?:internal server error|bad gateway|service unavailable|gateway time-?out|bad request|request failed(?: \(\d+\))?)\.?\s*$/i,
]

/** Whether a message was written for a developer rather than for the person using the desk. */
export function isTechnical(text: string): boolean {
  return text.length > 600 || TECHNICAL.some((re) => re.test(text))
}

/** The sentence for a failure by its status. `write`: the request changed something, so it may have gone through. */
export function statusText(status: number, write = false): string {
  if (status === 0) return 'Can’t reach the desk. Check your connection and try again.'
  if (status === 401 || status === 403) return 'You’re not allowed to do this. Sign in again, then retry.'
  if (status === 404) return 'The desk doesn’t have this yet.'
  if (status === 429) return 'That was asked too often. Wait a minute, then try again.'
  if (status === 503) return 'This isn’t available on the desk right now.'
  if (write) return 'The desk had a problem and may not have finished this. Check before you try again.'
  return 'The desk couldn’t answer. Try again in a minute.'
}

/** The server's own words when they are fit to read, else the plain sentence for the status. */
export function serverText(raw: string | null | undefined, status: number, write = false): string {
  const own = raw?.trim()
  return own && !isTechnical(own) ? own : statusText(status, write)
}

/** The message to show for anything thrown. */
export function errText(e: unknown): string {
  const own = e instanceof Error ? e.message.trim() : ''
  if (/^Hyperliquid answered \d/.test(own)) return 'Hyperliquid isn’t answering right now. Try again in a minute.'
  return own && !isTechnical(own) ? own : 'Something went wrong. Try again in a minute.'
}

/** A reason the server stored earlier (a failed sync, a skipped check): its words when fit to read, else `fallback`. */
export function reasonText(raw: string | null | undefined, fallback: string): string {
  const own = raw?.trim()
  return own && !isTechnical(own) ? own : fallback
}
