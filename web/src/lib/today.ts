// The scan on the page (/api/today): when to read it again, and how old the read of the market in it is.
import type { DeskState, TodayFeed } from './types'

export const TODAY_MAX_AGE_MS = 5 * 60_000

/** When the scan was asked for last. Nothing is read until a page has asked; from then on it is kept fresh. */
export class ScanReads {
  private wanted = false
  private busy = false
  private at = 0

  /** A page wants the scan. True when it has to be read now, and the read counts from here. */
  ask(now: number, force = false): boolean {
    this.wanted = true
    if (this.busy || (!force && now - this.at < TODAY_MAX_AGE_MS)) return false
    this.busy = true
    this.at = now
    return true
  }

  /** The page is in front, or came back to it: the same, for a page that asked before. */
  again(now: number): boolean {
    return this.wanted && this.ask(now)
  }

  /** The read is over. A failed one doesn't count, so the next asks again. */
  done(ok: boolean) {
    this.busy = false
    if (!ok) this.at = 0
  }

  signedOut() {
    this.wanted = false
    this.at = 0
  }
}

/** The scan rewrites the read every 4 hours at most (src/schedule.ts), with an hour to finish. */
export const DUE_MS = 5 * 3_600_000

export interface MarketRead {
  headline: string | null
  /** When it was read; null when that isn't known. */
  at: string | null
  /** The next one should have come. */
  late: boolean
}

/** The read of the market and when it was made: the time of the scan, never `asOf`, which is only the date of the last
 * closed daily bar. The journal's own copy of the regime doesn't say when it was read, so it has no age. */
export function marketRead(today: TodayFeed | null, state: Pick<DeskState, 'regime'> | null, now: number): MarketRead {
  const run = today?.runs[0]
  const headline = run?.report?.regime?.stance?.text ?? run?.report?.regime?.headline
  if (!run || !headline) return { headline: state?.regime?.headline ?? null, at: null, late: false }
  const t = Date.parse(run.generated_at)
  return Number.isFinite(t) ? { headline, at: run.generated_at, late: now - t > DUE_MS } : { headline, at: null, late: false }
}
