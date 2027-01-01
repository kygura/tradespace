// Propr for agents: account, positions and orders (trade:read), and cancels and closes (trade:execute). Built on the
// repo's Propr REST client (src/exec/propr.ts, a port of Propr's copy-and-paste TypeScript SDK) and the account reader
// (src/exec/execute.ts), so every reader sees an account the same way. Every call names its account (a desk id such as
// propr-nung1btt); nothing is read from a server-wide account setting.
//
// The Propr key stays in the server's environment. It is only ever sent to Propr, and every message is scrubbed.
// An entry is not sent from here: the ladder tool (src/core/ladder.ts) hands its intent to the execution engine
// (src/engine/run.ts), which sizes it per account and sends it as that account's mode says.
import { activeAlgos, cancelOn } from "../algo/store.ts";
import { mapMaxAge, readMarket } from "../market-read.ts";
import { floorUsdOf, highWaterOf, NO_LIMIT } from "../exec/propr-limits.ts";
import { keptDayStart } from "../exec/day-start.ts";
import { accountsSource, type AccountsRead } from "../desk/accounts.ts";
import { proprReader } from "../desk/propr-accounts.ts";
import type { DeskAccount, FirmOrder } from "../desk/types.ts";
import { modeOf, readModes } from "../engine/modes.ts";
import { isEngineId } from "../engine/orders.ts";
import { isOurs } from "../engine/expiry.ts";
import { DEFAULT_EXEC } from "../exec/config.ts";
import { firmLeverage, readAccount, simulatedAccount } from "../exec/execute.ts";
import { actsOn, coinOf, isEntry, isOpen, reduces, restingGroups } from "../exec/match.ts";
import { accountLock } from "../exec/lock.ts";
import { ProprClient, proprBaseUrl, scrub, type ProprOrderRequest } from "../exec/propr.ts";
import type { AccountSnapshot } from "../exec/types.ts";
import { AGENT_ID_BUCKET_MS, AGENT_TAG, idBucket, isAgentId, ulid } from "../exec/ulid.ts";
import { fetchDeskSettings, mergeSettings } from "../feed.ts";
import { settle, type Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { limitTradesSince, submitReduce } from "../orders/gateway.ts";
import { tradeClient } from "../exec/client.ts";
import { isHlAccount } from "../hyperliquid/ids.ts";
import { statusOf } from "../orders/send.ts";
import { reduceStateReasons, stateOf, switchesFromEnv } from "../orders/state.ts";
import type { AgentJournal } from "./journal.ts";
import {
  InputError,
  dailyFloor,
  drawdownFloor,
  localDay,
  localHHMM,
  orderTypeReasons,
  parseDryRun,
  pastSessionEnd,
  riskConfigFromEnv,
  type LadderPlan,
  type RiskAccount,
  type RiskConfig,
} from "./risk.ts";

type Env = Record<string, string | undefined>;
export type Caller = { keyId: string; name: string; /** The one account the key is tied to. */ account?: string };
export type TradeCtx = {
  env: Env;
  kv: Kv;
  journal: AgentJournal;
  fetch?: Fetch;
  now?: () => number;
  caller: Caller;
  /** The desk's account list, when the caller has one (tests, the engine). Left out, it is read from Propr's API per call. */
  accounts?: () => Promise<AccountsRead>;
  /** The paper account's own context (src/paper/index.ts): nothing in it reaches Propr, the desk or the journal. */
  paper?: true;
  /** A press on the desk's own screen (src/orders/screen.ts): whatever the account's mode, an entry stops at a proposal. */
  screen?: { /** The most slippage a market order may have when it is approved, %. */ maxSlipPct?: number };
};

/** A refusal the caller can fix (409 over REST): kill switch, session end, missing key... */
export class Refused extends Error {}

/** The account lock (src/exec/lock.ts), across processes through the store. A cancel, close or sweep goes ahead when the
 * account is busy elsewhere (it cannot add exposure). */
export const reduceLock = <T>(ctx: TradeCtx, fn: () => Promise<T>, accountId: string) => accountLock(ctx.env, fn, { kv: ctx.kv, reduce: true, accountId });

const n = (x: unknown): number | null => {
  const v = typeof x === "string" ? Number(x) : typeof x === "number" ? x : NaN;
  return Number.isFinite(v) ? v : null;
};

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

function connect(env: Env, f: Fetch, kv: Kv): Conn {
  let base: string;
  try {
    base = proprBaseUrl(env.PROPR_API_URL);
  } catch (e) {
    throw new Refused((e as Error).message);
  }
  return { base, client: tradeClient(env, f, kv) };
}

// ---------- which account ----------

/** Every active Propr account the desk lists (src/desk/accounts.ts: Propr's own API, read now), and the read itself. An
 * account whose starting balance Propr does not give is listed too (`exitOnly`): reads, cancels, closes and the session
 * sweep work on it, the engine never sizes an entry on it. */
async function activeProprAccounts(ctx: TradeCtx): Promise<{ list: DeskAccount[]; read: AccountsRead }> {
  const source = ctx.accounts ?? accountsSource(ctx.env, { reader: proprReader(ctx.env, ctx.fetch ?? fetch, ctx.kv), ttlMs: 0, now: ctx.now, kv: ctx.kv });
  const read = await source();
  const list = [...read.accounts.filter((a) => a.enabled), ...(read.exitOnly ?? [])].filter((a) => a.platform !== "breakout" && a.proprAccountId && a.status === "active");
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

/** A read for one account, for the one active account (top level as before, plus `accounts`), or for every active one. */
type Many<T> = Partial<T> & { source?: string; desk_account?: string; accounts?: unknown[]; note?: string };
async function readAccounts<T extends Record<string, unknown>>(ctx: TradeCtx, account: string | undefined, simulated: () => Promise<Partial<T>>, one: (c: TradeCtx, a: DeskAccount) => Promise<T>): Promise<Many<T>> {
  const conn = connect(ctx.env, ctx.fetch ?? fetch, ctx.kv);
  if (!conn.client) {
    if (account) throw new Refused("PROPR_API_KEY is not set on the server (nor HYPERLIQUID_AGENT_KEY)");
    return simulated();
  }
  const { list, read } = await activeProprAccounts(ctx);
  if (account) {
    const a = pickAccount(list, read, account, "read");
    return { ...(await one(ctx, a)), desk_account: a.id };
  }
  if (!list.length) return { source: "propr", accounts: [], note: read.notes.join("; ") || "no active Propr account" } as unknown as Many<T>;
  if (list.length === 1) {
    const a = list[0]!;
    const r = await one(ctx, a);
    return { ...r, desk_account: a.id, accounts: [{ desk_account: a.id, ...r }] };
  }
  const accounts = await Promise.all(
    list.map(async (a) => {
      const r = await settle(one(ctx, a));
      return r.ok ? { desk_account: a.id, ...r.value } : { desk_account: a.id, account_id: a.proprAccountId, error: scrub(r.error) };
    }),
  );
  return { source: "propr", accounts } as unknown as Many<T>;
}

type Snapshot = AccountSnapshot & { marginUsd?: number; acct?: Record<string, unknown>; orders: Array<Record<string, unknown>>; trades: Array<Record<string, unknown>> };

/** `exit`: for a cancel, a close or the sweep, which use no trades: a trade list that can't be read must not stop one. */
export async function snapshot(ctx: TradeCtx, conn: Conn, now: number, accountId: string, exit = false): Promise<Snapshot> {
  const f = ctx.fetch ?? fetch;
  const lev = await firmLeverage(conn.base, f, DEFAULT_EXEC);
  if (!conn.client) return { ...simulatedAccount(ctx.env, lev), orders: [], trades: [] };
  const c = conn.client;
  const client = !exit ? c : { activeAttempts: () => c.activeAttempts(), account: (id: string) => c.account(id), dailyMetrics: (id: string) => c.dailyMetrics(id), positions: (id: string) => c.positions(id), orders: (id: string) => c.orders(id), trades: async () => [] };
  try {
    // Trades back to the week's start: the journal limits (week stop, recent losses) read them.
    return await readAccount(client, accountId, now, lev, limitTradesSince(now), await keptDayStart(ctx.kv, accountId, now));
  } catch (e) {
    throw new Error(scrub(`Propr account not readable: ${e instanceof Error ? e.message : String(e)}`));
  }
}

/** What every resting entry would lose at the stop in its own group if all filled. Infinity when one has none. */
export const pendingEntryRisk = (orders: Array<Record<string, unknown>>): number =>
  orders.filter((o) => isEntry(o) && isOpen(o)).reduce((t, e) => t + restingRisk(e, orders), 0);

/** The same for one resting entry. */
export function restingRisk(e: Record<string, unknown>, orders: Array<Record<string, unknown>>): number {
  const stop = orders.find((o) => o.orderGroupId && o.orderGroupId === e.orderGroupId && (o.type === "stop_market" || o.type === "stop_limit") && isOpen(o));
  const px = n(e.price);
  const trig = n(stop?.triggerPrice);
  if (px == null || trig == null) return Infinity;
  const left = Math.abs(n(e.quantity) ?? 0) - Math.abs(n(e.cumulativeQuantity) ?? 0);
  return Math.max(0, left) * Math.abs(px - trig);
}

function openRisk(s: AccountSnapshot): number {
  let total = 0;
  for (const p of s.positions) {
    if (p.stop == null) return Infinity;
    total += Math.max(0, p.side === "long" ? p.mark - p.stop : p.stop - p.mark) * p.qty;
  }
  return total;
}

/** Every order working at the firm and what it belongs to: a held position's stop must never read as a leftover. A
 * bracket whose own entry still rests belongs to that entry; any other reduce-only order to the position it reduces. */
export function openOrders(s: Pick<Snapshot, "positions" | "orders">): FirmOrder[] {
  const live = s.orders.filter(isOpen);
  const entryGroups = restingGroups(live);
  return live.map((o) => {
    const coin = coinOf(o);
    const type = String(o.type);
    const side = actsOn(o);
    const kind = isEntry(o) ? "entry" : type.startsWith("stop") ? "stop" : type.startsWith("take_profit") ? "target" : "exit";
    const held = s.positions.some((p) => reduces(o, p));
    return {
      coin, side, kind,
      qty: Math.max(0, Math.abs(n(o.quantity) ?? 0) - Math.abs(n(o.cumulativeQuantity) ?? 0)),
      price: n(kind === "stop" || kind === "target" ? o.triggerPrice : o.price),
      of: kind === "entry" ? "new" : o.orderGroupId && entryGroups.has(o.orderGroupId) ? "entry" : held ? "position" : "none",
    };
  });
}

const riskAccount = (s: Snapshot): RiskAccount => ({ equity: s.equity, balance: s.balance, startingBalance: s.startingBalance, dayStartBalance: s.dayStartBalance, openRiskUsd: openRisk(s), pendingRiskUsd: pendingEntryRisk(s.orders), positions: s.positions, working: s.working });

const money = (x: number) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);

/** Balance, equity, room to the prop rules, open risk, and the server's limits. */
export async function proprAccount(ctx0: TradeCtx, account?: string) {
  const which = accountArg(account);
  // A read: an unreadable settings store must not hide the account. The guards then say entries are refused.
  const desk = await settle(withDesk(ctx0));
  const ctx = desk.ok ? desk.value : ctx0;
  return readAccounts(ctx, which, () => accountView(ctx, desk.ok), (c, a) => accountView(c, desk.ok, a));
}

async function accountView(ctx: TradeCtx, deskOk: boolean, desk?: DeskAccount) {
  const now = ctx.now?.() ?? Date.now();
  const env = riskConfigFromEnv(ctx.env);
  // The account's own limits, or a tighter one the env names, as the engine sizes it (src/engine/readers/live.ts).
  const own = (key: string, set: number, rule: number) => (ctx.env[key]?.trim() ? Math.min(set, rule) : rule);
  const cfg = desk ? { ...env, dailyLossPct: own("PROPR_DAILY_LOSS_PCT", env.dailyLossPct, desk.rules.dailyLossPct), maxDrawdownPct: desk.platform === "hyperliquid" ? desk.rules.maxDdPct : own("PROPR_MAX_DRAWDOWN_PCT", env.maxDrawdownPct, desk.rules.maxDdPct) } : env;
  const conn = connect(ctx.env, ctx.fetch ?? fetch, ctx.kv);
  const s = await snapshot(ctx, conn, now, desk?.proprAccountId ?? "");
  const a = riskAccount(s);
  const dFloor = dailyFloor(a, cfg);
  const fFloor = desk?.rules.ddType === "trailing" ? floorUsdOf({ ddPct: cfg.maxDrawdownPct, trailing: true }, a.startingBalance, highWaterOf(s.acct, a.equity, a.startingBalance).high) : drawdownFloor(a, cfg);
  return {
    source: s.source,
    account_id: s.accountId,
    starting_balance: s.startingBalance > 0 ? money(s.startingBalance) : null,
    balance: money(s.balance),
    equity: money(s.equity),
    day_start_balance: money(s.dayStartBalance),
    daily_loss: cfg.dailyLossPct >= NO_LIMIT ? { limit_pct: null, floor: null, used_usd: money(Math.max(0, s.dayStartBalance - s.equity)), room_usd: null, note: "no firm limit on this account" } : { limit_pct: cfg.dailyLossPct, floor: money(dFloor), used_usd: money(Math.max(0, s.dayStartBalance - s.equity)), room_usd: money(s.equity - dFloor) },
    max_drawdown: cfg.maxDrawdownPct >= NO_LIMIT ? { limit_pct: null, floor: null, drawdown_usd: null, room_usd: null, note: "no loss floor on this account" } : s.startingBalance > 0 ? { limit_pct: cfg.maxDrawdownPct, floor: money(fFloor), drawdown_usd: money(Math.max(0, s.startingBalance - s.equity)), room_usd: money(s.equity - fFloor) } : { limit_pct: cfg.maxDrawdownPct, floor: null, drawdown_usd: null, room_usd: null, note: "Propr gives no starting balance for this account: exits work, entries are refused" },
    open_risk_usd: money(a.openRiskUsd),
    pending_entry_risk_usd: money(a.pendingRiskUsd),
    unprotected: s.positions.filter((p) => p.stop == null).map((p) => p.coin),
    open_positions: s.positions.length,
    held: s.positions.map((p) => ({ coin: String(p.coin).toUpperCase(), side: p.side, qty: p.qty, entry: p.entry, stop: p.stop })),
    open_orders: openOrders(s),
    locked_margin_usd: money(s.marginUsd ?? 0),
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
  };
}

export async function proprPositions(ctx: TradeCtx, account?: string) {
  return readAccounts(ctx, accountArg(account), async () => ({ source: "simulated", positions: [] }), (c, a) => positionsView(c, a));
}

async function positionsView(ctx: TradeCtx, a: DeskAccount) {
  const conn = connect(ctx.env, ctx.fetch ?? fetch, ctx.kv);
  if (!conn.client) return { source: "simulated", positions: [] };
  const s = await snapshot(ctx, conn, ctx.now?.() ?? Date.now(), a.proprAccountId!);
  const raw = await conn.client.positions(s.accountId!);
  const live = raw.filter((p) => (n(p.quantity) ?? 0) !== 0 && p.status !== "closed");
  return {
    source: "propr",
    positions: live.map((p) => {
      const coin = String(p.base || p.asset || "?").toUpperCase();
      const side = p.positionSide === "short" ? "short" : "long";
      const mine = s.orders.filter((o) => isOpen(o) && reduces(o, { coin, side, positionId: p.positionId }));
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
  agent: isAgentId(o.intentId) || isEngineId(o.intentId),
  created: o.createdAt ?? null,
});

export async function proprOrders(ctx: TradeCtx, symbol?: string | null, account?: string) {
  const coin = symbol?.trim().toUpperCase() || null;
  return readAccounts(ctx, accountArg(account), async () => ({ source: "simulated", orders: [] }), async (c, a) => {
    const s = await snapshot(c, connect(c.env, c.fetch ?? fetch, c.kv), c.now?.() ?? Date.now(), a.proprAccountId!);
    return { source: "propr", orders: s.orders.filter((o) => isOpen(o) && (!coin || coinOf(o) === coin)).map(orderView) };
  });
}

// ---------- the answer to a ladder ----------

export type LadderResult = {
  /** "proposed": live in approval mode; it waits on the owner's desk and nothing was sent (HTTP 202). */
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
  result?: Array<{ rung: number; role: string; order_id?: string; status?: string; error?: string }>;
  /** Every order Propr accepted (entries, stops, targets), so the audit row and the caller have them even when the
   * rest of the answer is cut or the journal write failed. */
  order_ids?: string[];
  journal_entry_id?: string;
  /** Set when the orders went out but the trade_review draft could not be written. The orders stand: do not retry. */
  journal_error?: string;
};

// ---------- cancel and close ----------

/** The gate for a cancel or a close (src/orders/state.ts). The kill switch and the desk's pause stop new entries only:
 * the operator who halts trading must still be able to pull resting orders and flatten. Live needs TRADING_ENABLED=true
 * and the key; otherwise it is a dry run and nothing reaches the firm. The account is named by the call (or is the only
 * active one): resolveReduce. */
export const liveGate = (ctx: TradeCtx, dry: boolean) => {
  const r = reduceStateReasons(switchesFromEnv(ctx.env), !dry);
  if (r.length) throw new Refused(r.join("; "));
  const conn = connect(ctx.env, ctx.fetch ?? fetch, ctx.kv);
  if (!conn.client) throw new Refused("PROPR_API_KEY is not set on the server (nor HYPERLIQUID_AGENT_KEY)");
  return conn;
};

/** The account a cancel or close acts on. */
export async function resolveReduce(ctx: TradeCtx, account: unknown, what: string): Promise<{ a: DeskAccount; c: TradeCtx; conn: Conn }> {
  const named = accountArg(account);
  // A Hyperliquid account is found without Propr's list, so a Propr outage never keeps a position open there.
  const alone = named && ctx.env.HYPERLIQUID_AGENT_KEY?.trim() && (/^hl-/i.test(named) || isHlAccount(named)) ? { ...ctx, env: { ...ctx.env, PROPR_API_KEY: undefined }, accounts: undefined } : ctx;
  const { list, read } = await activeProprAccounts(alone);
  return { a: pickAccount(list, read, named, what), c: alone, conn: connect(alone.env, alone.fetch ?? fetch, alone.kv) };
}

/** A live cancel or close also needs the account's own mode (src/engine/modes.ts; none stored, or a store that cannot be
 * read, is dry): dry only withdraws what this system placed, approve withdraws any order and never closes, auto does both. */
export async function modeGate(ctx: TradeCtx, a: DeskAccount, what: "cancel" | "close"): Promise<{ ownOnly: boolean }> {
  const m = modeOf(await readModes(ctx.kv), a.id);
  if (m === "auto" || what === "cancel") return { ownOnly: m === "dry" };
  throw new Refused(m === "dry" ? `${a.id} is in dry mode (or its mode could not be read): nothing sent. Set its mode on the desk page, or close by hand at Propr` : `${a.id} is in approve mode: a close is not sent without the owner. Close by hand at Propr`);
}

export const sym = (v: unknown) => {
  const s = String(v ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9:]{1,20}$/.test(s)) throw new InputError("symbol: a coin like BTC");
  return s;
};

/** What rests around the coin now, both sides, for the caller to weigh (src/market-read.ts). */
async function around(ctx: TradeCtx, symbol: string) {
  const r = await readMarket(ctx.kv, symbol, null, ctx.now?.() ?? Date.now(), mapMaxAge(ctx.env));
  return { clusters: [...r.zones.long, ...r.zones.short].map((z) => z.name), crowd: r.crowd, events: r.events, not_known: r.gaps };
}

/** What an order has filled. */
const filledOf = (o: Record<string, unknown>): number => Math.abs(n(o.cumulativeQuantity) ?? 0) || (o.status === "filled" ? Math.abs(n(o.quantity) ?? 0) : 0);

/** Whether an exit may cover a fill the position list does not show yet: the entry in its group filled, and the exits
 * filled on that coin and side do not add up to the entries filled there. */
function coversFill(x: Record<string, unknown>, orders: Array<Record<string, unknown>>): boolean {
  const e = x.orderGroupId ? orders.find((o) => o.orderGroupId === x.orderGroupId && isEntry(o) && filledOf(o) > 0) : undefined;
  if (!e) return false;
  const net = orders.filter((o) => coinOf(o) === coinOf(e) && actsOn(o) === actsOn(e)).reduce((t, o) => t + (o.reduceOnly === true ? -1 : 1) * filledOf(o), 0);
  return Math.abs(net) > filledOf(e) * 0.01;
}

/** Cancel one order, or every open order on a symbol. Stops and targets of an open position are kept unless the
 * position is gone, so a cancel never leaves a position without its stop. Dry run by default. */
export async function proprCancel(ctx: TradeCtx, b: Record<string, unknown>) {
  const symbol = sym(b.symbol);
  const orderId = typeof b.order_id === "string" && b.order_id.trim() ? b.order_id.trim() : null;
  const dry = parseDryRun(b.dry_run);
  liveGate(ctx, dry);
  const { a, c, conn } = await resolveReduce(ctx, b.account, "cancel");
  const ownOnly = dry ? false : (await modeGate(c, a, "cancel")).ownOnly;
  // Running algos keep their orders unless the call says to stop them too.
  const running = (await activeAlgos(c.kv)).filter((x) => x.accountId === a.id && x.coin === symbol);
  const stop = b.algos === true && !orderId;
  if (stop && !dry) await cancelOn(c.kv, a.id, symbol, "every order on the coin was cancelled");
  const keep = stop || orderId ? new Set<string>() : new Set(running.flatMap((x) => x.live.flatMap((l) => (l.orderId ? [l.orderId] : []))));
  const note = !running.length || orderId ? {} : stop ? { [dry ? "would_stop_algos" : "algos_stopped"]: running.map((x) => x.id) } : { algos_running: running.map((x) => x.id) };
  return { ...note, ...(await (dry ? cancel(c, conn, a, symbol, orderId, dry, false, keep) : reduceLock(c, () => cancel(c, conn, a, symbol, orderId, dry, ownOnly, keep), a.proprAccountId!))), desk_account: a.id, market: await around(c, symbol) };
}

async function cancel(ctx: TradeCtx, conn: Conn, a: DeskAccount, symbol: string, orderId: string | null, dry: boolean, ownOnly = false, keep = new Set<string>()) {
  const s = await snapshot(ctx, conn, ctx.now?.() ?? Date.now(), a.proprAccountId!, true);
  const open = s.orders.filter((o) => isOpen(o) && coinOf(o) === symbol);
  const heldBy = (o: Record<string, unknown>) => s.positions.find((p) => reduces(o, p));
  const covers = (o: Record<string, unknown>) => !isEntry(o) && (!!heldBy(o) || coversFill(o, s.orders));
  // An algo's clip, and the stop in its group.
  const theirs = new Set(open.filter((o) => keep.has(String(o.orderId))).flatMap((o) => [o.orderId, ...(o.orderGroupId ? [o.orderGroupId] : [])]));
  const targets = orderId ? open.filter((o) => o.orderId === orderId) : open.filter((o) => !theirs.has(o.orderId) && !(o.orderGroupId && theirs.has(o.orderGroupId)) && !covers(o) && (!ownOnly || isOurs(o)));
  const kept = orderId ? [] : open.filter((o) => !targets.includes(o));
  if (orderId && !targets.length) throw new InputError(`no open ${symbol} order ${orderId}`);
  if (orderId && ownOnly && (!isOurs(targets[0]!) || (!isEntry(targets[0]!) && heldBy(targets[0]!)))) throw new Refused(`${a.id} is in dry mode (or its mode could not be read): only the resting entries this system placed are withdrawn. Cancel ${orderId} by hand at Propr`);
  if (orderId && String(targets[0]!.type).startsWith("stop")) {
    // A stop in the group of an entry still resting covers what that entry will fill, not what is held now.
    const groups = restingGroups(open);
    if (groups.has(targets[0]!.orderGroupId)) throw new Refused("that is the stop of an entry still resting: cancel the entry instead");
    const pos = heldBy(targets[0]!);
    if (pos) {
      const covering = open.filter((o) => o !== targets[0] && String(o.type).startsWith("stop") && reduces(o, pos) && !groups.has(o.orderGroupId));
      const whole = (o: Record<string, unknown>) => o.closePosition === true || !(Math.abs(n(o.quantity) ?? 0) > 0);
      const qty = covering.reduce((t, o) => t + Math.abs(n(o.quantity) ?? 0), 0);
      if (!covering.some(whole) && qty < pos.qty * 0.99) throw new Refused(covering.length ? `the other stops cover ${qty} of the ${pos.qty} ${symbol} held: close the position instead` : "that is the only stop on an open position: close the position instead");
    } else if (coversFill(targets[0]!, s.orders)) throw new Refused(`the entry of that stop has filled and its position is not listed yet: the stop stays. If the position is really gone, cancel ${orderId} by hand at Propr`);
  }
  if (dry) return { status: "dry_run", would_cancel: targets.map(orderView), kept: kept.map(orderView) };
  const done: string[] = [];
  const failed: Array<{ order_id: unknown; error: string }> = [];
  const pull = async (o: Record<string, unknown>) => {
    const r = await settle(conn.client!.cancelOrder(s.accountId!, String(o.orderId)));
    // An entry that was no longer cancellable may have filled: it is not a cancelled one. An exit already gone is.
    if (r.ok && (r.value || !isEntry(o))) done.push(String(o.orderId));
    else failed.push({ order_id: o.orderId, error: r.ok ? "not cancelled: already filled, cancelled or expired" : scrub(r.error) });
  };
  const entries = targets.filter(isEntry);
  let exits = targets.filter((o) => !isEntry(o));
  for (const o of entries) await pull(o);
  if (entries.length && exits.length) {
    // Read again before any exit goes: the stop of an entry that filled, even in part, or still rests, stays.
    const after = await settle(snapshot(ctx, conn, ctx.now?.() ?? Date.now(), a.proprAccountId!, true));
    const keeps = (x: Record<string, unknown>) => {
      if (!after.ok || after.value.positions.some((p) => reduces(x, p))) return true;
      return entries.some((e) => {
        if (e.orderGroupId && x.orderGroupId && e.orderGroupId !== x.orderGroupId) return false;
        const now = after.value.orders.find((y) => y.orderId === e.orderId);
        return !now || isOpen(now) || now.status === "filled" || Math.abs(n(now.cumulativeQuantity) ?? 0) > 0;
      });
    };
    if (!after.ok) failed.push(...exits.map((o) => ({ order_id: o.orderId, error: `kept: the account could not be read again (${scrub(after.error)})` })));
    kept.push(...exits.filter(keeps));
    exits = exits.filter((o) => !keeps(o));
  }
  for (const o of exits) await pull(o);
  // Part of one entry can have filled before its cancel landed: the caller is told how much (null: it could not be read).
  const now = orderId && entries.length ? await settle(conn.client!.orders(s.accountId!)) : null;
  const row = now?.ok ? now.value.find((o) => o.orderId === orderId) : undefined;
  return { status: failed.length ? "partial" : "cancelled", cancelled: done, failed, kept: kept.map(orderView), ...(now ? { filled: row ? filledOf(row) : null } : {}) };
}

/** Close a position at market, reduce-only. Entries still resting on its coin and side go first (filling after the close
 * they would open a new position), its leftover stops and targets last. Dry run by default. */
export async function proprClose(ctx: TradeCtx, b: Record<string, unknown>) {
  const symbol = sym(b.symbol);
  const side = b.side === "long" || b.side === "short" ? b.side : null;
  const dry = parseDryRun(b.dry_run);
  liveGate(ctx, dry);
  const { a, c, conn } = await resolveReduce(ctx, b.account, "close");
  if (!dry) await modeGate(c, a, "close");
  // An algo on the coin would go on buying, or selling, around the close.
  const algos = dry ? (await activeAlgos(c.kv)).filter((x) => x.accountId === a.id && x.coin === symbol && (!side || x.side === side)).map((x) => x.id) : await cancelOn(c.kv, a.id, symbol, "the position was closed by hand", side);
  return { ...(algos.length ? { [dry ? "would_stop_algos" : "algos_stopped"]: algos } : {}), ...(await (dry ? close(c, conn, a, symbol, side, dry) : reduceLock(c, () => close(c, conn, a, symbol, side, dry), a.proprAccountId!))), desk_account: a.id, market: await around(c, symbol) };
}

async function close(ctx: TradeCtx, conn: Conn, a: DeskAccount, symbol: string, side: "long" | "short" | null, dry: boolean) {
  const now = ctx.now?.() ?? Date.now();
  let s = await snapshot(ctx, conn, now, a.proprAccountId!, true);
  const pos = s.positions.filter((p) => p.coin === symbol && (!side || p.side === side));
  if (!pos.length) throw new InputError(`no open ${symbol}${side ? ` ${side}` : ""} position`);
  if (pos.length > 1) throw new InputError(`${symbol} has a long and a short open: give side`);
  let p = pos[0]!;
  const entriesOf = (x: Snapshot) => x.orders.filter((o) => isOpen(o) && isEntry(o) && coinOf(o) === symbol && actsOn(o) === p.side);
  const pulled: string[] = [];
  const entryErrors: Array<{ order_id: unknown; error: string }> = [];
  const resting = entriesOf(s);
  if (!dry && resting.length) {
    for (const o of resting) {
      const r = await settle(conn.client!.cancelOrder(s.accountId!, String(o.orderId)));
      if (!r.ok) entryErrors.push({ order_id: o.orderId, error: scrub(r.error) });
      else if (r.value) pulled.push(String(o.orderId));
    }
    // One may have filled before its cancel landed: close what is held now. Unreadable: the first read still closes it.
    const again = await settle(snapshot(ctx, conn, now, a.proprAccountId!, true));
    const held = again.ok ? again.value.positions.find((x) => x.coin === symbol && x.side === p.side) : undefined;
    if (again.ok && held) [s, p] = [again.value, held];
  }
  // One id per close: a later close in the same minute must not carry the id of one the account already has.
  const used = new Set(s.orders.map((o) => String(o.intentId)));
  const idFor = (k: number) => agentId(idBucket(now, AGENT_ID_BUCKET_MS), `${s.accountId}:close:${symbol}:${p.side}${k ? `:${k}` : ""}`, 0, "close");
  let nth = 0;
  while (used.has(idFor(nth))) nth++;
  const close: ProprOrderRequest = {
    accountId: s.accountId!,
    intentId: idFor(nth),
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
  if (dry) return { status: "dry_run", position: p, request: close, would_cancel_entries: resting.map(orderView) };
  const sent = await submitReduce(conn.client!, s.accountId!, { orders: [close] });
  const out = sent.rows;
  const st = statusOf(sent, close.intentId) ?? "";
  // Propr can accept the close before it reports the fill, so anything but "filled" is settled by reading the account.
  const look = async () => {
    const r = await settle(snapshot(ctx, conn, now, a.proprAccountId!, true));
    if (r.ok) s = r.value;
    return { ok: r.ok, still: r.ok ? s.positions.find((x) => x.coin === symbol && x.side === p.side) : undefined };
  };
  let after = await look();
  if (st === "filled" && after.still) {
    // The position list can trail the fill: one more look before saying it is still held.
    await new Promise((r) => setTimeout(r, 300));
    after = await look();
  }
  const still = after.still;
  const gone = after.ok && !still;
  // The bracket of an entry that is still working stays: it is that entry's only stop.
  const groups = restingGroups(s.orders);
  const leftovers = s.orders.filter((o) => isOpen(o) && reduces(o, p) && !groups.has(o.orderGroupId));
  const cancelled: string[] = [];
  // Exits go only once the account shows no position: reduce-only leftovers can wait, a held position's stop cannot go.
  if (gone)
    for (const o of leftovers) {
      const r = await settle(conn.client!.cancelOrder(s.accountId!, String(o.orderId)));
      if (r.ok) cancelled.push(String(o.orderId));
    }
  const working = entriesOf(s).map((o) => String(o.orderId));
  return { status: gone || (st === "filled" && !still) ? "closed" : st || "sent", ...(still ? { still_open: still.qty } : {}), order_id: out[0]?.orderId ?? null, position: p, entries_cancelled: pulled, leftover_orders_cancelled: cancelled, ...(entryErrors.length ? { entry_cancels_failed: entryErrors } : {}), ...(working.length ? { entries_still_working: working } : {}) };
}

// ---------- session end ----------

/** One record per Propr account: the day it was swept, whether that was complete, and its journal note. */
const sweepKey = (proprId: string) => `agent:session-sweep:${proprId}`;

/** Run by the cron: after SESSION_END, once per local day, cancel every unfilled entry order this system placed (not the owner's own) and flag open positions in
 * the journal. Cancels only when TRADING_ENABLED=true; otherwise it only reports and nothing reaches the firm. Dry mode, the
 * kill switch and the desk's pause do not stop it: it only pulls entries this system placed. The day counts as swept only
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
  const conn = connect(ctx.env, ctx.fetch ?? fetch, ctx.kv);
  if (!conn.client) return { status: "skipped", reason: "PROPR_API_KEY is not set" };
  // Each active account is swept on its own, under its own lock; one failing does not stop the others.
  const { list } = await activeProprAccounts(ctx);
  if (!list.length) return { status: "skipped", reason: "no active Propr account" };
  // One after the other: each may write a journal note.
  const runs: Array<{ a: DeskAccount; r: Awaited<ReturnType<typeof settle<Record<string, any> & { status: string }>>> }> = [];
  for (const a of list) {
    runs.push({ a, r: await settle(reduceLock(ctx, () => sweep(ctx, conn, a, { now, cfg, catchUp, day }), a.proprAccountId!)) });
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
  const s = await snapshot(ctx, conn, now, a.proprAccountId!, true);
  // Only entries this system placed (the engine's ENG ids, the agent API's AGT and the old executor's PRX): an order the owner
  // placed by hand on the account is theirs, and a sweep never cancels it. (propr_cancel by symbol is an explicit request.)
  const unfilled = s.orders.filter((o) => isEntry(o) && isOpen(o) && isOurs(o));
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
      // False: Propr would not cancel it (filled, or gone already), so the next run looks again.
      (r.ok && r.value ? cancelled : failed).push(String(o.orderId));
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

