// Running algos, in the store: one document, changed by compare-and-set, so an agent's pause and the runner's progress never
// overwrite each other. The runner is the only one that moves an algo; everyone else leaves a wish on it (`want`).
import { randomBytes } from "node:crypto";
import type { Kv } from "../journal/store.ts";
import type { AcceptedDecision, AccountSnapshot, Intent, Side } from "../engine/types.ts";
import type { AlgoSpec } from "./plan.ts";

export const ACTIVE_KEY = "algo:active";
export const DONE_KEY = "algo:done";
export const BEAT_KEY = "algo:beat";
export const DONE_KEPT = 100;
/** A runner that has not reported for this long is down: nothing new is started. */
export const BEAT_STALE_MS = 3 * 60_000;

/** Whether a runner is alive to work a new algo. */
export async function runnerAlive(ctx: { kv: Kv; now?: () => number }): Promise<boolean> {
  const at = Number(await ctx.kv.get(BEAT_KEY));
  return at > 0 && (ctx.now ?? Date.now)() - at < BEAT_STALE_MS;
}

/** One order the runner sent. It is stored before the send, so a restart finds it by its id instead of sending it again. */
export interface Clip {
  n: number;
  intentId: string;
  qty: number;
  px: number;
  rest: boolean;
  sentAt: number;
  orderId?: string;
  stopId?: string;
  /** What of it is counted in the algo's `filled` already. */
  filled: number;
  /** We asked for its cancel. */
  pulled?: true;
}
export interface Algo {
  id: string;
  accountId: string;
  proprId: string;
  coin: string;
  /** The side of the position it opens or, with `reduce`, takes off. */
  side: Side;
  reduce: boolean;
  spec: AlgoSpec;
  qty: number;
  filled: number;
  /** Σ price × quantity of its fills. */
  cost: number;
  /** Entries: the trade as the engine takes it, checked again for every clip. */
  intent?: Intent;
  /** Entries: the decision for the whole size, when it was started. */
  decision?: AcceptedDecision;
  /** The owner approved it by hand (an account in approve mode). */
  approved?: true;
  by: { keyId?: string; name: string };
  status: "waiting" | "running" | "paused";
  want?: "pause" | "run" | "cancel";
  /** Why it was asked to stop, when it was not the agent. */
  wantWhy?: string;
  createdAt: number;
  startedAt: number;
  pausedAt?: number;
  /** What a pause goes back to. */
  heldFrom?: "waiting" | "running";
  szDecimals: number;
  minUsd: number;
  /** Clips made so far: the next one's number. */
  n: number;
  live: Clip[];
  /** Stops working for what it has filled, by order id. */
  stops: string[];
  sweeps: number;
  issued: number;
  owed: number;
  owedBefore: number;
  /** pov: the last minute counted. */
  minute?: number;
  peak?: number;
  /** Orders the venue refused, in a row. */
  rejects: number;
  /** Not before this time (a refused clip waits for the next one). */
  nextAt: number;
  lastSendAt: number;
  lastFillAt: number;
  /** The first fill: the day the position opened. */
  firstFillAt?: number;
  /** When the venue last took an order of its. */
  orderedAt?: number;
  /** Stops placed for the whole of what it holds: the next one's number. */
  folds: number;
  /** The owner was told its position is short of a stop. */
  alarmed?: true;
  /** Since when the position has not matched what this filled; 0 when it does. */
  odd: number;
  note: string;
  /** Goes up with every write of the runner's, so a second runner that read an older state cannot act on it. */
  rev: number;
  updatedAt: number;
}
export type Ended = Algo & { endedAt: number; outcome: "filled" | "ended" | "cancelled" | "error"; why: string };
type Doc = Record<string, Algo>;

export const newAlgoId = () => `al_${randomBytes(6).toString("hex")}`;
const docOf = (v: unknown): Doc => (v && typeof v === "object" && !Array.isArray(v) ? (v as Doc) : {});

export const activeAlgos = async (kv: Kv): Promise<Algo[]> => Object.values(docOf((await kv.getVersioned(ACTIVE_KEY)).value));
export const endedAlgos = async (kv: Kv, n = DONE_KEPT): Promise<Ended[]> => (await kv.list(DONE_KEY, n)) as Ended[];

async function change<T>(kv: Kv, fn: (d: Doc) => T): Promise<T> {
  for (let i = 0; i < 20; i++) {
    const { value, version } = await kv.getVersioned(ACTIVE_KEY);
    const d = structuredClone(docOf(value));
    const before = JSON.stringify(d);
    const out = fn(d);
    if (JSON.stringify(d) === before || (await kv.setIfVersion(ACTIVE_KEY, version, d))) return out;
  }
  throw new Error("the running algos kept changing: try again");
}

/** Why a new algo cannot start beside the ones running; null when it can. */
const clash = (d: Doc, a: Pick<Algo, "accountId" | "coin" | "reduce" | "spec">): string | null => {
  const same = Object.values(d).find((x) => x.accountId === a.accountId && x.coin === a.coin && x.want !== "cancel" && (!a.reduce || !x.reduce || (a.spec.trail && x.spec.trail) || (!a.spec.trigger && !x.spec.trigger && !a.spec.trail && !x.spec.trail)));
  return same ? `${same.id} (${same.spec.type}${same.reduce ? ", reduce-only" : ""}) already runs on ${a.coin} there: cancel it first` : null;
};

/** Start one. Throws when another algo on the account and coin stands in its way. */
export async function addAlgo(kv: Kv, a: Algo): Promise<void> {
  await change(kv, (d) => {
    const c = clash(d, a);
    if (c) throw new Error(c);
    d[a.id] = a;
  });
}
/** Whether someone asked it to stop or wait since it was read. */
export const askedToStop = async (kv: Kv, id: string): Promise<boolean> => {
  const a = docOf((await kv.getVersioned(ACTIVE_KEY)).value)[id];
  return !a || a.want === "cancel" || a.want === "pause";
};
/** Leave a wish on one; false when it is not running any more. */
export const wish = (kv: Kv, id: string, want: NonNullable<Algo["want"]>, why?: string): Promise<boolean> =>
  change(kv, (d) => {
    const a = d[id];
    if (!a) return false;
    // A cancel is final.
    if (a.want !== "cancel") {
      a.want = want;
      if (why) a.wantWhy = why;
      else delete a.wantWhy;
    }
    return true;
  });
/** Two runners never work one algo: the one whose state is behind stops here, before it sends anything. */
const behind = (cur: Algo | undefined, a: Algo) => {
  if (!cur || cur.rev !== a.rev) throw new Error(`${a.id} was moved on by another runner`);
};
/** The runner's write. A wish that came in meanwhile stays, and a cancel stays until the algo is over; the one it acted on (`seen`) goes. */
export async function saveAlgo(kv: Kv, a: Algo, seen?: Algo["want"]): Promise<void> {
  await change(kv, (d) => {
    const cur = d[a.id]!;
    behind(cur, a);
    const next = { ...structuredClone(a), rev: a.rev + 1 };
    delete next.want;
    delete next.wantWhy;
    if (cur.want && (cur.want !== seen || cur.want === "cancel")) {
      next.want = cur.want;
      if (cur.wantWhy) next.wantWhy = cur.wantWhy;
    }
    d[a.id] = next;
  });
  a.rev++;
}
export async function endAlgo(kv: Kv, e: Ended): Promise<void> {
  behind((await activeAlgos(kv)).find((a) => a.id === e.id), e);
  await kv.push(DONE_KEY, e, DONE_KEPT);
  await change(kv, (d) => void delete d[e.id]);
}

/** Tell every algo on an account and coin to stop (the position is being closed by hand). Returns their ids. */
export const cancelOn = (kv: Kv, accountId: string, coin: string, why: string, side?: Side | null): Promise<string[]> =>
  change(kv, (d) =>
    Object.values(d)
      .filter((a) => a.accountId === accountId && a.coin === coin && (!side || a.side === side))
      .map((a) => {
        a.want = "cancel";
        a.wantWhy = why;
        return a.id;
      }),
  );

/** An account with the unsent part of its running entry algos counted: their coins are taken and what they may still lose is
 * pending risk, so another entry never uses room an algo was checked for. One that waits on a trigger holds nothing yet.
 * `except`: the algo that is asking. */
export function withAlgos(s: AccountSnapshot, algos: Algo[], except?: string): AccountSnapshot {
  let out = s;
  for (const a of algos) {
    if (a.accountId !== s.id || a.reduce || a.status === "waiting" || a.id === except || !a.decision) continue;
    const d = a.decision;
    const placed = a.live.reduce((t, c) => t + (c.rest ? c.qty - c.filled : 0), 0);
    const unsent = Math.max(0, a.qty - a.filled - placed);
    const fresh = !a.filled && !a.live.length ? 1 : 0;
    const riskUsd = unsent * (d.riskUsd / d.qty);
    out = {
      ...out,
      working: [...new Set([...out.working, a.coin])],
      pendingEntries: out.pendingEntries + fresh,
      pendingRiskUsd: out.pendingRiskUsd + riskUsd,
      resting: [...(out.resting ?? []), { coin: a.coin, side: a.side, riskUsd }],
      entriesToday: out.entriesToday + fresh,
      ...(out.guard ? { guard: { ...out.guard, entriesToday: out.guard.entriesToday + fresh } } : {}),
    };
  }
  return out;
}
