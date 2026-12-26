// Persistent state of manual (owner-reported) accounts: one JSON file per account under DESK_STATE_DIR (default
// state/desk/), written atomically (temp file + rename). Mirrored to the desk's store (desk:state:<id>) when there is one.
// This is the one home for an account's live balance: an account's lastRead (radar/desk-accounts.json, the owner's
// dashboard read) only seeds a new ledger, or replaces its figures when the read is newer and no position is open.
// Everything else reads balances from here, through the store's copy (src/desk/balances.ts).
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PLATFORM_FEE } from "../journal/firms.ts";
import type { Kv } from "../journal/store.ts";
import { deskStore, storeConfigured } from "./store.ts";
import { tfEnv } from "../timeframe.ts";
import { ledgerKey } from "./balances.ts";
import { loadAccounts } from "./rules.ts";
import { dayStart } from "./risk.ts";
import type { AccountState, DeskAccount, FirmBook, OpenPosition, Ticket } from "./types.ts";

export interface ClosedTrade {
  positionId: string;
  accountId: string;
  coin: string;
  side: OpenPosition["side"];
  qty: number;
  entry: number;
  exit: number;
  pnl: number; // after fees
  fees: number;
  closedAt: string;
}
/** AccountState plus what the ledger keeps for the path/report layers. */
export interface LedgerState extends AccountState {
  /** Start (ms) of the firm day dayStartBalance belongs to. */
  dayStartMs: number;
  /** Firm days (ISO date of the day start) with a fill or a close: for min-trading-days. */
  daysTraded: string[];
  closed: ClosedTrade[];
  history: Ticket[];
}

export interface LedgerCtx {
  dir?: string;
  now?: () => number;
  accounts?: DeskAccount[];
  /** Mirror target (the desk's store; setupDesk sets it); undefined falls back to the env's configured store, null is none. */
  mirror?: Kv | null;
}

const MAX_HISTORY = 200;
const dirOf = (c: LedgerCtx) => c.dir ?? (process.env.DESK_STATE_DIR?.trim() || "state/desk");
const nowOf = (c: LedgerCtx) => (c.now ?? Date.now)();
const iso = (ms: number) => new Date(ms).toISOString();
const r2 = (x: number) => Math.round(x * 100) / 100;
const fileOf = (c: LedgerCtx, id: string) => join(dirOf(c), `${id.replace(/[^\w.-]/g, "_")}.json`);
const accountsOf = (c: LedgerCtx) => c.accounts ?? loadAccounts();

/** The env's configured store when the caller hands none in (setupDesk always does: the server's kv), one client per
 * configuration so the mirror's last-write memory below sticks to it. */
let envMirror: { id: string; kv: Kv | null } | null = null;
function mirrorOf(c: LedgerCtx): Kv | null {
  if (c.mirror !== undefined) return c.mirror;
  const e = process.env;
  if (e.NODE_ENV === "test" || !storeConfigured(e)) return null;
  const id = [e.KV_REST_API_URL, e.UPSTASH_REDIS_REST_URL, e.KV_REST_API_TOKEN, e.UPSTASH_REDIS_REST_TOKEN, e.KV_SQLITE, e.JOURNAL_DATA].map((v) => v?.trim() ?? "").join("\n");
  if (envMirror?.id !== id) envMirror = { id, kv: deskStore(e) };
  return envMirror.kv;
}

/** DESK_LEDGER_MIRROR_EVERY: while only the marks move (equity, its high-water and the stamp), the store's copy is
 * refreshed at most this often; any other change (balance, day start, a position, a ticket, a close) goes at once. */
export const LEDGER_MIRROR_MARKS_DEFAULT_MIN = 5;
let marksEveryMs: number | null = null;
const marksEvery = () => (marksEveryMs ??= tfEnv(process.env, ["DESK_LEDGER_MIRROR_EVERY"], LEDGER_MIRROR_MARKS_DEFAULT_MIN, 1, 60) * 60_000);
/** What a mirror write last sent, per store and account: the state without the mark-driven fields, and when. */
const mirrored = new WeakMap<Kv, Map<string, { sig: string; at: number }>>();
const substance = (s: LedgerState) => JSON.stringify({ ...s, equity: 0, highWater: 0, updatedAt: "", firm: s.firm && { ...s.firm, readAt: "", openRiskUsd: s.firm.openRiskUsd == null ? null : 0 } });

/** Mirror one save to the store unless only the marks moved since the last write, and that was under marksEvery ago.
 * The store's copy is read for display (balances.ts) and to restore a lost disk (src/server/mirror.ts hydrateLedger):
 * equity a few minutes behind is fine there, a missed fill or balance is not. */
function mirror(c: LedgerCtx, s: LedgerState): void {
  const kv = mirrorOf(c);
  if (!kv) return;
  let seen = mirrored.get(kv);
  if (!seen) mirrored.set(kv, (seen = new Map()));
  const sig = substance(s);
  const now = nowOf(c);
  const last = seen.get(s.accountId);
  if (last && last.sig === sig && now >= last.at && now - last.at < marksEvery()) return;
  const sent = { sig, at: now };
  seen.set(s.accountId, sent);
  kv.set(ledgerKey(s.accountId), s).catch(() => {
    // Not written: the next save tries again.
    if (seen.get(s.accountId) === sent) seen.delete(s.accountId);
  });
}

/** Atomic save: write a temp file next to the target, then rename it over. */
function save(c: LedgerCtx, s: LedgerState): LedgerState {
  mkdirSync(dirOf(c), { recursive: true });
  const f = fileOf(c, s.accountId);
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2));
  renameSync(tmp, f);
  mirror(c, s);
  return s;
}

const feeOf = (a: DeskAccount) => PLATFORM_FEE[a.platform] / 100;
const firmDay = (a: DeskAccount, ms: number) => iso(dayStart(ms, a.rules.resetOffsetMin)).slice(0, 10);
const addDay = (s: LedgerState, a: DeskAccount, ms: number) => {
  const d = firmDay(a, ms);
  if (!s.daysTraded.includes(d)) s.daysTraded.push(d);
};

function fresh(a: DeskAccount, ms: number): LedgerState {
  const r = a.lastRead && Date.parse(a.lastRead.readAt) <= ms ? a.lastRead : undefined;
  return { accountId: a.id, balance: r?.balance ?? a.size, equity: r?.equity ?? a.size, dayStartBalance: r?.dayStartBalance ?? a.size, highWater: Math.max(a.size, r?.highWater ?? 0, r?.equity ?? 0), positions: [], pending: [], updatedAt: iso(ms), dayStartMs: dayStart(ms, a.rules.resetOffsetMin), daysTraded: [], closed: [], history: [] };
}

/** A firm read newer than the ledger's last write replaces its figures while the ledger holds no position (with one
 * open, the ledger's own marks are newer than any copied number). The day start is taken only for the same firm day,
 * and never replaces one the account refresh worked out from the day's trades (s.firm set). */
function adoptRead(s: LedgerState, a: DeskAccount, ms: number): boolean {
  const r = a.lastRead;
  const at = r ? Date.parse(r.readAt) : NaN;
  if (!r || s.positions.length || !(at > Date.parse(s.updatedAt)) || at > ms) return false;
  s.balance = r.balance;
  s.equity = r.equity;
  if (dayStart(Date.parse(r.readAt), a.rules.resetOffsetMin) === s.dayStartMs && !s.firm) s.dayStartBalance = r.dayStartBalance;
  s.highWater = r.highWater ?? Math.max(s.highWater, r.equity);
  s.updatedAt = r.readAt;
  return true;
}

/** Day roll: at the firm's reset the day-start balance becomes the current balance. Returns true when it rolled. */
function roll(s: LedgerState, a: DeskAccount, ms: number): boolean {
  const ds = dayStart(ms, a.rules.resetOffsetMin);
  if (ds <= s.dayStartMs) return false;
  s.dayStartMs = ds;
  s.dayStartBalance = s.balance;
  return true;
}

/** Load (creating from the account's size if new) and roll the day if the firm's reset has passed. */
export function loadState(accountId: string, c: LedgerCtx = {}): LedgerState {
  const a = accountsOf(c).find((x) => x.id === accountId);
  if (!a) throw new Error(`ledger: unknown account ${accountId}`);
  const f = fileOf(c, accountId);
  const ms = nowOf(c);
  if (!existsSync(f)) return save(c, fresh(a, ms));
  const raw = JSON.parse(readFileSync(f, "utf8")) as Partial<LedgerState>;
  const s: LedgerState = { ...fresh(a, ms), ...raw, accountId } as LedgerState;
  const rolled = roll(s, a, ms);
  return adoptRead(s, a, ms) || rolled ? save(c, s) : s;
}

/** States of every account that has a file or is enabled. */
export function loadAll(c: LedgerCtx = {}): LedgerState[] {
  return accountsOf(c).filter((a) => a.enabled || existsSync(fileOf(c, a.id))).map((a) => loadState(a.id, c));
}

/** Roll every account's day if its reset has passed (call on a timer); returns the ids that rolled. */
export function rollDay(now: number, c: LedgerCtx = {}): string[] {
  const out: string[] = [];
  for (const a of accountsOf(c)) {
    if (!existsSync(fileOf(c, a.id))) continue;
    const before = (JSON.parse(readFileSync(fileOf(c, a.id), "utf8")) as Partial<LedgerState>).dayStartMs ?? 0;
    if (loadState(a.id, { ...c, now: () => now }).dayStartMs > before) out.push(a.id);
  }
  return out;
}

function locate(c: LedgerCtx, pred: (s: LedgerState) => boolean): LedgerState | null {
  for (const a of accountsOf(c)) {
    if (!existsSync(fileOf(c, a.id))) continue;
    const s = loadState(a.id, c);
    if (pred(s)) return s;
  }
  return null;
}
const acct = (c: LedgerCtx, id: string) => accountsOf(c).find((a) => a.id === id)!;
const touch = (s: LedgerState, ms: number) => {
  s.updatedAt = iso(ms);
  s.highWater = Math.max(s.highWater, s.equity);
};
const archive = (s: LedgerState, t: Ticket, status: Ticket["status"]) => {
  s.pending = s.pending.filter((x) => x.id !== t.id);
  s.history = [{ ...t, status }, ...s.history].slice(0, MAX_HISTORY);
};

/** Store a freshly sent ticket as pending. */
export function recordTicket(t: Ticket, c: LedgerCtx = {}): LedgerState {
  const s = loadState(t.accountId, c);
  s.pending = [...s.pending.filter((x) => x.id !== t.id), t];
  touch(s, nowOf(c));
  return save(c, s);
}

/** Realize a (partial) close of a position at `price`: P&L after both fees goes into balance. */
function realize(s: LedgerState, a: DeskAccount, p: OpenPosition, qty: number, price: number, ms: number): ClosedTrade {
  const gross = (p.side === "long" ? 1 : -1) * (price - p.entry) * qty;
  const fees = feeOf(a) * qty * (p.entry + price);
  const pnl = r2(gross - fees);
  s.balance = r2(s.balance + pnl);
  s.equity = r2(s.equity - fees); // the position's open P&L was already in equity
  if (qty >= p.qty - 1e-12) s.positions = s.positions.filter((x) => x.id !== p.id);
  else s.positions = s.positions.map((x) => (x.id === p.id ? { ...x, qty: x.qty - qty } : x));
  if (!s.positions.length) s.equity = s.balance;
  const row: ClosedTrade = { positionId: p.id, accountId: s.accountId, coin: p.coin, side: p.side, qty, entry: p.entry, exit: price, pnl, fees: r2(fees), closedAt: iso(ms) };
  s.closed = [row, ...s.closed].slice(0, MAX_HISTORY);
  addDay(s, a, ms);
  return row;
}

/**
 * The owner reports a ticket executed. open: needs price (qty defaults to the ticket's) and creates the position.
 * move_stop: sets the stop. reduce / close: needs price and realizes P&L. cancel: nothing to apply.
 */
export function markFilled(ticketId: string, fill: { price?: number; qty?: number }, c: LedgerCtx = {}): { state: LedgerState; position?: OpenPosition; closed?: ClosedTrade } {
  const s = locate(c, (x) => x.pending.some((t) => t.id === ticketId));
  if (!s) throw new Error(`ledger: no pending ticket ${ticketId}`);
  const t = s.pending.find((x) => x.id === ticketId)!;
  const a = acct(c, s.accountId);
  const ms = nowOf(c);
  const i = t.intent;
  let position: OpenPosition | undefined, closed: ClosedTrade | undefined;
  if (i.kind === "open") {
    if (!(fill.price && fill.price > 0)) throw new Error("ledger: a fill price is required");
    const qty = fill.qty ?? t.qty;
    if (!(qty && qty > 0)) throw new Error("ledger: a fill quantity is required");
    position = { id: `P-${t.id}`, accountId: s.accountId, coin: i.coin, side: i.side, qty, entry: fill.price, stop: i.stop, target: i.targets[0] ?? null, openedAt: iso(ms), ticketId: t.id };
    s.positions.push(position);
    addDay(s, a, ms);
  } else if (i.kind === "move_stop") {
    const p = s.positions.find((x) => x.id === i.positionId);
    if (!p) throw new Error(`ledger: no open position ${i.positionId}`);
    p.stop = i.stop;
  } else if (i.kind === "reduce" || i.kind === "close") {
    const p = s.positions.find((x) => x.id === i.positionId);
    if (!p) throw new Error(`ledger: no open position ${i.positionId}`);
    if (!(fill.price && fill.price > 0)) throw new Error("ledger: a fill price is required");
    closed = realize(s, a, p, i.kind === "close" ? p.qty : (fill.qty ?? p.qty * i.qtyFrac), fill.price, ms);
  }
  archive(s, t, "filled");
  touch(s, ms);
  return { state: save(c, s), position, closed };
}

/** The owner did not place the ticket. */
export function markSkipped(ticketId: string, c: LedgerCtx = {}): LedgerState {
  const s = locate(c, (x) => x.pending.some((t) => t.id === ticketId));
  if (!s) throw new Error(`ledger: no pending ticket ${ticketId}`);
  archive(s, s.pending.find((x) => x.id === ticketId)!, "skipped");
  touch(s, nowOf(c));
  return save(c, s);
}

/** Expire sent tickets whose time is up; returns them. */
export function expireTickets(now: number, c: LedgerCtx = {}): Ticket[] {
  const out: Ticket[] = [];
  for (const a of accountsOf(c)) {
    if (!existsSync(fileOf(c, a.id))) continue;
    const s = loadState(a.id, { ...c, now: () => now });
    const dead = s.pending.filter((t) => t.status === "sent" && Date.parse(t.expiresAt) <= now);
    if (!dead.length) continue;
    for (const t of dead) {
      archive(s, t, "expired");
      out.push({ ...t, status: "expired" });
    }
    touch(s, now);
    save(c, s);
  }
  return out;
}

/** The owner closed a position by hand (or a stop hit) at `price`. */
export function closePosition(positionId: string, fill: { price: number }, c: LedgerCtx = {}): { state: LedgerState; closed: ClosedTrade } {
  const s = locate(c, (x) => x.positions.some((p) => p.id === positionId));
  if (!s) throw new Error(`ledger: no open position ${positionId}`);
  if (!(fill.price > 0)) throw new Error("ledger: a close price is required");
  const p = s.positions.find((x) => x.id === positionId)!;
  const closed = realize(s, acct(c, s.accountId), p, p.qty, fill.price, nowOf(c));
  touch(s, nowOf(c));
  return { state: save(c, s), closed };
}

/** Owner sync from the firm's dashboard. equity defaults to balance plus the open P&L the ledger already carries. */
export function setBalance(accountId: string, balance: number, equity?: number, c: LedgerCtx = {}, dayStartBalance?: number, firm?: FirmBook): LedgerState {
  if (!(balance > 0)) throw new Error("ledger: balance must be positive");
  if (dayStartBalance != null && !(dayStartBalance > 0)) throw new Error("ledger: day-start balance must be positive");
  const s = loadState(accountId, c);
  const open = s.positions.length ? s.equity - s.balance : 0;
  s.balance = balance;
  s.equity = equity ?? balance + open;
  if (dayStartBalance != null) s.dayStartBalance = dayStartBalance;
  if (firm) {
    s.firm = { ...firm, readAt: iso(nowOf(c)) };
    delete s.firmUnread;
  }
  touch(s, nowOf(c));
  return save(c, s);
}

/** The firm's API could not be read: say so on the state (once, `since` the first failure) and keep the last good book.
 * The figures' own stamp (updatedAt) does not move: nothing new was read. */
export function noteFirmUnread(accountId: string, why: string, c: LedgerCtx = {}): LedgerState {
  const s = loadState(accountId, c);
  if (s.firmUnread) return s;
  s.firmUnread = { since: iso(nowOf(c)), why: why.slice(0, 160) };
  return save(c, s);
}

/** Update equity from marks (open P&L, no exit fees). */
export function markToMarket(accountId: string, marks: Record<string, number>, c: LedgerCtx = {}): LedgerState {
  const s = loadState(accountId, c);
  let open = 0;
  for (const p of s.positions) {
    const m = marks[p.coin];
    if (m == null) return s;
    open += (p.side === "long" ? 1 : -1) * (m - p.entry) * p.qty;
  }
  s.equity = r2(s.balance + open);
  touch(s, nowOf(c));
  return save(c, s);
}

export function listStateFiles(c: LedgerCtx = {}): string[] {
  return existsSync(dirOf(c)) ? readdirSync(dirOf(c)).filter((f) => f.endsWith(".json")) : [];
}
