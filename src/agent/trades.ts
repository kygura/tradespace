// Which agent key opened which trade, and what it made. The engine writes down the ids of a key's entries before they are
// sent; once a minute the account's own fills say which position each one went into. A position is a key's only when every
// entry fill in it is that key's and the fills add up to what the account holds. Anything else counts as not attributed,
// never as a guess. The paper account has its own ledger, in its own store.
//
// Not seen here: trades from before this was kept, tickets placed by hand (Breakout), and funding.
import { KEY_ID } from "../core/auth.ts";
import { OPEN_ORDER_STATUSES } from "../exec/propr.ts";
import type { Kv } from "../journal/store.ts";

export const LEDGER_KEY = "agent:trades";
type Row = Record<string, unknown>;
/** One entry order that went out for a key. `id`: our intent id. `order`: the venue's, kept because its list only goes back
 * so far. `hit`: a fill of it was seen. */
type Send = { id: string; key: string; pid: string; coin: string; at: number; order?: string; hit?: true };
type Open = { pos: string; key: string; pid: string; coin: string; side: string; net: number; tied: boolean };
/** Of the closed trades that are a key's: how many, and what they made after fees. `untied`: closed ones it had a part in that can't be put down to it alone. */
type Tally = { closed: number; net: number; untied: number };
export type Ledger = { v: 1; since: string | null; sends: Send[]; open: Open[]; keys: Record<string, Tally>; settled: Record<string, number>; read: Record<string, number> };

const MIN = 60_000;
const DAY = 1440 * MIN;
/** The venue's clock and its lists can trail ours by this much. */
const SLACK = 10 * MIN;
const empty = (): Ledger => ({ v: 1, since: null, sends: [], open: [], keys: {}, settled: {}, read: {} });
const num = (v: unknown) => (v == null || v === "" ? NaN : Number(v));
const clean = (x: number) => Math.round(x * 1e6) / 1e6;
const near = (a: number, b: number, size: number) => Math.abs(a - b) <= 1e-6 * Math.max(size, 1e-6);

export async function readLedger(kv: Kv): Promise<Ledger> {
  return ((await kv.get(LEDGER_KEY)) as Ledger | null) ?? empty();
}

async function change(kv: Kv, fn: (d: Ledger) => Ledger): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const { value, version } = await kv.getVersioned(LEDGER_KEY);
    if (await kv.setIfVersion(LEDGER_KEY, version, fn((value as Ledger | null) ?? empty()))) return;
  }
  throw new Error("the record of agents' trades kept changing: try again");
}

/** Before a key's entries go out. Entries of anyone else are not kept. */
export async function recordSends(kv: Kv, key: string | undefined, x: { pid: string; coin: string; at: number; ids: string[] }): Promise<void> {
  if (!key || !KEY_ID.test(key)) return;
  await change(kv, (d) => ({ ...d, since: d.since ?? new Date(x.at).toISOString(), sends: [...d.sends, ...x.ids.map((id) => ({ id, key, pid: x.pid, coin: x.coin, at: x.at }))] }));
}

const isEntryFill = (t: Row) => (String(t.side).toLowerCase() === "buy") === (t.positionSide !== "short");

/** The ledger after one read of an account. Pure. Positions are read before fills, so one that is gone has its fills. */
export function settle(d: Ledger, pid: string, got: { positions: Row[]; orders: Row[]; fills: Row[] }, now: number): Ledger {
  const order = new Map(got.orders.map((o) => [String(o.intentId), o]));
  const all = d.sends.map((s) => (s.pid === pid && !s.order && order.has(s.id) ? { ...s, order: String(order.get(s.id)!.orderId) } : s));
  const keyOf = new Map(all.flatMap((s) => (s.pid === pid && s.order ? [[s.order, s.key] as const] : [])));
  // Hyperliquid's own order id is on the fill; ours is its client id.
  const idOf = (t: Row) => (t.cloid && keyOf.has(String(t.cloid)) ? String(t.cloid) : String(t.orderId));
  const held = new Map(got.positions.map((p) => [String(p.positionId), Math.abs(num(p.quantity))]));
  const by = new Map<string, Row[]>();
  for (const t of got.fills) {
    const pos = t.positionId ? String(t.positionId) : `?${idOf(t)}`;
    by.set(pos, [...(by.get(pos) ?? []), t]);
  }
  const keys = structuredClone(d.keys), settled = { ...d.settled };
  const open: Open[] = d.open.filter((o) => o.pid !== pid);
  for (const [pos, fills] of by) {
    const entries = fills.filter(isEntryFill);
    const whose = new Set(entries.map((t) => keyOf.get(idOf(t)) ?? null));
    const had = [...whose].filter((k): k is string => k != null);
    if (!had.length || settled[pos]) continue;
    const sum = (rows: Row[]) => rows.reduce((n, t) => n + Math.abs(num(t.quantity)), 0);
    const size = sum(entries), now_ = held.get(pos) ?? 0;
    const whole = near(size - sum(fills.filter((t) => !isEntryFill(t))), now_, size);
    const net = clean(fills.reduce((n, t) => n + num(t.realizedPnl ?? 0) - Math.abs(num(t.fee ?? 0)), 0));
    const tied = whose.size === 1 && whole && Number.isFinite(net) && !pos.startsWith("?");
    const last = Math.max(...fills.map((t) => Date.parse(String(t.executedAt ?? t.createdAt ?? "")) || 0));
    // Gone, but its last fills aren't listed yet: looked at again, for a while.
    if (held.has(pos) || (!whole && now - last < SLACK)) {
      for (const key of had) open.push({ pos, key, pid, coin: String(fills[0]!.base ?? fills[0]!.asset ?? "").toUpperCase(), side: String(fills[0]!.positionSide), net: tied ? net : 0, tied });
      continue;
    }
    settled[pos] = now;
    for (const key of had) {
      const t = (keys[key] ??= { closed: 0, net: 0, untied: 0 });
      if (tied) Object.assign(t, { closed: t.closed + 1, net: clean(t.net + net) });
      else t.untied++;
    }
  }
  const posOf = new Map<string, string[]>();
  for (const [pos, fills] of by) for (const t of fills) posOf.set(idOf(t), [...(posOf.get(idOf(t)) ?? []), pos]);
  const sends: Send[] = [];
  for (const s of all) {
    const o = order.get(s.id);
    const went = s.pid === pid && s.order ? (posOf.get(s.order) ?? []) : [];
    const filled = s.hit === true || went.length > 0;
    const working = s.pid !== pid || (o != null && OPEN_ORDER_STATUSES.includes(String(o.status)));
    if (!working) {
      if (went.length && went.every((p) => settled[p])) continue;
      if (!went.length) {
        const ran = filled || o?.status === "filled" || num(o?.cumulativeQuantity) > 0;
        // Over without a fill.
        if (o && !ran) continue;
        // One that filled with no fill listed, or that isn't listed at all, has a day to show up.
        if (now - s.at >= DAY) {
          if (ran) (keys[s.key] ??= { closed: 0, net: 0, untied: 0 }).untied++;
          continue;
        }
      }
    }
    sends.push(filled && !s.hit ? { ...s, hit: true } : s);
  }
  // Fills are read back to the oldest entry still waiting: what closed before that can't come up again.
  const from = Math.min(now, ...sends.map((s) => s.at)) - 2 * SLACK;
  return { ...d, sends, open, keys, settled: Object.fromEntries(Object.entries(settled).filter(([, t]) => t >= from)), read: { ...d.read, [pid]: now } };
}

export interface FillReader {
  positions(pid: string): Promise<Row[]>;
  orders(pid: string): Promise<Row[]>;
  trades(pid: string, since?: number): Promise<Row[]>;
}

/** Read every account where a key's entry is not settled yet. One that can't be read keeps its last state. */
export async function settleTrades(kv: Kv, client: FillReader, now: number): Promise<void> {
  const { sends } = await readLedger(kv);
  const errors: string[] = [];
  for (const pid of new Set(sends.map((s) => s.pid))) {
    try {
      const positions = await client.positions(pid);
      const orders = await client.orders(pid);
      const fills = await client.trades(pid, Math.min(...sends.filter((s) => s.pid === pid).map((s) => s.at)) - SLACK);
      await change(kv, (d) => settle(d, pid, { positions, orders, fills }, now));
    } catch (e) {
      errors.push(`${pid}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (errors.length) throw new Error(errors.join("; "));
}

/** What a key's trades made after fees, the closed ones and what is already realised on the open ones. */
export const netOf = (d: Ledger, key: string) => clean((d.keys[key]?.net ?? 0) + d.open.reduce((n, o) => n + (o.key === key ? o.net : 0), 0));
/** An entry of this key's went out and its account hasn't been read for a while: its losses may not be in yet. */
export const isBehind = (d: Ledger, key: string, now: number) => d.sends.some((s) => s.key === key && now - Math.max(s.at, d.read[s.pid] ?? 0) > SLACK);

export type KeyResult = { closed: number; net: number; open: number; untied: number };
export function resultOf(d: Ledger, key: string): KeyResult | null {
  const t = d.keys[key], open = d.open.filter((o) => o.key === key);
  if (!t && !open.length) return null;
  return { closed: t?.closed ?? 0, net: netOf(d, key), open: open.filter((o) => o.tied).length, untied: (t?.untied ?? 0) + open.filter((o) => !o.tied).length };
}
