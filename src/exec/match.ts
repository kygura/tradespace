// Which position an order at Propr belongs to. One matcher for every reader and sender: the account read, the journal
// sync, the guard and the cancel and close paths must never disagree on whether a position has its stop.
import { OPEN_ORDER_STATUSES } from "./propr.ts";

type Row = Record<string, unknown>;

export const isOpen = (o: Row) => OPEN_ORDER_STATUSES.includes(String(o.status));
export const isEntry = (o: Row) => (o.type === "market" || o.type === "limit") && o.reduceOnly !== true;
export const coinOf = (o: Row) => String(o.base ?? o.asset ?? "").toUpperCase();

/** The side of the position an order opens or reduces. The stop of a short opened by hand does not come back from Propr
 * with `positionSide: "short"`, so a reduce-only order goes by what it can close: a buy closes a short. */
export const actsOn = (o: Row): "long" | "short" => {
  const side = String(o.side).toLowerCase();
  if (o.reduceOnly === true && (side === "buy" || side === "sell")) return side === "buy" ? "short" : "long";
  return o.positionSide === "short" ? "short" : "long";
};

/** Whether an order reduces this position: by Propr's position id, else by coin and side. */
export const reduces = (o: Row, p: { coin: string; side: string; positionId?: unknown }): boolean =>
  o.reduceOnly === true && ((!!o.positionId && o.positionId === p.positionId) || (coinOf(o) === String(p.coin).toUpperCase() && actsOn(o) === p.side));

/** How much of the held position a stop covers. One in the group of an entry still resting covers only what that entry has
 * filled so far; one with no quantity, or that closes the position, covers it all (Infinity). */
export const coverOf = (stop: Row, orders: Row[]): number => {
  const abs = (v: unknown) => Math.abs(Number(v ?? 0)) || 0;
  const entry = stop.orderGroupId ? orders.find((o) => o.orderGroupId === stop.orderGroupId && isEntry(o) && isOpen(o)) : undefined;
  const qty = stop.closePosition === true ? Infinity : abs(stop.quantity) || Infinity;
  return entry ? Math.min(qty, abs(entry.cumulativeQuantity)) : qty;
};

/** Order group → the id of the entry in it that is still working. A bracket in one of these belongs to that entry: once
 * the entry fills, its stop is the only one covering that part. */
export const restingGroups = (orders: Row[]): Map<unknown, string> =>
  new Map(orders.filter((o) => isOpen(o) && isEntry(o) && o.orderGroupId).map((o) => [o.orderGroupId, String(o.orderId ?? "")]));
