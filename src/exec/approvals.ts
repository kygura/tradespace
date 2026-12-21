// The approval queue.
//
// An account in approve mode (src/engine/modes.ts, kv desk:modes; any other account is dry) does not send: a live
// executor run leaves the order as a pending proposal the owner approves or rejects on the desk. Approving re-runs the
// executor for that one idea (every guard, the fresh account and the fresh Hyperliquid price), so a stale or failing
// proposal is refused with the reason and nothing is sent. An account in auto mode is sent as it always was.
//
// Agent ladders (POST /api/v1/propr/ladder, src/core/propr.ts) wait in the same queue: a proposal carries its `source`,
// "executor" (a scan idea), "agent" (a tsk_ key's ladder, with its input as sent) or "engine" (the execution engine's
// decision for one account, with the intent it came from, src/engine/executor.ts). Approving an agent ladder runs the
// ladder path again under the account lock; approving an engine proposal evaluates its intent again on the account read
// fresh (src/engine/approve.ts). Items stored before `source` existed are executor proposals.
import type { LadderInput, LadderPlan } from "../core/risk.ts";
import type { Intent } from "../engine/types.ts";
import type { Kv } from "../journal/store.ts";
import type { Features, Idea } from "../types.ts";
import type { ExecConfig } from "./config.ts";
import type { Decision, OrderPlan } from "./types.ts";

/** A pending item never outlives 4 hours, nor the ladder's own life (its unfilled rungs are cancelled after ttlHours). */
export const PROPOSAL_MAX_MS = 4 * 3_600_000;
export const proposalTtlMs = (cfg: ExecConfig) => Math.min(PROPOSAL_MAX_MS, cfg.ladder.ttlHours * 3_600_000);

export type ProposalStatus = "pending" | "sending" | "placed" | "failed" | "refused" | "rejected" | "expired";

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
  result?: Decision["result"];
};

/** A scan idea the executor would have sent. */
export type ExecutorProposal = ProposalBase & {
  source: "executor";
  /** What the executor needs to run this one idea again on approval. */
  idea: Idea;
  features: Features;
  szDecimals: number;
  /** The ladder as proposed; approval rebuilds it at the live price. */
  plan: OrderPlan;
};

/** A ladder an agent key sent live while the account asks first. */
export type AgentProposal = ProposalBase & {
  source: "agent";
  /** The ladder as the agent sent it (dry_run false); approval runs it through the ladder path again. */
  input: LadderInput;
  /** Its legs as planned when proposed. */
  ladder: LadderPlan;
  /** The key that sent it: the journal's trade review names it. */
  caller: { keyId: string; name: string };
};

/** What the execution engine sized for one account: the intent it came from and the numbers it chose. Approval runs the
 * intent again on the fresh account (src/engine/approve.ts); these figures are what the owner sees meanwhile. */
export type EngineProposal = ProposalBase & {
  source: "engine";
  intent: Intent;
  sized: { legs: Array<{ price: number; qty: number; notionalUsd: number; riskUsd: number }>; stop: number; targets: number[]; qty: number; avgEntry: number; notionalUsd: number; riskUsd: number; riskPct: number; rr: number; leverage: number; setLeverage: number; warnings: string[] };
  /** The account's label, for the page. */
  label?: string;
};

export type Proposal = ExecutorProposal | AgentProposal | EngineProposal;

/** The setup an engine proposal is queued under when its intent names none. */
export const ENGINE_SETUP = "engine";

/** The setup an agent ladder is queued under: one pending agent ladder per account, coin and side. */
export const AGENT_SETUP = "agent_ladder";

export type ProposalInput = (
  | ({ source?: "executor" } & Pick<ExecutorProposal, "accountId" | "idea" | "features" | "szDecimals" | "plan">)
  | Pick<AgentProposal, "source" | "accountId" | "input" | "ladder" | "caller">
  | Pick<EngineProposal, "source" | "accountId" | "intent" | "sized" | "label">
) & { ttlMs: number };

/** Kept: the newest this many items, pending or decided. */
export const PROPOSALS_KEPT = 50;

const iso = (ms: number) => new Date(ms).toISOString();
/** The trade a proposal input is: account, coin, side and setup. */
const tradeOf = (x: ProposalInput) => (x.source === "engine" ? { accountId: x.accountId, coin: x.intent.coin, side: x.intent.side, setup: x.intent.setup ?? ENGINE_SETUP } : x.source === "agent" ? { accountId: x.accountId, coin: x.input.symbol, side: x.input.side, setup: AGENT_SETUP } : { accountId: x.accountId, coin: x.idea.coin, side: x.idea.side, setup: x.idea.setup });
const sameTrade = (p: Proposal, t: ReturnType<typeof tradeOf>) => p.accountId === t.accountId && p.coin === t.coin && p.side === t.side && p.setup === t.setup;

/** Pending items past their expiry read as expired. */
export function withExpiry(list: Proposal[], now: number): Proposal[] {
  return list.map((p) => (p.status === "pending" && Date.parse(p.expires) <= now ? { ...p, status: "expired", decidedAt: p.expires } : p));
}

/** Adds a pending proposal, unless the same trade (account, coin, side, setup) is already pending: then that one. */
export function addProposal(list: Proposal[], x: ProposalInput, now: number, id: string): { list: Proposal[]; item: Proposal; existing: boolean } {
  const cur = withExpiry(list, now);
  const t = tradeOf(x);
  const open = cur.find((p) => p.status === "pending" && sameTrade(p, t));
  if (open) return { list: cur, item: open, existing: true };
  const head = { id, created: iso(now), expires: iso(now + x.ttlMs), ...t, status: "pending" as const, decidedAt: null, reasons: [] };
  const item: Proposal =
    x.source === "engine"
      ? { ...head, source: "engine", intent: x.intent, sized: x.sized, ...(x.label ? { label: x.label } : {}) }
      : x.source === "agent"
        ? { ...head, source: "agent", input: x.input, ladder: x.ladder, caller: x.caller }
        : { ...head, source: "executor", idea: x.idea, features: x.features, szDecimals: x.szDecimals, plan: x.plan };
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
  const next = list.map((x) => (x.id === id ? (item = { ...x, ...out, decidedAt: iso(now) } as Proposal) : x));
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

/** The executor's `propose` seam over a store. */
export const proposer = (kv: VKv) => {
  const store = new ProposalStore(kv);
  return (x: ProposalInput, now: number) => store.add(x, now);
};
