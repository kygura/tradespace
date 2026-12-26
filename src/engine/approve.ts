// Approving an engine proposal (src/exec/approvals.ts, source "engine"): the owner's go-ahead for ONE account. The intent
// the proposal carries is evaluated again on that account read fresh now (or on its last good snapshot when the read
// fails, with the age recorded), the live price is put into the intent when the caller can read one, and only an
// accepted decision is sent, as an auto account's would be. A decision that now fails a check is refused with the names
// of the checks that failed; nothing is sent. The switches (kill, TRADING_ENABLED) still apply inside the executor.
import { mapMaxAge, readMarket } from "../market-read.ts";
import { ticketText } from "../desk/alerts.ts";
import { LockBusy, type LeaseOpts, type Held } from "../exec/lock.ts";
import { tradeClient } from "../exec/client.ts";
import type { ProprClient } from "../exec/propr.ts";
import type { EngineProposal, Proposal } from "../exec/approvals.ts";
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { appendItems, deskItem } from "../watch/queue.ts";
import { recordOutside } from "./outside.ts";
import { evaluate } from "./engine.ts";
import { withEntryLock } from "./entrylock.ts";
import { peersOf, redecider, unreadable } from "./redecide.ts";
import { executeDecision, type ExecResult, type ManualSend, type OrderPort } from "./executor.ts";
import { resolveAccounts } from "./fresh.ts";
import type { StateDeps } from "./readers/accounts.ts";
import type { Intent } from "./types.ts";

type Env = Record<string, string | undefined>;

export interface ApproveDeps {
  state: StateDeps;
  env: Env;
  kv: Kv;
  client: OrderPort | null;
  manual?: ManualSend;
  now?: () => number;
  /** The entry lock's waits (tests). */
  entryLock?: LeaseOpts;
  /** The live mid for a coin (Hyperliquid), when it can be read: the intent's market view is refreshed with it. */
  mid?: (coin: string) => Promise<number | null>;
  /** The live book, for a market order that names the most slippage it may have. */
  book?: (coin: string) => Promise<Book>;
}

export type Approval = Pick<Proposal, "status" | "reasons" | "result"> & {
  execution: ExecResult | null;
  /** Refused for a reason that is not about the trade (no live price, another entry in progress): the proposal stays pending so it can be approved again. */
  retryable?: boolean;
};

/** The client the executor sends through, from the server's env; null without a key. */
export const orderClientOf = (env: Env, f: Fetch = fetch, kv?: Kv | null): ProprClient | null => tradeClient(env, f, kv);

/** The manual broker's send for a run that has no desk ledger: the ticket goes to the owner's phone through the signal
 * queue (a manual_order item). It is not in the desk ledger (that file is the desk's own): it is recorded in the store's record of tickets sent outside the desk (outside.ts), which the account reader counts, and `desk fill` must be given the ticket by hand. */
export const queueManualSend =
  (kv: Kv, now: () => number): ManualSend =>
  async (t, a) => {
    // Recorded first, where the account reader sees it, so a second call counts this ticket's risk and coin. When it cannot be
    // recorded nothing is sent.
    try {
      await recordOutside(kv, a.id, t, now());
    } catch (e) {
      return { status: "refused", detail: `${t.id}: the ticket could not be recorded (${e instanceof Error ? e.message : String(e)}): nothing sent` };
    }
    const text = ticketText(t, a, undefined, now());
    const at = new Date(now()).toISOString();
    const coin = t.intent.kind === "open" ? t.intent.coin : "";
    await appendItems(kv, [deskItem({ id: `engine-ticket-${t.id}`, kind: "manual_order", severity: "high", coin, at, text: `${text.title}\n${text.body}`, detail: { ticket: t, engine: true } })], at);
    return { status: "sent", detail: `${t.id}: ${text.title} (alert queued; not recorded in the desk ledger)` };
  };

type Book = { bids: Array<{ px: number; sz: number }>; asks: Array<{ px: number; sz: number }> };
/** What taking `qty` now costs against the best price, %; null when the book shown can't fill it. */
export function slipOf(b: Book, side: "long" | "short", qty: number): number | null {
  const rows = side === "long" ? b.asks : b.bids;
  let left = qty;
  let paid = 0;
  for (const l of rows) {
    const got = Math.min(left, l.sz);
    paid += got * l.px;
    left -= got;
    if (left <= qty * 1e-9) return (Math.abs(paid / qty - rows[0]!.px) / rows[0]!.px) * 100;
  }
  return null;
}

/** The owner's go-ahead for one proposal. It holds the entry lock for the whole run (src/engine/entrylock.ts) and decides again
 * inside the account's lock before anything is sent (the figures it was read on may be used by then). */
export async function approveEngineProposal(p: EngineProposal, deps: ApproveDeps): Promise<Approval> {
  try {
    return await withEntryLock(deps, (held) => approveInner(p, deps, held));
  } catch (e) {
    if (e instanceof LockBusy) return { status: "refused", reasons: [`${e.message}; the proposal stays pending`], execution: null, retryable: true };
    throw e;
  }
}

async function approveInner(p: EngineProposal, deps: ApproveDeps, held: Held): Promise<Approval> {
  const now = (deps.now ?? Date.now)();
  const clock = deps.now ?? Date.now;
  const refused = (reasons: string[], execution: ExecResult | null = null): Approval => ({ status: "refused", reasons, execution });
  // The live price first: the proposal's own mid may be hours old, and an entry is judged against the price it goes in at.
  const live = deps.mid ? await deps.mid(p.coin).catch(() => null) : null;
  if (!(live != null && live > 0)) return { ...refused([`no live price for ${p.coin}: nothing sent, the proposal stays pending: approve it again when the price can be read`]), retryable: true };
  const read = await readMarket(deps.kv, p.coin, live, now, mapMaxAge(deps.env));
  const fresh = (): Intent => ({ ...p.intent, ownerApproved: true, market: { ...p.intent.market, mid: live, read } });
  // Every active account is read, not just this one: the hedge ban, one alt and the coin cooldown look across the desk.
  const { resolved } = await resolveAccounts(deps.state, now);
  const r = resolved.find((x) => x.id === p.accountId);
  if (!r || !r.ok) return refused([r && !r.ok ? r.reason : `account ${p.accountId} is not on the desk: nothing sent`]);
  const peers = peersOf(deps.kv, resolved, now, p.accountId);
  // An account whose read failed (and has no last good snapshot) cannot be checked against: say so, never skip it quietly.
  const unchecked = unreadable(resolved);
  const note = unchecked.length ? [`not checked against (unreadable): ${unchecked.join("; ")}`] : [];

  const intent = fresh();
  // The owner's approval is the go-ahead for a live send, so it is checked as one.
  const d = evaluate(intent, { ...r.snapshot, mode: "auto" }, r.profile, now, peers);
  if (!d.accepted) return refused([`checks now failing: ${d.failed.map((c) => c.name).join(", ") || "none named"}`, ...d.reasons, ...note]);

  if (intent.maxSlipPct != null) {
    const slip = await deps.book?.(p.coin).then((b) => slipOf(b, p.side, d.qty), () => null);
    if (slip == null) return { ...refused([`the order book for ${p.coin} can't be read, or is too small for this size: nothing sent, the proposal stays pending`]), retryable: true };
    if (slip > intent.maxSlipPct) return { ...refused([`it would slip ${slip.toFixed(3)}% now, over the ${intent.maxSlipPct}% it was given: nothing sent, the proposal stays pending`]), retryable: true };
  }

  const redecide = redecider({ state: deps.state, kv: deps.kv, now: clock }, { accountId: p.accountId, intent: async () => fresh(), mode: () => "auto" });
  const ex = await executeDecision(d, { env: deps.env, kv: deps.kv, now: () => now, intent, account: r.account, client: deps.client, manual: deps.manual, staleSnapshotAgeMs: r.staleSnapshotAgeMs, approved: true, redecide, held, ...(p.origin ? { origin: p.origin } : {}) });
  const result = (ex.rows ?? []).map((x) => ({ type: x.type, orderId: x.orderId, status: x.status }));
  const stale = note;
  if (ex.status === "placed" || ex.status === "ticketed") return { status: "placed", reasons: [...ex.reasons, ...stale], ...(result.length ? { result } : {}), execution: ex };
  if (ex.status === "failed") return { status: "failed", reasons: [...ex.reasons, ...stale], ...(result.length ? { result } : {}), execution: ex };
  return { status: "refused", reasons: ex.status === "dry_run" ? [`not live, nothing sent: ${ex.reasons[0] ?? ""}`] : ex.reasons, execution: ex };
}
