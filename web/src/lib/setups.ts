// The setups log in its three states (GET /api/setups?state=, src/desk/live-setups.ts). The server works out which are
// alive; a server from before that only knows the statuses, so its rows are sorted here by their time alone.
import type { SetupRow, SetupState } from '../../../src/desk/live-setups.ts'
import type { SetupEntry } from '../../../src/desk/setups.ts'

export type { SetupRow, SetupState }

export const ENDED: Record<NonNullable<SetupRow['ended']>, string> = { lapsed: 'Lapsed', stopped: 'Stopped', target: 'Reached target', replaced: 'Replaced', account_closed: 'Account closed' }

/** The statuses an older server filters by. */
export const OLD_STATUS: Record<SetupState, string> = { live: 'ready,dry', ended: 'ready,dry', refused: 'refused,skipped,failed' }

/** Rows as the page draws them, whichever server answered. Pure. */
export function setupRows(items: readonly (SetupEntry | SetupRow)[], state: SetupState, now = Date.now()): SetupRow[] {
  return items.flatMap((x) => {
    if ('sizes' in x) return [x]
    const lapsed = x.expiresAt ? Date.parse(x.expiresAt) <= now : now - Date.parse(x.at) > 86_400_000
    if (state !== 'refused' && lapsed !== (state === 'ended')) return []
    return [{ ...x, state, ...(state === 'ended' ? { ended: 'lapsed' as const } : { unchecked: true as const }), sizes: [x] }]
  })
}

/** What every account of a setup loses together at the stop; null when none was sized. */
export const riskOf = (x: SetupRow): number | null => {
  const all = x.sizes.flatMap((s) => (s.riskUsd != null ? [s.riskUsd] : []))
  return all.length ? all.reduce((a, b) => a + b, 0) : null
}

/** Whose it is: the one account, or how many. */
export const accountsOf = (x: SetupRow): string => (x.sizes.length > 1 ? `${x.sizes.length} accounts` : (x.sizes[0]?.accountLabel ?? 'All'))
