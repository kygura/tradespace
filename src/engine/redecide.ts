// Deciding again, inside the account's lock, on what the account looks like now. The decision an entry run made before it
// waited for the lock was made on room that another run may have used since; the one that is sent is made here: the
// account and its peers read again (fresh, or the last good snapshot with its age when the read fails), the stored mode
// and the switches read again by the caller, the same intent evaluated again.
//
// When the read failed and the last good snapshot is used, what this process has sent on the account since that snapshot
// is counted on top of it (src/engine/sent.ts), so a snapshot never hides an order this process just placed.
import type { Kv } from "../journal/store.ts";
import { evaluate } from "./engine.ts";
import { resolveAccounts, type Resolved } from "./fresh.ts";
import { ENGINE_ID_BUCKET_MS } from "./orders.ts";
import type { StateDeps } from "./readers/accounts.ts";
import { sentSince, withSent } from "./sent.ts";
import type { AccountMode, AccountSnapshot, Decision, Intent } from "./types.ts";

/** What this process sent on the account that its read may not show. Stale: everything since that read. A hand-listed
 * account's ticket may not be in the ledger the read comes from, so what went out in the last id bucket counts for it too. */
const unseenSends = (kv: Kv | null, r: Extract<Resolved, { ok: true }>, now: number) =>
  r.staleSnapshotAgeMs != null ? sentSince(kv, r.id, now - r.staleSnapshotAgeMs) : r.account.proprAccountId ? [] : sentSince(kv, r.id, now - ENGINE_ID_BUCKET_MS);

/** Every readable account but `except`, for the checks that span accounts, with what this process just sent on each. */
export const peersOf = (kv: Kv | null, resolved: Resolved[], now: number, except?: string): AccountSnapshot[] =>
  resolved.flatMap((r) => (r.ok && r.id !== except ? [withSent(r.snapshot, unseenSends(kv, r, now))] : []));

/** The accounts the checks that span accounts could not see, with why. */
export const unreadable = (resolved: Resolved[]): string[] => resolved.flatMap((x) => (!x.ok && !x.inactive ? [`${x.id}: ${x.reason}`] : []));

export type Redecision =
  | { decision: Decision; intent: Intent; staleSnapshotAgeMs: number | null }
  /** The account could not be read at all (no last good snapshot), or is not tradable: nothing to decide on. */
  | { unreadable: string };

export type Redecide = () => Promise<Redecision>;

export function redecider(deps: { state: StateDeps; kv: Kv; now: () => number }, o: { accountId: string; /** The intent as of now (an approval refreshes the live price). */ intent: () => Promise<Intent>; /** The mode to decide in, from the stored one. */ mode: (stored: AccountMode) => AccountMode }): Redecide {
  return async () => {
    const now = deps.now();
    // Every active account is read, not just this one: the hedge ban, one alt and the coin cooldown look across the desk.
    const { resolved } = await resolveAccounts(deps.state, now);
    const r = resolved.find((x) => x.id === o.accountId);
    if (!r || !r.ok) return { unreadable: r && !r.ok ? r.reason : `account ${o.accountId} is not on the desk: nothing sent` };
    const intent = await o.intent();
    const stale = r.staleSnapshotAgeMs;
    const snapshot = withSent({ ...r.snapshot, mode: o.mode(r.snapshot.mode) }, unseenSends(deps.kv, r, now));
    const peers = peersOf(deps.kv, resolved, now, o.accountId);
    return { decision: evaluate(intent, snapshot, r.profile, now, peers), intent, staleSnapshotAgeMs: stale };
  };
}
