// Trade mode per Propr account, and the approval queue.
//
// "approval" (the default, and what any missing or unknown value means): a live executor run does not send; it leaves
// the order as a pending proposal the owner approves or rejects on the desk. Approving re-runs the executor for that one
// idea (every guard, the fresh account and the fresh Hyperliquid price), so a stale or failing proposal is refused with
// the reason and nothing is sent. "auto": the executor sends as it always did.
//
// The mode is saved with the desk's settings (src/feed.ts: tradeMode + tradeModeAccount) and reaches the executor as
// PROPR_TRADE_MODE / PROPR_TRADE_MODE_ACCOUNT. It is bound to the account it was switched on for: "auto" saved for one
// account reads as approval on any other, so a new account starts in approval.
import type { Kv } from "../journal/store.ts";
import type { Features, Idea } from "../types.ts";
import type { ExecConfig } from "./config.ts";
import type { Decision, OrderPlan } from "./types.ts";

type Env = Record<string, string | undefined>;
export type TradeMode = "approval" | "auto";

/** The account's mode. Auto only when it was switched on for exactly this account; anything else is approval. */
export function tradeMode(env: Env, accountId: string | null | undefined): TradeMode {
  const want = env.PROPR_TRADE_MODE?.trim().toLowerCase();
  const bound = env.PROPR_TRADE_MODE_ACCOUNT?.trim();
  return want === "auto" && !!bound && bound === accountId?.trim() ? "auto" : "approval";
}

/** A pending item never outlives 4 hours, nor the ladder's own life (its unfilled rungs are cancelled after ttlHours). */
export const PROPOSAL_MAX_MS = 4 * 3_600_000;
export const proposalTtlMs = (cfg: ExecConfig) => Math.min(PROPOSAL_MAX_MS, cfg.ladder.ttlHours * 3_600_000);

export type ProposalStatus = "pending" | "sending" | "placed" | "failed" | "refused" | "rejected" | "expired";

export type Proposal = {
  id: string;
  created: string;
  expires: string;
  accountId: string;
  coin: string;
  side: "long" | "short";
  setup: string;
  /** What the executor needs to run this one idea again on approval. */
  idea: Idea;
  features: Features;
  szDecimals: number;
  /** The ladder as proposed; approval rebuilds it at the live price. */
  plan: OrderPlan;
  status: ProposalStatus;
  decidedAt: string | null;
  /** Why it was refused or failed, or what was sent. */
  reasons: string[];
  result?: Decision["result"];
};

export type ProposalInput = Pick<Proposal, "accountId" | "idea" | "features" | "szDecimals" | "plan"> & { ttlMs: number };

/** Kept: the newest this many items, pending or decided. */
export const PROPOSALS_KEPT = 50;

const iso = (ms: number) => new Date(ms).toISOString();
const sameTrade = (p: Proposal, x: { accountId: string; idea: Idea }) => p.accountId === x.accountId && p.coin === x.idea.coin && p.side === x.idea.side && p.setup === x.idea.setup;

/** Pending items past their expiry read as expired. */
export function withExpiry(list: Proposal[], now: number): Proposal[] {
  return list.map((p) => (p.status === "pending" && Date.parse(p.expires) <= now ? { ...p, status: "expired", decidedAt: p.expires } : p));
}

/** Adds a pending proposal, unless the same trade (account, coin, side, setup) is already pending: then that one. */
export function addProposal(list: Proposal[], x: ProposalInput, now: number, id: string): { list: Proposal[]; item: Proposal; existing: boolean } {
  const cur = withExpiry(list, now);
  const open = cur.find((p) => p.status === "pending" && sameTrade(p, x));
  if (open) return { list: cur, item: open, existing: true };
  const item: Proposal = {
    id,
    created: iso(now),
    expires: iso(now + x.ttlMs),
    accountId: x.accountId,
    coin: x.idea.coin,
    side: x.idea.side,
    setup: x.idea.setup,
    idea: x.idea,
    features: x.features,
    szDecimals: x.szDecimals,
    plan: x.plan,
    status: "pending",
    decidedAt: null,
    reasons: [],
  };
  return { list: [item, ...cur].slice(0, PROPOSALS_KEPT), item, existing: false };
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
  const next = list.map((x) => (x.id === id ? (item = { ...x, ...out, decidedAt: iso(now) }) : x));
  return { list: next, item };
}

/** The proposal's fate from the approval run's report: only "placed" and "failed" touched the account. */
export function approvalOutcome(rep: { mode: string; modeReason: string; halted?: string; decisions: Decision[] }, coin: string): Pick<Proposal, "status" | "reasons" | "result"> {
  if (rep.halted) return { status: "refused", reasons: [rep.halted] };
  const d = rep.decisions.find((x) => x.coin === coin);
  if (!d) return { status: "refused", reasons: ["the executor returned no decision for this coin"] };
  if (d.status === "placed") return { status: "placed", reasons: d.reasons, result: d.result };
  if (d.status === "failed") return { status: "failed", reasons: d.reasons, result: d.result };
  if (rep.mode !== "live") return { status: "refused", reasons: [`not live, nothing sent: ${rep.modeReason}`, ...d.reasons] };
  return { status: "refused", reasons: d.reasons.length ? d.reasons : [`not sent (${d.status})`] };
}

// ---------- the store: one JSON array, written by compare-and-set ----------

export const PROPOSALS_KEY = "propr:proposals";
type VKv = Pick<Kv, "getVersioned" | "setIfVersion">;

const asList = (v: unknown): Proposal[] => (Array.isArray(v) ? (v.filter((p) => p && typeof p === "object" && typeof (p as Proposal).id === "string") as Proposal[]) : []);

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

/** The executor's `propose` seam over a store. */
export const proposer = (kv: VKv) => {
  const store = new ProposalStore(kv);
  return (x: ProposalInput, now: number) => store.add(x, now);
};
