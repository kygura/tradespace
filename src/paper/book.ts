// The paper account's book: cash, positions, orders and fills, and the rules that fill them from Hyperliquid's bars. Pure:
// no I/O, no clock. src/paper/venue.ts puts Propr's own API in front of it, so the engine, the gateway, the locks and the
// checks run on it unchanged. Its rows carry Propr's field names for the same reason.
//
// How a bar fills an order (the pessimistic reading wherever a bar leaves two):
//   an order counts from the first bar that opens after it was placed; what the rest of its own minute did is not seen
//   a limit entry fills only when price trades THROUGH it, a touch is not a fill
//   a stop and a target in one bar: the stop
//   the bar an entry fills in: its stop counts, its target does not (the target may have come first)
//   a stop the bar opened beyond fills at the open
//   stops and targets are market orders: they pay the slippage the setup grades assume (src/desk/grade.ts)
// Every fill pays the firm's fee. Funding, partial fills of a resting limit and liquidation are not modelled.
import { SLIPPAGE_BPS } from "../desk/grade.ts";
import { isEntry, isOpen } from "../exec/match.ts";
import { FEE } from "../journal/firms.ts";
import type { Bar } from "../types.ts";

export type Side = "long" | "short";
export type PaperOrder = {
  orderId: string;
  orderGroupId: string | null;
  intentId: string;
  type: string;
  side: "buy" | "sell";
  positionSide: Side;
  base: string;
  asset: string;
  quantity: string;
  price?: string;
  triggerPrice?: string;
  timeInForce: string;
  reduceOnly: boolean;
  closePosition: boolean;
  status: "open" | "filled" | "cancelled" | "rejected";
  cumulativeQuantity: string;
  averageFillPrice?: string;
  createdAt: string;
  updatedAt: string;
  /** Bars that open at or after this may fill it. Null: a stop or target whose entry still rests. */
  activeFrom: number | null;
};
export type PaperPosition = { positionId: string; coin: string; side: Side; qty: number; entry: number; createdAt: string };
export type PaperTrade = {
  tradeId: string;
  orderId: string;
  positionId: string;
  base: string;
  asset: string;
  side: "buy" | "sell";
  positionSide: Side;
  type: string;
  price: string;
  quantity: string;
  fee: string;
  realizedPnl: string;
  executedAt: string;
};
export type PaperBook = {
  v: 1;
  start: number;
  startedAt: string;
  /** The closed balance: the start, plus every realised result, less every fee. */
  cash: number;
  seq: number;
  positions: PaperPosition[];
  /** Oldest first. */
  orders: PaperOrder[];
  /** Oldest first. */
  trades: PaperTrade[];
  leverage: Record<string, number>;
  /** Per coin with something open: the last bar read. Read again next time, since it was still forming. */
  bars: Record<string, number>;
};

export const PAPER_START = 10_000;
const KEPT_ORDERS = 400;
const KEPT_TRADES = 1_500;
const EPS = 1e-9;

export const newBook = (now: number, start = PAPER_START): PaperBook => ({ v: 1, start, startedAt: iso(now), cash: start, seq: 0, positions: [], orders: [], trades: [], leverage: {}, bars: {} });

const iso = (ms: number) => new Date(ms).toISOString();
const clean = (x: number) => Number(x.toPrecision(12));
export const slipOf = (coin: string) => (SLIPPAGE_BPS[coin] ?? 10) / 10_000;

export const nextId = (b: PaperBook, kind: string) => `urn:prp-${kind}:paper-${Date.parse(b.startedAt).toString(36)}-${(++b.seq).toString(36)}`;
export const positionOf = (b: PaperBook, coin: string, side: Side) => b.positions.find((p) => p.coin === coin && p.side === side);

/** Coins that need a price: held, or with an order working. */
export const liveCoins = (b: PaperBook): string[] => [...new Set([...b.positions.map((p) => p.coin), ...b.orders.filter(isOpen).map((o) => o.base)])];

/** From when a coin's bars are still to be read. */
export function readFrom(b: PaperBook, coin: string): number {
  const seen = b.bars[coin];
  if (seen != null) return seen;
  const since = [...b.orders.filter((o) => isOpen(o) && o.base === coin).map((o) => Date.parse(o.createdAt)), ...b.positions.filter((p) => p.coin === coin).map((p) => Date.parse(p.createdAt))];
  return Math.min(...since);
}

/** Fill `qty` of an order at `px`. An exit takes at most what is held; one with nothing to take is cancelled. */
export function fill(b: PaperBook, o: PaperOrder, qty: number, px: number, at: number): void {
  const coin = o.base;
  let p = positionOf(b, coin, o.positionSide);
  let pnl = 0;
  let q = qty;
  if (o.reduceOnly) {
    q = p ? Math.min(qty, p.qty) : 0;
    if (!p || !(q > 0)) {
      o.status = "cancelled";
      o.updatedAt = iso(at);
      return;
    }
    pnl = (p.side === "long" ? px - p.entry : p.entry - px) * q;
    p.qty = clean(p.qty - q);
  } else if (p) {
    p.entry = clean((p.entry * p.qty + px * q) / (p.qty + q));
    p.qty = clean(p.qty + q);
  } else {
    p = { positionId: nextId(b, "position"), coin, side: o.positionSide, qty: q, entry: px, createdAt: iso(at) };
    b.positions.push(p);
  }
  const fee = (q * px * FEE.propr) / 100;
  b.cash = clean(b.cash + pnl - fee);
  o.status = "filled";
  o.cumulativeQuantity = String(q);
  o.averageFillPrice = String(clean(px));
  o.updatedAt = iso(at);
  b.trades.push({
    tradeId: nextId(b, "trade"), orderId: o.orderId, positionId: p.positionId, base: coin, asset: coin, side: o.side, positionSide: o.positionSide, type: o.type,
    price: String(clean(px)), quantity: String(q), fee: String(clean(fee)), realizedPnl: String(clean(pnl)), executedAt: iso(at),
  });
  if (p.qty <= EPS) {
    b.positions = b.positions.filter((x) => x !== p);
    dropExits(b, coin, o.positionSide, at);
  }
}

/** Flat: the side's leftover exits go, except those of an entry that still rests. */
function dropExits(b: PaperBook, coin: string, side: Side, at: number) {
  for (const o of b.orders) if (isOpen(o) && o.reduceOnly && o.base === coin && o.positionSide === side && o.activeFrom != null) end(o, at);
}

export function end(o: PaperOrder, at: number, status: "cancelled" | "rejected" = "cancelled") {
  o.status = status;
  o.updatedAt = iso(at);
}

/** The exits waiting on an entry start to count (`stopFrom`, `targetFrom`: the first bar that may fill them). */
export function armExits(b: PaperBook, entry: PaperOrder, stopFrom: number, targetFrom: number) {
  for (const o of b.orders) if (o.reduceOnly && isOpen(o) && o.activeFrom == null && o.orderGroupId && o.orderGroupId === entry.orderGroupId) o.activeFrom = o.type === "stop_market" ? stopFrom : targetFrom;
}

/** Cancel an order. An entry takes the exits that waited on it with it. False when it was no longer working. */
export function cancel(b: PaperBook, orderId: string, now: number): boolean {
  const o = b.orders.find((x) => x.orderId === orderId);
  if (!o || !isOpen(o)) return false;
  end(o, now);
  if (isEntry(o)) for (const x of b.orders) if (isOpen(x) && x.activeFrom == null && x.orderGroupId && x.orderGroupId === o.orderGroupId) end(x, now);
  return true;
}

/** Run a coin's bars (oldest first) over the book. Running the same bars twice changes nothing. */
export function settle(b: PaperBook, coin: string, bars: Bar[], barMs: number, now: number): void {
  const from = b.bars[coin] ?? -Infinity;
  for (const bar of bars) {
    if (bar.t < from || bar.t > now) continue;
    const at = Math.min(bar.t + barMs - 1, now);
    const live = (o: PaperOrder) => isOpen(o) && o.base === coin && o.activeFrom != null && o.activeFrom <= bar.t;
    const stops = () => {
      for (const o of b.orders.filter((x) => live(x) && x.type === "stop_market")) {
        if (!isOpen(o)) continue;
        const trig = Number(o.triggerPrice);
        if (o.side === "sell" ? bar.l > trig : bar.h < trig) continue;
        const px = o.side === "sell" ? Math.min(trig, bar.o) * (1 - slipOf(coin)) : Math.max(trig, bar.o) * (1 + slipOf(coin));
        fill(b, o, Number(o.quantity), px, at);
      }
    };
    stops();
    for (const o of b.orders.filter((x) => live(x) && x.reduceOnly && x.type !== "stop_market")) {
      if (!isOpen(o)) continue;
      const sell = o.side === "sell";
      if (o.type === "take_profit_market") {
        const trig = Number(o.triggerPrice);
        if (sell ? bar.h >= trig : bar.l <= trig) fill(b, o, Number(o.quantity), trig * (sell ? 1 - slipOf(coin) : 1 + slipOf(coin)), at);
      } else if (o.type === "limit") {
        const px = Number(o.price);
        if (sell ? bar.h > px : bar.l < px) fill(b, o, Number(o.quantity), px, at);
      }
    }
    let entered = false;
    for (const o of b.orders.filter((x) => live(x) && isEntry(x))) {
      const px = Number(o.price);
      if (!(o.side === "buy" ? bar.l < px : bar.h > px)) continue;
      fill(b, o, Number(o.quantity), px, at);
      armExits(b, o, bar.t, bar.t + 1);
      entered = true;
    }
    if (entered) stops();
    b.bars[coin] = bar.t;
  }
}

/** Forget what no read needs: bars of coins with nothing open, and the oldest closed orders and trades. */
export function trim(b: PaperBook): void {
  const live = new Set(liveCoins(b));
  for (const c of Object.keys(b.bars)) if (!live.has(c)) delete b.bars[c];
  let extra = b.orders.length - KEPT_ORDERS;
  if (extra > 0) b.orders = b.orders.filter((o) => isOpen(o) || extra-- <= 0);
  if (b.trades.length > KEPT_TRADES) b.trades = b.trades.slice(-KEPT_TRADES);
}

export const uPnl = (p: PaperPosition, mark: number) => (p.side === "long" ? mark - p.entry : p.entry - mark) * p.qty;

/** The balance at 00:00 UTC: today's results and fees taken back out. */
export function dayStart(b: PaperBook, now: number): number {
  const day = iso(now).slice(0, 10);
  return clean(b.trades.filter((t) => t.executedAt.slice(0, 10) === day).reduce((s, t) => s - Number(t.realizedPnl) + Number(t.fee), b.cash));
}

/** Average price of taking `qty` from one side of the book, best first, never past `limit`. What the visible levels do not
 * hold is priced at the last one used (or the limit). Null when there is no level to take. */
export function walk(levels: Array<{ px: number; sz: number }>, qty: number, limit?: { px: number; buy: boolean }): number | null {
  let left = qty;
  let paid = 0;
  let last: number | null = null;
  for (const l of levels) {
    if (limit && (limit.buy ? l.px > limit.px : l.px < limit.px)) break;
    const q = Math.min(left, l.sz);
    paid += q * l.px;
    left -= q;
    last = l.px;
    if (left <= EPS) return paid / qty;
  }
  return last == null ? null : (paid + left * (limit?.px ?? last)) / qty;
}
