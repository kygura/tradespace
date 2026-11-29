// The signal queue: every fired signal, one capped list in the desk's store (src/journal/store.ts: Upstash in
// production, a JSON file locally), written only by compare-and-set (Kv.setIfVersion). Two writers: the watch appends
// (one write per tick, all of that tick's signals at once) and the routine or the desk acks (POST /api/v1/signals/ack,
// POST /api/signals/ack). The queue is what the wake carries and what the routine reviews; nothing is dropped between
// wakes, so a wake that fails or waits is caught up by the next tick (docs/radar-watch.md).
//
//   signals:queue   { items: newest first, at most QUEUE_MAX; regime and profiles as of the newest append }
//
// Each item's payload is the signal file's (event, asset, snapshot, narratives, generatedAt); the regime and the
// account profiles are the same for every signal of a tick and sit once on the queue, not on each item, so 500 items
// stay a few MB.
import { InputError } from "../core/risk.ts";
import type { Kv } from "../journal/store.ts";
import type { RadarEvent, Severity } from "./types.ts";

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
  payload: SignalPayload;
};
export type SignalQueue = { items: QueuedSignal[]; regime: unknown; profiles: unknown; updatedAt: string | null };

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

/** New items in front, an id already queued kept as it was, capped at QUEUE_MAX. Pure. */
export function appendSignals(q: SignalQueue, fresh: QueuedSignal[], ctx: { regime: unknown; profiles: unknown; at: string }): SignalQueue {
  const have = new Set(q.items.map((x) => x.id));
  const add = fresh.filter((x) => !have.has(x.id) && (have.add(x.id), true)).sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  return { items: [...add, ...q.items].slice(0, QUEUE_MAX), regime: ctx.regime, profiles: ctx.profiles, updatedAt: ctx.at };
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

/**
 * The watch's side: the queue as last read or written, so a tick spends as few commands as it can.
 * - nothing unreviewed and nothing fired: no command (an ack can only mark items reviewed);
 * - something unreviewed, nothing fired: one HGET of the version, and the full read only when it moved (an ack);
 * - signals fired: one compare-and-set on the version held (a lost race re-reads once and retries).
 */
export class WatchQueue {
  #q: SignalQueue | null = null;
  #v = 0;
  constructor(readonly kv: Kv) {}

  async #read() {
    const { queue, version } = await readQueue(this.kv);
    this.#q = queue;
    this.#v = version;
  }

  /** Brings the held queue up to date and appends `fresh` in one write. Returns the queue after it. */
  async sync(fresh: QueuedSignal[], ctx: { regime: unknown; profiles: unknown; at: string }): Promise<SignalQueue> {
    if (!this.#q) await this.#read();
    else if (!fresh.length && unreviewed(this.#q.items).length && (await this.kv.version(QUEUE_KEY)) !== this.#v) await this.#read();
    if (!fresh.length) return this.#q!;
    for (let i = 0; i < RETRIES; i++) {
      const next = appendSignals(this.#q!, fresh, ctx);
      if (await this.kv.setIfVersion(QUEUE_KEY, this.#v, next)) {
        this.#q = next;
        this.#v += 1;
        return next;
      }
      await this.#read();
    }
    throw new Error("the signal queue kept changing; the signals wait for the next tick");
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
