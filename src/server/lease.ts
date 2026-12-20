// Leases: which process runs a loop. The monolith (src/server/main.ts) takes `server:lease:<loop>` in the shared store
// before it runs a loop and renews it while the loop runs; a second server, the Fly watch (src/watch-cli.ts), the
// scheduler (src/scheduler.ts) and the Vercel cron routes (src/journal/app.ts) see a live lease held by someone else and
// stand down. That is what keeps two schedulers or two desk loops from running at once during a cut-over.
//
// The write is a compare-and-set (Kv.setIfVersion: one Lua call on Upstash), so of two processes racing for a free lease
// exactly one wins. A holder that dies stops renewing and its lease is free once `until` passes.
import type { Kv } from "../journal/store.ts";

export const LOOPS = ["watch", "scan", "desk", "session-end", "goals", "chain", "stops", "guard"] as const;
/** Loops "all" leaves out: they must be named in SERVER_LOOPS (stops opens a Hyperliquid websocket and spends REST weight). */
export const OPT_IN_LOOPS: readonly LoopName[] = ["stops"];
export type LoopName = (typeof LOOPS)[number];

export interface Lease {
  /** The holding process: a random id per server process. */
  owner: string;
  /** Where it runs (HOSTNAME or SERVER_NAME), for the logs and /healthz. */
  host: string;
  since: number;
  /** Free after this (ms). */
  until: number;
}

export const leaseKey = (loop: string) => `server:lease:${loop}`;

const isLease = (v: unknown): v is Lease => !!v && typeof v === "object" && typeof (v as Lease).owner === "string" && typeof (v as Lease).until === "number";

/** The lease if someone holds it now, else null. */
export async function liveHolder(kv: Kv, loop: string, now: number): Promise<Lease | null> {
  const { value } = await kv.getVersioned(leaseKey(loop));
  return isLease(value) && value.until > now ? value : null;
}

export type Acquire = { ok: true; lease: Lease } | { ok: false; holder: Lease };

/** Take or renew the lease for `ttlMs`. Fails only when another owner holds a live one. */
export async function acquireLease(kv: Kv, loop: string, me: { owner: string; host: string }, ttlMs: number, now: number): Promise<Acquire> {
  const key = leaseKey(loop);
  for (let i = 0; i < 4; i++) {
    const { value, version } = await kv.getVersioned(key);
    const cur = isLease(value) ? value : null;
    if (cur && cur.owner !== me.owner && cur.until > now) return { ok: false, holder: cur };
    const lease: Lease = { owner: me.owner, host: me.host, since: cur?.owner === me.owner ? cur.since : now, until: now + ttlMs };
    if (await kv.setIfVersion(key, version, lease)) return { ok: true, lease };
  }
  // Lost the race every time: whoever won holds it now.
  const holder = await liveHolder(kv, loop, now);
  if (holder && holder.owner !== me.owner) return { ok: false, holder };
  throw new Error(`lease ${loop}: the store kept moving under the compare-and-set`);
}

/** Give the lease back (on a clean stop) so the next holder need not wait for it to expire. Only our own. */
export async function releaseLease(kv: Kv, loop: string, owner: string, now: number): Promise<void> {
  const { value, version } = await kv.getVersioned(leaseKey(loop));
  if (isLease(value) && value.owner === owner) await kv.setIfVersion(leaseKey(loop), version, { ...value, until: Math.min(value.until, now) });
}
