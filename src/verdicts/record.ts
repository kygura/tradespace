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
import { consensusBacked, CrowdClaimSchema, type CrowdClaim, type CrowdRead } from "../gates.ts";
import type { Src } from "../provenance.ts";
import { history } from "../history/turso.ts";
import { TIMEFRAMES, type Timeframe } from "../timeframe.ts";

export const VERDICT_KEY = "signals:verdicts";
/** The readings behind each record's crowd read (crowd.src and crowd.proof), one hash field per verdict id, beside the
 * document like the queue's payloads: they were about 800 of each record's 1,270 bytes, and the whole document is read
 * and rewritten on every ack with verdicts (Upstash bills each byte). The document keeps the crowd's conclusion and
 * `crowdStored: true`; hydrateVerdicts puts the readings back (the ledger's daily git copy). */
export const VERDICT_SRC_KEY = "signals:verdicts:src";
/** A small versioned marker that moves only when a write records a take: the desk tickets takes, which are rare (none in
 * the last 1,000 verdicts), so it watches this instead of the whole record, which every ack moves. */
export const VERDICT_TAKES_KEY = "signals:verdicts:takes";
/** Records kept, newest first: at a few dozen verdicts a day, one to three months, about 300 KB. */
export const VERDICTS_MAX = 1000;
export const VERDICTS = ["take", "watch", "pass"] as const;
export type Verdict = (typeof VERDICTS)[number];
export const REASON_MAX = 200;

const price = z.number().finite().positive();

/** The read's version: 2 added consensus, against_consensus and p_target (docs/timing-spec.md section 3); 3 adds
 * provenance (the live mark's source, code's crowd read with every reading behind it), the crowded-side gate and
 * p_target on take and watch. Records without `v` are version 1 and read the same, the new fields null. */
export const VERDICT_VERSION = 3;

/** What the crowd is positioned for and the one line that shows it (funding, L/S, OI build, narrative). */
export const ConsensusSchema = z
  .object({
    side: z.enum(["long", "short", "none"]),
    evidence: z.string().trim().min(1).max(REASON_MAX).regex(/^[^\r\n]*$/, "one line"),
  })
  .strict();
export type Consensus = z.infer<typeof ConsensusSchema>;

/** One verdict as the routine sends it. `kill` (the invalidation price) is required for take and watch; a pass may
 * name one. `target` is optional. Version 2 adds `consensus`, `against_consensus` and `p_target` (the model's
 * own guess that the target is touched before the kill within 72h: optional, recorded for the calibration report, and it
 * gates and sizes nothing). `timeframe` is the chart the kill is drawn on: the desk measures the
 * stop against that chart's ATR. Unknown fields are refused. */
export const VerdictSchema = z
  .object({
    verdict: z.enum(VERDICTS),
    side: z.enum(["long", "short"]),
    kill: price.optional(),
    target: price.optional(),
    reason: z.string().trim().min(1).max(REASON_MAX).regex(/^[^\r\n]*$/, "one line"),
    consensus: ConsensusSchema.optional(),
    against_consensus: z.boolean().optional(),
    /** With the crowd, against it or no crowd, and why. A take without it is recorded as a watch. */
    crowd: CrowdClaimSchema.optional(),
    p_target: z.number().min(0.01).max(0.99).optional(),
    timeframe: z.enum(TIMEFRAMES).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.verdict !== "pass" && v.kill == null) ctx.addIssue({ code: "custom", path: ["kill"], message: "required for take and watch" });
    if (v.kill != null && v.target != null && (v.side === "long" ? v.target <= v.kill : v.target >= v.kill)) ctx.addIssue({ code: "custom", path: ["target"], message: "on the far side of the kill: above it for a long, below it for a short" });
    const implied = againstOf(v.side, v.consensus);
    if (implied != null && v.against_consensus != null && implied !== v.against_consensus) ctx.addIssue({ code: "custom", path: ["against_consensus"], message: `contradicts consensus.side ${v.consensus!.side} for a ${v.side}` });
  });
/** Against the consensus: the crowd is on one side and the verdict on the other. Null with no consensus or none. */
export const againstOf = (side: Side, c: Consensus | undefined | null): boolean | null => (!c || c.side === "none" ? null : c.side !== side);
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
  /** 2 for records written with the version 2 read; absent on version 1 records. */
  v?: number;
  consensus?: Consensus | null;
  againstConsensus?: boolean | null;
  pTarget?: number | null;
  /** The chart the kill is drawn on, when the routine named it. */
  timeframe?: Timeframe;
  /** The trapped-side map for the coin when the verdict was recorded (src/watch/forced.ts): `breaking` true when the
   * side opposite the verdict was trapped and breaking, a forced trigger. Null when there was no map. */
  forced?: { trappedSide: Side | "none"; breaking: boolean } | null;
  /** Version 3. Where the live mark came from: venue, time and the raw value (src/provenance.ts). */
  markSrc?: Src | null;
  /** Code's crowd read at ack time, with every reading behind it (src/gates.ts). `againstConsensus` is code's from this
   * when the map was fresh; the routine's `consensus` is kept as its claim, `consensusBacked` says whether the data
   * agreed (null without a map). */
  crowd?: CrowdRead | null;
  /** The routine's own claim about the crowd, checked against `crowd` by the gate. */
  crowdClaim?: CrowdClaim | null;
  consensusBacked?: boolean | null;
  /** The take gates at ack time: the crowded side, the repeat and cooldown rules, the odds test. A take it refused is recorded as a watch, with `requested: "take"`. */
  gate?: { ok: boolean; reason: string } | null;
  requested?: Verdict | null;
  /** The crowd's readings (src, proof) are in VERDICT_SRC_KEY, not on the document. */
  crowdStored?: true;
  /** p_target is the routine's own estimate, not a reading: it carries no source and is graded against outcomes
   * (src/verdicts/calibration.ts). These are the readings it was given against: the mark above, kill and target. */
};
export type VerdictDoc = { items: VerdictRecord[]; updatedAt: string | null };

const isDoc = (v: unknown): v is VerdictDoc => !!v && typeof v === "object" && Array.isArray((v as VerdictDoc).items);

/** What code read at ack time, beside the routine's verdict. */
export type AckReadings = { markSrc?: Src | null; crowd?: CrowdRead | null; gate?: { ok: boolean; reason: string; fresh: boolean } | null };

/**
 * The stored record. With a gate that refused a take, the verdict is recorded as a watch (`requested: "take"`).
 * `againstConsensus` is code's (the trapped-side map) when the map was fresh, null otherwise: the routine's own
 * against_consensus is kept only as part of its consensus claim.
 */
export function toRecord(item: QueuedSignal, v: VerdictInput, at: string, mark: number | null, forced: { trappedSide: Side | "none"; breaking: boolean } | null = null, rd: AckReadings = {}): VerdictRecord {
  const snap = (item.payload?.snapshot ?? null) as { mark?: unknown } | null;
  const px = typeof snap?.mark === "number" && snap.mark > 0 ? snap.mark : null;
  const refused = v.verdict === "take" && rd.gate != null && !rd.gate.ok;
  const crowd = rd.crowd ?? null;
  const fresh = !!rd.gate?.fresh && crowd != null;
  return {
    id: item.id, coin: item.coin, kind: item.kind, severity: item.severity, ts: item.ts, px, signalSide: item.payload?.event ? signalSide(item.payload.event) : null,
    verdict: refused ? "watch" : v.verdict, side: v.side, kill: v.kill ?? null, target: v.target ?? null, reason: v.reason, at, mark,
    v: VERDICT_VERSION, consensus: v.consensus ?? null,
    againstConsensus: rd.gate !== undefined ? (fresh ? crowd!.against : null) : (v.against_consensus ?? againstOf(v.side, v.consensus)),
    pTarget: v.p_target ?? null,
    ...(v.timeframe ? { timeframe: v.timeframe } : {}),
    ...(v.crowd ? { crowdClaim: v.crowd } : {}),
    forced: forced ? { trappedSide: forced.trappedSide, breaking: forced.trappedSide !== "none" && forced.trappedSide !== v.side && forced.breaking } : null,
    ...(rd.gate !== undefined
      ? { markSrc: rd.markSrc ?? null, crowd, consensusBacked: fresh ? consensusBacked(v.consensus, crowd) : null, gate: rd.gate ? { ok: rd.gate.ok, reason: rd.gate.reason } : null, requested: refused ? "take" : null }
      : {}),
  };
}

/** A stored record in today's shape: version 1 records get the version 2 fields as null. Pure. */
export const upgradeRecord = (r: VerdictRecord): Required<Pick<VerdictRecord, "consensus" | "againstConsensus" | "pTarget" | "forced" | "markSrc" | "crowd" | "consensusBacked" | "gate" | "requested">> & VerdictRecord => ({
  ...r,
  v: r.v ?? 1,
  markSrc: r.markSrc ?? null,
  crowd: r.crowd ?? null,
  consensusBacked: r.consensusBacked ?? null,
  gate: r.gate ?? null,
  requested: r.requested ?? null,
  consensus: r.consensus ?? null,
  againstConsensus: r.againstConsensus ?? null,
  pTarget: r.pTarget ?? null,
  forced: r.forced ?? null,
});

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
  return (await readVerdictsVersioned(kv)).doc;
}

/** The document with its version, so a caller that reads it before writing (the ack) reads it once. */
export async function readVerdictsVersioned(kv: Kv): Promise<{ doc: VerdictDoc; version: number }> {
  const { value, version } = await kv.getVersioned(VERDICT_KEY);
  return { doc: isDoc(value) ? value : { items: [], updatedAt: null }, version };
}

type CrowdReadings = Pick<CrowdRead, "src" | "proof">;

/** A record without its crowd readings, and the readings (null when it has none on it). Pure. */
export function slimVerdict(r: VerdictRecord): { slim: VerdictRecord; readings: CrowdReadings | null } {
  const c = r.crowd;
  if (!c || (!c.src?.length && !c.proof?.length)) return { slim: r, readings: null };
  return { slim: { ...r, crowd: { ...c, src: [], proof: [] }, crowdStored: true }, readings: { src: c.src ?? [], proof: c.proof ?? [] } };
}

/** The crowd readings back on records read from the document (one HMGET per 100). A record whose readings are missing
 * stays as it is. */
export async function hydrateVerdicts(kv: Kv, items: VerdictRecord[]): Promise<VerdictRecord[]> {
  const ids = items.filter((x) => x.crowdStored && x.crowd).map((x) => x.id);
  if (!ids.length) return items;
  const got = await kv.hmget(VERDICT_SRC_KEY, ids);
  const by = new Map(ids.map((id, i) => [id, got[i] as CrowdReadings | null]));
  return items.map((x) => {
    const g = by.get(x.id);
    if (!g || !x.crowd) return x;
    const { crowdStored: _, ...rest } = x;
    return { ...rest, crowd: { ...x.crowd, src: g.src ?? [], proof: g.proof ?? [] } };
  });
}

/** Moves VERDICT_TAKES_KEY's version (the desk's cue to read the record and ticket the takes). */
async function markTakes(kv: Kv, ids: string[], at: string): Promise<void> {
  for (let i = 0; i < 6; i++) if (await kv.setIfVersion(VERDICT_TAKES_KEY, await kv.version(VERDICT_TAKES_KEY), { at, ids })) return;
}

/** Compare-and-set, re-read on a lost race. No write when every id was already recorded. The crowd readings of every
 * record still carrying them (the new ones, and on the first write after the split every older one) go to
 * VERDICT_SRC_KEY first, then the slim document is written; the readings of records the cap pushed out are dropped.
 * `first`: the document as the caller already read it, used for the first attempt. */
export async function recordVerdicts(kv: Kv, recs: VerdictRecord[], at: string, first?: { doc: VerdictDoc; version: number }): Promise<{ recorded: string[]; already: string[] }> {
  for (let i = 0; i < 6; i++) {
    const { doc, version } = i === 0 && first ? first : await readVerdictsVersioned(kv);
    const r = addVerdicts(doc, recs, at);
    if (!r.recorded.length) return { recorded: r.recorded, already: r.already };
    const readings: Record<string, unknown> = {};
    const items = r.doc.items.map((x) => {
      const { slim, readings: g } = slimVerdict(x);
      if (g) readings[x.id] = g;
      return slim;
    });
    if (Object.keys(readings).length) await kv.hset(VERDICT_SRC_KEY, readings);
    if (await kv.setIfVersion(VERDICT_KEY, version, { ...r.doc, items })) {
      const keep = new Set(items.map((x) => x.id));
      const gone = doc.items.filter((x) => !keep.has(x.id) && x.crowdStored).map((x) => x.id);
      if (gone.length) await kv.hdel(VERDICT_SRC_KEY, gone).catch(() => {});
      const takes = recs.filter((x) => x.verdict === "take" && r.recorded.includes(x.id)).map((x) => x.id);
      if (takes.length) await markTakes(kv, takes, at).catch(() => {});
      // The off-server history (src/history/turso.ts): each verdict once, the full record with its crowd readings, so
      // its provenance survives once the cap pushes it out of the document (and its readings out of VERDICT_SRC_KEY).
      // A no-op without Turso; never throws.
      const fresh = new Set(r.recorded);
      await history().verdicts(r.doc.items.filter((x) => fresh.has(x.id)).map((x) => ({ in: { id: x.id, at: x.at, coin: x.coin, kind: x.kind, verdict: x.verdict, side: x.side, pTarget: x.pTarget ?? null }, rec: x })));
      return { recorded: r.recorded, already: r.already };
    }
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
