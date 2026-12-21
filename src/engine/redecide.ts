// Deciding again, inside the account's lock, on what the account looks like now. The decision an entry run made before it
// waited for the lock was made on room that another run may have used since; the one that is sent is made here: the
// account and its peers read again (fresh, or the last good snapshot with its age when the read fails), the stored mode
// and the switches read again by the caller, the same intent evaluated again.
//
// When the read failed and the last good snapshot is used, what this process has sent on the account since that snapshot
// is counted on top of it (src/engine/sent.ts), so a snapshot never hides an order this process just placed.
import type { Kv } from "../journal/store.ts";
import { evaluate } from "./engine.ts";
import { resolveAccounts } from "./fresh.ts";
import { ENGINE_ID_BUCKET_MS } from "./orders.ts";
import type { StateDeps } from "./readers/accounts.ts";
import { sentSince, withSent } from "./sent.ts";
import type { AccountMode, Decision, Intent } from "./types.ts";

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
    // Stale: everything sent since that read. A hand-listed account's ticket may not be in the ledger the read comes from,
    // so what went out in the last id bucket counts for it as well.
    const sends = stale != null ? sentSince(deps.kv, o.accountId, now - stale) : r.account.proprAccountId ? [] : sentSince(deps.kv, o.accountId, now - ENGINE_ID_BUCKET_MS);
    const snapshot = withSent({ ...r.snapshot, mode: o.mode(r.snapshot.mode) }, sends);
    const peers = resolved.flatMap((x) => (x.ok && x.id !== o.accountId ? [x.snapshot] : []));
    return { decision: evaluate(intent, snapshot, r.profile, now, peers), intent, staleSnapshotAgeMs: stale };
  };
}
