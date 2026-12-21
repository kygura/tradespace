// The Propr executor: takes a scan report, keeps only the long shots, ladders them across the stall zone and either
// logs the exact orders (dry run, the default) or sends each rung with its own stop and take-profit (live).
//
// Live needs all three: TRADING_ENABLED=true, PROPR_API_KEY and PROPR_ACCOUNT_ID. Anything missing means dry run.
// PROPR_KILL=true stops everything, including dry runs that would read the account.
// A live run sends only when the account's trade mode is "auto" (src/exec/approvals.ts); in "approval", the default, it
// proposes each order to the desk's queue instead, and the owner's approval runs this executor again for that one idea.
import type { Fetch } from "../http.ts";
import { settle } from "../http.ts";
import { hlMids } from "../sources/hyperliquid.ts";
import type { Report } from "../types.ts";
import type { Kv } from "../journal/store.ts";
import { entryLimitReasons, fromTrades, limitTradesSince, readLimits, submitOrders } from "../orders/gateway.ts";
import { tradingState, truthy } from "../orders/state.ts";
import { proprTradeMode } from "../engine/modes.ts";
import { isEngineId } from "../engine/orders.ts";
import { proposalTtlMs, type ProposalInput } from "./approvals.ts";
import { execConfigFromEnv, type ExecConfig } from "./config.ts";
import { accountReasons, dailyFloor, drawdownFloor, longShotReasons, openRisk, planOrder } from "./guards.ts";
import { proprFigures } from "./balance.ts";
import { accountLock } from "./lock.ts";
import { OPEN_ORDER_STATUSES, ProprClient, ProprError, pickAttempt, proprBaseUrl, scrub, type ProprOrderRequest } from "./propr.ts";
import type { AccountSnapshot, Decision, ExecutionReport, Mode, OpenPosition, OrderPlan } from "./types.ts";
import { LADDER_ID_BUCKET_MS, idBucket, isAgentId, isLadderId, ladderId, ulidTime } from "./ulid.ts";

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

export function resolveMode(env: Env): { mode: Mode; reason: string } {
  // The one trading state (src/orders/state.ts). The kill switch stops the executor, which only opens positions;
  // TRADING_ENABLED not true keeps it a dry run.
  const state = tradingState(env);
  if (truthy(env.PROPR_KILL)) return { mode: "killed", reason: "kill switch on (PROPR_KILL)" };
  const wantLive = state === "live";
  const key = !!env.PROPR_API_KEY?.trim();
  const acct = !!env.PROPR_ACCOUNT_ID?.trim();
  if (wantLive && key && acct) return { mode: "live", reason: "TRADING_ENABLED=true with key and account id" };
  if (wantLive) return { mode: "dry_run", reason: `TRADING_ENABLED is on but ${[key ? null : "PROPR_API_KEY", acct ? null : "PROPR_ACCOUNT_ID"].filter(Boolean).join(" and ")} missing` };
  return { mode: "dry_run", reason: key ? "TRADING_ENABLED not true; account read-only" : "TRADING_ENABLED not true; no key, simulated account" };
}

/** Propr publishes no start-of-day balance in its API docs. Use the field if the account carries one, otherwise rebuild
 * it from today's realized P&L and fees. Take the highest candidate: a higher anchor means a higher floor, i.e. less room. */
export function estimateDayStart(balance: number, acct: Record<string, unknown>, trades: Array<Record<string, string>>, now: number): number {
  const field = firstNum(acct, ["startOfDayBalance", "dayStartBalance", "dailyStartBalance", "dailyBalance", "sodBalance"]);
  const since = utcMidnight(now);
  let realizedToday = 0;
  for (const t of trades) {
    const at = Date.parse(t.executedAt ?? t.createdAt ?? "");
    if (!(at >= since)) continue;
    realizedToday += (n(t.realizedPnl) ?? 0) - (n(t.fee) ?? 0);
  }
  return Math.max(balance, balance - realizedToday, field ?? 0);
}

const isEntry = (o: Record<string, unknown>) => (o.type === "market" || o.type === "limit") && o.reduceOnly !== true;
const isOpen = (o: Record<string, unknown>) => OPEN_ORDER_STATUSES.includes(String(o.status));
/** Orders and positions do not always spell a coin in the same case. */
const sameCoin = (a: unknown, b: unknown) => String(a ?? "").toUpperCase() === String(b ?? "").toUpperCase();
const livePos = (p: Record<string, string>) => (n(p.quantity) ?? 0) !== 0 && p.status !== "closed";

function readPositions(rawPos: Array<Record<string, string>>, rawOrders: Array<Record<string, unknown>>): OpenPosition[] {
  const stops = rawOrders.filter((o) => (o.type === "stop_market" || o.type === "stop_limit") && o.reduceOnly === true && isOpen(o));
  return rawPos
    .filter(livePos)
    .map((p) => {
      const qty = Math.abs(n(p.quantity) ?? 0);
      const side = p.positionSide === "short" ? "short" : "long";
      const coin = p.base || p.asset || "?";
      const mine = stops.filter((o) => (o.positionId && o.positionId === p.positionId) || (sameCoin(o.base, coin) && o.positionSide === side));
      const covered = mine.reduce((s, o) => s + Math.abs(n(o.quantity) ?? 0), 0);
      // The farthest stop is the worst case; stops that cover less than the whole position leave it unprotected.
      // Ladder rungs each carry a stop for their own quantity, so together they cover the merged position.
      const triggers = mine.map((o) => n(o.triggerPrice)).filter((x): x is number => x != null);
      const stop = covered >= qty * 0.99 && triggers.length ? (side === "long" ? Math.min(...triggers) : Math.max(...triggers)) : null;
      return { coin, side, qty, entry: n(p.entryPrice) ?? 0, mark: n(p.markPrice) ?? n(p.entryPrice) ?? 0, stop } as OpenPosition;
    });
}

/** Unfilled ladder rungs: what they'd lose at their own stop if they all filled. */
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
 * balance). The order gateway reads back further for the week stop and recent losses (src/orders/gateway.ts). */
export async function readAccount(client: ProprClient, env: Env, now: number, leverage: AccountSnapshot["firmLeverage"], tradesSince: number = utcMidnight(now)): Promise<AccountSnapshot & { orders: Array<Record<string, unknown>>; trades: Array<Record<string, string>> }> {
  const attempts = await client.activeAttempts();
  const wanted = env.PROPR_ACCOUNT_ID?.trim();
  const attempt = pickAttempt(attempts, wanted);
  if (!attempt) throw new Error(wanted ? "PROPR_ACCOUNT_ID is not an active challenge or funded account" : "no active Propr account");
  const accountId = String(attempt.accountId);
  const [acct, pos, orders, trades] = await Promise.all([client.account(accountId), client.positions(accountId), client.orders(accountId), client.trades(accountId, Math.min(tradesSince, utcMidnight(now)))]);
  // The closed balance (src/exec/balance.ts): Propr's bare balance leaves out the margin an isolated position holds.
  const fig = proprFigures(acct);
  if (fig == null) throw new Error("account balance missing from Propr's answer");
  const { balance, equity } = fig;
  const challenge = (attempt.challenge ?? {}) as Record<string, unknown>;
  const detected = firstNum(attempt, ["initialBalance", "startingBalance", "accountSize"]) ?? firstNum(challenge, ["initialBalance", "startingBalance", "accountSize"]);
  const fromEnv = n(env.PROPR_STARTING_BALANCE?.trim() || undefined);
  if (detected == null && fromEnv == null) throw new Error("starting balance unknown: set PROPR_STARTING_BALANCE");
  return {
    source: "propr",
    accountId,
    startingBalance: Math.max(detected ?? 0, fromEnv ?? 0),
    balance,
    equity,
    dayStartBalance: estimateDayStart(balance, acct, trades, now),
    positions: readPositions(pos, orders),
    entriesToday: countEntriesToday(orders, now),
    pendingRisk: pendingLadderRisk(orders),
    working: [...new Set(orders.filter((o) => isEntry(o) && isOpen(o)).map((o) => String(o.base ?? o.asset)))],
    firmLeverage: leverage,
    orders,
    trades,
  };
}

/** A stand-in account for runs with no Propr key. No default size: sizing against an account that does not exist is
 * refused unless PROPR_SIM_BALANCE (or PROPR_STARTING_BALANCE) names one. */
export function simulatedAccount(env: Env, leverage: AccountSnapshot["firmLeverage"]): AccountSnapshot {
  const b = n(env.PROPR_SIM_BALANCE?.trim() || undefined) ?? n(env.PROPR_STARTING_BALANCE?.trim() || undefined);
  if (b == null) throw new Error("no Propr account to size against: set PROPR_API_KEY (or PROPR_SIM_BALANCE for a simulation)");
  return { source: "simulated", accountId: null, startingBalance: b, balance: b, equity: b, dayStartBalance: b, positions: [], entriesToday: 0, pendingRisk: 0, working: [], firmLeverage: leverage };
}

/** Ladder housekeeping, live only, every run. Unfilled rungs of the executor's ladders are cancelled when the trade is
 * over (some rung filled, the position is gone: the stop or target hit) or when the ladder is older than its TTL. Once
 * the position is gone the ladder's leftover stops and targets go too. Your own orders are never touched.
 * "Gone" after a fill is never taken from one read: the last fill must be older than the grace period and a second
 * read of the positions must agree, or the stops stay (an empty read right after a fill is lag, not a closed trade).
 * A second read that fails agrees with nothing. The fill time is the order's own update stamp, or the time of a trade
 * that names the order (`trades`: today's, as readAccount fetched them); a market rung fills when it is created. A
 * resting rung with none of those has an unknown fill time, and then the stops and targets stay for that run. */
export async function sweepLadders(client: ProprClient, accountId: string, orders: Array<Record<string, unknown>>, positions: OpenPosition[], now: number, cfg: ExecConfig, trades: Array<Record<string, string>> = []): Promise<string[]> {
  const out: string[] = [];
  const ladders = new Map<string, Array<Record<string, unknown>>>();
  for (const o of orders) {
    if (!isLadderId(o.intentId)) continue;
    const key = ladderKey(o);
    ladders.set(key, [...(ladders.get(key) ?? []), o]);
  }
  for (const [key, list] of ladders) {
    const [, coin, side] = key.split(":") as [string, string, string];
    const hasPos = positions.some((p) => sameCoin(p.coin, coin) && p.side === side);
    const filled = list.filter((o) => isEntry(o) && (o.status === "filled" || (n(o.cumulativeQuantity) ?? 0) > 0));
    const anyFilled = filled.length > 0;
    const born = ulidTime(key.slice(0, 10));
    const ageH = (now - born) / 3_600_000;
    let gone = !hasPos;
    if (anyFilled && gone) {
      // Propr documents no fill time on an order. An order's createdAt is not one: a resting rung fills long after it.
      const time = (v: unknown) => {
        const t = Date.parse(String(v ?? ""));
        return Number.isFinite(t) ? t : null;
      };
      const fillTime = (o: Record<string, unknown>): number | null => {
        const own = time(o.updatedAt ?? o.filledAt);
        if (own != null) return own;
        const traded = trades.filter((t) => t.orderId != null && t.orderId === o.orderId).map((t) => time(t.executedAt ?? t.createdAt)).filter((t): t is number => t != null);
        if (traded.length) return Math.max(...traded);
        // A market rung fills as it is created: by its own stamp, else no later than the end of the ladder's id bucket.
        return o.type === "market" ? (time(o.createdAt) ?? born + LADDER_ID_BUCKET_MS) : null;
      };
      const fills = filled.map(fillTime);
      if (fills.some((t) => t == null)) {
        gone = false;
        if (list.some((o) => isOpen(o) && !isEntry(o))) out.push(`${coin}: stops and targets kept, a filled rung carries no fill time, so a closed trade cannot be told from a lagging positions read: cancel them by hand if the trade is over`);
      } else if (now - Math.max(born, ...(fills as number[])) < cfg.ladder.closedGraceMin * 60_000) gone = false;
      else {
        const again = await settle(client.positions(accountId));
        gone = again.ok && !again.value.some((p) => livePos(p) && sameCoin(p.base || p.asset, coin) && (p.positionSide === "short" ? "short" : "long") === side);
      }
    }
    const done = anyFilled && gone;
    const stale = ageH >= cfg.ladder.ttlHours;
    if (!done && !stale) continue;
    const victims = list.filter((o) => isOpen(o) && (isEntry(o) || gone));
    if (!victims.length) continue;
    let cancelled = 0;
    for (const o of victims) {
      const r = await settle(client.cancelOrder(accountId, String(o.orderId)));
      if (r.ok) cancelled++;
      else out.push(`could not cancel a ${coin} ${String(o.type)} order (${scrub(r.error)})`);
    }
    out.push(`${coin}: ${cancelled} resting order${cancelled === 1 ? "" : "s"} cancelled, ${done ? "the trade is closed" : `the ladder is ${ageH.toFixed(1)}h old`}`);
  }
  return out;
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

export type LadderRequest = { orderGroupId: string; orders: ProprOrderRequest[] };

/** One request per rung (Propr takes one entry per request): the entry plus a reduce-only stop and take-profit for that
 * rung's quantity, in one orderGroupId, so each rung is protected the moment it fills. All rungs share the stop and
 * target. The first rung is a market order (unless turned off), the rest are resting limits. */
export function ladderRequests(plan: OrderPlan, accountId: string, seed: string, ladderTimeMs: number): LadderRequest[] {
  const long = plan.side === "long";
  return plan.rungs.map((r, i) => {
    const common = { accountId, exchange: "hyperliquid" as const, positionSide: plan.side, productType: "perp" as const, asset: plan.coin, base: plan.coin, quote: "USDC" as const, quantity: String(r.qty), closePosition: false };
    const entry: ProprOrderRequest = r.market
      ? { ...common, intentId: ladderId(ladderTimeMs, seed, i, "entry"), type: "market", side: long ? "buy" : "sell", timeInForce: "IOC", reduceOnly: false }
      : { ...common, intentId: ladderId(ladderTimeMs, seed, i, "entry"), type: "limit", side: long ? "buy" : "sell", timeInForce: "GTC", price: String(r.px), reduceOnly: false };
    return {
      orderGroupId: ladderId(ladderTimeMs, seed, i, "group"),
      orders: [
        entry,
        { ...common, intentId: ladderId(ladderTimeMs, seed, i, "stop"), type: "stop_market", side: long ? "sell" : "buy", timeInForce: "GTC", triggerPrice: String(plan.stop), reduceOnly: true },
        { ...common, intentId: ladderId(ladderTimeMs, seed, i, "tp"), type: "take_profit_market", side: long ? "sell" : "buy", timeInForce: "GTC", triggerPrice: String(plan.target), reduceOnly: true },
      ],
    };
  });
}

const BAD = ["rejected", "cancelled", "expired"];

async function placeLive(client: ProprClient, a: AccountSnapshot, plan: OrderPlan, reqs: LadderRequest[]): Promise<Pick<Decision, "status" | "reasons" | "result">> {
  const accountId = a.accountId!;
  // Margin: cross, with Propr's leverage setting at the level the plan chose from its conviction (never under what the
  // whole ladder needs). On cross margin the setting only decides how much margin the position locks; what keeps it far
  // from liquidation is its size against the account, which the risk sizing keeps small.
  const want = plan.proprLeverage;
  const mc = await client.marginConfig(accountId, plan.coin);
  if (n(mc.leverage) !== want || mc.marginMode !== "cross") await client.setLeverage(accountId, mc.configId, plan.coin, want);

  const result: NonNullable<Decision["result"]> = [];
  const reasons: string[] = [];
  let live = 0;
  for (const [i, req] of reqs.entries()) {
    const out = await settle(submitOrders(client, accountId, req));
    if (!out.ok) {
      reasons.push(`rung ${i + 1} not sent (${scrub(out.error)})`);
      if (i === 0) return { status: "failed", reasons, result };
      continue;
    }
    if (out.value.reconciled) reasons.push(`rung ${i + 1}: the send errored but Propr has its orders (matched by id)`);
    const byIntent = new Map(out.value.rows.map((o) => [String(o.intentId), o]));
    const rows = req.orders.map((o) => {
      const r = byIntent.get(o.intentId);
      return { type: `${o.type} ${i + 1}`, orderId: r?.orderId as string | undefined, status: r?.status as string | undefined };
    });
    result.push(...rows);
    const [entry, stop, tp] = rows;
    if (!entry?.status || BAD.includes(entry.status)) {
      reasons.push(`rung ${i + 1} entry ${entry?.status ?? "not answered"}`);
      if (i === 0) return { status: "failed", reasons, result };
      continue;
    }
    if (!stop?.status || BAD.includes(stop.status)) {
      if (req.orders[0]!.type === "market") {
        // A filled rung without its stop is never left open: close the position at market straight away.
        const close: ProprOrderRequest = { ...req.orders[0]!, intentId: ladderId(Date.now(), req.orderGroupId, i, "entry"), side: plan.side === "long" ? "sell" : "buy", reduceOnly: true, closePosition: true };
        const c = await settle(submitOrders(client, accountId, { orders: [close] }));
        reasons.push(c.ok ? "stop was refused, position closed at market" : `stop was refused and the emergency close failed (${c.error}): CLOSE ${plan.coin} BY HAND`);
        return { status: "failed", reasons, result };
      }
      // A resting rung whose stop was refused is pulled before it can fill.
      const c = entry.orderId ? await settle(client.cancelOrder(accountId, entry.orderId)) : null;
      reasons.push(`rung ${i + 1} stop refused, ${c?.ok ? "its entry was cancelled" : `its entry could not be cancelled: CANCEL THE ${plan.coin} LIMIT AT ${plan.rungs[i]!.px} BY HAND`}`);
      continue;
    }
    if (!tp?.status || BAD.includes(tp.status)) reasons.push(`rung ${i + 1} take-profit refused; its stop is in place`);
    live++;
  }
  if (live < reqs.length) reasons.push(`${live} of ${reqs.length} rungs working`);
  return { status: "placed", reasons, result };
}

/** The ladder every idea would get, filtered or not, with every reason it wouldn't be sent. Pure: sends nothing. */
export function previewPlans(report: ExecReport, screened: Array<{ i: Report["ideas"][number]; why: string[] }>, account: AccountSnapshot, mids: Record<string, number>, cfg: ExecConfig): Decision[] {
  return screened.map(({ i, why }) => {
    const d: Decision = { coin: i.coin, side: i.side, setup: i.setup, status: "skipped", reasons: [...why], auto: !why.length };
    const sz = report.sizeDecimals?.[i.coin];
    const f = report.features[i.coin];
    if (sz == null || !f) {
      d.reasons.push("size decimals unknown for the coin");
      return d;
    }
    const { plan, reasons } = planOrder({ idea: i, features: f, livePx: mids[i.coin] ?? NaN, szDecimals: sz, account, cfg });
    d.plan = plan;
    d.reasons.push(...reasons, ...accountReasons(account, cfg));
    d.reasons = [...new Set(d.reasons)];
    if (plan && !d.reasons.length) d.status = "would_place";
    return d;
  });
}

/** What the executor reads from a scan report. */
export type ExecReport = Pick<Report, "ideas" | "features" | "sizeDecimals">;

type ExecutorOpts = {
  report: ExecReport;
  env: Env;
  fetch?: Fetch;
  now?: number;
  cfg?: ExecConfig;
  /** Where a live order goes in approval mode (the desk's queue). Without it, approval mode sends nothing (fail closed). */
  propose?: (x: ProposalInput, now: number) => Promise<{ id: string; existing: boolean; expires: string }>;
  /** Set by the owner's approval of a proposal for this account: send without proposing again. Any other account is refused. */
  approved?: { accountId: string };
  /** The desk's store: his journal limits are read from it before every entry (src/orders/gateway.ts). A live run
   * without it sends nothing. */
  kv?: Kv;
};

/** A live run holds the account's lock (src/exec/lock.ts) from its account read to its last order, like every
 * order-changing agent call. With the store it holds the lease too, so the scan in another process takes its turn. */
export function runExecutor(opts: ExecutorOpts): Promise<ExecutionReport> {
  return resolveMode(opts.env).mode === "live" ? accountLock(opts.env, () => execute(opts), { kv: opts.kv }) : execute(opts);
}

async function execute(opts: ExecutorOpts): Promise<ExecutionReport> {
  const env = opts.env;
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now();
  const cfg = opts.cfg ?? execConfigFromEnv(env);
  const { mode, reason } = resolveMode(env);
  const rep: ExecutionReport = { mode, modeReason: reason, at: new Date(now).toISOString(), decisions: [] };

  const screened = opts.report.ideas.map((i) => ({ i, why: longShotReasons(i, opts.report.features[i.coin], cfg) }));
  const shots = screened.filter((x) => !x.why.length).map((x) => x.i);
  for (const x of screened) if (x.why.length) rep.decisions.push({ coin: x.i.coin, side: x.i.side, setup: x.i.setup, status: "skipped", reasons: x.why });
  if (mode === "killed") {
    for (const i of shots) rep.decisions.push({ coin: i.coin, side: i.side, setup: i.setup, status: "skipped", reasons: ["kill switch on"] });
    return rep;
  }
  // Live runs always look at the account, to tidy up resting ladder rungs; a dry run only does when there's an idea
  // (any idea, so every one gets a preview).
  if (!opts.report.ideas.length && mode !== "live") return rep;

  let base: string;
  try {
    base = proprBaseUrl(env.PROPR_API_URL);
  } catch (e) {
    rep.halted = e instanceof Error ? e.message : String(e);
    return rep;
  }
  const key = env.PROPR_API_KEY?.trim() ?? "";
  const client = key ? new ProprClient(key, base, f) : null;

  let account: AccountSnapshot;
  /** The account's trades back to the week's start, for the journal limits (week stop, recent losses). */
  let trades: Array<Record<string, unknown>> = [];
  /** Every intentId the account's orders already carry, whatever their status. */
  const sentIds = new Set<string>();
  try {
    if (mode === "live") {
      const [h, s] = await Promise.all([client!.health(), client!.healthServices()]);
      if (h.status !== "OK" || s.core !== "OK") throw new Error(`Propr health ${h.status}/${s.core}`);
    }
    const lev = await firmLeverage(base, f, cfg);
    if (client) {
      const read = await readAccount(client, env, now, lev, limitTradesSince(now));
      const { orders, trades: t0, ...snap } = read;
      account = snap;
      trades = t0;
      let seen = orders;
      if (mode === "live") {
        rep.sweep = await sweepLadders(client, snap.accountId!, orders, snap.positions, now, cfg, t0);
        if (rep.sweep.length) {
          const again = await readAccount(client, env, now, lev, limitTradesSince(now));
          const { orders: reread, trades: t1, ...fresh } = again;
          account = fresh;
          seen = reread;
          trades = t1;
        }
      }
      for (const o of seen) if (typeof o.intentId === "string") sentIds.add(o.intentId);
    } else account = simulatedAccount(env, lev);
  } catch (e) {
    rep.halted = scrub(`account not readable, nothing sent: ${e instanceof ProprError || e instanceof Error ? e.message : String(e)}`);
    return rep;
  }
  rep.account = {
    source: account.source,
    startingBalance: account.startingBalance,
    balance: account.balance,
    equity: account.equity,
    dayStartBalance: account.dayStartBalance,
    dailyFloor: Math.round(dailyFloor(account, cfg) * 100) / 100,
    drawdownFloor: Math.round(drawdownFloor(account, cfg) * 100) / 100,
    openPositions: account.positions.length,
    entriesToday: account.entriesToday,
  };
  if (mode === "live") rep.tradeMode = opts.approved ? "approved" : await proprTradeMode(opts.kv, account.accountId);
  if (!opts.report.ideas.length) return rep;

  const mids = await settle(hlMids(f));
  if (!mids.ok) {
    if (shots.length) rep.halted = `no live Hyperliquid price (${mids.error}), nothing sent`;
    return rep;
  }
  rep.previews = previewPlans(opts.report, screened, account, mids.value, cfg);
  if (!shots.length) return rep;

  // His journal limits (src/orders/gateway.ts), read once for the run. Live needs them; a dry run checks when it can.
  const limits = opts.kv ? await settle(readLimits(opts.kv, account.accountId, now)) : null;
  const tradeView = fromTrades(trades, account.balance, now);
  let sent = 0;
  for (const idea of shots) {
    const d: Decision = { coin: idea.coin, side: idea.side, setup: idea.setup, status: "skipped", reasons: [] };
    rep.decisions.push(d);
    const acctWhy = accountReasons(account, cfg);
    if (account.pendingRisk === Infinity) acctWhy.push("a resting ladder rung has no stop");
    if (sent >= cfg.filter.maxPerRun) acctWhy.push(`run cap of ${cfg.filter.maxPerRun} order reached`);
    if (acctWhy.length) {
      d.reasons = acctWhy;
      continue;
    }
    const sz = opts.report.sizeDecimals?.[idea.coin];
    if (sz == null || !opts.report.features[idea.coin]) {
      d.reasons = ["size decimals unknown for the coin"];
      continue;
    }
    const { plan, reasons } = planOrder({ idea, features: opts.report.features[idea.coin]!, livePx: mids.value[idea.coin] ?? NaN, szDecimals: sz, account, cfg });
    d.plan = plan;
    if (reasons.length || !plan) {
      d.reasons = reasons;
      continue;
    }
    const limitWhy: string[] = [];
    if (!limits) {
      if (mode === "live") limitWhy.push("journal limits need the desk's store on this run: nothing sent");
    } else if (!limits.ok) limitWhy.push(`journal limits not readable (${scrub(limits.error)}): nothing sent`);
    else {
      const acct = { start: account.startingBalance, balance: account.balance, equity: account.equity, dayStart: account.dayStartBalance, openRiskUsd: openRisk(account) + account.pendingRisk, ...tradeView };
      limitWhy.push(...entryLimitReasons(acct, { coin: plan.coin, riskUsd: plan.riskUsd, rr: [plan.rrAvg] }, limits.value.limits, limits.value.guard, now));
    }
    if (limitWhy.length) {
      d.reasons = limitWhy;
      continue;
    }
    // Ids from what the trade is (account, coin, side, setup) and the time bucket, not from this run's clock or the
    // report's timestamp: a re-run inside the bucket builds the same intentIds. What Propr does with a repeated
    // intentId is not relied on: an idea whose ids the account already carries, in any status, is not sent again
    // (its ladder was sent in this slot, even if it has since filled and closed).
    const seed = `${account.accountId ?? "sim"}:${idea.coin}:${idea.side}:${idea.setup}`;
    const reqs = ladderRequests(plan, account.accountId ?? "<your account id>", seed, idBucket(now, LADDER_ID_BUCKET_MS));
    d.request = reqs;
    if (reqs.some((r) => r.orders.some((o) => sentIds.has(o.intentId)))) {
      d.reasons = [`already sent in this slot: the account carries this ladder's order ids (${idea.coin} ${idea.side} ${idea.setup}, one per ${LADDER_ID_BUCKET_MS / 60_000} minutes)`];
      continue;
    }
    if (mode !== "live") {
      d.status = "would_place";
    } else if (opts.approved && opts.approved.accountId !== account.accountId) {
      d.reasons = ["approved for another Propr account than the one the server trades now"];
      continue;
    } else if (!opts.approved && rep.tradeMode !== "auto") {
      // Approval mode: the order waits on the desk for the owner. Approving runs every guard again at the live price.
      if (!opts.propose) {
        d.reasons = ["approval mode and no approval queue on this run: nothing sent"];
        continue;
      }
      try {
        const p = await opts.propose({ accountId: account.accountId!, idea, features: opts.report.features[idea.coin]!, szDecimals: sz, plan, ttlMs: proposalTtlMs(cfg) }, now);
        if (p.existing) {
          d.reasons = [`already awaiting approval on the desk (until ${p.expires})`];
          continue;
        }
        d.status = "proposed";
        d.reasons = [`awaiting approval on the desk until ${p.expires}`];
      } catch (e) {
        d.status = "failed";
        d.reasons = [`not proposed, nothing sent: ${scrub(e instanceof Error ? e.message : String(e))}`];
        continue;
      }
    } else {
      try {
        Object.assign(d, await placeLive(client!, account, plan, reqs));
      } catch (e) {
        d.status = "failed";
        d.reasons = [scrub(e instanceof Error ? e.message : String(e))];
      }
    }
    if (d.status === "placed" || d.status === "would_place" || d.status === "proposed") {
      sent++;
      const first = plan.rungs[0]!;
      const restRisk = plan.rungs.slice(1).reduce((s, r) => s + r.qty * Math.abs(r.px - plan.stop), 0);
      account = {
        ...account,
        entriesToday: account.entriesToday + 1,
        pendingRisk: account.pendingRisk + restRisk,
        working: [...account.working, plan.coin],
        positions: [...account.positions, { coin: plan.coin, side: plan.side, qty: first.qty, entry: first.px, mark: first.px, stop: plan.stop }],
      };
    }
  }
  return rep;
}
