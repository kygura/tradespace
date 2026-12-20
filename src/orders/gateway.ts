// The order gateway: the checks every new entry must pass before it reaches Propr, and the one way orders are sent.
// Being built one order path at a time (docs/audit-2026-12-20.md, section 7). The agent path (src/core/propr.ts) goes
// through it, and with it the desk broker and the owner's approvals, which use that path. The executor
// (src/exec/execute.ts) and the guard (src/guard/propr-guard.ts) still send on their own.
//
// The journal limits (src/journal/limits.ts) used to bind only after the fact, through the guard closing trades that
// broke them. Here they bind before an entry is sent: day stop, losses a day, week stop, cooldown after a loss, a coin
// locked after a stop-out, probation, risk per trade, open risk and the R:R floor. The day, week and cooldown checks are
// the guard's own (locksFor), so the two never disagree on what counts as a lock.
//
// A send that errors can still have reached Propr (a timeout after the venue took the order). submitOrders reads the
// account's orders back and matches them by intentId before it calls anything "not sent".
import type { ProprClient, ProprOrderRequest } from "../exec/propr.ts";
import { GUARD_KEY, cleanGuard, locksFor, lossesFrom, weekStartMs, type AcctState, type Loss } from "../guard/propr-guard.ts";
import { tierOf } from "../journal/firms.ts";
import { limitsNow, type Limits } from "../journal/limits.ts";
import { normalize, type Kv } from "../journal/store.ts";

const DAY = 86_400_000;
const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;

// ---------------------------------------------------------------------------------------------------- journal limits

/** How far back the account's trades must be read for the limits: the week (week stop) and two days (losses). */
export const limitTradesSince = (now: number) => Math.min(weekStartMs(now), now - 2 * DAY);

/** The account as the entry limits see it. */
export type LimitAccount = {
  /** Starting balance of the challenge or funded account: risk caps are a share of it, as in the guard. */
  start: number;
  balance: number;
  equity: number;
  dayStart: number;
  weekStart: number;
  /** Losing trades closed in the last 48h (lossesFrom). */
  losses: Loss[];
  /** Loss at the stops of open positions plus resting entries if they fill. Infinity when one has no stop. */
  openRiskUsd: number;
};

/** The entry being checked: its coin, the loss at its stop if it fully fills, and its R:R to each target. */
export type LimitEntry = { coin: string; riskUsd: number; rr: number[] };

/** Week start and the last two days' losses, from the account's trades (read back to limitTradesSince). */
export function fromTrades(trades: Array<Record<string, unknown>>, balance: number, now: number): Pick<LimitAccount, "weekStart" | "losses"> {
  const n = (x: unknown) => {
    const v = typeof x === "string" ? Number(x) : typeof x === "number" ? x : NaN;
    return Number.isFinite(v) ? v : 0;
  };
  const wk = weekStartMs(now);
  let realizedWeek = 0;
  for (const t of trades) {
    const at = Date.parse(String(t.executedAt ?? t.createdAt ?? ""));
    if (at >= wk) realizedWeek += n(t.realizedPnl) - Math.abs(n(t.fee));
  }
  return { weekStart: balance - realizedWeek, losses: lossesFrom(trades, now) };
}

/** Why the journal limits refuse this entry now; empty when they allow it. Pure. */
export function entryLimitReasons(a: LimitAccount, e: LimitEntry, L: Limits, guard: AcctState | null, now: number): string[] {
  const out: string[] = [];
  const state: AcctState = guard ?? { seen: {}, entries: { day: "", keys: [] }, probation: null, belowHalf: false };
  const view = { accountId: "", start: a.start, floorPct: 0, balance: a.balance, equity: a.equity, dayStart: a.dayStart, weekStart: a.weekStart, positions: [], entryOrders: [], losses: a.losses };
  for (const lk of locksFor(view, state, L, now)) {
    if (lk.coin && lk.coin !== e.coin) continue;
    out.push(`journal limit: ${lk.reason}, no new entry until ${new Date(lk.until).toISOString().slice(0, 16)}Z`);
  }
  const cap = (L.riskPropr / 100) * a.start * tierOf(e.coin);
  if (e.riskUsd > cap + 0.005) out.push(`journal limit: risks ${usd(e.riskUsd)} at its stop, over the ${L.riskPropr}% cap for ${e.coin} (${usd(cap)})`);
  const openCap = (L.openRisk / 100) * a.start;
  if (!Number.isFinite(a.openRiskUsd)) out.push("journal limit: open risk unknown (a position or resting entry has no stop)");
  else if (a.openRiskUsd + e.riskUsd > openCap + 0.005) out.push(`journal limit: open risk would be ${usd(a.openRiskUsd + e.riskUsd)}, over ${L.openRisk}% of the account (${usd(openCap)})`);
  if (!e.rr.length) out.push("journal limit: a target is required (no R:R without one)");
  else {
    // The targets split the size evenly (ladderRequests), so the planned R:R is their mean.
    const rr = e.rr.reduce((t, x) => t + x, 0) / e.rr.length;
    if (rr < L.rrFloor - 1e-9) out.push(`journal limit: R:R ${rr.toFixed(2)} is under the floor of ${L.rrFloor}`);
  }
  return out;
}

/** The limits in force (the journal's gate doc) and the guard's memo for the account (probation). Throws when the
 * store can't be read: the caller refuses the entry. */
export async function readLimits(kv: Kv, accountId: string | null, now: number): Promise<{ limits: Limits; guard: AcctState | null }> {
  const [journal, guard] = await Promise.all([kv.get("journal"), kv.get(GUARD_KEY)]);
  const limits = limitsNow(normalize(journal as never).gate, now);
  return { limits, guard: accountId ? (cleanGuard(guard).accounts[accountId] ?? null) : null };
}

// ---------------------------------------------------------------------------------------------------------- sending

type SendClient = Pick<ProprClient, "createOrders" | "orders">;
export type Submitted = { rows: Array<Record<string, unknown>>; reconciled: boolean };

/**
 * Send one request (one entry with its stop and targets, or one close). When the send errors, the account's orders are
 * read back: orders carrying this request's intentIds were taken by Propr, and they are returned (reconciled) instead
 * of the error, so the caller never reports as unsent, or sends again, what is already at the venue. Only when none of
 * them is there does the error stand. When the read-back fails too, the original error is thrown with a warning that
 * the orders may have gone through.
 */
export async function submitOrders(client: SendClient, accountId: string, req: { orderGroupId?: string; orders: ProprOrderRequest[] }): Promise<Submitted> {
  try {
    return { rows: await client.createOrders(accountId, req), reconciled: false };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const ids = new Set(req.orders.map((o) => o.intentId));
    let seen: Array<Record<string, unknown>>;
    try {
      seen = (await client.orders(accountId)).filter((o) => ids.has(String(o.intentId)));
    } catch {
      throw new Error(`${msg} (the orders could not be read back: check the account before sending again)`);
    }
    if (!seen.length) throw e instanceof Error ? e : new Error(msg);
    return { rows: seen, reconciled: true };
  }
}
