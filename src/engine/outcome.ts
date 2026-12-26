// An intent's outcomes (src/engine/run.ts AccountOutcome[]) in the shapes the callers already speak. Pure: no I/O, no clock
// (callers pass `now`), nothing sent or cancelled.
//   deskLines      the text proposeOpen returns today: one line per account, and a leading "REFUSED" when no account
//                  accepted it (src/desk/loop.ts rulesOnly and src/desk/tools.ts read that prefix).
//   setupsOf       one SetupEntry per account for the setups log (src/desk/setups.ts).
//   agentResponse  the agent API's answer: LadderResult's top-level fields (src/core/propr.ts) for a single account's
//                  view, plus `accounts`, one entry per account.
import type { LadderPlan } from "../core/risk.ts";
import type { LadderResult } from "../core/propr.ts";
import { setupEntry, sourceOf, type SetupEntry, type SetupSource, type SetupStatus } from "../desk/setups.ts";
import type { DeskAccount, Room } from "../desk/types.ts";
import { STOP_VS_DAY } from "./checks.ts";
import { ticketOf, type ExecStatus, type Undo } from "./executor.ts";
import type { EngineRequest } from "./orders.ts";
import type { AccountOutcome } from "./run.ts";
import type { AcceptedDecision, Decision, Intent } from "./types.ts";

const usd = (x: number) => `$${Math.round(x * 100) / 100}`;

/** The outcome's decision when the engine accepted it. */
const acceptedOf = (o: AccountOutcome): AcceptedDecision | null => (o.decision?.accepted ? o.decision : null);

/** Why an outcome was not sent, as one string; null when it was accepted. */
const whyNot = (o: AccountOutcome): string | null => {
  if (acceptedOf(o)) return null;
  if (o.unreadable) return o.unreadable;
  if (o.skipped) return o.skipped;
  return o.rejected?.join("; ") ?? "not evaluated";
};

// ------------------------------------------------------------------------------------------------------ desk text

const WORD: Record<ExecStatus, string> = { placed: "placed", ticketed: "sent", proposed: "proposed", dry_run: "dry_run", refused: "refused", failed: "failed" };

/** One line per account, in proposeOpen's format. With no account accepted the text starts with "REFUSED". */
export function deskLines(outcomes: AccountOutcome[], opts: { coin?: string } = {}): string {
  const lines = outcomes.map((o) => {
    const d = acceptedOf(o);
    if (!d) {
      if (o.skipped) return `${o.accountId}: skipped, ${o.skipped}`;
      return `${o.accountId}: not sent: ${whyNot(o)}`;
    }
    const day = d.checks.find((c) => c.name === STOP_VS_DAY && c.value != null);
    const tail = `qty ${d.qty} ${d.coin} risk ${usd(d.riskUsd)} (${d.riskPct}%) R:R ${d.rr} lev ${d.setLeverage}x${day ? ` | ${day.detail}` : ""}${d.warnings.length ? ` | ${d.warnings.join("; ")}` : ""}`;
    if (o.preview) return `${o.accountId}: ready (preview, nothing sent) | ${tail}`;
    const r = o.result;
    const detail = r ? r.reasons.join("; ") || (r.orderIds?.length ? `${r.orderIds.length} orders (${r.orderIds.join(", ")})` : "") : "";
    return `${o.accountId}: ${r ? WORD[r.status] : "not run"}${detail ? ` ${detail}` : ""} | ${tail}`;
  });
  if (!outcomes.some(acceptedOf)) return `REFUSED: ${opts.coin ? `${opts.coin}: ` : ""}no account accepted it\n${lines.join("\n")}`.trimEnd();
  return lines.join("\n");
}

// -------------------------------------------------------------------------------------------------------- setups

const STATUS: Record<ExecStatus, SetupStatus> = { placed: "ready", ticketed: "ready", proposed: "ready", dry_run: "dry", refused: "refused", failed: "failed" };

/** One SetupEntry per outcome: sized and with its ticket when accepted, with the refusal and the checks that passed when
 * not. `accounts` are the desk accounts (for the label and platform); an id that is not among them is logged without one.
 * Nothing here writes: pass the entries to the desk's setups log. */
export function setupsOf(intent: Intent, outcomes: AccountOutcome[], o: { now: number; accounts: DeskAccount[]; source?: SetupSource }): SetupEntry[] {
  const at = new Date(o.now).toISOString();
  const side = intent.side;
  return outcomes.map((x): SetupEntry => {
    const acct = o.accounts.find((a) => a.id === x.accountId);
    const d = x.decision;
    const entry = d?.accepted ? d.avgEntry : (d?.sizing?.avgEntry || intent.entry || (intent.ladder?.length ? intent.ladder.reduce((s, l) => s + l.price * l.weight, 0) / intent.ladder.reduce((s, l) => s + l.weight, 0) : 0) || 0);
    const base = {
      at, source: o.source ?? sourceOf(intent.setup, intent.reason), coin: intent.coin, side, orderType: intent.orderType ?? "limit", entry,
      stop: intent.stop, targets: intent.targets, setup: intent.setup ?? null, trigger: intent.trigger ?? intent.reason, reason: intent.reason,
      ...(intent.setupType ? { type: intent.setupType } : {}), ...(intent.timeframe ? { timeframe: intent.timeframe } : {}), ...(intent.horizonH ? { horizonH: intent.horizonH } : {}),
      invalidation: intent.invalidation ?? `${side === "long" ? "a trade below" : "a trade above"} the stop ${intent.stop}`,
    };
    const passed = d ? d.checks.filter((c) => c.ok).map((c) => `${c.name}: ${c.detail}`) : [];
    const acc = acct ? { account: acct } : {};
    if (!d?.accepted) {
      const status: SetupStatus = x.skipped && !x.rejected ? "skipped" : "refused";
      return setupEntry(base, { ...acc, status, refusal: whyNot(x) ?? "not sent", checks: passed, warnings: d?.sizing?.warnings ?? [] });
    }
    const t = ticketOf(d, intent, o.now);
    const status: SetupStatus = x.preview ? "dry" : x.result ? STATUS[x.result.status] : "dry";
    const worst = d.worstLossUsd;
    const before = { dailyUsd: d.roomAfter.dailyUsd + worst, floorUsd: d.roomAfter.floorUsd + worst };
    const room: Room = { ...before, toTargetUsd: null, binding: before.dailyUsd <= before.floorUsd ? "daily" : "floor" };
    const e = setupEntry(base, { ...acc, status, ticket: t, room, checks: passed, warnings: d.warnings, ...(x.result && (x.result.status === "refused" || x.result.status === "failed") ? { refusal: x.result.reasons.join("; ") } : {}) });
    // A Propr account has no ticket: the id and expiry stay out unless the manual broker made one.
    if (x.result?.ticketId) return { ...e, ticketId: x.result.ticketId };
    const { ticketId: _t, expiresAt: _e, ...rest } = e;
    return rest;
  });
}

// ----------------------------------------------------------------------------------------------------- agent API

export type AgentAccount = {
  accountId: string;
  label?: string;
  status: LadderResult["status"];
  mode: "dry_run" | "live";
  reasons: string[];
  plan: LadderPlan | null;
  /** The engine's whole decision for the account (sizing, every check, warnings) when it was evaluated. */
  decision?: Decision;
  requests?: EngineRequest[];
  order_ids?: string[];
  result?: NonNullable<LadderResult["result"]>;
  /** The algo started for this account (propr_algos follows it). */
  algo_id?: string;
  proposalId?: string;
  ticketId?: string;
  undo?: Undo;
  /** The decision was made on a snapshot this old (ms) because the fresh read failed. */
  staleSnapshotAgeMs?: number;
  /** The agent API's trade_review draft for this account (set by src/core/ladder.ts after the orders went out). */
  journal_entry_id?: string;
  journal_error?: string;
};

export type AgentResponse = Pick<LadderResult, "status" | "mode" | "reasons" | "account" | "market" | "plan" | "order_ids" | "proposalId" | "expiresAt"> & {
  requests?: EngineRequest[];
  result?: LadderResult["result"];
  accounts: AgentAccount[];
};

/** The ladder plan of an accepted decision (what LadderResult.plan carries). */
export function planOf(d: AcceptedDecision): LadderPlan {
  const long = d.side === "long";
  const worst = d.legs.length ? (long ? Math.max(...d.legs.map((l) => l.price)) : Math.min(...d.legs.map((l) => l.price))) : d.avgEntry;
  const R = (px: number, from: number) => Math.round((Math.abs(px - from) / Math.abs(from - d.stop)) * 100) / 100;
  return {
    symbol: d.coin, side: d.side, stop: d.stop, targets: d.targets, rungs: d.legs.map((l) => ({ px: l.price, qty: l.qty })), qtyPerRung: d.legs.length ? d.qty / d.legs.length : d.qty,
    qty: d.qty, avgEntry: d.avgEntry, notionalUsd: d.notionalUsd, leverage: d.leverage, setLeverage: d.setLeverage, riskBudgetUsd: d.budgetUsd, riskUsd: d.riskUsd, riskPct: d.riskPct,
    worstLossUsd: d.worstLossUsd, rr: d.targets.map((t) => ({ target: t, fromAvg: R(t, d.avgEntry), fromWorst: R(t, worst) })), roomAfter: { dailyUsd: d.roomAfter.dailyUsd, drawdownUsd: d.roomAfter.floorUsd },
  };
}

const roleOf = (type: string) => (/^(limit|market)\b/.test(type) ? "entry" : /^stop/.test(type) ? "stop" : "target");

function rowsOf(rows: Array<{ type: string; orderId?: string; status?: string }>): NonNullable<LadderResult["result"]> {
  const seenTargets = new Map<number, number>();
  return rows.map((r) => {
    const m = /^(\S+) (\d+)$/.exec(r.type);
    const rung = m ? Number(m[2]) : 0;
    let role = roleOf(r.type);
    if (role === "target") {
      const k = (seenTargets.get(rung) ?? 0) + 1;
      seenTargets.set(rung, k);
      role = `target ${k}`;
    }
    return { rung, role, ...(r.orderId ? { order_id: r.orderId } : {}), ...(r.status ? { status: r.status } : {}) };
  });
}

const ONE: Record<ExecStatus, LadderResult["status"]> = { placed: "placed", ticketed: "placed", proposed: "proposed", dry_run: "dry_run", refused: "refused", failed: "failed" };

function statusOf(x: AccountOutcome): LadderResult["status"] {
  if (!acceptedOf(x)) return "refused";
  if (x.preview) return "dry_run";
  return x.result ? ONE[x.result.status] : "refused";
}

/** The agent API's answer. The top-level fields are the view of one account (the first one that was accepted, else the
 * first named), as LadderResult has them; `status` and `reasons` cover every account. `accounts` has each one. */
export function agentResponse(intent: Intent, outcomes: AccountOutcome[], o: { preview?: boolean } = {}): AgentResponse {
  const accounts: AgentAccount[] = outcomes.map((x) => {
    const d = acceptedOf(x);
    const rows = x.result?.rows ? rowsOf(x.result.rows) : undefined;
    const ids = x.result?.orderIds;
    const reasons = d ? (x.result?.reasons ?? []) : [whyNot(x) ?? "not sent"];
    return {
      accountId: x.accountId, ...(x.label ? { label: x.label } : {}), status: statusOf(x), mode: o.preview || x.result?.status === "dry_run" ? "dry_run" : "live", reasons,
      plan: d ? planOf(d) : null, ...(x.decision ? { decision: x.decision } : {}), ...(x.requests ? { requests: x.requests } : {}), ...(ids?.length ? { order_ids: ids } : {}), ...(rows ? { result: rows } : {}),
      ...(x.result?.algoId ? { algo_id: x.result.algoId } : {}),
      ...(x.result?.proposalId ? { proposalId: x.result.proposalId } : {}), ...(x.result?.ticketId ? { ticketId: x.result.ticketId } : {}), ...(x.result?.undo ? { undo: x.result.undo } : {}),
      ...(x.result && x.result.staleSnapshotAgeMs != null ? { staleSnapshotAgeMs: x.result.staleSnapshotAgeMs } : {}),
    };
  });
  // An account listed but not tradable that the intent did not name is reported, and counts for nothing in the answer.
  const statuses = accounts.filter((_, i) => !outcomes[i]!.unnamed).map((a) => a.status);
  const all = (s: string) => statuses.length > 0 && statuses.every((x) => x === s);
  const status: LadderResult["status"] = !statuses.length ? "refused" : all("refused") ? "refused" : all("placed") ? "placed" : all("dry_run") ? "dry_run" : all("proposed") ? "proposed" : all("failed") ? "failed" : statuses.includes("placed") ? "partial" : statuses.includes("proposed") ? "proposed" : statuses.includes("dry_run") ? "dry_run" : statuses.includes("failed") ? "failed" : "refused";
  const lead = outcomes.find(acceptedOf) ?? outcomes.find((x) => !x.unnamed) ?? outcomes[0];
  const leadAcc = accounts[outcomes.indexOf(lead!)];
  const counted = accounts.filter((_, i) => !outcomes[i]!.unnamed);
  const live = !o.preview && !(counted.length > 0 && counted.every((a) => a.mode === "dry_run"));
  const proposed = accounts.find((a) => a.proposalId);
  const orderIds = accounts.flatMap((a) => a.order_ids ?? []);
  const withRows = accounts.find((a) => a.result?.length);
  const requests = leadAcc?.requests;
  return {
    status,
    mode: live ? "live" : "dry_run",
    reasons: !counted.length ? ["no active account to run it on: check PROPR_API_KEY, that the account has an active challenge attempt or funded status, and any account named in the call", ...accounts.flatMap((a) => a.reasons.map((r) => `${a.accountId}: ${r}`))] : accounts.length > 1 ? accounts.flatMap((a) => a.reasons.map((r) => `${a.accountId}: ${r}`)) : (accounts[0]?.reasons ?? []),
    account: { source: lead?.figures?.source ?? "none", equity: lead?.figures?.equity ?? null, balance: lead?.figures?.balance ?? null },
    market: { symbol: intent.coin, mid: intent.market?.mid ?? null, sz_decimals: intent.market?.szDecimals ?? null },
    plan: leadAcc?.plan ?? null,
    ...(requests ? { requests } : {}),
    ...(withRows ? { result: withRows.result } : {}),
    ...(orderIds.length ? { order_ids: orderIds } : {}),
    ...(proposed?.proposalId ? { proposalId: proposed.proposalId } : {}),
    accounts,
  };
}
