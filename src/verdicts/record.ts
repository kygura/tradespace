// Verdict records: the routine's take / watch / pass on a signal it reviewed, sent with the ack
// (POST /api/v1/signals/ack {ids, verdicts: {<id>: {verdict, side, kill?, target?, reason}}}, src/watch/queue.ts).
// Validated with zod at the trust boundary; code checks the levels against the live mark before anything is written
// (hypertrade's POST /api/extremes/verdict: a kill on the wrong side of the mark is refused).
//
// Storage: one capped document in the desk's store, written only by compare-and-set like the queue it sits beside:
//   signals:verdicts   { items: newest first, at most VERDICTS_MAX; updatedAt }
// Each record carries the signal it answers (coin, kind, time, snapshot mark, side), so it outlives the queue's 500
// items. Written once per id: a second verdict for the same signal is reported under `already`, never overwritten.
// An ack with verdicts costs two more commands (read and compare-and-set); an ack without them, none.
import { z } from "zod";
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { hlContexts, hlMids } from "../sources/hyperliquid.ts";
import type { QueuedSignal } from "../watch/queue.ts";
import type { Severity, Side } from "../watch/types.ts";
import { signalSide } from "./grade.ts";

export const VERDICT_KEY = "signals:verdicts";
/** Records kept, newest first: at a few dozen verdicts a day, one to three months, about 300 KB. */
export const VERDICTS_MAX = 1000;
export const VERDICTS = ["take", "watch", "pass"] as const;
export type Verdict = (typeof VERDICTS)[number];
export const REASON_MAX = 200;

const price = z.number().finite().positive();

/** One verdict as the routine sends it. `kill` (the invalidation price) is required for take and watch; a pass may
 * name one. `target` is optional. Unknown fields are refused. */
export const VerdictSchema = z
  .object({
    verdict: z.enum(VERDICTS),
    side: z.enum(["long", "short"]),
    kill: price.optional(),
    target: price.optional(),
    reason: z.string().trim().min(1).max(REASON_MAX).regex(/^[^\r\n]*$/, "one line"),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.verdict !== "pass" && v.kill == null) ctx.addIssue({ code: "custom", path: ["kill"], message: "required for take and watch" });
    if (v.kill != null && v.target != null && (v.side === "long" ? v.target <= v.kill : v.target >= v.kill)) ctx.addIssue({ code: "custom", path: ["target"], message: "on the far side of the kill: above it for a long, below it for a short" });
  });
export type VerdictInput = z.infer<typeof VerdictSchema>;

/** What is wrong with a verdict's levels against the live mark, or null. A long's kill sits below the mark and its
 * target above; a short the other way. Levels need a mark; a verdict without levels needs none. */
export function levelProblem(v: VerdictInput, mark: number | null, coin = "the coin"): string | null {
  if (v.kill == null && v.target == null) return null;
  if (mark == null || !(mark > 0)) return `no live mark for ${coin} to check the levels against; retry in a minute`;
  const long = v.side === "long";
  if (v.kill != null && (long ? v.kill >= mark : v.kill <= mark)) return `kill ${v.kill} is not ${long ? "below" : "above"} the mark ${mark} for a ${v.side}`;
  if (v.target != null && (long ? v.target <= mark : v.target >= mark)) return `target ${v.target} is not ${long ? "above" : "below"} the mark ${mark} for a ${v.side}`;
  return null;
}

export type VerdictRecord = {
  /** The signal: its queue id, coin, kind, severity, time, the mark in its snapshot and the side its kind sets up. */
  id: string;
  coin: string;
  kind: QueuedSignal["kind"];
  severity: Severity;
  ts: string;
  px: number | null;
  signalSide: Side | null;
  /** The verdict, when it was recorded and the live mark then (null only for a pass without levels and no mark). */
  verdict: Verdict;
  side: Side;
  kill: number | null;
  target: number | null;
  reason: string;
  at: string;
  mark: number | null;
};
export type VerdictDoc = { items: VerdictRecord[]; updatedAt: string | null };

const isDoc = (v: unknown): v is VerdictDoc => !!v && typeof v === "object" && Array.isArray((v as VerdictDoc).items);

export function toRecord(item: QueuedSignal, v: VerdictInput, at: string, mark: number | null): VerdictRecord {
  const snap = (item.payload?.snapshot ?? null) as { mark?: unknown } | null;
  const px = typeof snap?.mark === "number" && snap.mark > 0 ? snap.mark : null;
  return {
    id: item.id, coin: item.coin, kind: item.kind, severity: item.severity, ts: item.ts, px, signalSide: item.payload?.event ? signalSide(item.payload.event) : null,
    verdict: v.verdict, side: v.side, kill: v.kill ?? null, target: v.target ?? null, reason: v.reason, at, mark,
  };
}

/** New records in front, an id already recorded kept as first written, capped at VERDICTS_MAX (oldest out). Pure. */
export function addVerdicts(doc: VerdictDoc, recs: VerdictRecord[], at: string): { doc: VerdictDoc; recorded: string[]; already: string[] } {
  const have = new Set(doc.items.map((x) => x.id));
  const recorded: string[] = [];
  const already: string[] = [];
  const add: VerdictRecord[] = [];
  for (const r of recs) {
    if (have.has(r.id)) already.push(r.id);
    else {
      have.add(r.id);
      recorded.push(r.id);
      add.push(r);
    }
  }
  return { doc: { items: [...add, ...doc.items].slice(0, VERDICTS_MAX), updatedAt: add.length ? at : doc.updatedAt }, recorded, already };
}

export async function readVerdicts(kv: Kv): Promise<VerdictDoc> {
  const { value } = await kv.getVersioned(VERDICT_KEY);
  return isDoc(value) ? value : { items: [], updatedAt: null };
}

/** Compare-and-set, re-read on a lost race. No write when every id was already recorded. */
export async function recordVerdicts(kv: Kv, recs: VerdictRecord[], at: string): Promise<{ recorded: string[]; already: string[] }> {
  for (let i = 0; i < 6; i++) {
    const { value, version } = await kv.getVersioned(VERDICT_KEY);
    const r = addVerdicts(isDoc(value) ? value : { items: [], updatedAt: null }, recs, at);
    if (!r.recorded.length || (await kv.setIfVersion(VERDICT_KEY, version, r.doc))) return { recorded: r.recorded, already: r.already };
  }
  throw new Error("the verdict record kept changing; retry");
}

/** Live marks from Hyperliquid, keyed by the coin as asked: allMids for the main perps, one metaAndAssetCtxs per HIP-3
 * dex ("xyz:NVDA"). The queue names a stock perp by its symbol ("META"), so `markets` (radar/assets.json, symbol to
 * market) maps it to the market it is priced under first; a coin it does not name is read as its own market. A venue
 * that fails leaves its coins null; never throws. */
export async function liveMarks(coins: string[], fetchFn?: Fetch, markets: Record<string, string> = {}): Promise<Record<string, number | null>> {
  const out: Record<string, number | null> = Object.fromEntries(coins.map((c) => [c, null]));
  const market = new Map(coins.map((c) => [c, markets[c] ?? c]));
  const main = coins.filter((c) => !market.get(c)!.includes(":"));
  const dexes = [...new Set(coins.map((c) => market.get(c)!).filter((m) => m.includes(":")).map((m) => m.split(":")[0]!))];
  await Promise.all([
    main.length
      ? hlMids(fetchFn).then((m) => main.forEach((c) => (out[c] = m[market.get(c)!] ?? null)), () => undefined)
      : null,
    ...dexes.map((dex) =>
      hlContexts(fetchFn, dex).then((ctxs) => {
        const px = new Map(ctxs.map((x) => [x.coin, x.mark]));
        for (const c of coins) if (px.has(market.get(c)!)) out[c] = px.get(market.get(c)!)!;
      }, () => undefined),
    ),
  ]);
  return out;
}
