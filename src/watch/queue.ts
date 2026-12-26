// The signal queue: every fired signal, one capped list in the desk's store (src/journal/store.ts: Upstash in
// production, a JSON file locally), written only by compare-and-set (Kv.setIfVersion). The watch appends (one write
// per tick: that tick's signals and the wake it decided, at once), the desk's other writers append desk events
// (appendItems, below), and the routine or the desk acks (POST /api/v1/signals/ack, POST /api/signals/ack). The queue is what the wake carries and what the routine reviews;
// nothing is dropped between wakes, so a wake that fails or waits is caught up by the next tick (docs/radar-watch.md).
//
//   signals:queue   { items: newest first, at most QUEUE_MAX; regime and profiles as of the newest append;
//                     lastWakeAt and the watch's dedupe marks (fired), so every watch process decides alike }
//
// Each item's payload is the signal file's (event, asset, snapshot, narratives, generatedAt); the regime and the
// account profiles are the same for every signal of a tick and sit once on the queue, not on each item. The full
// payloads live beside the queue, one hash field per item id:
//
//   signals:payloads   { <item id>: the full payload }
//
// and the queue document keeps a slim copy (slimPayload: the event, the mark, generatedAt), so the document every
// writer reads and rewrites stays a few hundred KB, not a few MB (Upstash bills the bytes of each read and write).
// writeQueue stores a new item's payload before the compare-and-set and drops the payloads of items that left the
// queue; listSignals puts the full payload back on the items it returns (hydrate).
//
// Desk events are the other items (DESK_KINDS): what the scan, the Propr executor, the agent API and the thesis pass
// have to tell the owner. They are written by appendItems (the same compare-and-set as every writer), from Vercel or
// the watch's own thesis pass, and reach the routine by the same wake: the queue is the one channel to the owner.
import type { Kv } from "../journal/store.ts";
import type { BreadthState } from "./breadth.ts";
import type { RadarEvent, Severity } from "./types.ts";
import type { WakeCall } from "./wake.ts";
import { parseTimeframe } from "../timeframe.ts";
import { history, type SignalIn } from "../history/turso.ts";
import { signalSide } from "../verdicts/grade.ts";

export const QUEUE_KEY = "signals:queue";
export const QUEUE_MAX = 500;

export type SignalPayload = { event: RadarEvent; asset: unknown; snapshot: unknown; narratives: unknown; generatedAt: string; stored?: true };

/** The hash that holds each queue item's full payload (field: the item id). */
export const PAYLOAD_KEY = "signals:payloads";

/** Items not measured by the watch. `idea`: a fresh scan idea at or above ROUTINE_MIN_SCORE; `idea_below_bar`: one
 * below it; `order_*` and `executor_halted`: the Propr executor's or the agent API's; `thesis_break`: an open thesis's
 * claim broke (src/thesis/recheck.ts); `scan_unsaved`: the store refused the scan's state; `gate_change`: the weekly
 * macro gate read changed (src/goals/gate-log.ts); `goal_check`: a check on a goal's node went true or false, and
 * `goal_review`: a goal's nodes came due for review (src/goals/recheck.ts); `desk_wake`: the desk loop's own wake in routine
 * mode (a fill, a move against the ATR, a stop or target in reach, a runaway entry; src/desk/loop.ts); `wire_shock`: a
 * shock headline on the public wire feeds (src/watch/wire.ts); `onchain`: an outsized Hyperliquid position the on-chain
 * listener recorded (src/onchain/), queued reviewed and `recordOnly` until a check earns the right to wake;
 * `sector_stage`: a sector basket's stage change committed by code (src/watch/sectors.ts), always low. */
export const DESK_KINDS = ["idea", "idea_below_bar", "order_proposed", "order_placed", "order_failed", "executor_halted", "thesis_break", "scan_unsaved", "gate_change", "goal_check", "goal_review", "window", "manual_order", "limit_breach", "desk_wake", "wire_shock", "onchain", "sector_stage", "guard_upkeep", "server_loop", "server_backup"] as const;
export type DeskKind = (typeof DESK_KINDS)[number];
/** A desk event's payload: what its writer knew (`detail`), no event or snapshot. */
export type DeskPayload = { event?: undefined; snapshot?: undefined; generatedAt: string; detail: unknown; stored?: true };

export type QueuedSignal = {
  id: string;
  ts: string;
  severity: Severity;
  /** "" for an event on no coin (the executor halted, the scan's state). */
  coin: string;
  kind: RadarEvent["kind"] | DeskKind;
  text: string;
  /** The coin was cooling down after a stop-out (event.blockedBy): carried in the batch, never wakes on its own. */
  blocked: boolean;
  reviewedAt: string | null;
  /** The routine's verdict, set with the ack that recorded it (src/verdicts/ack.ts): the record itself is signals:verdicts. */
  verdict?: "take" | "watch" | "pass";
  /** How many wakes carried it (absent: none), and when the last one went: the drain backs off per carry (wake.ts). */
  wakes?: number;
  wokeAt?: string | null;
  /** Recorded, not for review: queued already reviewed, so no wake carries it and the unreviewed list leaves it out;
   * GET /api/v1/signals lists it only with `recordOnly=1` (the on-chain listener's alerts while they earn their record). */
  recordOnly?: boolean;
  /** Reports one change nothing later repeats (a fill): never folded into a newer item of its kind (foldRepeats). */
  keep?: boolean;
  /** How many unreviewed items of the same coin, kind and severity this one replaced, its own predecessors' included. */
  repeats?: number;
  /** With `repeats`: when the oldest repeat it replaced fired, so the drain counts the wait from there (wake.ts). */
  since?: string;
  payload: SignalPayload | DeskPayload;
};
/** `lastWakeAt`: the last wake sent (recorded before the call goes), shared by every watch process (Fly after a restart,
 * the Actions fallback). `fired`: the watch's dedupe marks as of its last append, so a fresh process does not fire again
 * what it already queued. `breadth`: the breadth sweep's state as of the last append (src/watch/breadth.ts), riding on
 * the same write. All three absent on a queue written before they existed. */
export type SignalQueue = { items: QueuedSignal[]; regime: unknown; profiles: unknown; updatedAt: string | null; lastWakeAt?: string | null; fired?: Record<string, number>; breadth?: BreadthState; seen?: Record<string, number> };

/** How long a reviewed item stays on the document after its review (a timeframe). Every writer and reader moves the
 * whole document, and Upstash bills each byte: kept to the cap, 499 of 500 items were reviewed ones (476 KB, read and
 * rewritten on every ack and every append, about 12 MB an hour of the store's 10 GB a month). Past this the item leaves
 * the document and its payload the hash; the signals history (src/history/turso.ts) has already kept its row and facts. Outlier windows read an hour back, the routine only unreviewed items. */
export const REVIEWED_KEEP = "6h";
/** How long the id of an item that left the document is still known (a timeframe): a writer that sends the same id again
 * (a stable desk-event id, the executor's halt of the day) is not queued twice, as when the cap kept items about two days. */
export const SEEN_KEEP = "2d";
const tfMs = (tf: string) => parseTimeframe(tf)! * 60_000;

/** Drops reviewed items reviewed longer than REVIEWED_KEEP ago (unreviewed ones always stay), noting their ids in `seen`
 * with their time, and forgets ids older than SEEN_KEEP. Returns the same queue when nothing changes. Pure. */
export function pruneReviewed(q: SignalQueue, now: number): SignalQueue {
  const keep = tfMs(REVIEWED_KEEP), forget = tfMs(SEEN_KEEP);
  const out = q.items.filter((x) => x.reviewedAt == null || !(now - Date.parse(x.reviewedAt) > keep));
  const old = Object.entries(q.seen ?? {}).filter(([, t]) => now - t > forget);
  if (out.length === q.items.length && !old.length) return q;
  const seen: Record<string, number> = Object.fromEntries(Object.entries(q.seen ?? {}).filter(([, t]) => now - t <= forget));
  for (const x of q.items) if (!out.includes(x)) seen[x.id] = Date.parse(x.ts) || now;
  return { ...q, items: out, seen };
}

export const emptyQueue = (): SignalQueue => ({ items: [], regime: null, profiles: null, updatedAt: null });

/** 2026-11-29T190020-BTC-move_2sigma: the signal file's name, so the same signal queued twice is one item. */
export function signalId(e: { t: string; coin: string; kind: string }): string {
  const iso = new Date(e.t).toISOString();
  return `${iso.slice(0, 10)}T${iso.slice(11, 19).replaceAll(":", "")}-${e.coin.replace(/[^A-Za-z0-9]/g, "")}-${e.kind}`;
}

export function toQueued(p: SignalPayload): QueuedSignal {
  const e = p.event;
  return { id: signalId(e), ts: e.t, severity: e.severity, coin: e.coin, kind: e.kind, text: e.text, blocked: !!e.blockedBy?.length, reviewedAt: null, payload: p };
}

export const isDeskKind = (kind: string): kind is DeskKind => (DESK_KINDS as readonly string[]).includes(kind);

/** One desk event as a queue item, unreviewed, its text on one line (the wake gives each item one line). `id` defaults to the signal-file form (time, coin, kind); a writer that
 * may send the same event twice passes a stable one, and the queue keeps the first. */
export function deskItem(x: { kind: DeskKind; severity: Severity; coin: string; text: string; at: string; detail: unknown; id?: string; recordOnly?: boolean; keep?: boolean }): QueuedSignal {
  const item: QueuedSignal = { id: x.id ?? signalId({ t: x.at, coin: x.coin, kind: x.kind }), ts: x.at, severity: x.severity, coin: x.coin, kind: x.kind, text: x.text.trim().replace(/\s*\n\s*/g, " · "), blocked: false, reviewedAt: null, payload: { generatedAt: x.at, detail: x.detail }, ...(x.keep ? { keep: true } : {}) };
  return x.recordOnly ? { ...item, reviewedAt: x.at, recordOnly: true } : item;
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

export type AppendCtx = { regime: unknown; profiles: unknown; at: string; fired?: Record<string, number>; breadth?: BreadthState };

/** Kinds whose newest unreviewed item stands for the older ones of the same coin, kind and severity: a condition that
 * keeps firing (funding still extreme, the same news story, an hourly thesis reminder) is one item for the routine,
 * not one per tick. Items that each ask for their own answer (orders, thesis breaks, sweeps, goals) are never folded. */
export const SUPERSEDE_KINDS: ReadonlySet<string> = new Set(["desk_wake", "wire_shock", "breadth", "funding_extreme", "funding_spread", "range_break", "move_2sigma", "oi_drop", "narrative_crowded", "crowded_asymmetry", "novelty"]);
const foldKey = (x: QueuedSignal) => (SUPERSEDE_KINDS.has(x.kind) && x.reviewedAt == null && !x.recordOnly && !x.keep ? `${x.coin}|${x.kind}|${x.severity}` : null);

/** Drops unreviewed repeats: for each key (SUPERSEDE_KINDS), the newest unreviewed item stays and counts the others in
 * `repeats` (and the oldest one's time in `since`); the others are removed from the queue, payloads and all, so storage
 * holds one item per ongoing condition. Returns the same array when there is nothing to drop. Pure; items newest first. */
export function foldRepeats(items: QueuedSignal[], onFold?: (dropped: number) => void): QueuedSignal[] {
  const newest = new Map<string, number>();
  const count = new Map<string, number>();
  const oldest = new Map<string, string>();
  items.forEach((x, i) => {
    const k = foldKey(x);
    if (!k) return;
    count.set(k, (count.get(k) ?? 0) + 1 + (x.repeats ?? 0));
    const t = x.since ?? x.ts;
    if (!oldest.has(k) || Date.parse(t) < Date.parse(oldest.get(k)!)) oldest.set(k, t);
    const j = newest.get(k);
    if (j == null || Date.parse(x.ts) > Date.parse(items[j]!.ts)) newest.set(k, i);
  });
  let dropped = 0;
  const out = items.flatMap((x, i) => {
    const k = foldKey(x);
    if (!k || count.get(k)! <= 1) return [x];
    if (i !== newest.get(k)) return (dropped++, []);
    return [{ ...x, repeats: count.get(k)! - 1, since: oldest.get(k)! }];
  });
  if (!dropped) return items;
  onFold?.(dropped);
  return out;
}

/** New items in front, an id already queued kept as it was, unreviewed repeats dropped into the newest (foldRepeats),
 * capped at QUEUE_MAX (capItems). Pure. */
export function appendSignals(q: SignalQueue, fresh: QueuedSignal[], ctx: AppendCtx, onEvict?: (evicted: QueuedSignal[]) => void, onFold?: (dropped: number) => void): SignalQueue {
  const have = new Set([...q.items.map((x) => x.id), ...Object.keys(q.seen ?? {})]);
  const add = fresh.filter((x) => !have.has(x.id) && (have.add(x.id), true)).sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  const items = add.length ? foldRepeats([...add, ...q.items], onFold) : q.items;
  return { ...q, items: capItems(items, onEvict), regime: ctx.regime, profiles: ctx.profiles, updatedAt: ctx.at, ...(ctx.fired ? { fired: ctx.fired } : {}), ...(ctx.breadth ? { breadth: ctx.breadth } : {}) };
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
  // An id reviewed and pruned since (pruneReviewed) was acked already.
  for (const id of want) if (!q.items.some((x) => x.id === id) && q.seen?.[id] != null) already.push(id);
  const known = new Set([...q.items.map((x) => x.id), ...Object.keys(q.seen ?? {})]);
  return { queue: { ...q, items }, acked, already, unknown: [...want].filter((id) => !known.has(id)) };
}

export const unreviewed = (items: QueuedSignal[]) => items.filter((x) => x.reviewedAt == null);

// ---------- The attention fold (read time only: storage, acks and wakes' ids unchanged) ----------
// Ported from hypertrade's queue merge (src/server/queue/merge.ts: one item per coin per UTC day, its sources as parts,
// one attention budget, the rest counted over the cap). Here the parts are the kinds that fired on a coin that day, so
// funding, a range break and a 2σ move on BTC read as one row with three parts, not three lines.

/** How many coin rows a reader is shown before the rest are only counted (RADAR_ATTENTION_CAP, radar/config.json's
 * wake.attentionCap). */
export const ATTENTION_CAP = 8;

/** Whether an item joins its coin's row: a watch-measured kind whose newest item stands for an ongoing condition
 * (SUPERSEDE_KINDS, the same set foldRepeats uses), on a coin. Everything else stands alone and is always listed, never
 * counted over the cap: items that each ask for their own answer (orders, thesis breaks, sweeps, goals, windows), every
 * desk event (DESK_KINDS, desk_wake and wire_shock included), and items on no coin. */
export const joinsCoinRow = (x: QueuedSignal): boolean => !!x.coin && SUPERSEDE_KINDS.has(x.kind) && !isDeskKind(x.kind);

/** One coin's unreviewed signals of one UTC day. `parts` strongest first (severity, then newest); `kinds` their distinct
 * kinds in that order; `severity` the highest; `blocked` when every part is on a coin cooling down. */
export type CoinRow = { key: string; day: string; coin: string; severity: Severity; kinds: string[]; parts: QueuedSignal[]; firstAt: string; lastAt: string; blocked: boolean };
/** `own`: the items that stand alone (joinsCoinRow false), newest first, all listed. `rows`: the strongest `cap` coin
 * rows; `over`: the weaker rest, counted in `overCap`. */
export type FoldedSignals = { own: QueuedSignal[]; rows: CoinRow[]; over: CoinRow[]; overCap: number; cap: number };

const newestFirst = (a: QueuedSignal, b: QueuedSignal) => Date.parse(b.ts) - Date.parse(a.ts);

/** Rows strongest first: severity, then number of kinds, then the newest part, then coin. */
export const rowStrength = (a: CoinRow, b: CoinRow): number =>
  RANK[b.severity] - RANK[a.severity] || b.kinds.length - a.kinds.length || Date.parse(b.lastAt) - Date.parse(a.lastAt) || (a.coin < b.coin ? -1 : a.coin > b.coin ? 1 : 0);

/** Folds the unreviewed, not record-only items into one row per coin per UTC day (joinsCoinRow), strongest first, and
 * lists the first `cap` (the rest counted in `overCap`). Pure. */
export function foldByCoin(items: QueuedSignal[], cap: number = ATTENTION_CAP): FoldedSignals {
  const live = items.filter((x) => x.reviewedAt == null && !x.recordOnly);
  const own = live.filter((x) => !joinsCoinRow(x)).sort(newestFirst);
  const groups = new Map<string, QueuedSignal[]>();
  for (const x of live) {
    if (!joinsCoinRow(x)) continue;
    const key = `${new Date(x.ts).toISOString().slice(0, 10)}|${x.coin}`;
    groups.set(key, [...(groups.get(key) ?? []), x]);
  }
  const rows: CoinRow[] = [...groups].map(([key, xs]) => {
    const parts = [...xs].sort((a, b) => RANK[b.severity] - RANK[a.severity] || newestFirst(a, b));
    const ts = xs.map((x) => Date.parse(x.since ?? x.ts));
    const last = Math.max(...xs.map((x) => Date.parse(x.ts)));
    return {
      key, day: key.slice(0, 10), coin: parts[0]!.coin, severity: parts[0]!.severity, kinds: [...new Set(parts.map((x) => x.kind as string))], parts,
      firstAt: new Date(Math.min(...ts)).toISOString(), lastAt: new Date(last).toISOString(), blocked: parts.every((x) => x.blocked),
    };
  });
  rows.sort(rowStrength);
  const n = Math.max(0, Math.floor(Number.isFinite(cap) ? cap : ATTENTION_CAP));
  return { own, rows: rows.slice(0, n), over: rows.slice(n), overCap: Math.max(0, rows.length - n), cap: n };
}

/** `5 listed · 3 weaker over cap`: the fold's header, hypertrade's headerLine. */
export function foldHeader(f: Pick<FoldedSignals, "own" | "rows" | "overCap">): string {
  return `${f.own.length + f.rows.length} listed${f.overCap > 0 ? ` · ${f.overCap} weaker over cap` : ""}`;
}

/** A payload at or under this many bytes of JSON stays whole on the queue document. */
export const INLINE_PAYLOAD_MAX = 400;

/** What the queue document keeps of a payload stored in PAYLOAD_KEY: the event (the wake reads its alignment, the
 * verdict record its side), the mark the verdicts price from, generatedAt, and `stored` so a reader knows the rest is in
 * the hash. Small payloads and ones already slim are returned as they are. */
export function slimPayload(p: QueuedSignal["payload"]): { slim: QueuedSignal["payload"]; full: QueuedSignal["payload"] | null } {
  if (!p || p.stored || JSON.stringify(p).length <= INLINE_PAYLOAD_MAX) return { slim: p, full: null };
  const mark = (p.snapshot as { mark?: unknown } | null | undefined)?.mark;
  const slim = p.event
    ? ({ event: p.event, generatedAt: p.generatedAt, asset: null, narratives: null, snapshot: typeof mark === "number" ? { mark } : null, stored: true } as SignalPayload)
    : ({ generatedAt: p.generatedAt, detail: null, stored: true } as DeskPayload);
  return { slim, full: p };
}

/** Compare-and-set of the queue document with its payloads beside it: each item whose payload is still whole goes to
 * PAYLOAD_KEY first (one HSET per 100), then the slim document is written; the payloads of ids in `prev` and no longer
 * in `next` are dropped after a write that took. Returns the document as written, or null on a lost race. A write
 * that fails part-way leaves at most payloads with no item, which pruneOrphanPayloads clears. Every write first drops
 * the items reviewed longer than REVIEWED_KEEP ago (pruneReviewed), so their payloads go with them. */
export async function writeQueue(kv: Kv, version: number, next: SignalQueue, prev: SignalQueue | null, now: number = Date.now()): Promise<SignalQueue | null> {
  const whole: Record<string, unknown> = {};
  next = pruneReviewed(next, now);
  const items = next.items.map((x) => {
    const { slim, full } = slimPayload(x.payload);
    if (!full) return x;
    whole[x.id] = full;
    return { ...x, payload: slim };
  });
  if (Object.keys(whole).length) await kv.hset(PAYLOAD_KEY, whole);
  const doc = { ...next, items };
  if (!(await kv.setIfVersion(QUEUE_KEY, version, doc))) return null;
  if (prev) {
    const keep = new Set(items.map((x) => x.id));
    const gone = prev.items.filter((x) => !keep.has(x.id) && x.payload?.stored).map((x) => x.id);
    if (gone.length) await kv.hdel(PAYLOAD_KEY, gone).catch(() => {});
    // The off-server history (src/history/turso.ts): one short row per item new in this write. A no-op without Turso.
    const had = new Set(prev.items.map((x) => x.id));
    const fresh = next.items.filter((x) => !had.has(x.id));
    if (fresh.length) await history().signals(fresh.map(signalRow));
  }
  return doc;
}

/** A queued item as the history keeps it: the event's facts and the snapshot's mark, not the whole payload. */
export function signalRow(x: QueuedSignal): SignalIn {
  const p = x.payload as Partial<SignalPayload> & { detail?: unknown };
  const mark = (p?.snapshot as { mark?: unknown } | null | undefined)?.mark;
  return { id: x.id, ts: x.ts, coin: x.coin, kind: x.kind, severity: x.severity, side: p?.event ? signalSide(p.event) : null, px: typeof mark === "number" && mark > 0 ? mark : null, text: x.text, facts: p?.event ? (p.event as { facts?: unknown }).facts ?? null : (p?.detail ?? null) };
}

/** The full payloads back on items read from the queue (one HMGET per 100 stored ones). An item whose payload is
 * missing from the hash keeps its slim copy. */
export async function hydrate(kv: Kv, items: QueuedSignal[]): Promise<QueuedSignal[]> {
  const ids = items.filter((x) => x.payload?.stored).map((x) => x.id);
  if (!ids.length) return items;
  const got = await kv.hmget(PAYLOAD_KEY, ids);
  const by = new Map(ids.map((id, i) => [id, got[i]]));
  return items.map((x) => {
    const p = by.get(x.id);
    return p && typeof p === "object" ? { ...x, payload: p as QueuedSignal["payload"] } : x;
  });
}

/** Drops payloads whose item left the queue (a write that failed between the HSET and the compare-and-set). Returns
 * how many went. The server's daily upkeep runs it (src/server/main.ts). */
export async function pruneOrphanPayloads(kv: Kv): Promise<number> {
  const [{ queue }, fields] = await Promise.all([readQueue(kv), kv.hkeys(PAYLOAD_KEY)]);
  const live = new Set(queue.items.map((x) => x.id));
  const orphans = fields.filter((f) => !live.has(f));
  if (orphans.length) await kv.hdel(PAYLOAD_KEY, orphans);
  return orphans.length;
}

export async function readQueue(kv: Kv): Promise<{ queue: SignalQueue; version: number }> {
  const { value, version } = await kv.getVersioned(QUEUE_KEY);
  return { queue: isQueue(value) ? (value as SignalQueue) : emptyQueue(), version };
}

const RETRIES = 6;

/** Read, change, compare-and-set; on a lost race re-read and re-apply. Two commands when nobody else is writing; one
 * (the read) when `fn` returns no queue to write. */
export async function updateQueue<T>(kv: Kv, fn: (q: SignalQueue) => { queue: SignalQueue | null; value: T }, now: number = Date.now()): Promise<T> {
  for (let i = 0; i < RETRIES; i++) {
    const { queue, version } = await readQueue(kv);
    const r = fn(queue);
    if (!r.queue || (await writeQueue(kv, version, r.queue, queue, now))) return r.value;
  }
  throw new Error("the signal queue kept changing; retry");
}

/** Appends items from a writer outside the watch (the scan, the executor, the agent API, the thesis pass) by the same
 * compare-and-set as every writer: the regime, profiles and the watch's marks are kept as they are. `at` is when they
 * reach the queue and becomes their `ts`, so a wake the watch sent while the writer was busy does not hide them from
 * the wake policy (a new high item is one newer than the last wake). Returns how many were new (an id already queued
 * is kept as it was). The watch notices the write by its per-tick version check. */
export async function appendItems(kv: Kv, items: QueuedSignal[], at: string): Promise<number> {
  if (!items.length) return 0;
  const stamped = items.map((x) => ({ ...x, ts: at }));
  return updateQueue(kv, (q) => {
    const have = new Set(q.items.map((x) => x.id));
    const fresh = new Set(stamped.filter((x) => !have.has(x.id)).map((x) => x.id)).size;
    return { queue: fresh ? appendSignals(q, stamped, { regime: q.regime, profiles: q.profiles, at: q.updatedAt ?? at }) : null, value: fresh };
  }, Date.parse(at) || Date.now());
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
    let dropped = 0;
    const onFold = (n: number) => (dropped = n);
    for (let i = 0; ; i++) {
      let next = this.#q ?? emptyQueue();
      const before = next.items.length;
      if (pending.length) next = appendSignals(next, pending, ctx, onEvict, onFold);
      // Repeats already stored (written before folding existed) go on the first sync that sees them, writes or not.
      else next = { ...next, items: foldRepeats(next.items, onFold) };
      const folded = dropped > 0;
      if (folded) this.log(`signal queue: dropped ${dropped} repeat(s), ${before} → ${next.items.length} item(s)`);
      dropped = 0;
      for (const w of this.#wakes) next = recordWake(next, w);
      const call = opts.decide?.(next) ?? null;
      let rec: WakeRecord | null = null;
      if (call?.wake) {
        rec = { at: new Date(opts.now ?? Date.now()).toISOString(), ids: call.batch.map((x) => x.id) };
        next = recordWake(next, rec);
      }
      if (!pending.length && !this.#wakes.length && !rec && !folded) return { queue: next, call, wake: null, versions, error };
      if (error || i >= RETRIES) {
        this.#hold(pending);
        if (rec) this.#wakes.push(rec);
        error ??= "the signal queue kept changing";
        this.log(`signal queue: not written (${error}); ${this.#unwritten.length} signal(s) wait for the next tick`);
        return { queue: next, call, wake: rec, versions, error };
      }
      try {
        const written = await writeQueue(this.kv, this.#v, next, this.#q, opts.now ?? Date.now());
        if (written) {
          this.#q = written;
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
        const written = await writeQueue(this.kv, this.#v, next, this.#q, Date.parse(rec.at) || Date.now());
        if (written) {
          this.#q = written;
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

/** The alerts the server sent to a phone (src/push/loop.ts): item id, then device id, then when. */
export const PUSH_SENT_KEY = "push:sent";

/** Item id → when a phone first rang for it, for these items. Such an item goes out with `rang`, so the routine reads it
 * without announcing it again. */
async function rangAt(kv: Kv, items: QueuedSignal[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!items.some((x) => isDeskKind(x.kind) && x.severity !== "low")) return out;
  const sent = ((await kv.getVersioned(PUSH_SENT_KEY).catch(() => null))?.value ?? {}) as Record<string, Record<string, string>>;
  for (const [id, by] of Object.entries(sent)) out.set(id, Object.values(by).sort()[0]!);
  return out;
}

/** A queue item for the API: `brief` leaves out the payload (the desk's list). */
const view = (x: QueuedSignal, brief: boolean) => (brief ? { ...x, payload: undefined } : x);

/** `byCoin`: also the unreviewed items folded one row per coin per UTC day (foldByCoin), `cap` rows listed (default
 * ATTENTION_CAP) and the weaker rest counted. `stale` (the monolith's loops past their stale threshold, src/server/
 * supervisor.ts staleLine) is passed through as it is: null when every loop is fresh, absent where no supervisor runs. */
export async function listSignals(kv: Kv, args: Record<string, unknown>, opts: { stale?: string | null; cap?: number } = {}) {
  const { queue } = await readQueue(kv);
  const flag = (v: unknown) => v === true || v === "1" || v === "true";
  const brief = flag(args.brief);
  const limit = Math.min(QUEUE_MAX, Math.max(1, Math.floor(Number(args.limit ?? 50)) || 50));
  const pending = unreviewed(queue.items);
  // Record-only items (the on-chain listener's, while they earn their record) only when asked for.
  const listed = flag(args.recordOnly) ? queue.items.filter((x) => x.recordOnly) : queue.items.filter((x) => !x.recordOnly);
  const chosen = (flag(args.unreviewed) ? pending : listed).slice(0, limit);
  const capArg = Math.floor(Number(args.cap));
  const fold = flag(args.byCoin) ? foldByCoin(queue.items, Number.isFinite(capArg) && capArg >= 0 ? Math.min(capArg, QUEUE_MAX) : (opts.cap ?? ATTENTION_CAP)) : null;
  const shown = fold ? [...chosen, ...fold.own, ...fold.rows.flatMap((r) => r.parts)] : chosen;
  const full = new Map((brief ? shown : await hydrate(kv, [...new Map(shown.map((x) => [x.id, x])).values()])).map((x) => [x.id, x]));
  const rang = await rangAt(kv, shown);
  const out = (x: QueuedSignal) => ({ ...view(full.get(x.id) ?? x, brief), ...(rang.has(x.id) ? { rang: rang.get(x.id) } : {}) });
  const folded = fold && {
    header: foldHeader(fold),
    cap: fold.cap,
    overCap: fold.overCap,
    own: fold.own.map(out),
    rows: fold.rows.map((r) => ({ ...r, parts: r.parts.map(out) })),
    over: fold.over.map((r) => ({ key: r.key, day: r.day, coin: r.coin, severity: r.severity, kinds: r.kinds, ids: r.parts.map((x) => x.id), lastAt: r.lastAt })),
  };
  return {
    items: chosen.map(out), unreviewed: pending.length, total: queue.items.length, regime: brief ? undefined : queue.regime, profiles: brief ? undefined : queue.profiles, updatedAt: queue.updatedAt,
    ...(folded ? { folded } : {}),
    ...(opts.stale !== undefined ? { stale: opts.stale } : {}),
  };
}

/** The ack itself (with optional verdicts) is src/verdicts/ack.ts, outside the watch's import graph: the watch image
 * installs no packages, and the ack's schema is zod. */
