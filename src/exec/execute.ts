// What the rest of the system reads off a Propr account: the account's figures, positions and orders (`readAccount`), the
// day-start estimate, the firm's leverage caps and a stand-in account for runs with no key. Nothing here sends, cancels
// or sizes an order: entries go through src/engine, cancels and closes through src/core/propr.ts.
import type { Fetch } from "../http.ts";
import { settle } from "../http.ts";
import { isEngineId } from "../engine/orders.ts";
import type { ExecConfig } from "./config.ts";
import { firmDayStart, settleDayStart } from "./day-start.ts";
import { coverOf, isEntry, isOpen, reduces } from "./match.ts";
import { ProprClient, proprFigures } from "./propr.ts";
import type { AccountSnapshot, OpenPosition } from "./types.ts";
import { isAgentId, isLadderId } from "./ulid.ts";

type Env = Record<string, string | undefined>;
const n = (x: unknown): number | null => {
  const v = typeof x === "string" ? Number(x) : typeof x === "number" ? x : NaN;
  return Number.isFinite(v) ? v : null;
};
const firstNum = (o: Record<string, unknown> | undefined, keys: string[]) => {
  for (const k of keys) {
    const v = n(o?.[k]);
    if (v != null) return v;
  }
  return null;
};

const utcMidnight = (now: number) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};

/** The realized balance at 00:00 UTC (src/exec/day-start.ts): the balance less today's realized P&L and fees, checked
 * against the figure kept for the day. `firm`: Propr's own answer, which settles it. A field of Propr's own counts when it is higher (a higher start is less room). */
export function estimateDayStart(balance: number, acct: Record<string, unknown>, trades: Array<Record<string, string>>, now: number, kept: number | null = null, firm: number | null = null): number {
  if (firm != null) return firm;
  const field = firstNum(acct, ["startOfDayBalance", "dayStartBalance", "dailyStartBalance", "dailyBalance", "sodBalance"]);
  const since = utcMidnight(now);
  let realizedToday = 0;
  for (const t of trades) {
    const at = Date.parse(t.executedAt ?? t.createdAt ?? "");
    if (!(at >= since)) continue;
    realizedToday += (n(t.realizedPnl) ?? 0) - (n(t.fee) ?? 0);
  }
  return Math.max(settleDayStart(balance - realizedToday, kept, balance), field ?? 0);
}

const livePos = (p: Record<string, string>) => (n(p.quantity) ?? 0) !== 0 && p.status !== "closed";

function readPositions(rawPos: Array<Record<string, string>>, rawOrders: Array<Record<string, unknown>>): OpenPosition[] {
  const stops = rawOrders.filter((o) => (o.type === "stop_market" || o.type === "stop_limit") && o.reduceOnly === true && isOpen(o));
  return rawPos
    .filter(livePos)
    .map((p) => {
      const qty = Math.abs(n(p.quantity) ?? 0);
      const side = p.positionSide === "short" ? "short" : "long";
      const coin = p.base || p.asset || "?";
      const mine = stops.filter((o) => reduces(o, { coin, side, positionId: p.positionId }) && coverOf(o, rawOrders) > 0);
      const covered = mine.reduce((s, o) => s + coverOf(o, rawOrders), 0);
      // The farthest stop is the worst case; stops that cover less than the whole position leave it unprotected.
      // Ladder rungs each carry a stop for their own quantity, so together they cover the merged position;
      // the stop of a rung that has not filled covers nothing held yet.
      const triggers = mine.map((o) => n(o.triggerPrice)).filter((x): x is number => x != null);
      const stop = covered >= qty * 0.99 && triggers.length ? (side === "long" ? Math.min(...triggers) : Math.max(...triggers)) : null;
      return { coin, side, qty, entry: n(p.entryPrice) ?? 0, mark: n(p.markPrice) ?? n(p.entryPrice) ?? 0, stop, ...(p.positionId ? { positionId: p.positionId } : {}) } as OpenPosition;
    });
}

/** Unfilled scan-ladder rungs (the retired scan executor's PRX orders still on an account): what they'd lose at their own
 * stop if they all filled. */
export function pendingLadderRisk(orders: Array<Record<string, unknown>>): number {
  let total = 0;
  for (const e of orders.filter((o) => isEntry(o) && isOpen(o) && isLadderId(o.intentId))) {
    const stop = orders.find((o) => o.orderGroupId && o.orderGroupId === e.orderGroupId && o.type === "stop_market");
    const px = n(e.price);
    const trig = n(stop?.triggerPrice);
    const left = Math.abs(n(e.quantity) ?? 0) - Math.abs(n(e.cumulativeQuantity) ?? 0);
    if (px == null || trig == null) return Infinity;
    total += Math.max(0, left) * Math.abs(px - trig);
  }
  return total;
}

/** What one ladder's orders share: the id's time part and tag, the coin and the side. Ids are bucketed in time, so the
 * time part alone can be two ladders (a closed long and a live short on one coin in one bucket). The setup is hashed
 * into the id's tail with the rung and the role, so it cannot be read back: two ladders on the same coin and side in
 * one bucket still share a key. */
const ladderKey = (o: Record<string, unknown>) => `${String(o.intentId).slice(0, 13)}:${String(o.base ?? o.asset ?? "").toUpperCase()}:${o.positionSide === "short" ? "short" : "long"}`;

/** Entries today: each of your own entry orders counts once, a whole ladder (the executor's, the agent API's or the
 * engine's, which sends one request per leg) once. */
export function countEntriesToday(orders: Array<Record<string, unknown>>, now: number): number {
  const since = utcMidnight(now);
  const ladders = new Set<string>();
  let manual = 0;
  for (const o of orders) {
    if (!isEntry(o) || o.status === "rejected" || !(Date.parse(String(o.createdAt ?? "")) >= since)) continue;
    if (isLadderId(o.intentId) || isAgentId(o.intentId) || isEngineId(o.intentId)) ladders.add(ladderKey(o));
    else manual++;
  }
  return manual + ladders.size;
}

/** `tradesSince`: how far back the account's trades are read, by default the start of the UTC day (the day-start
 * balance). The order gateway reads back further for the week stop and recent losses (src/orders/gateway.ts). `kept`: the
 * day start kept for the account (src/exec/day-start.ts). */
export async function readAccount(client: Pick<ProprClient, "activeAttempts" | "account" | "positions" | "orders" | "trades"> & Partial<Pick<ProprClient, "dailyMetrics">>, accountId: string, now: number, leverage: AccountSnapshot["firmLeverage"], tradesSince: number = utcMidnight(now), kept: number | null = null): Promise<AccountSnapshot & { marginUsd: number; orders: Array<Record<string, unknown>>; trades: Array<Record<string, string>>; rawPositions: Array<Record<string, unknown>>; /** The attempt and the account as Propr answered them. */ attempt: Record<string, unknown>; acct: Record<string, unknown> }> {
  const attempts = await client.activeAttempts();
  // The account is named by the caller, never picked: an id that is not an active challenge or a funded account is an error.
  const attempt = attempts.find((a) => a.accountId === accountId);
  if (!attempt) throw new Error(`${accountId} is not an active challenge or funded account`);
  const [acct, firm, pos, orders, trades] = await Promise.all([client.account(accountId), firmDayStart(client, accountId, now), client.positions(accountId), client.orders(accountId), client.trades(accountId, Math.min(tradesSince, utcMidnight(now)))]);
  const figures = proprFigures(acct);
  if (!figures) throw new Error("account balance missing from Propr's answer");
  const { balance, equity, marginUsd } = figures;
  const challenge = (attempt.challenge ?? {}) as Record<string, unknown>;
  const detected = firstNum(attempt, ["initialBalance", "startingBalance", "accountSize"]) ?? firstNum(challenge, ["initialBalance", "startingBalance", "accountSize"]);
  return {
    source: "propr",
    accountId,
    // 0 when Propr does not give one: exits and reads work without it, an entry refuses (src/engine/readers/propr.ts).
    startingBalance: detected ?? 0,
    balance,
    equity,
    dayStartBalance: estimateDayStart(balance, acct, trades, now, kept, firm),
    positions: readPositions(pos, orders),
    entriesToday: countEntriesToday(orders, now),
    pendingRisk: pendingLadderRisk(orders),
    working: [...new Set(orders.filter((o) => isEntry(o) && isOpen(o)).map((o) => String(o.base ?? o.asset)))],
    firmLeverage: leverage,
    marginUsd,
    orders,
    trades,
    rawPositions: pos.filter(livePos),
    attempt,
    acct,
  };
}

/** A stand-in account for runs with no Propr key. No default size: sizing against an account that does not exist is
 * refused unless PROPR_SIM_BALANCE names one. */
export function simulatedAccount(env: Env, leverage: AccountSnapshot["firmLeverage"]): AccountSnapshot {
  const b = n(env.PROPR_SIM_BALANCE?.trim() || undefined);
  if (b == null) throw new Error("no Propr account to size against: set PROPR_API_KEY ");
  return { source: "simulated", accountId: null, startingBalance: b, balance: b, equity: b, dayStartBalance: b, positions: [], entriesToday: 0, pendingRisk: 0, working: [], firmLeverage: leverage };
}

export async function firmLeverage(base: string, f: Fetch, cfg: ExecConfig): Promise<AccountSnapshot["firmLeverage"]> {
  const r = await settle(
    (async () => {
      const res = await f(`${base}/leverage-limits/effective`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(String(res.status));
      return (await res.json()) as { defaultMax: number; overrides?: Record<string, number> };
    })(),
  );
  if (!r.ok || !(r.value.defaultMax > 0)) return cfg.firm.fallbackLeverage;
  // What Propr answers, capped at 10x (its own top setting); our maxLeverage sits under it.
  const overrides = Object.fromEntries(Object.entries(r.value.overrides ?? {}).map(([k, v]) => [k, Math.min(Number(v) || 0, 10)]));
  return { defaultMax: Math.min(r.value.defaultMax, 10), overrides };
}

