// A Propr account's snapshot, read by the account's OWN id (src/exec/execute.ts readAccount, given the id), with a client
// whose challenge-attempts list was read once for all accounts. GET calls only: ProprSource is a Pick of the client's
// reads, so no order can be placed, changed or cancelled from here.
import { pendingEntryRisk, restingRisk } from "../../core/propr.ts";
import type { DeskAccount } from "../../desk/types.ts";
import { keptDayStart } from "../../exec/day-start.ts";
import { countEntriesToday, readAccount } from "../../exec/execute.ts";
import type { ProprClient } from "../../exec/propr.ts";
import { OPEN_ORDER_STATUSES } from "../../exec/propr.ts";
import { cleanGuard, GUARD_KEY, lossesFrom, weekStartMs } from "../../guard/propr-guard.ts";
import { floorUsdOf, highWaterOf, limitsOf } from "../../exec/propr-limits.ts";
import { planOf as planOfAttempt } from "../../desk/propr-accounts.ts";
import type { Kv } from "../../journal/store.ts";
import { limitTradesSince } from "../../orders/gateway.ts";
import type { AccountMode, AccountSnapshot } from "../types.ts";
import { firmOf, floorsOf, planOf } from "./profile.ts";

/** What the engine reads from Propr. */
export type ProprSource = Pick<ProprClient, "activeAttempts" | "account" | "positions" | "orders" | "trades"> & Partial<Pick<ProprClient, "leverageLimits" | "dailyMetrics">>;

const num = (x: unknown): number => {
  const v = typeof x === "string" ? Number(x) : typeof x === "number" ? x : NaN;
  return Number.isFinite(v) ? v : 0;
};
const utcMidnight = (ms: number) => Math.floor(ms / 86_400_000) * 86_400_000;
const isOpen = (o: Record<string, unknown>) => OPEN_ORDER_STATUSES.includes(String(o.status));
const isEntry = (o: Record<string, unknown>) => (o.type === "market" || o.type === "limit") && o.reduceOnly !== true;

/** Every tradable attempt, read once and shared by the per-account reads. */
export function attemptsOnce(src: ProprSource): { list: () => Promise<Array<Record<string, unknown>>>; client: ProprSource } {
  let memo: Promise<Array<Record<string, unknown>>> | null = null;
  const list = () => (memo ??= src.activeAttempts());
  const client: ProprSource = { activeAttempts: list, account: (id) => src.account(id), positions: (id) => src.positions(id), orders: (id, p) => src.orders(id, p), trades: (id, s) => src.trades(id, s), ...(src.dailyMetrics ? { dailyMetrics: (id: string) => src.dailyMetrics!(id) } : {}), ...(src.leverageLimits ? { leverageLimits: () => src.leverageLimits!() } : {}) };
  return { list, client };
}

export async function readProprSnapshot(a: DeskAccount, o: { client: ProprSource; kv: Kv | null; mode: AccountMode; now: number }): Promise<AccountSnapshot> {
  const id = a.proprAccountId;
  if (!id) throw new Error("not a Propr API account (no proprAccountId)");
  const { now } = o;
  const attempts = await o.client.activeAttempts();
  const attempt = attempts.find((x) => x.accountId === id);
  if (!attempt) throw new Error("Propr no longer lists this account as active or funded");
  const lev = await (o.client.leverageLimits?.() ?? Promise.resolve(undefined)).then((l) => (l ? { defaultMax: l.defaultMax, overrides: l.overrides ?? {} } : undefined)).catch(() => undefined);
  const r = await readAccount(o.client, id, now, lev as never, limitTradesSince(now), await keptDayStart(o.kv, id, now));
  // Propr's own figure, the desk's size for the account as the floor of it. No starting balance at all: an entry refuses
  // (the drawdown floor hangs off it); cancels and closes do not read it.
  const startBalance = Math.max(r.startingBalance, a.size);
  if (!(startBalance > 0)) throw new Error("starting balance unknown: Propr does not give one for this account, so no entry is sized on it (exits still work)");

  const trades = r.trades as Array<Record<string, unknown>>;
  const at = (t: Record<string, unknown>) => Date.parse(String(t.executedAt ?? t.createdAt ?? ""));
  const net = (t: Record<string, unknown>) => num(t.realizedPnl) - Math.abs(num(t.fee));
  const sum = (since: number) => trades.filter((t) => at(t) >= since).reduce((s, t) => s + net(t), 0);
  const realisedPnlToday = sum(utcMidnight(now));
  const weekStartBalance = r.balance - sum(weekStartMs(now));

  // The guard's memo (store key guard:propr): probation, and which closes were the guard's own (not his losses).
  let probationUntil: number | null | undefined;
  let guardClosed: Record<string, string> = {};
  let seenToday: string[] = [];
  let belowHalf = false;
  if (o.kv) {
    const s = cleanGuard(await o.kv.get(GUARD_KEY)).accounts[id];
    const until = s?.probation ? Date.parse(s.probation.until) : NaN;
    probationUntil = Number.isFinite(until) ? until : null;
    guardClosed = s?.guardClosed ?? {};
    belowHalf = s?.belowHalf === true;
    if (s?.entries?.day === new Date(now).toISOString().slice(0, 10)) seenToday = s.entries.keys;
  }
  const losses = lossesFrom(trades, now)
    .filter((l) => !(l.key && l.key in guardClosed))
    .map((l) => ({ coin: l.coin, at: l.at }));

  const resting = r.orders.filter((x) => isEntry(x) && isOpen(x));
  const groups = new Set(resting.map((x) => String(x.orderGroupId ?? x.orderId ?? JSON.stringify(x))));
  // Entries as the guard counts them (positions first seen today), plus what could still become one: every resting entry,
  // whatever day it was placed. An order that ended unfilled is none. Fills the guard has not seen yet are in the orders.
  const created = (x: Record<string, unknown>) => Date.parse(String(x.createdAt ?? ""));
  const took = r.orders.filter((x) => isOpen(x) || x.status === "filled" || Math.abs(num(x.cumulativeQuantity)) > 0);
  const older = new Set(resting.filter((x) => !(created(x) >= utcMidnight(now))).map((x) => String(x.orderGroupId ?? x.orderId ?? JSON.stringify(x))));
  const opened = new Set([...seenToday, ...r.rawPositions.filter((p) => created(p) >= utcMidnight(now)).map((p) => String(p.positionId ?? ""))]);
  const plan = planOfAttempt(attempt);
  const start = r.startingBalance || startBalance;
  const limits = limitsOf(attempt, plan);
  const floorPct = limits.ddPct;
  const { high } = highWaterOf(r.acct, r.equity, start);
  const floorUsd = floorUsdOf(limits, start, high);
  const guard = {
    start,
    floorPct,
    floorUsd,
    probationDue: !belowHalf && r.equity <= floorUsd + (start * floorPct) / 200,
    entriesToday: Math.max(countEntriesToday(took, now) + older.size, opened.size + groups.size),
  };
  const fl = floorsOf(a, r.dayStartBalance);
  return {
    id: a.id,
    label: a.label,
    source: "propr",
    firm: firmOf(a),
    plan: planOf(a),
    active: a.enabled && a.status === "active",
    mode: o.mode,
    balance: r.balance,
    equity: r.equity,
    startBalance,
    dayStartBalance: r.dayStartBalance,
    weekStartBalance,
    ...fl,
    // A floor that trails is the engine's to work out from the high (src/engine/room.ts); a fixed one is the account's own.
    ...(limits.trailing ? { highWater: high, floorUsd: floorUsdOf(limits, startBalance, high) } : {}),
    positions: r.positions.map((p) => ({ coin: String(p.coin).toUpperCase(), side: p.side, qty: p.qty, entry: p.entry, mark: p.mark, stop: p.stop })),
    working: r.working.map((c) => c.toUpperCase()),
    resting: resting.map((x) => ({ coin: String(x.base ?? x.asset).toUpperCase(), side: x.positionSide === "short" ? ("short" as const) : ("long" as const), riskUsd: restingRisk(x, r.orders) })),
    pendingEntries: groups.size,
    lockedMarginUsd: r.marginUsd,
    pendingRiskUsd: pendingEntryRisk(r.orders),
    entriesToday: r.entriesToday,
    guard,
    realisedPnlToday,
    losses,
    ...(probationUntil !== undefined ? { probationUntil } : {}),
    ...(r.firmLeverage ? { firmLeverage: r.firmLeverage } : {}),
  };
}
