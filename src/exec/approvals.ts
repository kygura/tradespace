// The approval queue.
//
// An account in approve mode (src/engine/modes.ts, kv desk:modes; any other account is dry) does not send: the execution
// engine leaves the sized order as a pending proposal the owner approves or rejects on the desk. Approving evaluates the
// proposal's intent again on that account read fresh, against every other active account (src/engine/approve.ts), so a
// stale or failing proposal is refused with the reason and nothing is sent. An account in auto mode is sent as it always was.
//
// A proposal carries its `source`. Only "engine" is queued now. "executor" (a scan idea) and "agent" (a key's ladder)
// are what the queue held before the engine took over: they are still read and listed, never sent; approving one is
// refused with a message to resubmit. Items stored before `source` existed are executor proposals.
import type { Intent } from "../engine/types.ts";
import type { Kv } from "../journal/store.ts";

/** A pending item never outlives 4 hours. */
export const PROPOSAL_MAX_MS = 4 * 3_600_000;

/** `superseded`: a newer idea for the same trade replaced it while it was pending. `unknown`: it was `sending` and nothing
 * finished it (the process died mid-send): it may have been sent, so it is never put back to pending. */
export type ProposalStatus = "pending" | "sending" | "placed" | "failed" | "refused" | "rejected" | "expired" | "superseded" | "unknown";

/** A proposal still `sending` after this long was cut off. */
export const SENDING_STALE_MS = 5 * 60_000;

type ProposalBase = {
  id: string;
  created: string;
  expires: string;
  accountId: string;
  coin: string;
  side: "long" | "short";
  setup: string;
  status: ProposalStatus;
  decidedAt: string | null;
  /** Why it was refused or failed, or what was sent. */
  reasons: string[];
  result?: Array<{ type: string; orderId?: string; status?: string }>;
};

/** A scan idea the retired executor queued (read only; its payload is kept as stored). */
export type ExecutorProposal = ProposalBase & { source: "executor"; idea?: unknown; features?: unknown; szDecimals?: number; plan?: unknown };

/** A ladder an agent key queued before the engine took over (read only; its payload is kept as stored). */
export type AgentProposal = ProposalBase & { source: "agent"; input?: unknown; ladder?: unknown; caller?: { keyId: string; name: string } };

/** What the execution engine sized for one account: the intent it came from and the numbers it chose. Approval runs the
 * intent again on the fresh account (src/engine/approve.ts); these figures are what the owner sees meanwhile. */
export type EngineProposal = ProposalBase & {
  source: "engine";
  intent: Intent;
  sized: { legs: Array<{ price: number; qty: number; notionalUsd: number; riskUsd: number }>; stop: number; targets: number[]; qty: number; avgEntry: number; notionalUsd: number; riskUsd: number; riskPct: number; rr: number; leverage: number; setLeverage: number; warnings: string[] };
  /** The account's label, for the page. */
  label?: string;
  /** Set when the agent API queued it: who, so the approval can write the journal draft the live ladder would have. A setup
   * of the desk's carries only the key that armed it. */
  origin?: { agent?: string; keyId?: string };
};

/** A change to what is already there, asked for on the screen: close, move the exits, cancel, or let a paused algo go on.
 * Approval runs the agent API's own function for it, with that function's checks and the account's mode as they are then. */
export type Change =
  /** `how`: worked over time or at a price (the fields of propr_place_algo), and `quantity` for a part in coins. */
  | { kind: "close"; positionId: string; percent: number; how?: Record<string, unknown> }
  | { kind: "exits"; positionId: string; stop?: number; takeProfit?: number }
  | { kind: "trail"; positionId: string; percent?: number; usd?: number }
  | { kind: "cancel"; orderId: string }
  | { kind: "resume"; algoId: string };
export type ChangeProposal = ProposalBase & { source: "change"; change: Change; /** In words, for the page. */ text: string; label?: string };

export type Proposal = ExecutorProposal | AgentProposal | EngineProposal | ChangeProposal;

/** The setup an engine proposal is queued under when its intent names none. */
export const ENGINE_SETUP = "engine";

/** The setup an order from the screen's ticket is queued under. */
export const SCREEN_SETUP = "ticket";

/** The setup an agent ladder is queued under: one pending agent ladder per account, coin and side. */
export const AGENT_SETUP = "agent_ladder";

export type ProposalInput = Pick<EngineProposal, "source" | "accountId" | "intent" | "sized" | "label" | "origin"> & { ttlMs: number };

/** Kept: the newest this many items, pending or decided. */
export const PROPOSALS_KEPT = 50;

const iso = (ms: number) => new Date(ms).toISOString();
/** The trade a proposal input is: account, coin, side and setup. */
const tradeOf = (x: ProposalInput) => ({ accountId: x.accountId, coin: x.intent.coin, side: x.intent.side, setup: x.intent.setup ?? ENGINE_SETUP });
const sameTrade = (p: Proposal, t: ReturnType<typeof tradeOf>) => p.accountId === t.accountId && p.coin === t.coin && p.side === t.side && p.setup === t.setup;

/** Pending items past their expiry read as expired; items stuck in `sending` read as `unknown` (see ProposalStatus). */
export function withExpiry(list: Proposal[], now: number): Proposal[] {
  return list.map((p) => {
    if (p.status === "pending" && Date.parse(p.expires) <= now) return { ...p, status: "expired", decidedAt: p.expires };
    if (p.status === "sending" && p.decidedAt && Date.parse(p.decidedAt) + SENDING_STALE_MS <= now)
      return { ...p, status: "unknown", decidedAt: iso(now), reasons: ["unknown outcome: the approval started and never finished (the server stopped mid-send?). It may have been sent: check the Propr account before resubmitting"] };
    return p;
  });
}

/** The parts of an intent that make it a different trade to approve: where it enters, where it stops, what it targets and
 * how much it may risk. The words (reason, trigger) and the market read do not. */
const ideaOf = (i: Intent) => JSON.stringify([i.orderType ?? "limit", i.entry ?? null, (i.ladder ?? []).map((l) => [l.price, l.weight]), i.stop, i.targets, i.riskCap ?? null, i.riskScale ?? null, i.maxLeverage ?? null, i.regimeMaxLeverage ?? null, ...(i.algo ? [{ ...i.algo, weights: null }] : []), ...(i.postOnly ? ["post-only"] : []), ...(i.maxQty != null ? [{ maxQty: i.maxQty }] : [])]);

/** Adds a pending proposal. The same trade (account, coin, side, setup) already pending: an identical idea is that one;
 * a different idea replaces it (the old one is marked superseded), so the owner never approves old numbers. One that is
 * already `sending` is never touched. */
export function addProposal(list: Proposal[], x: ProposalInput, now: number, id: string): { list: Proposal[]; item: Proposal; existing: boolean } {
  const cur = withExpiry(list, now);
  const t = tradeOf(x);
  const open = cur.find((p) => p.status === "pending" && sameTrade(p, t));
  if (open && open.source === "engine" && ideaOf(open.intent) === ideaOf(x.intent)) return { list: cur, item: open, existing: true };
  if (open && open.source !== "engine") return { list: cur, item: open, existing: true };
  const head = { id, created: iso(now), expires: iso(now + x.ttlMs), ...t, status: "pending" as const, decidedAt: null, reasons: [] };
  const item: Proposal = { ...head, source: "engine", intent: x.intent, sized: x.sized, ...(x.label ? { label: x.label } : {}), ...(x.origin ? { origin: x.origin } : {}) };
  const rest = open ? cur.map((p) => (p === open ? ({ ...p, status: "superseded", decidedAt: iso(now), reasons: [`replaced by a newer proposal (${id}) for the same trade with different numbers`] } as Proposal) : p)) : cur;
  return { list: [item, ...rest].slice(0, PROPOSALS_KEPT), item, existing: false };
}

/** What a change acts on: one pending change of a kind per position, order or algo. */
const changeOn = (c: Change) => `${c.kind}:${"positionId" in c ? c.positionId : "orderId" in c ? c.orderId : c.algoId}`;

/** Adds a pending change. The same one already pending is that one; another for the same thing replaces it. */
export function addChange(list: Proposal[], x: Pick<ChangeProposal, "accountId" | "coin" | "side" | "change" | "text" | "label">, now: number, id: string): { list: Proposal[]; item: Proposal; existing: boolean } {
  const cur = withExpiry(list, now);
  const setup = changeOn(x.change);
  const open = cur.find((p) => p.status === "pending" && p.source === "change" && p.accountId === x.accountId && p.setup === setup) as ChangeProposal | undefined;
  if (open && JSON.stringify(open.change) === JSON.stringify(x.change)) return { list: cur, item: open, existing: true };
  const item: Proposal = { ...x, id, created: iso(now), expires: iso(now + PROPOSAL_MAX_MS), setup, status: "pending", decidedAt: null, reasons: [], source: "change" };
  const rest = open ? cur.map((p) => (p === open ? ({ ...p, status: "superseded", decidedAt: iso(now), reasons: [`replaced by a newer proposal (${id})`] } as Proposal) : p)) : cur;
  return { list: [item, ...rest].slice(0, PROPOSALS_KEPT), item, existing: false };
}

/** Moves a pending item to `to` (approve: "sending"; reject: "rejected"). A string is why it cannot be. */
export function claimProposal(list: Proposal[], id: string, to: "sending" | "rejected", now: number): { list: Proposal[]; item: Proposal } | { error: string; status: 404 | 409 } {
  const cur = withExpiry(list, now);
  const p = cur.find((x) => x.id === id);
  if (!p) return { error: "No such proposal", status: 404 };
  if (p.status === "expired") return { error: `This proposal expired at ${p.expires}; nothing was sent.`, status: 409 };
  if (p.status !== "pending") return { error: `This proposal is already ${p.status}.`, status: 409 };
  const item: Proposal = { ...p, status: to, decidedAt: iso(now) };
  return { list: cur.map((x) => (x.id === id ? item : x)), item };
}

/** The outcome of an approval run: placed, failed, or refused with the reasons. */
export function finishProposal(list: Proposal[], id: string, out: Pick<Proposal, "status" | "reasons" | "result">, now: number): { list: Proposal[]; item: Proposal | null } {
  let item: Proposal | null = null;
  const next = list.map((x) => (x.id === id ? (item = { ...x, ...out, decidedAt: iso(now) } as Proposal) : x));
  return { list: next, item };
}

/** A `sending` item whose approval was refused for a reason that is not about the trade goes back to pending, with the reason. */
export function backToPending(list: Proposal[], id: string, reasons: string[]): { list: Proposal[]; item: Proposal | null } {
  let item: Proposal | null = null;
  const next = list.map((x) => (x.id === id && x.status === "sending" ? (item = { ...x, status: "pending", decidedAt: null, reasons } as Proposal) : x));
  return { list: next, item };
}

// ---------- the store: one JSON array, written by compare-and-set ----------

export const PROPOSALS_KEY = "propr:proposals";
type VKv = Pick<Kv, "getVersioned" | "setIfVersion">;

/** The stored array as proposals. An item without `source` was stored before agent ladders queued: an executor one. */
const asList = (v: unknown): Proposal[] =>
  Array.isArray(v) ? (v.filter((p) => p && typeof p === "object" && typeof (p as Proposal).id === "string").map((p) => ((p as Proposal).source ? p : { ...p, source: "executor" })) as Proposal[]) : [];

export class ProposalStore {
  constructor(private readonly kv: VKv) {}

  async list(now: number): Promise<Proposal[]> {
    return withExpiry(asList((await this.kv.getVersioned(PROPOSALS_KEY)).value), now);
  }

  /** Read, change and write back only if nobody wrote in between; retried a few times, then it throws. */
  async mutate<T extends { list: Proposal[] }>(fn: (list: Proposal[]) => T | { error: string; status: 404 | 409 }): Promise<T | { error: string; status: 404 | 409 }> {
    for (let i = 0; i < 5; i++) {
      const { value, version } = await this.kv.getVersioned(PROPOSALS_KEY);
      const r = fn(asList(value));
      if ("error" in r) return r;
      if (await this.kv.setIfVersion(PROPOSALS_KEY, version, r.list)) return r;
    }
    throw new Error("the proposal queue kept changing under this write; try again");
  }

  async add(x: ProposalInput, now: number) {
    const r = await this.mutate((l) => addProposal(l, x, now, crypto.randomUUID()));
    if ("error" in r) throw new Error(r.error);
    return { id: r.item.id, existing: r.existing, expires: r.item.expires, created: r.item.created };
  }
}
