// One entry at a time in this process, across every account: the whole of an entry run (read, size, check, send) holds it.
//
// The per-account lock (src/exec/lock.ts) keeps two runs from sizing the same account on the same room. It cannot see a
// rule that spans accounts: the hedge ban (a long on one account, a short on the same coin on another) and one alt at a
// time look at every account, so two intents at once on two different accounts could each pass on a desk that the other
// is about to change. Holding this around the whole fan-out closes that between runs in this process.
//
// Lock order is always entry lock first, then an account's lock. Nothing that holds an account lock ever waits for the
// entry lock: the guard's closes, cancels and the session sweep (reduce-only, they only take the account lock) never
// enter an entry run, and an entry run takes account locks one at a time, inside this one. So the two cannot deadlock.
//
// Across processes only the per-account lease exists: two servers sending opposite sides of a coin on two accounts at
// the same moment can still both pass the hedge ban. Each account's own sizing, room and entry counts are protected.
let tail: Promise<unknown> = Promise.resolve();

export function withEntryLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = tail.then(fn, fn);
  tail = run.catch(() => {});
  return run;
}
