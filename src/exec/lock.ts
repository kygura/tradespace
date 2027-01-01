// One order-changing run at a time per Propr account: the agent API's ladders, cancels, closes and session sweep
// (src/core/propr.ts), desk tickets and approvals through them, the scan executor's live run (src/exec/execute.ts) and
// the guard's closes (src/guard/propr-guard.ts). Each one finishes before the next reads the account, so two of them
// cannot each pass a guard (entries a day, open positions, room to the floors) that only one of them fits under.
//
// Two layers. In this process, runs on one account queue behind each other; a run that only pulls risk waits there at
// most its waitMs (shared with its wait for the lease), then goes ahead of an entry that hangs. That entry reads as not
// holding the lock from then on, so it sends nothing more; a request already on its way can still land, with its own stop.
// The next run waits for both. Across processes (a warm Vercel function,
// the Ample server, the GitHub Actions scan), a run given the store also holds a lease in it: one key per account, set
// only if absent, renewed while the run lasts, gone LEASE_TTL_MS after its holder dies. Every deployment that trades
// shares the one Upstash store, so they take turns.
//
// An entry that cannot get the lease (held too long, or the store not answering) sends nothing. Pulling risk does not
// wait on it: a cancel, a reduce-only close or the sweep goes ahead without the lease after the wait, because none of
// them can add exposure, and a store outage must not trap a position.
import type { Kv } from "../journal/store.ts";
import { proprBaseUrl } from "./propr.ts";

type Env = Record<string, string | undefined>;

export const LEASE_TTL_MS = 120_000;
export const LEASE_WAIT_MS = 20_000;

/** An entry run found the account busy in another process, or the store not answering: nothing was sent. */
export class LockBusy extends Error {}

export type LockOpts = {
  /** The Propr account to lock: every account is locked on its own, never "the account the server names". */
  accountId: string;
  /** The shared store. Left out, the lock is this process's only. */
  kv?: Kv;
  /** The run only pulls risk (cancels, reduce-only closes): it goes ahead without the lease rather than wait or fail. */
  reduce?: boolean;
  waitMs?: number;
  ttlMs?: number;
  /** How often a held lease is renewed; default a third of its TTL. */
  renewEveryMs?: number;
  /** For tests. */
  sleep?: (ms: number) => Promise<void>;
  log?: (m: string) => void;
};

/** The lease's own options, shared by the account lock and the engine's entry lock (src/engine/entrylock.ts). */
export type LeaseOpts = Omit<LockOpts, "accountId" | "kv"> & { /** What the other holder is doing, for the refusal. */ what?: string };

const chains = new Map<string, Promise<unknown>>();
/** How many times a reduce-only run went ahead of the queue, per account. */
const overtaken = new Map<string, number>();

/** False once `p` settles, true when `ms` passed first. */
function late(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((done) => {
    const t = setTimeout(() => done(true), ms);
    void p.then(() => (clearTimeout(t), done(false)));
  });
}

function lockKey(env: Env, accountId: string): string {
  let base = env.PROPR_API_URL?.trim() ?? "";
  try {
    base = proprBaseUrl(env.PROPR_API_URL);
  } catch {
    // An invalid URL refuses later, at connect; the raw text still names the lock.
  }
  return `${base}|${accountId.trim()}`;
}

/** Whether the run still holds its lease: false once it was lost, or not renewed for a whole TTL. A run that adds exposure
 * asks before each send. */
export type Held = () => boolean;

export function accountLock<T>(env: Env, fn: (held: Held) => Promise<T>, opts: LockOpts): Promise<T> {
  const key = lockKey(env, opts.accountId);
  const count = () => overtaken.get(key) ?? 0;
  const own = (held: Held) => {
    const at = count();
    return fn(() => held() && count() === at);
  };
  const body = (waitMs?: number) => (opts.kv ? withLease(opts.kv, `lock:propr:${key}`, own, { ...opts, waitMs }) : own(() => true));
  const ahead = chains.get(key);
  const reduce = async (): Promise<T> => {
    const waitMs = opts.waitMs ?? LEASE_WAIT_MS;
    const t0 = Date.now();
    if (ahead && (await late(ahead, waitMs))) {
      overtaken.set(key, count() + 1);
      opts.log?.("account lock: a run in this process still holds it; reduce-only run goes ahead");
      return body(0);
    }
    return body(Math.max(0, waitMs - (Date.now() - t0)));
  };
  const run = opts.reduce ? reduce() : (ahead ?? Promise.resolve()).then(() => body(opts.waitMs));
  // The next run waits for this one and for everything before it, also when this one went ahead.
  const tail = Promise.allSettled([ahead, run]);
  chains.set(key, tail);
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
}

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function withLease<T>(kv: Kv, key: string, fn: (held: Held) => Promise<T>, o: LeaseOpts): Promise<T> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const token = crypto.randomUUID();
  const waitMs = o.waitMs ?? LEASE_WAIT_MS;
  let waited = 0;
  let held = false;
  const mine = { token, at: new Date().toISOString() };
  for (;;) {
    try {
      held = await kv.setNx(key, mine, o.ttlMs ?? LEASE_TTL_MS);
    } catch (e) {
      if (!o.reduce) throw new LockBusy(`the ${o.what ? "entry" : "account"} lock's store is not answering (${why(e)}): nothing sent`);
      o.log?.(`account lock: store not answering (${why(e)}); reduce-only run goes ahead`);
      return fn(() => false);
    }
    if (held || waited >= waitMs) break;
    const step = 150 + Math.floor(Math.random() * 100);
    await sleep(step);
    waited += step;
  }
  if (!held) {
    if (!o.reduce) throw new LockBusy(`another process has been ${o.what ?? "changing this Propr account"} for over ${Math.round(waitMs / 1000)}s: nothing sent, try again`);
    o.log?.("account lock: still held elsewhere; reduce-only run goes ahead");
    return fn(() => false);
  }
  // Renewed every third of its life while the run holds it, so a slow run never outlives its lease. Renewal touches
  // the lease only while it is still this run's (renewIf), so a lost lease is never extended for someone else.
  const ttl = o.ttlMs ?? LEASE_TTL_MS;
  let lost = false;
  let good = Date.now();
  const renew = async () => {
    const asked = Date.now();
    try {
      if (!lost && !(await kv.renewIf(key, mine, ttl))) {
        lost = true;
        o.log?.("account lock: the lease was lost mid-run (expired and taken, or deleted)");
      } else if (!lost) good = asked;
    } catch (e) {
      o.log?.(`account lock: renewal failed (${why(e)}); trying again`);
    }
  };
  const timer = setInterval(() => void renew(), o.renewEveryMs ?? Math.max(1_000, Math.floor(ttl / 3)));
  try {
    return await fn(() => !lost && Date.now() - good < ttl);
  } finally {
    clearInterval(timer);
    // Free it only if it is still ours: past the TTL another run may hold it.
    await kv.delIf(key, mine).catch(() => {
      // The TTL frees it.
    });
  }
}
