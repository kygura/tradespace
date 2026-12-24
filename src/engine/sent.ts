// What this process has just sent, per store and account. A decision made on an account's last good snapshot (its fresh
// read failed) cannot see the orders sent after that snapshot was taken; this is what stops the snapshot hiding them. A
// hand-listed account's ticket that went out through the signal queue is not in the desk ledger the snapshot is read
// from, so the same record covers it for the bucket that ids the trade.
//
// Memory only, and per store object: a restart forgets it (the account's own fresh read, or the ledger, is the record
// then). It is a floor under the read, never a replacement for it.
import type { Kv } from "../journal/store.ts";
import type { AccountSnapshot, Side } from "./types.ts";

export interface SentOrder {
  at: number;
  coin: string;
  side: Side;
  /** What the entry loses at its stop if it fills. */
  riskUsd: number;
  /** The margin it takes if it fills. */
  marginUsd: number;
}

const book = new WeakMap<Kv, Map<string, SentOrder[]>>();
const KEPT = 50;

export function noteSent(kv: Kv, accountId: string, s: SentOrder): void {
  const m = book.get(kv) ?? new Map<string, SentOrder[]>();
  book.set(kv, m);
  m.set(accountId, [s, ...(m.get(accountId) ?? [])].slice(0, KEPT));
}

/** What was sent on the account at or after `since` (ms). */
export const sentSince = (kv: Kv | null, accountId: string, since: number): SentOrder[] => (kv ? (book.get(kv)?.get(accountId) ?? []).filter((s) => s.at >= since) : []);

/** The snapshot with the given sends counted as resting entries, unless it already shows the coin (a position or a resting
 * entry on it: the read has seen that send). */
export function withSent(a: AccountSnapshot, sends: SentOrder[]): AccountSnapshot {
  const unseen = sends.filter((s) => !a.positions.some((p) => p.coin === s.coin) && !a.working.includes(s.coin));
  // Newest first, one per coin: the same coin twice is one resting entry.
  const byCoin = [...new Map(unseen.map((s) => [s.coin, s])).values()];
  if (!byCoin.length) return a;
  return {
    ...a,
    pendingEntries: a.pendingEntries + byCoin.length,
    pendingRiskUsd: a.pendingRiskUsd + byCoin.reduce((t, s) => t + s.riskUsd, 0),
    pendingMarginUsd: (a.pendingMarginUsd ?? 0) + byCoin.reduce((t, s) => t + s.marginUsd, 0),
    working: [...a.working, ...byCoin.map((s) => s.coin)],
    resting: [...(a.resting ?? []), ...byCoin.map((s) => ({ coin: s.coin, side: s.side, riskUsd: s.riskUsd }))],
    entriesToday: a.entriesToday + byCoin.length,
    ...(a.guard ? { guard: { ...a.guard, entriesToday: a.guard.entriesToday + byCoin.length } } : {}),
  };
}
