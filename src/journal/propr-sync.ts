// Reads the Propr account and mirrors its positions into the journal. Read-only: it uses only Propr's GET endpoints
// (account, positions, orders, trades, leverage limits) and never places, changes or cancels anything.
import type { Kv } from "./store.ts";
import { planOf } from "../desk/propr-accounts.ts";
import { floorUsdOf, highWaterOf, limitsOf } from "../exec/propr-limits.ts";
import { firmDayStart, keptDayStart } from "../exec/day-start.ts";
import { estimateDayStart, firmLeverage } from "../exec/execute.ts";
import { DEFAULT_EXEC } from "../exec/config.ts";
import { OPEN_ORDER_STATUSES, ProprClient, ProprError, proprBaseUrl, scrub, proprFigures } from "../exec/propr.ts";
import { coverOf, reduces } from "../exec/match.ts";
import type { Fetch } from "../http.ts";
import type { GateStamp, ProprLive, Trade } from "./engine.ts";
import type { Side } from "./firms.ts";
import { newId } from "./util.ts";

const n = (x: unknown): number | null => {
  const v = typeof x === "string" ? Number(x) : typeof x === "number" ? x : NaN;
  return Number.isFinite(v) ? v : null;
};
const first = (o: Record<string, unknown> | undefined, keys: string[]) => {
  for (const k of keys) {
    const v = n(o?.[k]);
    if (v != null) return v;
  }
  return null;
};

export type LivePosition = { key: string; coin: string; side: "long" | "short"; qty: number; entry: number; mark: number; stop: number | null; target: number | null; opened: string | null };

/** Only the reads this app needs, so nothing else on the client can be reached from here. */
type ReadOnlyPropr = Pick<ProprClient, "activeAttempts" | "account" | "positions" | "orders" | "trades" | "dailyMetrics">;

/** How far back the sync needs the account's trades: to the start of the UTC day (the day-start balance) and to the
 * opening of the oldest journal row still open on Propr (its closing fills). Undefined when such a row has no usable
 * opening time: then every trade the reader can page is read, as before. */
export function fillsSince(trades: Trade[], now: number): number | undefined {
  const d = new Date(now);
  let since = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  for (const t of trades) {
    if (t.account !== "propr" || t.status !== "open" || !t.propr_key) continue;
    const opened = Date.parse(t.propr_opened ?? t.opened ?? "");
    if (!Number.isFinite(opened)) return undefined;
    since = Math.min(since, opened);
  }
  return since;
}

/** Open positions with the stop and target their resting reduce-only orders give: the farthest stop when stops cover
 * the whole position (null otherwise: a partial stop leaves it unprotected), the farthest take-profit. Shared by the
 * journal sync and the desk's position alerts (src/desk/position-alerts.ts). */
export function toLivePositions(pos: Array<Record<string, unknown>>, orders: Array<Record<string, unknown>>): LivePosition[] {
  const live = orders.filter((o) => o.reduceOnly === true && OPEN_ORDER_STATUSES.includes(String(o.status)));
  return pos
    .filter((p) => (n(p.quantity) ?? 0) !== 0 && p.status !== "closed")
    .map((p) => {
      const qty = Math.abs(n(p.quantity) ?? 0);
      const side = p.positionSide === "short" ? "short" : "long";
      const coin = String(p.base || p.asset || "?").toUpperCase();
      const mine = live.filter((o) => reduces(o, { coin, side, positionId: p.positionId }));
      const trig = (types: string[]) => mine.filter((o) => types.includes(String(o.type))).map((o) => ({ px: n(o.triggerPrice) ?? n(o.price), qty: coverOf(o, orders) })).filter((x): x is { px: number; qty: number } => x.px != null);
      const stops = trig(["stop_market", "stop_limit"]).filter((x) => x.qty > 0);
      const tps = trig(["take_profit_market", "take_profit_limit"]);
      const covered = stops.reduce((s, x) => s + x.qty, 0);
      // The farthest stop is the worst case; a stop covering less than the whole position leaves it unprotected.
      const stop = stops.length && covered >= qty * 0.99 ? (side === "long" ? Math.min(...stops.map((x) => x.px)) : Math.max(...stops.map((x) => x.px))) : null;
      const target = tps.length ? (side === "long" ? Math.max(...tps.map((x) => x.px)) : Math.min(...tps.map((x) => x.px))) : null;
      const entry = n(p.entryPrice) ?? 0;
      return { key: String(p.positionId ?? `${coin}:${side}`), coin, side, qty, entry, mark: n(p.markPrice) ?? entry, stop, target, opened: (p.createdAt || p.openedAt || null) as string | null };
    });
}

export type ProprRead = { live: ProprLive; positions: LivePosition[]; fills: Array<Record<string, unknown>> };
/** Every active Propr account, the primary one first. `gone`: accounts asked about that are no longer active; `fills` null when
 * they could not be read (their rows wait for the next read). */
export type ProprReads = { accounts: ProprRead[]; errors: Array<{ accountId: string; error: string }>; gone: Array<{ accountId: string; fills: Array<Record<string, unknown>> | null }> };

/** An account Propr no longer serves has no fills to give; any other failure is not an answer. */
const notGiven = (e: unknown): [] | null => (e instanceof ProprError && [403, 404, 410].includes(e.status) ? [] : null);

/** Reads every active Propr account. One that cannot be read is an error of its own; it throws only when none could be.
 * `since` bounds the trades read (see fillsSince); without it every page is walked. `prefer` is the primary account: it
 * stays first while it is active, else the first active challenge is. `owners`: accounts the journal has open rows on; for
 * one that is no longer active its fills are read, so those rows close with their result when Propr still gives them. */
export async function readPropr(env: Record<string, string | undefined>, now: number, since?: number, f: Fetch = fetch, prefer?: string | null, owners: string[] = [], kv: Kv | null = null): Promise<ProprReads> {
  const key = env.PROPR_API_KEY?.trim();
  if (!key) throw new Error("PROPR_API_KEY is not set");
  const base = proprBaseUrl(env.PROPR_API_URL);
  const client: ReadOnlyPropr = new ProprClient(key, base, f);
  const text = (e: unknown) => scrub(e instanceof Error ? e.message : String(e));
  let attempts: Array<Record<string, unknown>>;
  try {
    attempts = (await client.activeAttempts()).filter((a) => a.accountId);
  } catch (e) {
    throw new Error(text(e));
  }
  if (!attempts.length) throw new Error("no active Propr account");
  const rank = (a: Record<string, unknown>) => (a.accountId === prefer ? 0 : a.status === "active" ? 1 : 2);
  attempts = attempts.map((a, i) => ({ a, i })).sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i).map((x) => x.a);
  const lev = await firmLeverage(base, f, DEFAULT_EXEC);
  const ids = new Set(attempts.map((a) => String(a.accountId)));
  const errors: ProprReads["errors"] = [];
  const read = await Promise.all(
    attempts.map((a) =>
      readOne(client, a, env, now, since, lev, kv).catch((e) => {
        errors.push({ accountId: String(a.accountId), error: text(e) });
        return null;
      }),
    ),
  );
  const accounts = read.filter((r): r is ProprRead => r != null);
  if (!accounts.length) throw new Error(errors[0]!.error);
  const gone = await Promise.all([...new Set(owners)].filter((id) => !ids.has(id)).map(async (accountId) => ({ accountId, fills: await client.trades(accountId, since).catch(notGiven) })));
  return { accounts, errors, gone };
}

async function readOne(client: ReadOnlyPropr, attempt: Record<string, unknown>, env: Record<string, string | undefined>, now: number, since: number | undefined, lev: ProprLive["firmLeverage"], kv: Kv | null): Promise<ProprRead> {
  const accountId = String(attempt.accountId);
  const [acct, firm, pos, orders, trades] = await Promise.all([client.account(accountId), firmDayStart(client, accountId, now), client.positions(accountId), client.orders(accountId), client.trades(accountId, since)]);
  const figures = proprFigures(acct);
  if (!figures) throw new Error("account balance missing from Propr's answer");
  const { balance, equity } = figures;
  const challenge = (attempt.challenge ?? {}) as Record<string, unknown>;
  const start = first(attempt, ["initialBalance", "startingBalance", "accountSize"]) ?? first(challenge, ["initialBalance", "startingBalance", "accountSize"]) ?? n(env.PROPR_STARTING_BALANCE);
  if (start == null) throw new Error("starting balance unknown: set PROPR_STARTING_BALANCE");

  const limits = limitsOf(attempt, planOf(attempt));
  const positions = toLivePositions(pos, orders);
  let risk = 0;
  const unprotected: string[] = [];
  for (const p of positions) {
    if (p.stop == null) {
      unprotected.push(p.coin);
      continue;
    }
    risk += Math.max(0, p.side === "long" ? p.mark - p.stop : p.stop - p.mark) * p.qty;
  }
  return {
    live: { readAt: new Date(now).toISOString(), accountId, startingBalance: start, balance, equity, dayStartBalance: estimateDayStart(balance, acct, trades, now, await keptDayStart(kv, accountId, now), firm), ...(limits.trailing ? { floorUsd: floorUsdOf(limits, start, highWaterOf(acct, equity, start).high), dailyPct: limits.dailyPct } : {}), openRiskUsd: unprotected.length ? Infinity : risk, unprotected, firmLeverage: lev },
    positions,
    fills: trades,
  };
}

/** The Propr account a row is on: its tag, else `legacy` (the one account mirrored before rows were tagged). */
export const ownerOf = (t: Trade, legacy: string | null): string | null => t.propr_account ?? legacy;

/** The accounts the journal has open Propr rows on. */
export const openOwners = (trades: Trade[], legacy: string | null): string[] => [...new Set(trades.filter((t) => t.account === "propr" && t.status === "open" && t.propr_key).map((t) => ownerOf(t, legacy)).filter((x): x is string => !!x))];

type Fill = { at: number; id: string | null; side: Side; closes: boolean; qty: number; px: number; pnl: number; fee: number };
/** One position from flat to flat. `opened` and `closed` are quantities; `key` is its positionId, when the fills carry one. */
type Trip = { side: Side; key: string | null; from: number; to: number; opened: number; closed: number; entryValue: number; exitValue: number; pnl: number; openFee: number; closeFee: number; flat: boolean };
const other = (s: Side): Side => (s === "long" ? "short" : "long");

/** A coin's fills, oldest first. One whose direction isn't given is on `side`, and closes when it realized something. */
function readFills(fills: Array<Record<string, unknown>>, coin: string, side: Side): Fill[] {
  return [...fills]
    .reverse() // Propr answers newest first: fills of the same instant keep their order
    .filter((f) => String(f.base ?? f.asset ?? "").toUpperCase() === coin)
    .map((f) => {
      const pnl = n(f.realizedPnl) ?? 0;
      const buys: Side | null = f.side === "buy" ? "long" : f.side === "sell" ? "short" : null;
      const on: Side | null = f.positionSide === "long" || f.positionSide === "short" ? f.positionSide : null;
      // An exit at the entry price realizes 0: selling a long still closes it.
      const closes = pnl !== 0 || (!!buys && !!on && buys !== on);
      return { at: Date.parse(String(f.executedAt ?? f.createdAt ?? "")) || 0, id: f.positionId ? String(f.positionId) : null, side: (buys ? (closes ? other(buys) : buys) : on) ?? side, closes, qty: Math.abs(n(f.quantity) ?? 0), px: n(f.price) ?? 0, pnl, fee: Math.abs(n(f.fee) ?? 0) };
    })
    .sort((a, b) => a.at - b.at);
}

/** The round trips of a coin from `since`, when the position `key` on `side` opened. A fill larger than what is held closes
 * it and opens the other side with the rest, and its fee is split by quantity. */
function roundTrips(all: Fill[], side: Side, key: string, since: number): Trip[] {
  // The position's own fills may be stamped just before it.
  const list = all.filter((f) => f.at >= since || (f.id === key && f.at >= since - 60_000));
  const out: Trip[] = [];
  const held: Partial<Record<Side, Trip>> = {};
  const begin = (s: Side, id: string | null, at: number) => {
    const t: Trip = { side: s, key: id, from: at, to: at, opened: 0, closed: 0, entryValue: 0, exitValue: 0, pnl: 0, openFee: 0, closeFee: 0, flat: false };
    out.push(t);
    return (held[s] = t);
  };
  const open = (t: Trip, f: Fill, share: number) => {
    t.opened += f.qty * share;
    t.entryValue += f.qty * share * f.px;
    t.openFee += f.fee * share;
  };
  // The position opened with what was left of a fill that closed the other side: its own fills say how much that was.
  const flip = list[0];
  if (flip?.closes && flip.side !== side && flip.at <= since) {
    const rest = list.slice(1).reduce((q, f) => (f.id === key && f.side === side ? q + (f.closes ? f.qty : -f.qty) : q), 0);
    if (rest > 0 && rest < flip.qty * (1 + 1e-9)) {
      open(begin(side, key, flip.at), flip, Math.min(1, rest / flip.qty));
      list.shift();
    }
  }
  for (const f of list) {
    let t = held[f.side];
    if (t && ((t.key && f.id && t.key !== f.id) || (!f.id && !f.closes && !t.opened))) t = undefined;
    t ??= begin(f.side, f.id, f.at);
    t.key ??= f.id;
    if (!f.closes) {
      open(t, f, 1);
      continue;
    }
    const left = t.opened - t.closed;
    const share = t.opened > 0 && f.qty > left * (1 + 1e-9) ? left / f.qty : 1;
    t.closed += f.qty * share;
    t.exitValue += f.qty * share * f.px;
    t.pnl += f.pnl;
    t.closeFee += f.fee * share;
    t.to = f.at;
    if (t.opened > 0 && t.closed >= t.opened * (1 - 1e-9)) {
      t.flat = true;
      delete held[f.side];
    }
    if (share < 1) open(begin(other(f.side), null, f.at), f, 1 - share);
  }
  return out;
}

/** What the sync changes in the journal: new rows for positions it hasn't seen, live stop and target on open rows, and
 * closes for rows whose position is gone. `gate` judges a new row as of now (it is already on the exchange, so a BLOCK
 * marks it as entered against the gate rather than refusing it). A close is the position's own fills, with the fees of its entry
 * and its exit; a later round trip in the coin that no read saw open gets a row of its own. Rows already closed are never
 * worked out again. `on`: the account these positions are of. Rows on another
 * account are never matched, changed or closed; without it every Propr row is this account's. */
export function mergePositions(
  trades: Trade[],
  positions: LivePosition[],
  fills: Array<Record<string, unknown>>,
  startingBalance: number,
  now: number,
  gate: (t: Trade) => GateStamp,
  on?: { accountId: string; legacy: string | null },
): { added: string[]; updated: string[]; closed: string[] } {
  const res = { added: [] as string[], updated: [] as string[], closed: [] as string[] };
  const iso = new Date(now).toISOString();
  const mineRow = (t: Trade) => t.account === "propr" && (!on || ownerOf(t, on.legacy) === on.accountId);
  const riskPct = (p: LivePosition) => (p.stop == null ? null : Math.round(((p.qty * Math.abs(p.entry - p.stop)) / startingBalance) * 100 * 1000) / 1000);
  // A row he logged himself for the same coin and side in the last day becomes this position's row.
  const byHand = (coin: string, side: Side, until = Infinity) =>
    trades.find((t) => t.account === "propr" && !t.propr_key && (!on || !t.propr_account || t.propr_account === on.accountId) && (t.status === "open" || t.status === "planned") && t.pair === coin && t.side === side && now - (Date.parse(t.opened ?? "") || 0) < 86_400_000 && (Date.parse(t.opened ?? "") || 0) <= until);
  const newRow = (x: Pick<Trade, "pair" | "side" | "entry" | "stop" | "target" | "risk_pct" | "opened" | "propr_key">): Trade => ({
    id: newId(),
    account: "propr",
    order: null,
    leverage: null,
    status: "open",
    exit: null,
    result_pct: null,
    closed: null,
    source: "propr",
    ...(on ? { propr_account: on.accountId, propr_size: startingBalance } : {}),
    line: "",
    note: "",
    gate: null,
    ...x,
  });
  for (const p of positions) {
    const opened = p.opened && Number.isFinite(Date.parse(p.opened)) ? p.opened : null;
    let row = trades.find((t) => mineRow(t) && t.propr_key === p.key && t.status === "open");
    row ??= byHand(p.coin, p.side);
    if (row) {
      const before = JSON.stringify([row.entry, row.stop, row.target, row.status]);
      row.propr_key = p.key;
      // His own time stays; the fills are read from when the position really opened.
      if (opened && opened !== row.opened) row.propr_opened = opened;
      if (on) Object.assign(row, { propr_account: on.accountId, propr_size: startingBalance });
      row.status = "open";
      row.entry = p.entry;
      if (p.stop != null) row.stop = p.stop;
      // The exchange holds one now: the plan's own list no longer says where he gets out.
      if (p.target != null && p.target !== row.target) {
        row.target = p.target;
        delete row.targets;
      }
      row.risk_pct = riskPct(p) ?? row.risk_pct;
      if (JSON.stringify([row.entry, row.stop, row.target, row.status]) !== before) res.updated.push(p.coin);
      continue;
    }
    const t = newRow({ pair: p.coin, side: p.side, entry: p.entry, stop: p.stop, target: p.target, risk_pct: riskPct(p), opened: opened ?? iso, propr_key: p.key });
    t.gate = gate(t);
    trades.push(t);
    res.added.push(p.coin);
  }
  const liveKeys = new Set(positions.map((p) => p.key));
  const openedAt = (t: Trade) => Date.parse(t.propr_opened ?? t.opened ?? "") || 0;
  // Whether another row already is this round trip: by position id, or by coin, side and time where the fills carry none.
  const taken = (x: Trip, pair: string, but?: Trade) =>
    (x.key != null && liveKeys.has(x.key)) || trades.some((t) => t !== but && mineRow(t) && !!t.propr_key && (x.key ? t.propr_key === x.key : t.pair === pair && t.side === x.side) && openedAt(t) < x.to && (Date.parse(t.closed ?? "") || Infinity) > x.from);
  const close = (t: Trade, x: Trip | undefined) => {
    t.status = "closed";
    t.exit = x ? x.exitValue / x.closed : null;
    // The entry's fee counts for the part that closed.
    const net = x ? x.pnl - x.closeFee - (x.opened > 0 ? x.openFee * Math.min(1, x.closed / x.opened) : 0) : 0;
    t.result_pct = x ? Math.round((net / startingBalance) * 100 * 1000) / 1000 : null;
    t.closed = x?.to ? new Date(x.to).toISOString() : iso;
    res.closed.push(t.pair);
  };
  for (const t of [...trades]) {
    if (!mineRow(t) || t.status !== "open" || !t.propr_key || liveKeys.has(t.propr_key)) continue;
    const trips = roundTrips(readFills(fills, t.pair, t.side), t.side, t.propr_key, openedAt(t)).filter((x) => x.closed > 0);
    const own = trips.find((x) => x.key === t.propr_key && !taken(x, t.pair, t)) ?? trips.find((x) => x.side === t.side && !taken(x, t.pair, t));
    close(t, own);
    for (const x of own ? trips : []) {
      if (x === own || !x.flat || x.from < own!.to || taken(x, t.pair)) continue;
      const row = byHand(t.pair, x.side, x.to);
      const at = new Date(x.from).toISOString();
      const entry = x.entryValue / x.opened;
      const key = x.key ?? `${t.pair}:${x.side}:${x.from}`;
      if (row) Object.assign(row, { entry, propr_key: key, propr_opened: at, ...(on ? { propr_account: on.accountId, propr_size: startingBalance } : {}) });
      // No read saw it open, so its stop isn't known and the gate has nothing to judge.
      const made = row ?? newRow({ pair: t.pair, side: x.side, entry, stop: null, target: null, risk_pct: null, opened: at, propr_key: key });
      if (!row) {
        trades.push(made);
        res.added.push(t.pair);
      }
      close(made, x);
    }
  }
  return res;
}
