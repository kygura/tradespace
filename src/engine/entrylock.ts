// One entry at a time, across every account and every process on the store: the whole of an entry run (read, size, check,
// send) holds it.
//
// The per-account lock (src/exec/lock.ts) keeps two runs from sizing the same account on the same room. It cannot see a
// rule that spans accounts: the hedge ban (a long on one account, a short on the same coin on another) and one alt at a
// time look at every account, so two intents at once on two different accounts could each pass on a desk that the other
// is about to change. Holding this around the whole fan-out closes that.
//
// Two layers, as for an account: runs in this process queue behind each other, then the run holds a lease in the store.
// Two processes do share it: on a deploy the new release starts beside the live one. An entry that cannot get the lease
// (held too long, or the store not answering) throws LockBusy and sends nothing.
//
// Lock order is always entry lock first, then an account's lock. Nothing that holds an account lock ever waits for the
// entry lock: the guard's closes, cancels and the session sweep (reduce-only, they only take the account lock) never
// enter an entry run, and an entry run takes account locks one at a time, inside this one. So the two cannot deadlock.
import { withLease, type Held, type LeaseOpts } from "../exec/lock.ts";
import type { Kv } from "../journal/store.ts";

export const ENTRY_LOCK_KEY = "lock:engine:entry";
/** A run over several accounts can take a while; the holder renews its lease, so a dead one frees it after the TTL. */
const WAIT_MS = 45_000;
let tail: Promise<unknown> = Promise.resolve();

export function withEntryLock<T>(o: { kv: Kv; entryLock?: LeaseOpts }, fn: (held: Held) => Promise<T>): Promise<T> {
  const body = () => withLease(o.kv, ENTRY_LOCK_KEY, fn, { waitMs: WAIT_MS, what: "sending an entry", ...o.entryLock });
  const run = tail.then(body, body);
  tail = run.catch(() => {});
  return run;
}
