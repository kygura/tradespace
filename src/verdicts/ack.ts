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
import { VerdictSchema, levelProblem, liveMarks, recordVerdicts, toRecord, type VerdictRecord } from "./record.ts";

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

/** What an ack answers. Refused (a verdict failed its check): `status` "refused" (HTTP 422), `errors` per id, and
 * nothing acked or recorded. */
export type AckResult = {
  acked: string[];
  already: string[];
  unknown: string[];
  reviewedAt: string | null;
  verdicts?: { recorded: string[]; already: string[] };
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
    const errors: NonNullable<AckResult["errors"]> = [];
    const recs: VerdictRecord[] = [];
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
        recs.push(toRecord(item, v, at, mark, f ? { trappedSide: f.trappedSide, breaking: f.breaking } : null));
      }
    }
    if (errors.length) return { status: "refused", code: "verdict_refused", error: `${errors.length} verdict(s) refused; nothing was acked or recorded`, errors, acked: [], already: [], unknown: [], reviewedAt: null };
    recorded = await recordVerdicts(kv, recs, at);
  }
  // The verdict also goes on the queue item, in the ack's own write, so the signal list shows what was answered.
  const tag = new Map(Object.entries(verdicts ?? {}).filter(([id]) => recorded?.recorded.includes(id)).map(([id, v]) => [id, v.verdict]));
  const r = await updateQueue(kv, (q) => {
    const out = ackSignals(q, ids, at);
    let tagged = false;
    const items = out.queue.items.map((x) => (tag.has(x.id) && !x.verdict ? ((tagged = true), { ...x, verdict: tag.get(x.id) }) : x));
    // Nothing new to mark: no write, so the version (which the watch watches) stays put.
    return { queue: out.acked.length || tagged ? { ...out.queue, items } : null, value: out };
  });
  return { acked: r.acked, already: r.already, unknown: r.unknown, reviewedAt: at, ...(recorded ? { verdicts: recorded } : {}) };
}
