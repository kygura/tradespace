// The monolith's loops (src/server/main.ts), each supervised on its own: a loop that throws, or returns when it should
// run forever, is logged, backed off and started again, and the others never notice. Each loop beats while it is alive
// (between ticks too); /healthz reports a loop whose last beat is older than its staleMs. A loop that hangs inside a
// tick cannot be killed from here (JavaScript has no way to stop a promise): it shows as stale, and the host's restart
// of the process is the cure.
//
// With a store, a loop runs only while this process holds its lease (src/server/lease.ts). Without the lease the loop
// waits in "standby" and retries; a lease lost while running aborts the loop at its next sleep. The lease lasts
// leaseTtlMs (default 15m, SERVER_LEASE_TTL in main.ts) and is renewed every third of that with one store command.
import type { Kv } from "../journal/store.ts";
import { acquireLease, releaseLease, renewLease, type Lease } from "./lease.ts";

/** The default lease: 15m, renewed every 5m. A holder that dies without giving it back blocks the loop elsewhere until
 * it runs out, so this is also the longest takeover after a crash; a clean stop gives it back at once. */
export const LEASE_TTL_DEFAULT_MS = 15 * 60_000;
/** A standby loop that knows when the holder's lease runs out wakes this long after, to take it. */
const STANDBY_EXPIRY_MARGIN_MS = 1_000;

/** On a store in this machine's own file a renewal costs nothing, so the lease is short and a crash blocks the loops for
 * minutes, not a quarter of an hour. */
export const LEASE_TTL_LOCAL_MS = 3 * 60_000;
/** This many failed ticks in a row and a loop is reported as failing. */
export const FAILING_AFTER = 3;
/** How often the loops are looked over for one the owner should hear of. */
const WATCH_EVERY_MS = 60_000;

/** A loop that keeps failing, crashes again and again, hangs or stays in standby (`down`), or one that works again. */
export interface LoopAlert {
  loop: string;
  down: boolean;
  text: string;
  at: number;
}

export type LoopState = "starting" | "standby" | "running" | "backoff" | "stopped";

export interface LoopCtx {
  /** Aborted when the server stops or the lease is lost: the loop should return. */
  signal: AbortSignal;
  /** The loop is alive (call it at least once per staleMs, ticking or waiting). */
  beat(note?: string): void;
  /** A unit of work finished; the note shows on /healthz. */
  ok(note?: string): void;
  /** A unit of work failed but the loop goes on. */
  fail(err: unknown): void;
  /** Sleep, beating every beatMs. False when aborted (return then). */
  sleep(ms: number): Promise<boolean>;
  log(msg: string): void;
}

export interface LoopSpec {
  name: string;
  /** No beat for this long: stale on /healthz. */
  staleMs: number;
  /** Runs until ctx.signal aborts. Returning early or throwing counts as a crash and is restarted. */
  run(ctx: LoopCtx): Promise<void>;
  /** Hold `server:lease:<name>` while running (default true when a store is given). */
  lease?: boolean;
  /** Failed ticks in a row before the owner is told (default FAILING_AFTER; a loop that runs a few times a day needs fewer). */
  alertAfter?: number;
}

export interface LoopStatus {
  state: LoopState;
  stale: boolean;
  lastBeatAt: string | null;
  ageSec: number | null;
  staleSec: number;
  lastOkAt: string | null;
  note: string | null;
  lastError: { at: string; message: string } | null;
  errors: number;
  /** Failed ticks in a row; `failing` from FAILING_AFTER on: the loop is alive and getting nothing done. */
  failedInARow: number;
  failing: boolean;
  restarts: number;
  lease: { host: string; until: string } | null;
}

export interface SupervisorOptions {
  kv?: Kv | null;
  owner?: string;
  host?: string;
  /** How long a lease lasts; renewed every third of it. Default LEASE_TTL_DEFAULT_MS (15m). */
  leaseTtlMs?: number;
  /** How often a standby loop asks for the lease again. Default leaseTtlMs / 2; it also wakes just after the holder's
   * lease runs out when that comes sooner. */
  standbyRetryMs?: number;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  /** A run that lasted this long resets the backoff. */
  healthyRunMs?: number;
  beatMs?: number;
  now?: () => number;
  log?: (msg: string) => void;
  /** Told once when a loop goes down and once when it works again. A throw is retried at the next look. */
  onAlert?: (a: LoopAlert) => Promise<void> | void;
  watchEveryMs?: number;
}

interface Slot {
  spec: LoopSpec;
  state: LoopState;
  lastBeat: number | null;
  lastOk: number | null;
  note: string | null;
  lastError: { at: number; message: string } | null;
  errors: number;
  failed: number;
  restarts: number;
  /** Crashes in a row, and when the current run began. */
  crashes: number;
  runSince: number | null;
  /** Since when it has waited for the lease; null when it has it. */
  standbySince: number | null;
  /** The owner has been told it is down. */
  told: boolean;
  lease: Lease | null;
  /** The lease key's version after our last write, so a renewal is one compare-and-set. Null: read before writing. */
  leaseVersion: number | null;
  holder: Lease | null;
  ac: AbortController | null;
  done: Promise<void> | null;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class Supervisor {
  readonly owner: string;
  readonly host: string;
  #slots = new Map<string, Slot>();
  #stopping = false;
  #started = false;
  #stop = new AbortController();
  #o: Required<Omit<SupervisorOptions, "kv" | "owner" | "host" | "onAlert">> & { kv: Kv | null; onAlert: SupervisorOptions["onAlert"] | null };
  readonly startedAt: number;
  #watch: ReturnType<typeof setInterval> | null = null;

  constructor(specs: LoopSpec[], o: SupervisorOptions = {}) {
    this.owner = o.owner ?? crypto.randomUUID();
    this.host = o.host ?? "local";
    const ttl = o.leaseTtlMs ?? LEASE_TTL_DEFAULT_MS;
    this.#o = {
      kv: o.kv ?? null,
      leaseTtlMs: ttl,
      standbyRetryMs: o.standbyRetryMs ?? ttl / 2,
      backoffMinMs: o.backoffMinMs ?? 5_000,
      backoffMaxMs: o.backoffMaxMs ?? 5 * 60_000,
      healthyRunMs: o.healthyRunMs ?? 10 * 60_000,
      beatMs: o.beatMs ?? 30_000,
      watchEveryMs: o.watchEveryMs ?? WATCH_EVERY_MS,
      onAlert: o.onAlert ?? null,
      now: o.now ?? Date.now,
      log: o.log ?? ((m) => console.log(`[${new Date().toISOString()}] ${m}`)),
    };
    this.startedAt = this.#o.now();
    for (const spec of specs) this.#slot(spec);
  }

  #slot(spec: LoopSpec): Slot {
    if (this.#slots.has(spec.name)) throw new Error(`supervisor: two loops named ${spec.name}`);
    const s: Slot = { spec, state: "starting", lastBeat: null, lastOk: null, note: null, lastError: null, errors: 0, failed: 0, restarts: 0, crashes: 0, runSince: null, standbySince: null, told: false, lease: null, leaseVersion: null, holder: null, ac: null, done: null };
    this.#slots.set(spec.name, s);
    return s;
  }

  /** One more loop, while the others run. Nothing when there is one of that name, or when the server is stopping. */
  add(spec: LoopSpec): void {
    if (this.#slots.has(spec.name) || this.#stopping) return;
    const s = this.#slot(spec);
    // Its age counts from now, not from the server's start.
    s.lastBeat = this.#o.now();
    if (this.#started) s.done = this.#supervise(s);
  }

  get names(): string[] {
    return [...this.#slots.keys()];
  }

  start(): void {
    this.#started = true;
    for (const s of this.#slots.values()) s.done ??= this.#supervise(s);
    if (this.#o.onAlert && !this.#watch) {
      let looking = false;
      this.#watch = setInterval(async () => {
        if (looking) return;
        looking = true;
        await this.#look().finally(() => (looking = false));
      }, this.#o.watchEveryMs);
      this.#watch.unref?.();
    }
  }

  /** What is wrong with a loop, or null. */
  #trouble(s: Slot): string | null {
    const st = this.#status(s);
    const err = s.lastError ? `: ${s.lastError.message}` : "";
    if (st.stale) return `has not answered for ${ageTf(st.ageSec ?? (this.#o.now() - this.startedAt) / 1000)} (restart the service)`;
    // Two leases long: a clean hand-over or a dead holder is over by then. Only the alert says it: /healthz stays 200, since
    // a restart gives this process no lease and a deploy's new process may well be waiting for the old one's.
    if (s.standbySince != null && this.#o.now() - s.standbySince > 2 * this.#o.leaseTtlMs) return `has been in standby for ${ageTf((this.#o.now() - s.standbySince) / 1000)}: ${s.holder ? `the lease is held by ${s.holder.host}` : "the store did not answer"}`;
    if (s.crashes >= FAILING_AFTER) return `crashed ${s.crashes} times in a row${err}`;
    if (s.failed >= (s.spec.alertAfter ?? FAILING_AFTER)) return `failed${s.failed > 1 ? ` ${s.failed} times in a row` : ""}${err}`;
    return null;
  }

  async #look(): Promise<void> {
    const now = this.#o.now();
    for (const s of this.#slots.values()) {
      if (this.#stopping) return;
      // A run that has lasted ends the count of crashes.
      if (s.crashes && s.state === "running" && s.runSince != null && now - s.runSince >= this.#o.healthyRunMs) s.crashes = 0;
      const bad = this.#trouble(s);
      if (!!bad === s.told) continue;
      try {
        await this.#o.onAlert!({ loop: s.spec.name, down: !!bad, text: bad ? `The server's ${s.spec.name} loop ${bad}` : `The server's ${s.spec.name} loop works again`, at: now });
        s.told = !!bad;
      } catch (e) {
        this.#o.log(`${s.spec.name}: alert not delivered (${msg(e)})`);
      }
    }
  }

  /** Abort every loop, wait up to graceMs for them to return, give the leases back. */
  async stop(graceMs = 15_000): Promise<void> {
    this.#stopping = true;
    if (this.#watch) clearInterval(this.#watch);
    this.#watch = null;
    this.#stop.abort();
    for (const s of this.#slots.values()) s.ac?.abort();
    const all = Promise.all([...this.#slots.values()].map((s) => s.done ?? Promise.resolve()));
    await Promise.race([all, new Promise((r) => setTimeout(r, graceMs))]);
  }

  /** True while this process runs `name` (and holds its lease, with a store). */
  runs(name: string): boolean {
    const s = this.#slots.get(name);
    return !!s && s.state === "running";
  }

  status(name: string): LoopStatus | null {
    const s = this.#slots.get(name);
    return s ? this.#status(s) : null;
  }

  /** `ok` is false for what a restart of the process can cure (a hung or crash-looping loop): the host restarts on it. A
   * loop whose every tick fails (a venue is down, a key was refused) is in `failing` instead. */
  health(): { ok: boolean; failing: string[]; host: string; uptimeSec: number; loops: Record<string, LoopStatus> } {
    const loops: Record<string, LoopStatus> = {};
    for (const [n, s] of this.#slots) loops[n] = this.#status(s);
    const ok = Object.values(loops).every((l) => !l.stale && l.state !== "backoff");
    const failing = Object.entries(loops).filter(([, l]) => l.failing).map(([n]) => n);
    return { ok, failing, host: this.host, uptimeSec: Math.round((this.#o.now() - this.startedAt) / 1000), loops };
  }

  #status(s: Slot): LoopStatus {
    const now = this.#o.now();
    const age = s.lastBeat == null ? null : now - s.lastBeat;
    // Not yet beaten: stale once staleMs has passed since the server started.
    const stale = s.state !== "stopped" && (age == null ? now - this.startedAt > s.spec.staleMs : age > s.spec.staleMs);
    const iso = (t: number | null) => (t == null ? null : new Date(t).toISOString());
    const lease = s.lease ?? s.holder;
    return {
      state: s.state,
      stale,
      lastBeatAt: iso(s.lastBeat),
      ageSec: age == null ? null : Math.round(age / 1000),
      staleSec: Math.round(s.spec.staleMs / 1000),
      lastOkAt: iso(s.lastOk),
      note: s.note,
      lastError: s.lastError ? { at: new Date(s.lastError.at).toISOString(), message: s.lastError.message } : null,
      errors: s.errors,
      failedInARow: s.failed,
      failing: s.failed >= FAILING_AFTER,
      restarts: s.restarts,
      lease: lease ? { host: lease.host, until: new Date(lease.until).toISOString() } : null,
    };
  }

  #sleep(ms: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve(true);
      }, Math.max(0, ms));
      const onAbort = () => {
        clearTimeout(t);
        resolve(false);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Sleep in standby, beating every beatMs so a long wait (a long lease) never reads as stale on /healthz. */
  async #wait(s: Slot, ms: number): Promise<void> {
    const end = this.#o.now() + ms;
    for (;;) {
      s.lastBeat = this.#o.now();
      const left = end - this.#o.now();
      if (left <= 0 || !(await this.#sleep(Math.min(this.#o.beatMs, left), this.#stop.signal))) return;
    }
  }

  #ctx(s: Slot, signal: AbortSignal): LoopCtx {
    const o = this.#o;
    const name = s.spec.name;
    const beat = (note?: string) => {
      s.lastBeat = o.now();
      if (note !== undefined) s.note = note;
    };
    return {
      signal,
      beat,
      ok: (note) => {
        s.lastOk = o.now();
        s.failed = 0;
        beat(note);
      },
      fail: (err) => {
        s.errors++;
        s.failed++;
        s.lastError = { at: o.now(), message: msg(err).slice(0, 300) };
        beat();
        o.log(`${name}: ${msg(err)}`);
      },
      sleep: async (ms) => {
        const end = o.now() + ms;
        for (;;) {
          beat();
          const left = end - o.now();
          if (left <= 0) return !signal.aborted;
          if (!(await this.#sleep(Math.min(o.beatMs, left), signal))) return false;
        }
      },
      log: (m) => o.log(`${name}: ${m}`),
    };
  }

  /** Take or renew the lease. True when held. A store error keeps a held lease (no flapping) and refuses a new one.
   * Renewing a lease whose version we know is one command (renewLease); otherwise read, then compare-and-set. */
  async #lease(s: Slot): Promise<boolean> {
    const kv = this.#o.kv;
    if (!kv || s.spec.lease === false) return true;
    try {
      const me = { owner: this.owner, host: this.host };
      const now = this.#o.now();
      const r = s.lease && s.leaseVersion != null
        ? await renewLease(kv, s.spec.name, me, { lease: s.lease, version: s.leaseVersion }, this.#o.leaseTtlMs, now)
        : await acquireLease(kv, s.spec.name, me, this.#o.leaseTtlMs, now);
      if (r.ok) {
        s.lease = r.lease;
        s.leaseVersion = r.version;
        s.holder = null;
        return true;
      }
      s.lease = null;
      s.leaseVersion = null;
      s.holder = r.holder;
      return false;
    } catch (e) {
      // The blind write may have landed before the error: read before the next write.
      s.leaseVersion = null;
      s.note = `lease not read: ${msg(e)}`;
      return s.lease != null && s.lease.until > this.#o.now();
    }
  }

  async #supervise(s: Slot): Promise<void> {
    const o = this.#o;
    const name = s.spec.name;
    while (!this.#stopping) {
      if (!(await this.#lease(s))) {
        if (s.state !== "standby") o.log(`${name}: standby, ${s.holder ? `the lease is held by ${s.holder.host}` : "the store did not answer"}`);
        s.state = "standby";
        s.standbySince ??= o.now();
        s.lastBeat = o.now();
        // Wake just after the holder's lease runs out when that is sooner (a holder that died stops renewing).
        const toExpiry = s.holder ? s.holder.until - o.now() + STANDBY_EXPIRY_MARGIN_MS : Infinity;
        await this.#wait(s, Math.max(0, Math.min(o.standbyRetryMs, toExpiry)));
        continue;
      }
      s.standbySince = null;
      const ac = new AbortController();
      s.ac = ac;
      s.state = "running";
      s.lastBeat = o.now();
      const started = (s.runSince = o.now());
      let renewing = false;
      const renew = o.kv && s.spec.lease !== false
        ? setInterval(async () => {
            if (renewing || ac.signal.aborted) return;
            renewing = true;
            try {
              if (!(await this.#lease(s))) {
                o.log(`${name}: lease lost${s.holder ? ` to ${s.holder.host}` : ""}, stopping the loop`);
                ac.abort();
              }
            } finally {
              renewing = false;
            }
          }, Math.max(50, o.leaseTtlMs / 3))
        : null;
      let crashed: unknown = null;
      try {
        await s.spec.run(this.#ctx(s, ac.signal));
        if (!ac.signal.aborted && !this.#stopping) crashed = new Error("the loop returned");
      } catch (e) {
        if (!ac.signal.aborted) crashed = e;
      } finally {
        if (renew) clearInterval(renew);
        s.ac = null;
        s.runSince = null;
      }
      if (this.#stopping) break;
      if (!crashed) continue; // lease lost: back to standby
      s.restarts++;
      s.errors++;
      s.lastError = { at: o.now(), message: msg(crashed).slice(0, 300) };
      s.crashes = o.now() - started >= o.healthyRunMs ? 1 : s.crashes + 1;
      const wait = Math.min(o.backoffMaxMs, o.backoffMinMs * 2 ** (s.crashes - 1));
      o.log(`${name}: crashed (${msg(crashed)}), restart ${s.restarts} in ${Math.round(wait / 1000)}s`);
      s.state = "backoff";
      s.lastBeat = o.now();
      await this.#sleep(wait, this.#stop.signal);
    }
    s.state = "stopped";
    if (o.kv && s.lease && s.spec.lease !== false) {
      await releaseLease(o.kv, name, this.owner, o.now()).catch(() => {});
      s.lease = null;
      s.leaseVersion = null;
    }
  }
}

/** The last slot a loop dealt with, kept across restarts; `tries` counts the runs of it that never finished. */
export interface SlotMark {
  slot: number;
  tries?: number;
}
export interface SlotStore {
  get(): Promise<SlotMark | null>;
  set(m: SlotMark): Promise<void>;
}
/** A slot whose run took the process down this often is given up. */
const SLOT_TRIES = 2;

/** The newest slot at or before `now`. */
function lastSlot(now: number, times: number[], next: (now: number, times: number[]) => number): number | null {
  let at: number | null = null;
  for (let t = next(now - 86_400_000 - 1, times); t <= now; t = next(t, times)) at = t;
  return at;
}

/** A loop that runs `job` at each UTC slot (minutes after midnight, src/schedule.ts), beating while it waits. A failed
 * job is recorded and the next slot still runs; with `retryMs` it is run once more that much later, unless the next slot
 * comes first (only for a job that is safe to repeat). `onStart` runs it once at boot too. With `store`, the newest slot that
 * passed while the server was down, or whose run or retry a restart cut off, is run at the start; a loop with no mark yet has
 * missed nothing. */
export function slotLoop(o: { times: number[]; job: (ctx: LoopCtx) => Promise<string>; nextRun: (now: number, times: number[]) => number; onStart?: boolean; retryMs?: number; now?: () => number; store?: SlotStore }) {
  const now = o.now ?? Date.now;
  const mark = (ctx: LoopCtx, m: SlotMark) => o.store?.set(m).catch((e) => ctx.log(`its slot is not recorded (${msg(e)})`));
  return async (ctx: LoopCtx) => {
    let last = "";
    const once = async (): Promise<boolean> => {
      try {
        last = await o.job(ctx);
        ctx.ok(last);
        return true;
      } catch (e) {
        last = "failed";
        ctx.fail(e);
        return false;
      }
    };
    const slot = async (at: number, tries = 0) => {
      await mark(ctx, { slot: at, tries: tries + 1 });
      let done = await once();
      const again = now() + (o.retryMs ?? Infinity);
      if (!done && again < o.nextRun(now(), o.times)) {
        ctx.beat(`failed; again at ${new Date(again).toISOString()}`);
        if (await ctx.sleep(again - now())) done = await once();
      }
      // Stopped before it was done: left open, so the next start runs it. A clean stop is not counted as a try.
      await mark(ctx, !done && ctx.signal.aborted ? { slot: at, tries: Math.max(1, tries) } : { slot: at });
    };
    const due = o.store ? lastSlot(now(), o.times, o.nextRun) : null;
    const had = due == null ? null : await o.store!.get().catch(() => null);
    const missed = due != null && had != null && (had.slot < due || (had.slot === due && !!had.tries && had.tries < SLOT_TRIES));
    if (missed) {
      ctx.log(`the ${new Date(due).toISOString()} run was missed: running it now`);
      await slot(due, had.slot === due ? had.tries : 0);
    } else {
      if (due != null && !had) await mark(ctx, { slot: due });
      if (o.onStart) await once();
    }
    while (!ctx.signal.aborted) {
      const at = o.nextRun(now(), o.times);
      ctx.beat(`${last ? `${last}; ` : ""}next at ${new Date(at).toISOString()}`);
      if (!(await ctx.sleep(at - now()))) return;
      await slot(at);
    }
  };
}

/** An age as a trading timeframe: 45s → "1m", 14 min → "14m", 5 h → "5h", 3 days → "3d". */
export function ageTf(sec: number): string {
  const m = Math.max(1, Math.round(sec / 60));
  if (m < 90) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/** `watch 14m old · scan 5h old · guard failing (4 in a row)`: the loops whose ticks all fail, and those past their stale threshold, from the supervisor's own view (LoopStatus);
 * a stale loop that never beat reads "no beat yet". Null when every loop is fresh or there are none; a host without the
 * supervisor has no line at all (the caller passes nothing), so the reader is told nothing rather than a guess.
 * hypertrade's staleLine (src/ui/pages/queue/logic.ts). */
export function staleLine(loops: Record<string, Pick<LoopStatus, "stale" | "ageSec"> & Partial<Pick<LoopStatus, "failing" | "failedInARow">>> | null | undefined): string | null {
  const parts = Object.entries(loops ?? {})
    .filter(([, l]) => l.stale || l.failing)
    .map(([name, l]) => (!l.stale ? `${name} failing (${l.failedInARow} in a row)` : l.ageSec == null ? `${name} no beat yet` : `${name} ${ageTf(l.ageSec)} old`));
  return parts.length ? parts.join(" · ") : null;
}
