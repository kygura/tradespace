// POST /api/v1/signals/ack and POST /api/signals/ack: marks signals reviewed in the queue (src/watch/queue.ts) and,
// optionally, records the routine's verdict on each (src/verdicts/record.ts). Kept out of src/watch/: the watch image
// installs no packages, and this schema is zod.
import { z } from "zod";
import { InputError } from "../core/risk.ts";
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { QUEUE_MAX, ackSignals, readQueue, updateQueue } from "../watch/queue.ts";
import { hlMarkets, loadAssets } from "../watch/assets.ts";
import { readForcedMap } from "../watch/forced-store.ts";
import { VerdictSchema, levelProblem, liveMarks, readVerdictsVersioned, recordVerdicts, toRecord, type VerdictRecord } from "./record.ts";
import { crowdGate, crowdRead, FORCED_MAX_AGE_DEFAULT_MIN } from "../gates.ts";
import { src } from "../provenance.ts";
import { tfEnv } from "../timeframe.ts";
import { oddsGate } from "../desk/edge.ts";

const SignalId = z.string().min(1).max(120);
const AckSchema = z
  .object({ ids: z.array(SignalId).min(1).max(QUEUE_MAX), verdicts: z.record(SignalId, VerdictSchema).optional() })
  .strict()
  .superRefine((a, ctx) => {
    const ids = new Set(a.ids);
    for (const id of Object.keys(a.verdicts ?? {})) if (!ids.has(id)) ctx.addIssue({ code: "custom", path: ["verdicts", id], message: "not in ids: ack the signal you answer" });
  });
export type AckInput = z.infer<typeof AckSchema>;

/** The ack's body: `ids`, and optionally one verdict per id (src/verdicts/record.ts). An InputError names the field. */
export function parseAck(args: Record<string, unknown>): AckInput {
  const r = AckSchema.safeParse(args);
  if (r.success) return r.data;
  const issue = r.error.issues[0]!;
  if (issue.path[0] === "ids" || (issue.path.length === 0 && !("ids" in (args ?? {})))) throw new InputError(`send {"ids": [...]}: 1 to ${QUEUE_MAX} signal ids`);
  const keys = issue.code === "unrecognized_keys" ? issue.keys : [];
  const field = [...issue.path.map(String), ...keys.slice(0, 1)].join(".");
  throw new InputError(`${field || "body"}: ${keys.length ? "unknown field" : issue.message}`);
}

/** A second take on the same coin and side inside this window is recorded as a watch (was a prompt rule). */
export const REPEAT_TAKE_MS = 24 * 3_600_000;

/** The take rules code applies after the crowd: a coin cooling down after a stop-out, and a repeat take on the same
 * coin and side inside REPEAT_TAKE_MS. Either turns the take into a watch, with the reason. Pure. */
export function takeRules<G extends { ok: boolean; reason: string }>(g: G, item: { coin: string; blocked?: boolean }, side: string, standing: ReadonlyArray<{ id: string; coin: string; side: string }>): G {
  if (item.blocked) return { ...g, ok: false, reason: `${item.coin} is cooling down after a stop-out` };
  const rep = standing.find((r) => r.coin === item.coin && r.side === side);
  if (rep) return { ...g, ok: false, reason: `a ${side} take on ${item.coin} already stands from the last 24h (${rep.id})` };
  return g;
}

/** The odds test on a take, from the live mark: a p_target that does not beat the break-even odds of the take's own R:R
 * after fees (src/desk/edge.ts), or a take with no target to measure, is a watch. Pure. */
export function takeOdds<G extends { ok: boolean; reason: string }>(g: G, v: { side: "long" | "short"; kill?: number; target?: number; p_target?: number }, mark: number | null): G {
  if (mark == null || v.kill == null) return { ...g, ok: false, reason: "no mark or kill: the odds cannot be measured" };
  const o = oddsGate({ side: v.side, entry: mark, stop: v.kill, target: v.target, p: v.p_target });
  return o.ok ? g : { ...g, ok: false, reason: o.reason };
}

/** What an ack answers. Refused (a verdict failed its check): `status` "refused" (HTTP 422), `errors` per id, and
 * nothing acked or recorded. */
export type AckResult = {
  acked: string[];
  already: string[];
  unknown: string[];
  reviewedAt: string | null;
  verdicts?: { recorded: string[]; already: string[] };
  /** Takes code refused (the crowded side, a repeat or a cooldown, the odds test): recorded as watch, with the reason. */
  downgraded?: Array<{ id: string; reason: string }>;
  status?: "refused";
  code?: "verdict_refused";
  error?: string;
  errors?: Array<{ id: string; error: string; mark?: number | null }>;
};

/**
 * Marks ids reviewed. With `verdicts`, first checks each against the queue and the live mark (a kill on the wrong side,
 * an id not in the queue or no mark refuses the whole ack: nothing is acked or recorded), then records them, then acks.
 */
export async function ackSignalIds(kv: Kv, args: Record<string, unknown>, now: number, opts: { fetch?: Fetch; env?: Record<string, string | undefined>; markets?: Record<string, string> } = {}): Promise<AckResult> {
  const { ids, verdicts } = parseAck(args);
  const at = new Date(now).toISOString();
  let recorded: { recorded: string[]; already: string[] } | undefined;
  const downgraded: Array<{ id: string; reason: string }> = [];
  if (verdicts && Object.keys(verdicts).length) {
    const { queue } = await readQueue(kv);
    const byId = new Map(queue.items.map((x) => [x.id, x]));
    const answered = Object.entries(verdicts);
    const coins = [...new Set(answered.flatMap(([id]) => (byId.has(id) ? [byId.get(id)!.coin] : [])))];
    // A stock perp is queued under its symbol ("META") and priced under its HIP-3 market ("xyz:META").
    const markets = opts.markets ?? (coins.length ? hlMarkets(await loadAssets(opts.env ?? {}, opts.fetch)) : {});
    const marks = await liveMarks(coins, opts.fetch, markets);
    // The trapped-side map as the watch last wrote it, so each record says whether it rode a forced trigger.
    const forcedMap = await readForcedMap(kv).catch(() => null);
    const maxAge = tfEnv(opts.env ?? {}, ["FORCED_MAX_AGE"], FORCED_MAX_AGE_DEFAULT_MIN, 15, 1440);
    const errors: NonNullable<AckResult["errors"]> = [];
    const recs: VerdictRecord[] = [];
    // Takes already standing on a coin and side in the last 24h (recorded ones, then this batch's): a repeat is a watch.
    // One read of the verdict record: for the repeat rule here, and as the first attempt of the write below.
    const verdictDoc = await readVerdictsVersioned(kv);
    const standing = verdictDoc.doc.items.filter((r) => r.verdict === "take" && now - Date.parse(r.at) < REPEAT_TAKE_MS).map((r) => ({ id: r.id, coin: r.coin, side: r.side }));
    for (const [id, v] of answered) {
      const item = byId.get(id);
      if (!item) {
        errors.push({ id, error: "not in the signal queue" });
        continue;
      }
      const mark = marks[item.coin] ?? null;
      const problem = levelProblem(v, mark, item.coin);
      if (problem) errors.push({ id, error: problem, mark });
      else {
        const f = forcedMap?.coins[item.coin];
        // Code decides the crowd, from the map, on every verdict; a take it refuses is recorded as a watch.
        const g0 = crowdGate(item.coin, v.side, f, now, maxAge);
        const g1 = v.verdict === "take" && g0.ok ? takeRules(g0, item, v.side, standing) : g0;
        const g = v.verdict === "take" && g1.ok ? takeOdds(g1, v, mark) : g1;
        if (v.verdict === "take" && g.ok) standing.push({ id, coin: item.coin, side: v.side });
        const fresh = g.fresh;
        const markSrc = mark != null ? src(`mark (${(markets[item.coin] ?? item.coin).includes(":") ? "metaAndAssetCtxs" : "allMids"})`, "hyperliquid", now, mark) : null;
        recs.push(toRecord(item, v, at, mark, f ? { trappedSide: f.trappedSide, breaking: f.breaking } : null, { markSrc, crowd: g.crowd ?? crowdRead(f, v.side), gate: { ok: g.ok, reason: g.reason, fresh } }));
        if (v.verdict === "take" && !g.ok) downgraded.push({ id, reason: g.reason });
      }
    }
    if (errors.length) return { status: "refused", code: "verdict_refused", error: `${errors.length} verdict(s) refused; nothing was acked or recorded`, errors, acked: [], already: [], unknown: [], reviewedAt: null };
    recorded = await recordVerdicts(kv, recs, at, verdictDoc);
  }
  // The verdict also goes on the queue item, in the ack's own write, so the signal list shows what was answered.
  const tag = new Map(Object.entries(verdicts ?? {}).filter(([id]) => recorded?.recorded.includes(id)).map(([id, v]) => [id, downgraded.some((x) => x.id === id) ? ("watch" as const) : v.verdict]));
  const r = await updateQueue(kv, (q) => {
    const out = ackSignals(q, ids, at);
    let tagged = false;
    const items = out.queue.items.map((x) => (tag.has(x.id) && !x.verdict ? ((tagged = true), { ...x, verdict: tag.get(x.id) }) : x));
    // Nothing new to mark: no write, so the version (which the watch watches) stays put.
    return { queue: out.acked.length || tagged ? { ...out.queue, items } : null, value: out };
  }, now);
  return { acked: r.acked, already: r.already, unknown: r.unknown, reviewedAt: at, ...(recorded ? { verdicts: recorded } : {}), ...(downgraded.length ? { downgraded } : {}) };
}
