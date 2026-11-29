// The signal queue: every fired signal, one capped list in the desk's store (src/journal/store.ts: Upstash in
// production, a JSON file locally), written only by compare-and-set (Kv.setIfVersion). Two writers: the watch appends
// (one write per tick: that tick's signals and the wake it decided, at once) and the routine or the desk acks
// (POST /api/v1/signals/ack, POST /api/signals/ack). The queue is what the wake carries and what the routine reviews;
// nothing is dropped between wakes, so a wake that fails or waits is caught up by the next tick (docs/radar-watch.md).
//
//   signals:queue   { items: newest first, at most QUEUE_MAX; regime and profiles as of the newest append;
//                     lastWakeAt and the watch's dedupe marks (fired), so every watch process decides alike }
//
// Each item's payload is the signal file's (event, asset, snapshot, narratives, generatedAt); the regime and the
// account profiles are the same for every signal of a tick and sit once on the queue, not on each item, so 500 items
// stay a few MB.
import { InputError } from "../core/risk.ts";
import type { Kv } from "../journal/store.ts";
import type { RadarEvent, Severity } from "./types.ts";
import type { WakeCall } from "./wake.ts";

export const QUEUE_KEY = "signals:queue";
export const QUEUE_MAX = 500;

export type SignalPayload = { event: RadarEvent; asset: unknown; snapshot: unknown; narratives: unknown; generatedAt: string };
export type QueuedSignal = {
  id: string;
  ts: string;
  severity: Severity;
  coin: string;
  kind: RadarEvent["kind"];
  text: string;
  /** The coin was cooling down after a stop-out (event.blockedBy): carried in the batch, never wakes on its own. */
  blocked: boolean;
  reviewedAt: string | null;
  /** How many wakes carried it (absent: none), and when the last one went: the drain backs off per carry (wake.ts). */
  wakes?: number;
  wokeAt?: string | null;
  payload: SignalPayload;
};
/** `lastWakeAt`: the last wake sent (recorded before the call goes), shared by every watch process (Fly after a restart,
 * the Actions fallback). `fired`: the watch's dedupe marks as of its last append, so a fresh process does not fire again
 * what it already queued. Both absent on a queue written before they existed. */
export type SignalQueue = { items: QueuedSignal[]; regime: unknown; profiles: unknown; updatedAt: string | null; lastWakeAt?: string | null; fired?: Record<string, number> };

export const emptyQueue = (): SignalQueue => ({ items: [], regime: null, profiles: null, updatedAt: null });

/** 2026-11-29T190020-BTC-move_2sigma: the signal file's name, so the same signal queued twice is one item. */
export function signalId(e: Pick<RadarEvent, "t" | "coin" | "kind">): string {
  const iso = new Date(e.t).toISOString();
  return `${iso.slice(0, 10)}T${iso.slice(11, 19).replaceAll(":", "")}-${e.coin.replace(/[^A-Za-z0-9]/g, "")}-${e.kind}`;
}

export function toQueued(p: SignalPayload): QueuedSignal {
  const e = p.event;
  return { id: signalId(e), ts: e.t, severity: e.severity, coin: e.coin, kind: e.kind, text: e.text, blocked: !!e.blockedBy?.length, reviewedAt: null, payload: p };
}

const isQueue = (v: unknown): v is SignalQueue => !!v && typeof v === "object" && Array.isArray((v as SignalQueue).items);

const RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2 };
const byAge = (a: QueuedSignal, b: QueuedSignal) => Date.parse(a.ts) - Date.parse(b.ts);

/** Past QUEUE_MAX: reviewed items go first (oldest first), then unreviewed ones by severity (every medium before any
 * high), oldest first. Order kept (newest first). The unreviewed items evicted are handed to `onEvict`. Pure. */
export function capItems(items: QueuedSignal[], onEvict?: (evicted: QueuedSignal[]) => void): QueuedSignal[] {
  const over = items.length - QUEUE_MAX;
  if (over <= 0) return items;
  const rank = (x: QueuedSignal) => (x.reviewedAt != null ? -1 : RANK[x.severity]);
  const order = items.map((x, i) => ({ x, i })).sort((a, b) => rank(a.x) - rank(b.x) || byAge(a.x, b.x) || b.i - a.i);
  const out = order.slice(0, over);
  const evicted = out.map((o) => o.x).filter((x) => x.reviewedAt == null);
  if (evicted.length) onEvict?.(evicted);
  const drop = new Set(out.map((o) => o.i));
  return items.filter((_, i) => !drop.has(i));
}

export type AppendCtx = { regime: unknown; profiles: unknown; at: string; fired?: Record<string, number> };

/** New items in front, an id already queued kept as it was, capped at QUEUE_MAX (capItems). Pure. */
export function appendSignals(q: SignalQueue, fresh: QueuedSignal[], ctx: AppendCtx, onEvict?: (evicted: QueuedSignal[]) => void): SignalQueue {
  const have = new Set(q.items.map((x) => x.id));
  const add = fresh.filter((x) => !have.has(x.id) && (have.add(x.id), true)).sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  return { ...q, items: capItems([...add, ...q.items], onEvict), regime: ctx.regime, profiles: ctx.profiles, updatedAt: ctx.at, ...(ctx.fired ? { fired: ctx.fired } : {}) };
}

/** The dedupe marks a fresh watch process starts from: its own (maybe none, maybe a stale cache) and the queue's, the
 * later per key. */
export function seedFired(local: Record<string, number>, stored: Record<string, number> | undefined): Record<string, number> {
  const out = { ...local };
  for (const [k, t] of Object.entries(stored ?? {})) if (typeof t === "number" && !(out[k]! >= t)) out[k] = t;
  return out;
}

/** A wake as written on the queue: when, which ids it carried, and (once applied) what it replaced, for the rollback. */
export type WakeRecord = { at: string; ids: string[]; undo?: { lastWakeAt: string | null; items: Record<string, { wakes: number; wokeAt: string | null }> } };

/** Records a wake: lastWakeAt, and one more carry on each unreviewed item it took. Pure; sets `rec.undo`. */
export function recordWake(q: SignalQueue, rec: WakeRecord): SignalQueue {
  const ids = new Set(rec.ids);
  const undo: NonNullable<WakeRecord["undo"]> = { lastWakeAt: q.lastWakeAt ?? null, items: {} };
  const items = q.items.map((x) => {
    if (!ids.has(x.id) || x.reviewedAt != null) return x;
    undo.items[x.id] = { wakes: x.wakes ?? 0, wokeAt: x.wokeAt ?? null };
    return { ...x, wakes: (x.wakes ?? 0) + 1, wokeAt: rec.at };
  });
  rec.undo = undo;
  return { ...q, items, lastWakeAt: rec.at };
}

/** Takes a recorded wake back (the routine refused it), where nothing has moved on since. Pure. */
export function undoWake(q: SignalQueue, rec: WakeRecord): SignalQueue {
  const u = rec.undo;
  if (!u) return q;
  const items = q.items.map((x) => {
    const was = u.items[x.id];
    return was && x.wokeAt === rec.at ? { ...x, wakes: was.wakes, wokeAt: was.wokeAt } : x;
  });
  return { ...q, items, lastWakeAt: q.lastWakeAt === rec.at ? u.lastWakeAt : q.lastWakeAt };
}

/** Marks ids reviewed. Idempotent: an id already reviewed keeps its first time; an unknown id is reported, not an error. */
export function ackSignals(q: SignalQueue, ids: string[], at: string): { queue: SignalQueue; acked: string[]; already: string[]; unknown: string[] } {
  const want = new Set(ids);
  const acked: string[] = [];
  const already: string[] = [];
  const items = q.items.map((x) => {
    if (!want.has(x.id)) return x;
    if (x.reviewedAt) {
      already.push(x.id);
      return x;
    }
    acked.push(x.id);
    return { ...x, reviewedAt: at };
  });
  const known = new Set(q.items.map((x) => x.id));
  return { queue: { ...q, items }, acked, already, unknown: [...want].filter((id) => !known.has(id)) };
}

export const unreviewed = (items: QueuedSignal[]) => items.filter((x) => x.reviewedAt == null);

export async function readQueue(kv: Kv): Promise<{ queue: SignalQueue; version: number }> {
  const { value, version } = await kv.getVersioned(QUEUE_KEY);
  return { queue: isQueue(value) ? (value as SignalQueue) : emptyQueue(), version };
}

const RETRIES = 6;

/** Read, change, compare-and-set; on a lost race re-read and re-apply. Two commands when nobody else is writing; one
 * (the read) when `fn` returns no queue to write. */
export async function updateQueue<T>(kv: Kv, fn: (q: SignalQueue) => { queue: SignalQueue | null; value: T }): Promise<T> {
  for (let i = 0; i < RETRIES; i++) {
    const { queue, version } = await readQueue(kv);
    const r = fn(queue);
    if (!r.queue || (await kv.setIfVersion(QUEUE_KEY, version, r.queue))) return r.value;
  }
  throw new Error("the signal queue kept changing; retry");
}

/** Signals held in memory while the store refuses writes, at most (the high ones kept first). */
export const UNWRITTEN_MAX = QUEUE_MAX;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type SyncResult = {
  /** The queue after this sync, signals not yet written included. */
  queue: SignalQueue;
  /** The wake decided on it (null without `decide`), and the record written (or held) for it. */
  call: WakeCall | null;
  wake: WakeRecord | null;
  /** The versions of `also`, from the same command as the queue's. */
  versions: Record<string, number>;
  /** Set when the store could not be read or written: what was not written waits in memory for the next sync. */
  error?: string;
};

/**
 * The watch's side: the queue as last read or written, so a tick spends as few commands as it can.
 * - every tick: one command for the version of the queue (and of `also`), and the full read only when it moved (an
 *   ack, or another watch process: the Actions fallback);
 * - signals fired or a wake decided: one compare-and-set carrying both (a lost race re-reads and decides again).
 * A write that fails keeps the signals (and the wake record) in memory, bounded by UNWRITTEN_MAX, and the next sync
 * writes them first; nothing fired is dropped because the store blinked.
 */
export class WatchQueue {
  #q: SignalQueue | null = null;
  #v = 0;
  #unwritten: QueuedSignal[] = [];
  #wakes: WakeRecord[] = [];
  constructor(
    readonly kv: Kv,
    readonly log: (msg: string) => void = (m) => console.warn(m),
  ) {}

  async #read() {
    const { queue, version } = await readQueue(this.kv);
    this.#q = queue;
    this.#v = version;
  }

  /** The queue as stored, read once per process (a fresh process seeds its dedupe marks from it). */
  async load(): Promise<SignalQueue> {
    if (!this.#q) await this.#read();
    return this.#q!;
  }

  async #refresh(also: string[]): Promise<Record<string, number>> {
    if (!this.#q) {
      const v = also.length ? await this.kv.versions(also) : [];
      await this.#read();
      return Object.fromEntries(also.map((k, i) => [k, v[i]!]));
    }
    const [mine, ...v] = await this.kv.versions([QUEUE_KEY, ...also]);
    if (mine !== this.#v) await this.#read();
    return Object.fromEntries(also.map((k, i) => [k, v[i]!]));
  }

  /** Waiting signals, bounded: one per id; past UNWRITTEN_MAX the high ones first, then the newest. */
  #hold(pending: QueuedSignal[]) {
    const seen = new Set<string>();
    const all = pending.filter((x) => !seen.has(x.id) && (seen.add(x.id), true));
    if (all.length > UNWRITTEN_MAX) {
      const keep = new Set(all.map((x, i) => ({ x, i })).sort((a, b) => RANK[b.x.severity] - RANK[a.x.severity] || byAge(b.x, a.x)).slice(0, UNWRITTEN_MAX).map((o) => o.i));
      this.log(`signal queue: the store refused writes and ${all.length} signal(s) are waiting; dropped ${all.length - UNWRITTEN_MAX} (the oldest below high)`);
      this.#unwritten = all.filter((_, i) => keep.has(i));
    } else this.#unwritten = all;
  }

  /** Brings the held queue up to date, appends `fresh`, lets `decide` look at the result and records its wake, all in
   * one write. */
  async sync(fresh: QueuedSignal[], ctx: AppendCtx, opts: { decide?: (q: SignalQueue) => WakeCall; now?: number; also?: string[] } = {}): Promise<SyncResult> {
    let error: string | undefined;
    let versions: Record<string, number> = {};
    try {
      versions = await this.#refresh(opts.also ?? []);
    } catch (e) {
      error = errText(e);
    }
    const pending = [...this.#unwritten, ...fresh];
    const onEvict = (x: QueuedSignal[]) => this.log(`signal queue full: evicted ${x.length} unreviewed signal(s), ${x.filter((y) => y.severity === "high").length} high`);
    for (let i = 0; ; i++) {
      let next = this.#q ?? emptyQueue();
      if (pending.length) next = appendSignals(next, pending, ctx, onEvict);
      for (const w of this.#wakes) next = recordWake(next, w);
      const call = opts.decide?.(next) ?? null;
      let rec: WakeRecord | null = null;
      if (call?.wake) {
        rec = { at: new Date(opts.now ?? Date.now()).toISOString(), ids: call.batch.map((x) => x.id) };
        next = recordWake(next, rec);
      }
      if (!pending.length && !this.#wakes.length && !rec) return { queue: next, call, wake: null, versions, error };
      if (error || i >= RETRIES) {
        this.#hold(pending);
        if (rec) this.#wakes.push(rec);
        error ??= "the signal queue kept changing";
        this.log(`signal queue: not written (${error}); ${this.#unwritten.length} signal(s) wait for the next tick`);
        return { queue: next, call, wake: rec, versions, error };
      }
      try {
        if (await this.kv.setIfVersion(QUEUE_KEY, this.#v, next)) {
          this.#q = next;
          this.#v += 1;
          this.#unwritten = [];
          this.#wakes = [];
          return { queue: next, call, wake: rec, versions };
        }
        await this.#read();
      } catch (e) {
        error = errText(e);
      }
    }
  }

  /** Takes back a wake the routine refused (a definite failure, not a timeout). Best effort: a rollback that cannot be
   * written leaves the wake counted, and its signals come back by the drain's backoff and the idle wake. */
  async rollback(rec: WakeRecord): Promise<void> {
    const held = this.#wakes.indexOf(rec);
    if (held >= 0) {
      this.#wakes.splice(held, 1);
      return;
    }
    try {
      for (let i = 0; i < RETRIES && this.#q; i++) {
        const next = undoWake(this.#q, rec);
        if (await this.kv.setIfVersion(QUEUE_KEY, this.#v, next)) {
          this.#q = next;
          this.#v += 1;
          return;
        }
        await this.#read();
      }
      this.log("signal queue: the failed wake could not be taken back (the queue kept changing)");
    } catch (e) {
      this.log(`signal queue: the failed wake could not be taken back (${errText(e)})`);
    }
  }
}

// ---------- The API's two calls (src/agent/tools.ts for keys, src/journal/app.ts for the desk's session) ----------

/** A queue item for the API: `brief` leaves out the payload (the desk's list). */
const view = (x: QueuedSignal, brief: boolean) => (brief ? { ...x, payload: undefined } : x);

export async function listSignals(kv: Kv, args: Record<string, unknown>) {
  const { queue } = await readQueue(kv);
  const flag = (v: unknown) => v === true || v === "1" || v === "true";
  const limit = Math.min(QUEUE_MAX, Math.max(1, Math.floor(Number(args.limit ?? 50)) || 50));
  const pending = unreviewed(queue.items);
  const items = (flag(args.unreviewed) ? pending : queue.items).slice(0, limit).map((x) => view(x, flag(args.brief)));
  return { items, unreviewed: pending.length, total: queue.items.length, regime: flag(args.brief) ? undefined : queue.regime, profiles: flag(args.brief) ? undefined : queue.profiles, updatedAt: queue.updatedAt };
}

export async function ackSignalIds(kv: Kv, args: Record<string, unknown>, now: number) {
  const ids = args.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > QUEUE_MAX || !ids.every((x) => typeof x === "string" && x.length > 0 && x.length <= 120)) {
    throw new InputError(`send {"ids": [...]}: 1 to ${QUEUE_MAX} signal ids`);
  }
  const at = new Date(now).toISOString();
  const r = await updateQueue(kv, (q) => {
    const out = ackSignals(q, ids as string[], at);
    // Nothing new to mark: no write, so the version (which the watch watches) stays put.
    return { queue: out.acked.length ? out.queue : null, value: out };
  });
  return { acked: r.acked, already: r.already, unknown: r.unknown, reviewedAt: at };
}
