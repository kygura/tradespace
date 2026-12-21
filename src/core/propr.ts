// Propr for agents: account, positions and orders (trade:read), and ladders, cancels and closes (trade:execute), all
// behind the guards in src/core/risk.ts. Built on the repo's Propr REST client (src/exec/propr.ts, a port of Propr's
// copy-and-paste TypeScript SDK) and the executor's account reader, so both see the account the same way.
//
// The Propr key stays in the server's environment. It is only ever sent to Propr, and every message is scrubbed.
// Agent orders carry the tag "AGT" in their intentId (the executor's own carry "PRX"), so neither touches the other's.
//
// Trade mode (src/engine/modes.ts, per account, kv desk:modes): a live ladder is sent only when the account is in auto.
// Otherwise (approve or dry, the default) it passes every check, then waits in the desk's approval queue and nothing is sent;
// the owner's approval runs it through this same path again (approveAgentLadder) at the live price, under the lock.
import { accountsSource, type AccountsRead } from "../desk/accounts.ts";
import { proprReader } from "../desk/propr-accounts.ts";
import type { DeskAccount } from "../desk/types.ts";
import { proprTradeMode } from "../engine/modes.ts";
import { AGENT_SETUP, ProposalStore, proposalTtlMs, type AgentProposal, type Proposal } from "../exec/approvals.ts";
import { DEFAULT_EXEC } from "../exec/config.ts";
import { firmLeverage, readAccount, simulatedAccount } from "../exec/execute.ts";
import { accountReasons, floorQty } from "../exec/guards.ts";
import { accountLock, LockBusy } from "../exec/lock.ts";
import { OPEN_ORDER_STATUSES, ProprClient, proprBaseUrl, scrub, type ProprOrderRequest } from "../exec/propr.ts";
import { executionItems } from "../exec/format.ts";
import type { AccountSnapshot, Decision, ExecutionReport } from "../exec/types.ts";
import { AGENT_ID_BUCKET_MS, AGENT_TAG, idBucket, isAgentId, ulid } from "../exec/ulid.ts";
import { fetchDeskSettings, mergeSettings } from "../feed.ts";
import { settle, type Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { appendItems } from "../watch/queue.ts";
import { hlContexts } from "../sources/hyperliquid.ts";
import { entryLimitReasons, fromTrades, limitTradesSince, readLimits, submitOrders } from "../orders/gateway.ts";
import { reduceStateReasons, stateOf, switchesFromEnv } from "../orders/state.ts";
import type { AgentJournal } from "./journal.ts";
import {
  InputError,
  dailyFloor,
  drawdownFloor,
  killSwitchReasons,
  localDay,
  localHHMM,
  orderTypeReasons,
  parseDryRun,
  parseLadderInput,
  pastSessionEnd,
  planLadder,
  riskConfigFromEnv,
  sessionReasons,
  type LadderInput,
  type LadderPlan,
  type RiskAccount,
  type RiskConfig,
} from "./risk.ts";

type Env = Record<string, string | undefined>;
export type Caller = { keyId: string; name: string };
export type TradeCtx = {
  env: Env;
  kv: Kv;
  journal: AgentJournal;
  fetch?: Fetch;
  now?: () => number;
  caller: Caller;
  /** The desk's account list, when the caller has one (tests, the engine). Left out, it is read from Propr's API per call. */
  accounts?: () => Promise<AccountsRead>;
  /** Pins the mode for this one run (the desk's setups inbox decides per send); left out, the account's stored mode applies. */
  tradeMode?: "approval" | "auto";
};

/** A refusal the caller can fix (409 over REST): kill switch, session end, missing key... */
export class Refused extends Error {}

/** The account lock (src/exec/lock.ts), across processes through the store. An entry that finds the account busy
 * elsewhere is refused with nothing sent; a cancel, close or sweep goes ahead (it cannot add exposure). */
const entryLock = <T>(ctx: TradeCtx, fn: () => Promise<T>) =>
  accountLock(ctx.env, fn, { kv: ctx.kv }).catch((e) => {
    throw e instanceof LockBusy ? new Refused(e.message) : e;
  });
const reduceLock = <T>(ctx: TradeCtx, fn: () => Promise<T>, accountId?: string) => accountLock(ctx.env, fn, { kv: ctx.kv, reduce: true, accountId });

const n = (x: unknown): number | null => {
  const v = typeof x === "string" ? Number(x) : typeof x === "number" ? x : NaN;
  return Number.isFinite(v) ? v : null;
};
const isOpen = (o: Record<string, unknown>) => OPEN_ORDER_STATUSES.includes(String(o.status));
const isEntry = (o: Record<string, unknown>) => (o.type === "market" || o.type === "limit") && o.reduceOnly !== true;
const coinOf = (o: Record<string, unknown>) => String(o.base ?? o.asset ?? "").toUpperCase();

// ---------- ids ----------

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export { AGENT_TAG, isAgentId };
/** ULIDs for agent orders, with "AGT" and the rung after the timestamp. The same `timeMs` and seed give the same id:
 * callers pass the minute bucket and the trade's identity, so the same ladder or close sent again within the clock
 * minute carries the same ids. A ladder whose ids the account already carries is refused before anything is sent. */
export function agentId(timeMs: number, seed: string, rung: number, role: string): string {
  const base = ulid(timeMs, `${seed}:${rung}:${role}`);
  return base.slice(0, 10) + AGENT_TAG + ALPHABET[rung % 32] + base.slice(14);
}

// ---------- reading ----------

type Conn = { base: string; client: ProprClient | null };

/** The server's env with the desk's saved settings on top, exactly as the scan's executor gets it (src/feed.ts): the
 * desk's pause is PROPR_KILL here too, and its entries-a-day cap applies. The desk can never set the live flag, the
 * key or the account. An unreadable store throws: no new entry is planned or sent without knowing whether the desk is
 * paused. Only entries read it: a cancel, a close and the session sweep run on the server's env alone, since nothing
 * the desk can set (the pause, the executor's sizes and caps) applies to pulling orders or flattening. */
async function withDesk(ctx: TradeCtx): Promise<TradeCtx> {
  const desk = await fetchDeskSettings(ctx.kv);
  if (!desk.readable) throw new Error(`desk ${desk.note}: no new entry without knowing whether the desk is paused`);
  return { ...ctx, env: mergeSettings(ctx.env, desk.env) };
}

/** Live calls trade the account named on the server, never "the first active one" (the executor's rule too). */
const accountIdReasons = (env: Env) => (env.PROPR_ACCOUNT_ID?.trim() ? [] : ["live orders need PROPR_ACCOUNT_ID on the server"]);

function connect(env: Env, f: Fetch): Conn {
  let base: string;
  try {
    base = proprBaseUrl(env.PROPR_API_URL);
  } catch (e) {
    throw new Refused((e as Error).message);
  }
  const key = env.PROPR_API_KEY?.trim();
  return { base, client: key ? new ProprClient(key, base, f) : null };
}

// ---------- which account ----------

/** Every active Propr account the desk lists (src/desk/accounts.ts: Propr's own API, read now), and the read itself. */
async function activeProprAccounts(ctx: TradeCtx): Promise<{ list: DeskAccount[]; read: AccountsRead }> {
  const source = ctx.accounts ?? accountsSource(ctx.env, { reader: proprReader(ctx.env, ctx.fetch ?? fetch), ttlMs: 0, now: ctx.now });
  const read = await source();
  const list = read.accounts.filter((a) => a.platform === "propr" && a.proprAccountId && a.enabled && a.status === "active");
  // A list that is empty because Propr could not be read is an error, not "no account".
  if (!list.length && read.error) throw new Error(scrub(`Propr accounts not readable: ${read.error}`));
  return { list, read };
}

const accountLine = (a: DeskAccount) => `${a.id} (${a.proprAccountId})`;

/** The account a call names (a desk id such as propr-nung1btt, or the full Propr id), or the only active one when none is
 * named and exactly one is active. Never a guess: several active and none named is a refusal that names them. */
function pickAccount(list: DeskAccount[], read: AccountsRead, wanted: string | undefined, what: string): DeskAccount {
  const w = wanted?.trim();
  if (w) {
    const hit = list.find((a) => a.id.toLowerCase() === w.toLowerCase() || a.proprAccountId === w);
    if (hit) return hit;
    const known = read.manual.find((m) => m.id.toLowerCase() === w.toLowerCase());
    const why = known && known.status !== "active" ? `is ${known.status}` : "is not an active Propr account";
    throw new Refused(`account "${w}" ${why}: ${list.length ? `choose one of ${list.map(accountLine).join(", ")}` : "no Propr account is active"}`);
  }
  if (list.length === 1) return list[0]!;
  if (!list.length) throw new Refused("no active Propr account");
  throw new Refused(`${what} needs \`account\`: ${list.length} Propr accounts are active (${list.map(accountLine).join(", ")})`);
}

const accountArg = (v: unknown): string | undefined => {
  if (v == null || v === "") return undefined;
  if (typeof v !== "string") throw new InputError("account: a desk account id such as propr-nung1btt");
  return v.trim() || undefined;
};

/** The context for one account: its own Propr id where the readers look for the server's (PROPR_ACCOUNT_ID). The env's
 * PROPR_STARTING_BALANCE is for one account only, so it is kept only when the desk has no other. */
function scoped(ctx: TradeCtx, a: DeskAccount, only: boolean): TradeCtx {
  return { ...ctx, env: { ...ctx.env, PROPR_ACCOUNT_ID: a.proprAccountId, ...(only ? {} : { PROPR_STARTING_BALANCE: undefined }) } };
}

/** A read for one account, for the one active account (top level as before, plus `accounts`), or for every active one. */
type Many<T> = Partial<T> & { source?: string; desk_account?: string; accounts?: unknown[]; note?: string };
async function readAccounts<T extends Record<string, unknown>>(ctx: TradeCtx, account: string | undefined, simulated: () => Promise<Partial<T>>, one: (c: TradeCtx, a: DeskAccount) => Promise<T>): Promise<Many<T>> {
  const conn = connect(ctx.env, ctx.fetch ?? fetch);
  if (!conn.client) {
    if (account) throw new Refused("PROPR_API_KEY is not set on the server");
    return simulated();
  }
  const { list, read } = await activeProprAccounts(ctx);
  if (account) {
    const a = pickAccount(list, read, account, "read");
    return { ...(await one(scoped(ctx, a, list.length === 1), a)), desk_account: a.id };
  }
  if (!list.length) return { source: "propr", accounts: [], note: read.notes.join("; ") || "no active Propr account" } as unknown as Many<T>;
  if (list.length === 1) {
    const a = list[0]!;
    const r = await one(scoped(ctx, a, true), a);
    return { ...r, desk_account: a.id, accounts: [{ desk_account: a.id, ...r }] };
  }
  const accounts = await Promise.all(
    list.map(async (a) => {
      const r = await settle(one(scoped(ctx, a, false), a));
      return r.ok ? { desk_account: a.id, ...r.value } : { desk_account: a.id, account_id: a.proprAccountId, error: scrub(r.error) };
    }),
  );
  return { source: "propr", accounts } as unknown as Many<T>;
}

type Snapshot = AccountSnapshot & { orders: Array<Record<string, unknown>>; trades: Array<Record<string, unknown>> };

async function snapshot(ctx: TradeCtx, conn: Conn, now: number): Promise<Snapshot> {
  const f = ctx.fetch ?? fetch;
  const lev = await firmLeverage(conn.base, f, DEFAULT_EXEC);
  if (!conn.client) return { ...simulatedAccount(ctx.env, lev), orders: [], trades: [] };
  try {
    // Trades back to the week's start: the journal limits (week stop, recent losses) read them.
    return await readAccount(conn.client, ctx.env, now, lev, limitTradesSince(now));
  } catch (e) {
    throw new Error(scrub(`Propr account not readable: ${e instanceof Error ? e.message : String(e)}`));
  }
}

/** What every resting entry would lose at the stop in its own group if all filled. Infinity when one has none. */
export function pendingEntryRisk(orders: Array<Record<string, unknown>>): number {
  let total = 0;
  for (const e of orders.filter((o) => isEntry(o) && isOpen(o))) {
    const stop = orders.find((o) => o.orderGroupId && o.orderGroupId === e.orderGroupId && (o.type === "stop_market" || o.type === "stop_limit") && isOpen(o));
    const px = n(e.price);
    const trig = n(stop?.triggerPrice);
    if (px == null || trig == null) return Infinity;
    const left = Math.abs(n(e.quantity) ?? 0) - Math.abs(n(e.cumulativeQuantity) ?? 0);
    total += Math.max(0, left) * Math.abs(px - trig);
  }
  return total;
}

function openRisk(s: AccountSnapshot): number {
  let total = 0;
  for (const p of s.positions) {
    if (p.stop == null) return Infinity;
    total += Math.max(0, p.side === "long" ? p.mark - p.stop : p.stop - p.mark) * p.qty;
  }
  return total;
}

const riskAccount = (s: Snapshot): RiskAccount => ({ equity: s.equity, balance: s.balance, startingBalance: s.startingBalance, dayStartBalance: s.dayStartBalance, openRiskUsd: openRisk(s), pendingRiskUsd: pendingEntryRisk(s.orders), positions: s.positions, working: s.working });

const money = (x: number) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);

/** Balance, equity, room to the prop rules, open risk, and the server's limits. */
export async function proprAccount(ctx0: TradeCtx, account?: string) {
  const which = accountArg(account);
  // A read: an unreadable settings store must not hide the account. The guards then say entries are refused.
  const desk = await settle(withDesk(ctx0));
  const ctx = desk.ok ? desk.value : ctx0;
  return readAccounts(ctx, which, () => accountView(ctx, desk.ok), (c) => accountView(c, desk.ok));
}

async function accountView(ctx: TradeCtx, deskOk: boolean) {
  const now = ctx.now?.() ?? Date.now();
  const cfg = riskConfigFromEnv(ctx.env);
  const conn = connect(ctx.env, ctx.fetch ?? fetch);
  const s = await snapshot(ctx, conn, now);
  const a = riskAccount(s);
  const dFloor = dailyFloor(a, cfg);
  const fFloor = drawdownFloor(a, cfg);
  return {
    source: s.source,
    account_id: s.accountId,
    starting_balance: money(s.startingBalance),
    balance: money(s.balance),
    equity: money(s.equity),
    day_start_balance: money(s.dayStartBalance),
    daily_loss: { limit_pct: cfg.dailyLossPct, floor: money(dFloor), used_usd: money(Math.max(0, s.dayStartBalance - s.equity)), room_usd: money(s.equity - dFloor) },
    max_drawdown: { limit_pct: cfg.maxDrawdownPct, floor: money(fFloor), drawdown_usd: money(Math.max(0, s.startingBalance - s.equity)), room_usd: money(s.equity - fFloor) },
    open_risk_usd: money(a.openRiskUsd),
    pending_entry_risk_usd: money(a.pendingRiskUsd),
    unprotected: s.positions.filter((p) => p.stop == null).map((p) => p.coin),
    open_positions: s.positions.length,
    resting_entries: s.orders.filter((o) => isEntry(o) && isOpen(o)).length,
    guards: { ...guardView(cfg, now), ...(deskOk ? {} : { live_orders_allowed: false, desk_settings: "unreadable: new entries are refused until the store answers" }) },
  };
}

function guardView(cfg: RiskConfig, now: number) {
  return {
    max_risk_pct: cfg.maxRiskPct,
    max_leverage: cfg.maxLeverage,
    rule_buffer_pct: cfg.ruleBufferPct,
    session_end: cfg.sessionEnd ? `${cfg.sessionEnd} ${cfg.timeZone}` : null,
    local_time: `${localHHMM(now, cfg.timeZone)} ${cfg.timeZone}`,
    session_closed: pastSessionEnd(now, cfg),
    trading_state: stateOf(cfg),
    trading_enabled: cfg.tradingEnabled,
    kill_switch: cfg.killed,
    live_orders_allowed: cfg.tradingEnabled && !cfg.killed,
    max_entries_per_day: cfg.exec.risk.maxEntriesPerDay,
    max_open_positions: cfg.exec.risk.maxOpenPositions,
  };
}

export async function proprPositions(ctx: TradeCtx, account?: string) {
  return readAccounts(ctx, accountArg(account), async () => ({ source: "simulated", positions: [] }), positionsView);
}

async function positionsView(ctx: TradeCtx) {
  const conn = connect(ctx.env, ctx.fetch ?? fetch);
  if (!conn.client) return { source: "simulated", positions: [] };
  const s = await snapshot(ctx, conn, ctx.now?.() ?? Date.now());
  const raw = await conn.client.positions(s.accountId!);
  const live = raw.filter((p) => (n(p.quantity) ?? 0) !== 0 && p.status !== "closed");
  return {
    source: "propr",
    positions: live.map((p) => {
      const coin = String(p.base || p.asset || "?").toUpperCase();
      const side = p.positionSide === "short" ? "short" : "long";
      const mine = s.orders.filter((o) => o.reduceOnly === true && isOpen(o) && coinOf(o) === coin && o.positionSide === side);
      return {
        position_id: p.positionId,
        symbol: coin,
        side,
        qty: n(p.quantity),
        entry: n(p.entryPrice),
        mark: n(p.markPrice),
        unrealized_pnl: n(p.unrealizedPnl),
        liquidation: n(p.liquidationPrice),
        leverage: n(p.leverage),
        stop: s.positions.find((x) => x.coin === coin && x.side === side)?.stop ?? null,
        stops: mine.filter((o) => String(o.type).startsWith("stop")).map((o) => ({ trigger: n(o.triggerPrice), qty: n(o.quantity) })),
        targets: mine.filter((o) => String(o.type).startsWith("take_profit")).map((o) => ({ trigger: n(o.triggerPrice), qty: n(o.quantity) })),
        opened: p.createdAt ?? null,
      };
    }),
  };
}

const orderView = (o: Record<string, unknown>) => ({
  order_id: o.orderId,
  group_id: o.orderGroupId ?? null,
  symbol: coinOf(o),
  type: o.type,
  side: o.side,
  position_side: o.positionSide,
  qty: n(o.quantity),
  filled: n(o.cumulativeQuantity),
  price: n(o.price),
  trigger: n(o.triggerPrice),
  reduce_only: o.reduceOnly === true,
  status: o.status,
  agent: isAgentId(o.intentId),
  created: o.createdAt ?? null,
});

export async function proprOrders(ctx: TradeCtx, symbol?: string | null, account?: string) {
  const coin = symbol?.trim().toUpperCase() || null;
  return readAccounts(ctx, accountArg(account), async () => ({ source: "simulated", orders: [] }), async (c) => {
    const s = await snapshot(c, connect(c.env, c.fetch ?? fetch), c.now?.() ?? Date.now());
    return { source: "propr", orders: s.orders.filter((o) => isOpen(o) && (!coin || coinOf(o) === coin)).map(orderView) };
  });
}

// ---------- the ladder ----------

export type RungRequest = { orderGroupId: string; orders: ProprOrderRequest[] };

/** One request per rung (Propr takes one entry per request): a post-only limit entry, a reduce-only stop at market for
 * the rung's size and a reduce-only take-profit per target, all in one group, so each rung is protected once filled. */
export function ladderRequests(plan: LadderPlan, accountId: string, seed: string, now: number, szDecimals: number): RungRequest[] {
  const long = plan.side === "long";
  const exit = long ? "sell" : "buy";
  return plan.rungs.map((r, i) => {
    const common = { accountId, exchange: "hyperliquid" as const, positionSide: plan.side, productType: "perp" as const, asset: plan.symbol, base: plan.symbol, quote: "USDC" as const, closePosition: false };
    const orders: ProprOrderRequest[] = [
      { ...common, intentId: agentId(now, seed, i, "entry"), type: "limit", side: long ? "buy" : "sell", timeInForce: "GTX", price: String(r.px), quantity: String(r.qty), reduceOnly: false },
      { ...common, intentId: agentId(now, seed, i, "stop"), type: "stop_market", side: exit, timeInForce: "GTC", triggerPrice: String(plan.stop), quantity: String(r.qty), reduceOnly: true },
    ];
    const k = plan.targets.length;
    let left = r.qty;
    plan.targets.forEach((t, j) => {
      const q = j === k - 1 ? floorQty(left, szDecimals) : floorQty(r.qty / k, szDecimals);
      left -= q;
      orders.push({ ...common, intentId: agentId(now, seed, i, `tp${j}`), type: "take_profit_market", side: exit, timeInForce: "GTC", triggerPrice: String(t), quantity: String(q), reduceOnly: true });
    });
    return { orderGroupId: agentId(now, seed, i, "group"), orders };
  });
}

/** Take-profit slices too small for Hyperliquid's order minimum. */
function splitReasons(reqs: RungRequest[], minUsd: number): string[] {
  for (const r of reqs)
    for (const o of r.orders)
      if (o.type === "take_profit_market" && Number(o.quantity) * Number(o.triggerPrice) < minUsd) return [`each rung is too small to split across ${r.orders.length - 2} targets (a slice is under $${minUsd}): fewer targets or orders`];
  return [];
}

export type LadderResult = {
  /** "proposed": live in approval mode; it waits on the desk for the owner and nothing was sent (HTTP 202). */
  status: "dry_run" | "refused" | "placed" | "partial" | "failed" | "proposed";
  /** Proposed only: the queue item the owner approves or rejects, when it lapses, and whether it was already waiting. */
  proposalId?: string;
  expiresAt?: string;
  existing?: boolean;
  mode: "dry_run" | "live";
  reasons: string[];
  account: { source: string; equity: number | null; balance: number | null };
  market: { symbol: string; mid: number | null; sz_decimals: number | null };
  plan: LadderPlan | null;
  requests?: RungRequest[];
  result?: Array<{ rung: number; role: string; order_id?: string; status?: string; error?: string }>;
  /** Every order Propr accepted (entries, stops, targets), so the audit row and the caller have them even when the
   * rest of the answer is cut or the journal write failed. */
  order_ids?: string[];
  journal_entry_id?: string;
  /** Set when the orders went out but the trade_review draft could not be written. The orders stand: do not retry. */
  journal_error?: string;
};

async function market(symbol: string, f: Fetch): Promise<{ mid: number | null; szDecimals: number | null; maxLeverage: number | null }> {
  const r = await settle(hlContexts(f));
  if (!r.ok) throw new Error(`Hyperliquid market data not readable (${r.error})`);
  const c = r.value.find((x) => x.coin.toUpperCase() === symbol);
  return { mid: c?.mark ?? null, szDecimals: c?.szDecimals ?? null, maxLeverage: c?.maxLeverage ?? null };
}

export async function placeLadder(ctx0: TradeCtx, raw: Record<string, unknown>): Promise<LadderResult> {
  const x: LadderInput = parseLadderInput(raw);
  const ctx = await withDesk(ctx0);
  return x.dry_run ? ladder(ctx, x) : entryLock(ctx, () => ladder(ctx, x));
}

/** The owner approved a queued agent ladder: the ladder path again, live, under the account lock, with the desk's
 * settings, the fresh account and the live price. Anything that stops it before an order goes out is a refusal. */
export async function approveAgentLadder(ctx0: TradeCtx, p: Pick<AgentProposal, "accountId" | "input">): Promise<LadderResult> {
  const x: LadderInput = { ...p.input, dry_run: false };
  const refused = (why: string): LadderResult => ({ status: "refused", mode: "live", reasons: [why], account: { source: "none", equity: null, balance: null }, market: { symbol: x.symbol, mid: null, sz_decimals: null }, plan: null });
  const desk = await settle(withDesk(ctx0));
  if (!desk.ok) return refused(`${scrub(desk.error)}: nothing sent`);
  const ctx = desk.value;
  // Every throw in ladder() comes before an order is sent (orders and cancels are settled), so it is a refusal.
  const r = await settle(entryLock(ctx, () => ladder(ctx, x, { approved: { accountId: p.accountId } })));
  return r.ok ? r.value : refused(`${scrub(r.error)}: nothing sent`);
}

/** The proposal's fate from the approval run: only "placed" and "failed" touched the account. */
export function ladderOutcome(r: LadderResult): Pick<Proposal, "status" | "reasons" | "result"> {
  const result = (r.result ?? []).map((x) => ({ type: `${x.role} ${x.rung}`, orderId: x.order_id, status: x.status ?? x.error }));
  if (r.status === "placed" || r.status === "partial") return { status: "placed", reasons: r.reasons, result };
  if (r.status === "failed") return { status: "failed", reasons: r.reasons, result };
  if (r.status === "dry_run") return { status: "refused", reasons: ["not live, nothing sent"] };
  return { status: "refused", reasons: r.reasons.length ? r.reasons : [`not sent (${r.status})`] };
}

const legsText = (x: LadderInput, p: LadderPlan) =>
  `${p.rungs.length} post-only limit${p.rungs.length === 1 ? "" : "s"} ${x.side} ${p.symbol} ${p.rungs.map((r) => `${r.qty} at ${r.px}`).join(", ")}; stop ${p.stop}${p.targets.length ? `, targets ${p.targets.join(", ")}` : ""}; risk $${p.riskUsd} (${p.riskPct}%) if all fill, ${p.leverage}x`;

/** Approval mode: the ladder, checked, goes to the desk's queue instead of Propr. No queue, no ladder (fail closed). */
async function propose(ctx: TradeCtx, x: LadderInput, plan: LadderPlan, accountId: string, cfg: RiskConfig, now: number, base: Omit<LadderResult, "status" | "reasons" | "plan">): Promise<LadderResult> {
  const added = await settle(new ProposalStore(ctx.kv).add({ source: "agent", accountId, input: x, ladder: plan, caller: ctx.caller, ttlMs: proposalTtlMs(cfg.exec) }, now));
  if (!added.ok) return { ...base, status: "refused", reasons: [`approval mode and the approval queue is unavailable (${scrub(added.error)}): nothing sent`], plan };
  const q = added.value;
  const out = (reasons: string[]): LadderResult => ({ status: "proposed", proposalId: q.id, expiresAt: q.expires, existing: q.existing, ...base, reasons, plan });
  if (q.existing) return out([`a ${x.symbol} ${x.side} agent ladder is already awaiting approval on the desk (until ${q.expires}); nothing sent. The owner rejects it before another can be proposed.`]);
  const reasons = [`awaiting approval on the desk until ${q.expires}; nothing sent`, legsText(x, plan), `from ${ctx.caller.name}: ${x.reason.slice(0, 300)}`];
  // The high order_proposed item the executor's proposals get (src/exec/format.ts): the watch wakes the routine with it.
  // Best effort: the proposal stands either way.
  const d: Decision = { coin: x.symbol, side: x.side, setup: AGENT_SETUP, status: "proposed", reasons };
  const exec: ExecutionReport = { mode: "live", modeReason: `agent ladder from ${ctx.caller.name}`, at: new Date(now).toISOString(), tradeMode: "approval", decisions: [d] };
  await settle(appendItems(ctx.kv, executionItems(exec), new Date(Math.max(now, Date.now())).toISOString()));
  return out(reasons.slice(0, 1));
}

async function ladder(ctx: TradeCtx, x: LadderInput, opts: { approved?: { accountId: string } } = {}): Promise<LadderResult> {
  const now = ctx.now?.() ?? Date.now();
  const f = ctx.fetch ?? fetch;
  const cfg = riskConfigFromEnv(ctx.env);
  const live = !x.dry_run;
  const gate = [...killSwitchReasons(cfg, live), ...sessionReasons(now, cfg)];
  const conn = connect(ctx.env, f);
  if (live && !conn.client) gate.push("live orders need PROPR_API_KEY on the server");
  if (live) gate.push(...accountIdReasons(ctx.env));
  const base: Omit<LadderResult, "status" | "reasons" | "plan"> = { mode: live ? "live" : "dry_run", account: { source: "none", equity: null, balance: null }, market: { symbol: x.symbol, mid: null, sz_decimals: null } };
  if (gate.length && (live || killSwitchReasons(cfg, false).length)) return { ...base, status: "refused", reasons: gate, plan: null };

  const [s, m] = await Promise.all([snapshot(ctx, conn, now), market(x.symbol, f)]);
  base.account = { source: s.source, equity: money(s.equity), balance: money(s.balance) };
  base.market = { symbol: x.symbol, mid: m.mid, sz_decimals: m.szDecimals };
  if (m.szDecimals == null) return { ...base, status: "refused", reasons: [...gate, `${x.symbol} is not a Hyperliquid perp`], plan: null };

  const firmMax = Math.min(s.firmLeverage.overrides[x.symbol] ?? s.firmLeverage.defaultMax, m.maxLeverage ?? 10);
  const { plan, reasons } = planLadder(x, riskAccount(s), { mid: m.mid, szDecimals: m.szDecimals, firmMaxLeverage: firmMax }, cfg);
  // The executor's account-level guards: entries a day, open positions, the daily halt, an unprotected position.
  const all = [...gate, ...reasons, ...accountReasons(s, cfg.exec)];
  const opposite = s.positions.find((p) => p.coin === x.symbol && p.side !== x.side);
  if (opposite) all.push(`a ${opposite.side} ${x.symbol} position is open: no hedging against it`);
  if (opts.approved && opts.approved.accountId !== s.accountId) all.push("approved for another Propr account than the one the server trades now");
  // His journal limits, before anything is sent (src/orders/gateway.ts). An unreadable store refuses the entry.
  if (plan) {
    const lim = await settle(readLimits(ctx.kv, s.accountId, now));
    if (!lim.ok) all.push(`journal limits not readable (${scrub(lim.error)}): no new entry`);
    else {
      const ra = riskAccount(s);
      const acct = { start: s.startingBalance, balance: s.balance, equity: s.equity, dayStart: s.dayStartBalance, openRiskUsd: ra.openRiskUsd + ra.pendingRiskUsd, ...fromTrades(s.trades, s.balance, now) };
      all.push(...entryLimitReasons(acct, { coin: x.symbol, riskUsd: plan.riskUsd, rr: plan.rr.map((r) => r.fromAvg) }, lim.value.limits, lim.value.guard, now));
    }
  }

  // The trade's identity: account, coin, side and levels. Not the caller, the reason or the clock.
  const seed = [s.accountId ?? "sim", x.symbol, x.side, x.range_low, x.range_high, x.orders, x.stop, x.targets.join("/")].join(":");
  const requests = plan ? ladderRequests(plan, s.accountId ?? "<account id>", seed, idBucket(now, AGENT_ID_BUCKET_MS), m.szDecimals) : undefined;
  if (requests) all.push(...splitReasons(requests, cfg.minOrderUsd), ...orderTypeReasons(requests.flatMap((r) => r.orders)));
  // What Propr does with a repeated intentId is not relied on: a ladder whose ids the account already carries, in any
  // status, is not sent again (it was sent this minute, even if it has since been cancelled or has filled and closed).
  const carried = new Set(s.orders.map((o) => o.intentId));
  if (requests?.some((r) => r.orders.some((o) => carried.has(o.intentId)))) all.push("already sent in this slot: the account carries this ladder's order ids (the same ladder within the clock minute)");
  const reasonsOut = [...new Set(all)];
  if (reasonsOut.length) return { ...base, status: "refused", reasons: reasonsOut, plan, requests };
  if (!live) return { ...base, status: "dry_run", reasons: [], plan, requests };
  // Approval mode (anything but "auto" stored for this account): checked, queued, not sent.
  if (!opts.approved && (ctx.tradeMode ?? (await proprTradeMode(ctx.kv, s.accountId))) !== "auto") return propose(ctx, x, plan!, s.accountId!, cfg, now, base);

  // ---- live ----
  const client = conn.client!;
  const accountId = s.accountId!;
  const [h, sv] = await Promise.all([client.health(), client.healthServices()]);
  if (h.status !== "OK" || sv.core !== "OK") return { ...base, status: "refused", reasons: [`Propr health ${h.status}/${sv.core}`], plan, requests };
  const mc = await client.marginConfig(accountId, x.symbol);
  if (n(mc.leverage) !== plan!.setLeverage || mc.marginMode !== "cross") await client.setLeverage(accountId, mc.configId, x.symbol, plan!.setLeverage);

  const result: NonNullable<LadderResult["result"]> = [];
  const notes: string[] = [];
  let working = 0;
  for (const [i, req] of requests!.entries()) {
    const out = await settle(submitOrders(client, accountId, req));
    if (!out.ok) {
      result.push({ rung: i + 1, role: "rung", error: scrub(out.error) });
      continue;
    }
    if (out.value.reconciled) notes.push(`rung ${i + 1}: the send errored but Propr has its orders (matched by id)`);
    const byIntent = new Map(out.value.rows.map((o) => [String(o.intentId), o]));
    const rows = req.orders.map((o, j) => {
      const r = byIntent.get(o.intentId);
      return { rung: i + 1, role: j === 0 ? "entry" : j === 1 ? "stop" : `target ${j - 1}`, order_id: r?.orderId as string | undefined, status: r?.status as string | undefined };
    });
    result.push(...rows);
    const [entry, stop] = rows;
    const bad = (st?: string) => !st || ["rejected", "cancelled", "expired"].includes(st);
    if (bad(entry?.status)) continue;
    if (bad(stop?.status)) {
      // A rung whose stop was refused is pulled before it can fill.
      const c = entry?.order_id ? await settle(client.cancelOrder(accountId, entry.order_id)) : null;
      notes.push(`rung ${i + 1}: stop refused, ${c?.ok ? "its entry was cancelled" : `CANCEL THE ${x.symbol} LIMIT AT ${plan!.rungs[i]!.px} BY HAND`}`);
      continue;
    }
    working++;
  }
  const status: LadderResult["status"] = working === requests!.length ? "placed" : working > 0 ? "partial" : "failed";
  if (working < requests!.length) notes.push(`${working} of ${requests!.length} rungs working`);

  let journalId: string | undefined;
  let journalError: string | undefined;
  const orderIds = result.flatMap((r) => (r.order_id ? [r.order_id] : []));
  if (working > 0) {
    const entryIds = result.filter((r) => r.role === "entry" && r.order_id).map((r) => r.order_id!);
    // The orders are already at the venue. A journal failure must not turn this into an error the caller retries
    // (a second ladder on top of the first): the placement is returned either way, with what went wrong.
    const e = await settle(
      ctx.journal.addSystemDraft({
      kind: "trade_review",
      title: `${x.symbol} ${x.side} ladder ${Math.min(...plan!.rungs.map((r) => r.px))} to ${Math.max(...plan!.rungs.map((r) => r.px))}`,
      body: reviewBody(x, plan!, result, notes, now),
      raw: x.reason,
      assets: [x.symbol],
      tags: ["agent-ladder"],
      linked_trades: entryIds,
      source: `agent:${ctx.caller.name}`,
      }),
    );
    if (e.ok) journalId = e.value.id;
    else {
      journalError = scrub(e.error);
      notes.push(`the orders are placed but the journal draft was not written (${journalError}): do not send the ladder again`);
      console.error(`agent ladder placed without a journal entry (${journalError}): orders ${orderIds.join(", ")}`);
    }
  }
  // Ids first: the audit log keeps the start of a long answer.
  return { ...base, status, reasons: notes, order_ids: orderIds, journal_entry_id: journalId, ...(journalError ? { journal_error: journalError } : {}), result, plan, requests };
}

function reviewBody(x: LadderInput, p: LadderPlan, result: NonNullable<LadderResult["result"]>, notes: string[], now: number): string {
  const rr = p.rr.length ? p.rr.map((r) => `${r.target} (${r.fromAvg}R from the average, ${r.fromWorst}R from the worst fill)`).join(", ") : "none set";
  const rows = p.rungs.map((r, i) => {
    const e = result.find((y) => y.rung === i + 1 && y.role === "entry");
    return `| ${i + 1} | ${r.px} | ${r.qty} | ${e?.status ?? e?.error ?? "?"} | ${e?.order_id ?? ""} |`;
  });
  return [
    `**Thesis.** ${x.reason}`,
    "",
    `Placed ${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC: ${p.rungs.length} post-only limits ${x.side} ${x.symbol} from ${x.range_high} to ${x.range_low}, stop ${p.stop}, targets ${rr}.`,
    `Risk $${p.riskUsd} (${p.riskPct}% of equity) if every rung fills, $${p.worstLossUsd} with fees; ${p.qty} ${x.symbol} at an average ${p.avgEntry}, ${p.leverage}x.`,
    "",
    "| rung | price | qty | status | order |",
    "|---|---|---|---|---|",
    ...rows,
    ...(notes.length ? ["", notes.join(". ") + "."] : []),
    "",
    "_Review: what happened, and was the zone right?_",
  ].join("\n");
}

// ---------- cancel and close ----------

/** The gate for a cancel or a close (src/orders/state.ts). The kill switch and the desk's pause stop new entries only:
 * the operator who halts trading must still be able to pull resting orders and flatten. Live needs TRADING_ENABLED=true
 * and the key; otherwise it is a dry run and nothing reaches the firm. The account is named by the call (or is the only
 * active one): resolveReduce. */
const liveGate = (ctx: TradeCtx, dry: boolean) => {
  const r = reduceStateReasons(switchesFromEnv(ctx.env), !dry);
  if (r.length) throw new Refused(r.join("; "));
  const conn = connect(ctx.env, ctx.fetch ?? fetch);
  if (!conn.client) throw new Refused("PROPR_API_KEY is not set on the server");
  return conn;
};

/** The account a cancel or close acts on and the context scoped to it. */
async function resolveReduce(ctx: TradeCtx, account: unknown, what: string): Promise<{ a: DeskAccount; c: TradeCtx }> {
  const { list, read } = await activeProprAccounts(ctx);
  const a = pickAccount(list, read, accountArg(account), what);
  return { a, c: scoped(ctx, a, list.length === 1) };
}

const sym = (v: unknown) => {
  const s = String(v ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9:]{1,20}$/.test(s)) throw new InputError("symbol: a coin like BTC");
  return s;
};

/** Cancel one order, or every open order on a symbol. Stops and targets of an open position are kept unless the
 * position is gone, so a cancel never leaves a position without its stop. Dry run by default. */
export async function proprCancel(ctx: TradeCtx, b: Record<string, unknown>) {
  const symbol = sym(b.symbol);
  const orderId = typeof b.order_id === "string" && b.order_id.trim() ? b.order_id.trim() : null;
  const dry = parseDryRun(b.dry_run);
  const conn = liveGate(ctx, dry);
  const { a, c } = await resolveReduce(ctx, b.account, "cancel");
  return { ...(await (dry ? cancel(c, conn, symbol, orderId, dry) : reduceLock(c, () => cancel(c, conn, symbol, orderId, dry), a.proprAccountId))), desk_account: a.id };
}

async function cancel(ctx: TradeCtx, conn: Conn, symbol: string, orderId: string | null, dry: boolean) {
  const s = await snapshot(ctx, conn, ctx.now?.() ?? Date.now());
  const open = s.orders.filter((o) => isOpen(o) && coinOf(o) === symbol);
  const hasPos = (side: unknown) => s.positions.some((p) => p.coin === symbol && p.side === side);
  const targets = orderId ? open.filter((o) => o.orderId === orderId) : open.filter((o) => isEntry(o) || !hasPos(o.positionSide));
  const kept = orderId ? [] : open.filter((o) => !targets.includes(o));
  if (orderId && !targets.length) throw new InputError(`no open ${symbol} order ${orderId}`);
  if (orderId && targets[0]!.reduceOnly === true && String(targets[0]!.type).startsWith("stop") && hasPos(targets[0]!.positionSide)) {
    const covering = open.filter((o) => o !== targets[0] && o.reduceOnly === true && String(o.type).startsWith("stop") && o.positionSide === targets[0]!.positionSide);
    if (!covering.length) throw new Refused("that is the only stop on an open position: close the position instead");
  }
  if (dry) return { status: "dry_run", would_cancel: targets.map(orderView), kept: kept.map(orderView) };
  const done: string[] = [];
  const failed: Array<{ order_id: unknown; error: string }> = [];
  for (const o of targets) {
    const r = await settle(conn.client!.cancelOrder(s.accountId!, String(o.orderId)));
    if (r.ok) done.push(String(o.orderId));
    else failed.push({ order_id: o.orderId, error: scrub(r.error) });
  }
  return { status: failed.length ? "partial" : "cancelled", cancelled: done, failed, kept: kept.map(orderView) };
}

/** Close a position at market, reduce-only, then pull its leftover stops and targets. Dry run by default. */
export async function proprClose(ctx: TradeCtx, b: Record<string, unknown>) {
  const symbol = sym(b.symbol);
  const side = b.side === "long" || b.side === "short" ? b.side : null;
  const dry = parseDryRun(b.dry_run);
  const conn = liveGate(ctx, dry);
  const { a, c } = await resolveReduce(ctx, b.account, "close");
  return { ...(await (dry ? close(c, conn, symbol, side, dry) : reduceLock(c, () => close(c, conn, symbol, side, dry), a.proprAccountId))), desk_account: a.id };
}

async function close(ctx: TradeCtx, conn: Conn, symbol: string, side: "long" | "short" | null, dry: boolean) {
  const now = ctx.now?.() ?? Date.now();
  const s = await snapshot(ctx, conn, now);
  const pos = s.positions.filter((p) => p.coin === symbol && (!side || p.side === side));
  if (!pos.length) throw new InputError(`no open ${symbol}${side ? ` ${side}` : ""} position`);
  if (pos.length > 1) throw new InputError(`${symbol} has a long and a short open: give side`);
  const p = pos[0]!;
  const close: ProprOrderRequest = {
    accountId: s.accountId!,
    intentId: agentId(idBucket(now, AGENT_ID_BUCKET_MS), `${s.accountId}:close:${symbol}:${p.side}`, 0, "close"),
    exchange: "hyperliquid",
    type: "market",
    side: p.side === "long" ? "sell" : "buy",
    positionSide: p.side,
    productType: "perp",
    timeInForce: "IOC",
    asset: symbol,
    base: symbol,
    quote: "USDC",
    quantity: String(p.qty),
    reduceOnly: true,
    closePosition: true,
  };
  const why = orderTypeReasons([close]);
  if (why.length) throw new Refused(why.join("; "));
  if (dry) return { status: "dry_run", position: p, request: close };
  const out = (await submitOrders(conn.client!, s.accountId!, { orders: [close] })).rows;
  const st = String(out[0]?.status ?? "");
  const leftovers = s.orders.filter((o) => isOpen(o) && coinOf(o) === symbol && o.reduceOnly === true && o.positionSide === p.side);
  const cancelled: string[] = [];
  if (st === "filled")
    for (const o of leftovers) {
      const r = await settle(conn.client!.cancelOrder(s.accountId!, String(o.orderId)));
      if (r.ok) cancelled.push(String(o.orderId));
    }
  return { status: st === "filled" ? "closed" : st || "sent", order_id: out[0]?.orderId ?? null, position: p, leftover_orders_cancelled: cancelled };
}

// ---------- session end ----------

/** One record per Propr account: the day it was swept, whether that was complete, and its journal note. */
const sweepKey = (proprId: string) => `agent:session-sweep:${proprId}`;

/** Run by the cron: after SESSION_END, once per local day, cancel every unfilled entry order and flag open positions in
 * the journal. Cancels only when TRADING_ENABLED=true and the account is named; otherwise it only reports and nothing
 * reaches the firm. The kill switch and the desk's pause do not stop it: it only pulls entries. The day counts as swept only
 * when nothing is left to cancel: after a failed cancel, or a report-only run that left entries resting, the next cron
 * run tries again. */
/** Local time until which a run after midnight still sweeps the day before. */
const SWEEP_CATCH_UP_UNTIL = "02:00";

export async function sessionEndSweep(ctx: TradeCtx): Promise<Record<string, any> & { status: string }> {
  const now = ctx.now?.() ?? Date.now();
  const cfg = riskConfigFromEnv(ctx.env);
  if (!cfg.sessionEnd) return { status: "skipped", reason: "SESSION_END is not set" };
  // The cron is hourly and can run late, so a session end near midnight may see no run before the day turns.
  // A run in the first hours of the next day sweeps for the day before, unless that day was already swept.
  // Not when SESSION_END itself falls inside those hours: then they are today's session, not yesterday's leftovers.
  const catchUp = !pastSessionEnd(now, cfg) && localHHMM(now, cfg.timeZone) < SWEEP_CATCH_UP_UNTIL && cfg.sessionEnd >= SWEEP_CATCH_UP_UNTIL;
  if (!pastSessionEnd(now, cfg) && !catchUp) return { status: "skipped", reason: `before the session end (${localHHMM(now, cfg.timeZone)} < ${cfg.sessionEnd} ${cfg.timeZone})` };
  const day = localDay(catchUp ? now - 3 * 3_600_000 : now, cfg.timeZone);
  const conn = connect(ctx.env, ctx.fetch ?? fetch);
  if (!conn.client) return { status: "skipped", reason: "PROPR_API_KEY is not set" };
  // Each active account is swept on its own, under its own lock; one failing does not stop the others.
  const { list } = await activeProprAccounts(ctx);
  if (!list.length) return { status: "skipped", reason: "no active Propr account" };
  // One after the other: each may write a journal note.
  const runs: Array<{ a: DeskAccount; r: Awaited<ReturnType<typeof settle<Record<string, any> & { status: string }>>> }> = [];
  for (const a of list) {
    const c = scoped(ctx, a, list.length === 1);
    runs.push({ a, r: await settle(reduceLock(c, () => sweep(c, conn, a, { now, cfg, catchUp, day }), a.proprAccountId)) });
  }
  if (list.length === 1) {
    const { a, r } = runs[0]!;
    if (!r.ok) throw new Error(r.error);
    return { ...r.value, desk_account: a.id };
  }
  const accounts = runs.map(({ a, r }) => (r.ok ? { desk_account: a.id, ...r.value } : { desk_account: a.id, status: "failed", error: scrub(r.error) }));
  const sts = accounts.map((x) => x.status);
  const status = sts.some((x) => x === "partial" || x === "failed") ? "partial" : sts.includes("swept") ? "swept" : sts.includes("report_only") ? "report_only" : "skipped";
  return { status, day, accounts };
}

async function sweep(ctx: TradeCtx, conn: Conn, a: DeskAccount, t: { now: number; cfg: RiskConfig; catchUp: boolean; day: string }): Promise<Record<string, any> & { status: string }> {
  const { now, cfg, catchUp, day } = t;
  const key = sweepKey(a.proprAccountId!);
  const last = (await ctx.kv.get(key)) as { day?: string; complete?: boolean; journal_entry_id?: string | null } | null;
  if (last?.day === day && last.complete !== false) return { status: "skipped", reason: `already swept for ${day}` };
  const s = await snapshot(ctx, conn, now);
  const unfilled = s.orders.filter((o) => isEntry(o) && isOpen(o));
  // Catching up sweeps yesterday's session: only entries placed before the local day turned. One placed since
  // midnight belongs to today's session, and one with no creation time cannot be told apart, so both are left.
  const today = localDay(now, cfg.timeZone);
  const fromBefore = (o: Record<string, unknown>) => {
    const at = Date.parse(String(o.createdAt ?? ""));
    return Number.isFinite(at) && localDay(at, cfg.timeZone) < today;
  };
  const entries = catchUp ? unfilled.filter(fromBefore) : unfilled;
  const act = !reduceStateReasons(cfg, true).length;
  const cancelled: string[] = [];
  const failed: string[] = [];
  if (act)
    for (const o of entries) {
      const r = await settle(conn.client!.cancelOrder(s.accountId!, String(o.orderId)));
      (r.ok ? cancelled : failed).push(String(o.orderId));
    }
  // A retry after failed cancels does not write the day's note a second time.
  let flagged: string | null = (last?.day === day ? last.journal_entry_id : null) ?? null;
  if (s.positions.length && !flagged) {
    const lines = s.positions.map((p) => `- ${p.coin} ${p.side} ${p.qty} from ${p.entry}, mark ${p.mark}, stop ${p.stop ?? "NONE"}`);
    const e = await ctx.journal.addSystemDraft({
      kind: "market_note",
      title: `Open past the session end, ${day}`,
      body: [`Still open at ${localHHMM(now, cfg.timeZone)} ${cfg.timeZone} (session end ${cfg.sessionEnd}):`, "", ...lines, "", "_Why is it still open, and what closes it?_"].join("\n"),
      raw: lines.join("\n"),
      assets: [...new Set(s.positions.map((p) => p.coin))],
      tags: ["overnight", "session-end"],
      linked_trades: [],
      source: "agent:session-end",
    });
    flagged = e.id;
  }
  const complete = failed.length === 0 && (act || entries.length === 0);
  await ctx.kv.set(key, { day, at: new Date(now).toISOString(), complete, journal_entry_id: flagged });
  return { status: !act ? "report_only" : complete ? "swept" : "partial", day, unfilled_entries: entries.length, ...(catchUp ? { left_for_today: unfilled.length - entries.length } : {}), cancelled, failed, open_positions: s.positions.length, journal_entry_id: flagged, ...(act ? {} : { note: "nothing was cancelled: that needs TRADING_ENABLED=true" }) };
}

