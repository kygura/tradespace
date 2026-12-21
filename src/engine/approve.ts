// Approving an engine proposal (src/exec/approvals.ts, source "engine"): the owner's go-ahead for ONE account. The intent
// the proposal carries is evaluated again on that account read fresh now (or on its last good snapshot when the read
// fails, with the age recorded), the live price is put into the intent when the caller can read one, and only an
// accepted decision is sent, as an auto account's would be. A decision that now fails a check is refused with the names
// of the checks that failed; nothing is sent. The switches (kill, TRADING_ENABLED) still apply inside the executor.
import { ticketText } from "../desk/alerts.ts";
import { ProprClient, proprBaseUrl } from "../exec/propr.ts";
import type { EngineProposal, Proposal } from "../exec/approvals.ts";
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { appendItems, deskItem } from "../watch/queue.ts";
import { evaluate } from "./engine.ts";
import { executeDecision, type ExecResult, type ManualSend, type OrderPort } from "./executor.ts";
import { resolveAccounts } from "./fresh.ts";
import type { StateDeps } from "./readers/accounts.ts";

type Env = Record<string, string | undefined>;

export interface ApproveDeps {
  state: StateDeps;
  env: Env;
  kv: Kv;
  client: OrderPort | null;
  manual?: ManualSend;
  now?: () => number;
  /** The live mid for a coin (Hyperliquid), when it can be read: the intent's market view is refreshed with it. */
  mid?: (coin: string) => Promise<number | null>;
}

export type Approval = Pick<Proposal, "status" | "reasons" | "result"> & { execution: ExecResult | null };

/** The Propr client the executor sends through, from the server's env; null without a key. */
export const orderClientOf = (env: Env, f: Fetch = fetch): ProprClient | null => (env.PROPR_API_KEY?.trim() ? new ProprClient(env.PROPR_API_KEY.trim(), proprBaseUrl(env.PROPR_API_URL), f) : null);

/** The manual broker's send for a run that has no desk ledger: the ticket goes to the owner's phone through the signal
 * queue (a manual_order item). It is not recorded in the desk ledger, so `desk fill` must be given the ticket by hand. */
export const queueManualSend =
  (kv: Kv, now: () => number): ManualSend =>
  async (t, a) => {
    const text = ticketText(t, a, undefined, now());
    const at = new Date(now()).toISOString();
    const coin = t.intent.kind === "open" ? t.intent.coin : "";
    await appendItems(kv, [deskItem({ id: `engine-ticket-${t.id}`, kind: "manual_order", severity: "high", coin, at, text: `${text.title}\n${text.body}`, detail: { ticket: t, engine: true } })], at);
    return { status: "sent", detail: `${t.id}: ${text.title} (alert queued; not recorded in the desk ledger)` };
  };

export async function approveEngineProposal(p: EngineProposal, deps: ApproveDeps): Promise<Approval> {
  const now = (deps.now ?? Date.now)();
  const refused = (reasons: string[], execution: ExecResult | null = null): Approval => ({ status: "refused", reasons, execution });
  // Every active account is read, not just this one: the hedge ban, one alt and the coin cooldown look across the desk.
  const { resolved } = await resolveAccounts(deps.state, now);
  const r = resolved.find((x) => x.id === p.accountId);
  if (!r || !r.ok) return refused([r && !r.ok ? r.reason : `account ${p.accountId} is not on the desk: nothing sent`]);
  const peers = resolved.flatMap((x) => (x.ok && x.id !== p.accountId ? [x.snapshot] : []));
  // An account whose read failed (and has no last good snapshot) cannot be checked against: say so, never skip it quietly.
  const unchecked = resolved.filter((x) => !x.ok && x.id !== p.accountId && !x.inactive).map((x) => `${x.id}: ${x.ok ? "" : x.reason}`);
  const note = unchecked.length ? [`not checked against (unreadable): ${unchecked.join("; ")}`] : [];

  let intent = p.intent;
  if (deps.mid) {
    const mid = await deps.mid(p.coin).catch(() => null);
    if (mid != null && mid > 0) intent = { ...intent, market: { ...intent.market, mid } };
  }
  // The owner's approval is the go-ahead for a live send, so it is checked as one.
  const d = evaluate(intent, { ...r.snapshot, mode: "auto" }, r.profile, now, peers);
  if (!d.accepted) return refused([`checks now failing: ${d.failed.map((c) => c.name).join(", ") || "none named"}`, ...d.reasons, ...note]);

  const ex = await executeDecision(d, { env: deps.env, kv: deps.kv, now: () => now, intent, account: r.account, client: deps.client, manual: deps.manual, staleSnapshotAgeMs: r.staleSnapshotAgeMs, approved: true });
  const result = (ex.rows ?? []).map((x) => ({ type: x.type, orderId: x.orderId, status: x.status }));
  const stale = [...(ex.staleSnapshotAgeMs != null ? [`decided on a snapshot ${Math.round(ex.staleSnapshotAgeMs / 1000)}s old (the fresh read failed)`] : []), ...note];
  if (ex.status === "placed" || ex.status === "ticketed") return { status: "placed", reasons: [...ex.reasons, ...stale], ...(result.length ? { result } : {}), execution: ex };
  if (ex.status === "failed") return { status: "failed", reasons: [...ex.reasons, ...stale], ...(result.length ? { result } : {}), execution: ex };
  return { status: "refused", reasons: ex.status === "dry_run" ? [`not live, nothing sent: ${ex.reasons[0] ?? ""}`] : ex.reasons, execution: ex };
}
