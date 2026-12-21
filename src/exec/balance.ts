// Propr's account `balance` leaves out the margin an isolated position holds (equity is balance + unrealised P&L + that
// margin), so read bare it counts locked margin as money lost. The closed balance puts the margin back, never above
// balance + that margin and never below the bare balance. This is the formula src/guard/propr-guard.ts has always used
// (its `view`); the executor, the desk's Propr read and the journal's sync read the account through it too, so every
// day-start anchor and daily-loss line is built on the same number.
//
// Seen live: balance 8097.87, equity 9736.68. Bare, the daily-loss line (3% under the day start) sat at 7854.93; on the
// closed balance it is about 9461.

const num = (v: unknown): number | null => {
  const x = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(x) ? x : null;
};
const firstOf = (o: Record<string, unknown>, keys: string[]): number | null => {
  for (const k of keys) {
    const v = num(o[k]);
    if (v != null) return v;
  }
  return null;
};

/** The closed balance from Propr's bare balance (`cash`), the isolated margin, the account's equity and its unrealised
 * P&L: max(cash, min(cash + isoMargin, equity - upnl)). A missing margin is 0, so the bare balance stands. */
export const closedBalance = (cash: number, isoMargin: number, equity: number, upnl: number): number => Math.max(cash, Math.min(cash + isoMargin, equity - upnl));

export type ProprFigures = { cash: number; upnl: number; isoMargin: number; equity: number; balance: number };

/** Balance and equity from Propr's account answer. Equity is the lower of the account's own figure and
 * balance + unrealised P&L + isolated margin (unchanged by the correction); balance is the closed one. Null when the
 * answer has no balance. */
export function proprFigures(acct: Record<string, unknown>): ProprFigures | null {
  const cash = firstOf(acct, ["balance"]);
  if (cash == null) return null;
  const upnl = firstOf(acct, ["totalUnrealizedPnl"]) ?? 0;
  const isoMargin = firstOf(acct, ["isolatedPositionMargin"]) ?? 0;
  const equity = Math.min(...[firstOf(acct, ["marginBalance", "equity"]), cash + upnl + isoMargin].filter((x): x is number => x != null));
  return { cash, upnl, isoMargin, equity, balance: closedBalance(cash, isoMargin, equity, upnl) };
}
