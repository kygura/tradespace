// One order-changing run at a time per Propr account, for everything in this process that reads the account, checks
// its guards and then sends orders: the agent API's ladders, cancels, closes and session sweep (src/core/propr.ts) and
// the scan executor's live run (src/exec/execute.ts). Each one finishes before the next reads, so two of them cannot
// each pass a guard (entries a day, open positions, room to the floors) that only one of them fits under.
// In-process only: two server instances (two warm Vercel functions, or the CLI next to the desk) can still race.
type Env = Record<string, string | undefined>;

const chains = new Map<string, Promise<unknown>>();

export function accountLock<T>(env: Env, fn: () => Promise<T>): Promise<T> {
  const key = `${env.PROPR_API_URL?.trim() ?? ""}|${env.PROPR_ACCOUNT_ID?.trim() ?? ""}`;
  const run = (chains.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => {});
  chains.set(key, tail);
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
}
