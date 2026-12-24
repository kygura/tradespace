// The balance a Propr account started the UTC day with, which its daily limit and the owner's own day stop measure from.
// Propr's rulebook (propr.xyz/rules, section 06): the realized balance is taken at 00:00 UTC, the floor for the day is that
// less the daily limit, and equity is checked against it. Profit banked during the day does not move the floor.
//
// Propr gives the figure (GET /accounts/{id}/daily-metrics). When that does not answer it is worked back from today's
// trades, checked against the first one of the day, which the guard keeps: what the trades do not show (funding, a
// payout) moves the balance later on.
import type { Kv } from "../journal/store.ts";

type Kept = { day: string; balance: number };
const keyOf = (accountId: string) => `propr:day-start:${accountId}`;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** Funding moves a balance by less than this in a day; more means a payout, or a fill the list does not show yet. */
const DRIFT = 0.01;

/** Propr's own start of today for an account: the balance at 00:00 UTC with the margin isolated positions held then. Null
 * when it does not answer, or its figure is not today's. */
export async function firmDayStart(client: { dailyMetrics?: (accountId: string) => Promise<Record<string, unknown>> }, accountId: string, now: number): Promise<number | null> {
  const m = await client.dailyMetrics?.(accountId).catch(() => null);
  const day = String(m?.date ?? m?.snapshotAt ?? "").slice(0, 10);
  const balance = Number(m?.startingBalance ?? NaN) + Number(m?.startingIsolatedPositionMargin ?? 0);
  return day === utcDay(now) && Number.isFinite(balance) && balance > 0 ? balance : null;
}

/** The start of the day kept for an account today, or null (none yet, or the store does not answer). */
export async function keptDayStart(kv: Kv | null | undefined, accountId: string, now: number): Promise<number | null> {
  const k = (await kv?.get(keyOf(accountId)).catch(() => null)) as Kept | null | undefined;
  return k?.day === utcDay(now) && Number.isFinite(k.balance) && k.balance > 0 ? k.balance : null;
}

/** Keeps the first figure of the UTC day. */
export async function keepDayStart(kv: Kv, accountId: string, balance: number, now: number): Promise<void> {
  await kv.set(keyOf(accountId), { day: utcDay(now), balance } satisfies Kept);
}

/** The day's start from the figure worked back from trades and the one kept. Where they differ by a little the higher one
 * counts (less room); by more than DRIFT they do not describe the same day, and the current balance is a candidate too. */
export function settleDayStart(worked: number, kept: number | null, balance: number): number {
  if (kept == null) return worked;
  return Math.abs(worked - kept) <= kept * DRIFT ? Math.max(worked, kept) : Math.max(worked, balance);
}
