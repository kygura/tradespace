// GET /api/v1/verdicts (tool verdicts_list) and the desk's GET /api/verdicts: the routine's verdicts and the raw signals,
// graded at read time on Hyperliquid 1h candles (src/verdicts/grade.ts). Two store reads (the verdict record and the
// signal queue); with `graded`, one candleSnapshot per distinct coin plus BTC, kept in this process for a few minutes.
// Nothing is written and no LLM is called.
//
// Raw signals: every queue item in the window (reviewed or not) and every signal a verdict answered (which outlives the
// queue's 500 items), each graded on the side its kind sets up from its own time, so passed and unanswered signals get
// outcomes too. Verdicts: graded on their own side from the ack, with the first touch of kill vs target.
import { pool, type Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { hlCandles } from "../sources/hyperliquid.ts";
import type { Bar } from "../types.ts";
import { isDeskKind, readQueue } from "../watch/queue.ts";
import type { Side } from "../watch/types.ts";
import { HORIZONS, gradeOne, signalSide, summarize, type Grade, type GroupRow } from "./grade.ts";
import { VERDICTS, readVerdicts, type Verdict, type VerdictRecord } from "./record.ts";
import { history } from "../history/turso.ts";

const H = 3_600_000;
const D = 24 * H;
export const VERDICT_DAYS = { default: 30, max: 60 } as const;
const LAST_H = Math.max(...HORIZONS.map((x) => x.h));

export type Candles = (coin: string, from: number, now: number) => Promise<Bar[]>;

const CANDLE_TTL_MS = 5 * 60_000;
const cache = new Map<string, { at: number; from: number; bars: Bar[] }>();

/** Hyperliquid 1h bars from `from` to now (src/sources/hyperliquid.ts), the last read per coin reused for 5 minutes. */
export function hlHourly(fetchFn?: Fetch): Candles {
  return async (coin, from, now) => {
    const hit = cache.get(coin);
    if (hit && now - hit.at < CANDLE_TTL_MS && hit.from <= from) return hit.bars;
    const bars = await hlCandles(coin, "1h", Math.ceil((now - from) / H) + 1, fetchFn, now);
    cache.set(coin, { at: now, from, bars });
    return bars;
  };
}

export type SignalRow = { id: string; coin: string; kind: string; severity: string; ts: string; px: number | null; side: Side | null; verdict: Verdict | null; grade?: Grade | null };
export type VerdictRow = VerdictRecord & { grade?: Grade | null };
export type VerdictsView = {
  since: string;
  days: number;
  counts: { verdicts: number; signals: number };
  verdicts?: VerdictRow[];
  signals?: SignalRow[];
  /** With `graded`: hit rates and returns per verdict (take, watch, pass) and per signal kind. */
  summary?: { byVerdict: GroupRow[]; byKind: GroupRow[] };
  /** Coins whose candles could not be read: their rows have grade null. */
  failed?: Record<string, string>;
};

/** The live record's items, then the history's records it no longer holds, newest first. */
export function mergeHistory<D extends { items: VerdictRecord[] }>(live: D, older: VerdictRecord[]): D {
  if (!older.length) return live;
  const have = new Set(live.items.map((x) => x.id));
  const items = [...live.items, ...older.filter((x) => x && typeof x.id === "string" && !have.has(x.id))].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { ...live, items };
}

const flag = (v: unknown) => v === true || v === "1" || v === "true";

export async function gradedVerdicts(kv: Kv, args: Record<string, unknown>, opts: { now?: number; fetch?: Fetch; candles?: Candles; maxDays?: number } = {}): Promise<VerdictsView> {
  const now = opts.now ?? Date.now();
  // maxDays: calibration (src/verdicts/calibration.ts) reads 90 days; the route keeps VERDICT_DAYS.max.
  const days = Math.min(opts.maxDays ?? VERDICT_DAYS.max, Math.max(1, Math.floor(Number(args.days ?? VERDICT_DAYS.default)) || VERDICT_DAYS.default));
  const since = now - days * D;
  const [live, { queue }, older] = await Promise.all([readVerdicts(kv), readQueue(kv), history().verdictsSince(since)]);
  // The live record holds the newest days; the history (src/history/turso.ts) the rest of the window. Live wins per id.
  const doc = mergeHistory(live, older as VerdictRecord[]);
  const verdicts: VerdictRow[] = doc.items.filter((x) => Date.parse(x.at) >= since);
  const answered = new Map(doc.items.map((x) => [x.id, x]));
  const rows = new Map<string, SignalRow>();
  // Signal rows are the watch's signals; desk events (src/watch/queue.ts, DESK_KINDS) are not graded as signals.
  for (const x of queue.items) {
    if (Date.parse(x.ts) < since || isDeskKind(x.kind)) continue;
    const snap = (x.payload?.snapshot ?? null) as { mark?: unknown } | null;
    const px = typeof snap?.mark === "number" && snap.mark > 0 ? snap.mark : null;
    rows.set(x.id, { id: x.id, coin: x.coin, kind: x.kind, severity: x.severity, ts: x.ts, px, side: x.payload?.event ? signalSide(x.payload.event) : null, verdict: answered.get(x.id)?.verdict ?? null });
  }
  for (const v of doc.items) {
    if (rows.has(v.id) || Date.parse(v.ts) < since || isDeskKind(v.kind)) continue;
    rows.set(v.id, { id: v.id, coin: v.coin, kind: v.kind, severity: v.severity, ts: v.ts, px: v.px, side: v.signalSide, verdict: v.verdict });
  }
  const signals = [...rows.values()].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const out: VerdictsView = { since: new Date(since).toISOString(), days, counts: { verdicts: verdicts.length, signals: signals.length } };

  if (flag(args.graded)) {
    const candles = opts.candles ?? hlHourly(opts.fetch);
    const from = Math.min(now - LAST_H * H, ...signals.map((s) => Date.parse(s.ts)), ...verdicts.map((v) => Date.parse(v.at))) - 2 * H;
    const coins = [...new Set(["BTC", ...signals.map((s) => s.coin), ...verdicts.map((v) => v.coin)])];
    const bars = new Map<string, Bar[]>();
    const failed: Record<string, string> = {};
    await pool(coins, 4, async (coin) => {
      try {
        bars.set(coin, [...(await candles(coin, from, now))].sort((a, b) => a.t - b.t));
      } catch (e) {
        failed[coin] = e instanceof Error ? e.message : String(e);
      }
    });
    const btc = bars.get("BTC") ?? null;
    const grade = (coin: string, side: Side | null, t0: number, entry: number | null, kill: number | null, target: number | null) => {
      const b = bars.get(coin);
      return b && side ? gradeOne({ coin, side, t0, entry, kill, target }, b, btc, now) : null;
    };
    for (const v of verdicts) v.grade = grade(v.coin, v.side, Date.parse(v.at), v.mark, v.kill, v.target);
    for (const s of signals) s.grade = grade(s.coin, s.side, Date.parse(s.ts), s.px, null, null);
    out.summary = {
      byVerdict: summarize(verdicts.map((v) => ({ group: v.verdict, atMs: Date.parse(v.at), grade: v.grade ?? null })), VERDICTS),
      byKind: summarize(signals.map((s) => ({ group: s.kind, atMs: Date.parse(s.ts), grade: s.grade ?? null }))),
    };
    if (Object.keys(failed).length) out.failed = failed;
  }
  if (!flag(args.brief)) {
    out.verdicts = verdicts;
    out.signals = signals;
  }
  return out;
}
