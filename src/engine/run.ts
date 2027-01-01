// One intent through the whole engine: read every account (fresh, or its last good snapshot when the read fails), size and
// check the intent per account (evaluate), then carry out each accepted decision the way that account's mode says
// (executeDecision). Rejected and unreadable accounts say why and send nothing.
//
// `intent.accounts` picks the accounts to run on (absent = every active account; an empty list is an error, never "all").
// An id that is unknown, not tradable (inactive, breached, dropped) or unreadable is reported on its own outcome with the
// reason; none is silently dropped. The cross-account checks (hedge ban, one alt, coin cooldown) are given EVERY account
// read, whichever the intent names.
//
// Options: `preview` reads and evaluates only (nothing is executed, logged or proposed; the last-good snapshot cache is
// the one write, as on any read) and returns the exact Propr requests that would go out; `maxMode` caps the stored
// mode for this call (auto becomes approve; it never raises one).
import type { Ticket } from "../desk/types.ts";
import type { Kv } from "../journal/store.ts";
import { mapMaxAge, readMarket } from "../market-read.ts";
import { evaluate } from "./engine.ts";
import { LockBusy, type Held, type LeaseOpts } from "../exec/lock.ts";
import { withEntryLock } from "./entrylock.ts";
import { redecider, peersOf, unreadable } from "./redecide.ts";
import { capMode, executeDecision, ticketOf, type ExecResult, type ManualSend, type OrderPort } from "./executor.ts";
import { resolveAccounts } from "./fresh.ts";
import { engineRequests, type EngineRequest } from "./orders.ts";
import type { StateDeps } from "./readers/accounts.ts";
import type { AccountMode, Decision, Intent } from "./types.ts";

type Env = Record<string, string | undefined>;

export interface RunDeps {
  state: StateDeps;
  env: Env;
  kv: Kv;
  client: OrderPort | null;
  manual?: ManualSend;
  now?: () => number;
  /** The live mid for a coin. An entry that waited over PRICE_MAX_AGE_MS before its send is judged on a new one. */
  mid?: (coin: string) => Promise<number | null>;
  /** The entry lock's waits (tests). */
  entryLock?: LeaseOpts;
  /** Who is asking, when it is the agent API (carried to an approve-mode proposal, so its approval can journal the ladder). */
  origin?: { agent?: string; keyId?: string };
}

/** How old the intent's price may be when it is sent. */
export const PRICE_MAX_AGE_MS = 10_000;

export interface RunOptions {
  /** Read and evaluate only: no execute, no engine:log write, no proposal. */
  preview?: boolean;
  /** With `preview`: judge it in the account's real mode, so what a send would refuse is refused here too. */
  asSent?: boolean;
  /** Caps the stored mode: auto becomes approve; never raises a mode. */
  maxMode?: AccountMode;
}

export type AccountOutcome = {
  /** "*" for an error that is about the request, not one account. */
  accountId: string;
  label?: string;
  /** The mode the account was decided in (the stored one, held to `maxMode`). */
  mode?: AccountMode;
  /** The figures it was decided on: where they came from, and its equity and balance then. */
  figures?: { source: "propr" | "manual"; equity: number; balance: number };
  /** The engine's decision for the account (sizing, checks, warnings): present whenever the account was evaluated. */
  decision?: Decision;
  /** Evaluated and refused: the failing checks, one line each. */
  rejected?: string[];
  /** Not evaluated: the account could not be read and has no last good snapshot. */
  unreadable?: string;
  /** Not evaluated: named by the intent but unknown, or not tradable (inactive, breached, dropped). */
  skipped?: string;
  /** With `skipped`: the intent named no accounts and this one was listed but is not tradable. Reported, but it never counts
   * for or against the answer (it does not make an accepted one a refusal). */
  unnamed?: true;
  /** Carried out (never in a preview). */
  result?: ExecResult;
  /** Preview only: nothing was carried out. */
  preview?: true;
  /** Preview, an accepted Propr account: the exact requests that would be sent. */
  requests?: EngineRequest[];
  /** Preview, an accepted hand-listed account: the ticket that would be sent. */
  ticket?: Ticket;
};

/** A preview reads and evaluates only. A run that can send holds the entry lock (src/engine/entrylock.ts) for the whole
 * fan-out, so two intents never size on the same desk at once; the send itself decides again inside the account's lock. */
export async function runIntent(intent: Intent, deps: RunDeps, opts: RunOptions = {}): Promise<AccountOutcome[]> {
  const asked = Date.now();
  if (opts.preview) return runInner(intent, deps, opts, asked);
  try {
    return await withEntryLock(deps, (held) => runInner(intent, deps, opts, asked, held));
  } catch (e) {
    if (e instanceof LockBusy) return [{ accountId: "*", rejected: [e.message] }];
    throw e;
  }
}

async function runInner(asIs: Intent, deps: RunDeps, opts: RunOptions, asked: number, held?: Held): Promise<AccountOutcome[]> {
  const now = (deps.now ?? Date.now)();
  const named = asIs.accounts;
  if (named !== undefined && (!Array.isArray(named) || !named.length)) return [{ accountId: "*", rejected: ["accounts: an empty list names no account (leave it out for every active account): nothing sent"] }];

  const [{ resolved, skipped }, read] = await Promise.all([resolveAccounts(deps.state, now), readMarket(deps.kv, asIs.coin, asIs.market?.mid ?? null, now, mapMaxAge(deps.env))]);
  const intent: Intent = { ...asIs, market: { ...asIs.market, read } };
  // Every account read, named or not: the hedge ban and the other cross-account checks need them all.
  const peers = peersOf(deps.kv, resolved, now);
  const unread = unreadable(resolved);
  /** The intent at the price it goes in at: read again when it waited, and nothing is sent without one. */
  const priced = async (): Promise<Intent> => {
    if (!deps.mid || intent.market?.mid == null || Date.now() - asked < PRICE_MAX_AGE_MS) return intent;
    const mid = await deps.mid(intent.coin).catch(() => null);
    if (!(mid != null && mid > 0)) throw new Error(`no live price for ${intent.coin} after the wait`);
    return { ...intent, market: { ...intent.market, mid } };
  };
  const targets: Array<{ id: string; r?: (typeof resolved)[number]; why?: string }> = named
    ? [...new Set(named.map(String))].map((id) => {
        const r = resolved.find((x) => x.id === id);
        if (r) return { id, r };
        const s = skipped.find((x) => x.accountId === id);
        return { id, why: s ? `not tradable (${s.reason}): nothing sent` : `unknown account id: ${id} is not on the desk (desk_accounts lists them): nothing sent` };
      })
    : resolved.map((r) => ({ id: r.id, r }));

  const out: AccountOutcome[] = [];
  // Listed accounts that are not tradable are said so, not dropped, when the intent names none.
  if (!named) for (const s of skipped) if (!resolved.some((r) => r.id === s.accountId)) out.push({ accountId: s.accountId, skipped: `not tradable (${s.reason}): nothing sent`, unnamed: true });
  for (const t of targets) {
    const r = t.r;
    if (!r) {
      out.push({ accountId: t.id, skipped: t.why });
      continue;
    }
    if (!r.ok) {
      out.push(r.inactive ? { accountId: r.id, skipped: r.reason, ...(named ? {} : { unnamed: true as const }) } : { accountId: r.id, unreadable: r.reason });
      continue;
    }
    const mode = capMode(r.snapshot.mode, opts.maxMode);
    const snapshot = { ...r.snapshot, mode };
    const base = { accountId: r.id, label: r.account.label, mode, figures: { source: snapshot.source, equity: snapshot.equity, balance: snapshot.balance } };
    if (!snapshot.active) {
      out.push({ ...base, rejected: ["account_active: not active"] });
      continue;
    }
    // A preview sends nothing, so it is judged as a dry run is: TRADING_ENABLED not true does not refuse it (the kill
    // switch still does), and a send of the same intent is refused by the real mode when it is made.
    const d = evaluate(intent, opts.preview && !opts.asSent ? { ...snapshot, mode: "dry" } : snapshot, r.profile, now, peers);
    if (!d.accepted) {
      out.push({ ...base, decision: d, rejected: d.reasons, ...(opts.preview ? { preview: true as const } : {}) });
      continue;
    }
    if (opts.preview) {
      const pid = r.account.proprAccountId;
      out.push({ ...base, decision: d, preview: true, ...(intent.algo ? {} : pid ? { requests: engineRequests(d, intent, pid, now) } : { ticket: ticketOf(d, intent, now) }) });
      continue;
    }
    const redecide = redecider({ state: deps.state, kv: deps.kv, now: deps.now ?? Date.now }, { accountId: r.id, intent: priced, mode: (stored) => capMode(stored, opts.maxMode) });
    const result = await executeDecision(d, { env: deps.env, kv: deps.kv, now: () => now, intent, account: r.account, client: deps.client, manual: deps.manual, staleSnapshotAgeMs: r.staleSnapshotAgeMs, maxMode: opts.maxMode, redecide, ...(held ? { held } : {}), ...(deps.origin ? { origin: deps.origin } : {}) });
    const others = unread.filter((x) => !x.startsWith(`${r.id}: `));
    if (others.length) result.reasons = [...result.reasons, `not checked against (unreadable): ${others.join("; ")}`];
    // The decision of the outcome is the one that was sent (or, refused inside the lock, the fresh one that failed).
    const sent = result.decision ?? d;
    out.push({ ...base, decision: sent, ...(sent.accepted ? {} : { rejected: result.reasons }), result });
  }
  return out;
}
