// An accepted decision as Propr orders. The engine's numbers go out exactly: one request per leg (Propr takes one entry
// per request), each with its entry, a reduce-only stop for the leg's quantity and a reduce-only take-profit per target
// that splits the leg's quantity, all in one orderGroupId so a rung is protected the moment it fills. Nothing here
// re-sizes: the quantity, price, stop and targets are the decision's.
//
// Ids are deterministic: the same trade sent again inside one bucket carries the same intentIds, and the executor
// refuses to send ids the account already carries. They carry the tag "ENG" (not the executor's "PRX" or the agent's
// "AGT"), so neither of those paths' sweeps ever treats an engine order as its own.
import { qtyDecimals } from "../desk/risk.ts";
import type { ProprOrderRequest } from "../exec/propr.ts";
import { idBucket, ulid } from "../exec/ulid.ts";
import { floorQty } from "../orders/sizing.ts";
import type { AcceptedDecision, ClipOrder, Intent } from "./types.ts";

export const ENGINE_TAG = "ENG";
/** Sent again inside this window, a trade gets the same ids. */
export const ENGINE_ID_BUCKET_MS = 15 * 60_000;
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** An engine order id: ten characters of time, "ENG", the rung, the rest. */
export const isEngineId = (id: unknown): id is string => typeof id === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id) && id.slice(10, 13) === ENGINE_TAG;

export function engineId(timeMs: number, seed: string, rung: number, role: string): string {
  const base = ulid(timeMs, `${seed}:${rung}:${role}`);
  return base.slice(0, 10) + ENGINE_TAG + ALPHABET[rung % 32] + base.slice(14);
}

export type EngineRequest = { orderGroupId: string; orders: ProprOrderRequest[] };

/** The trade's identity: account, coin, side and levels. Not the caller, the reason or the clock. */
export const seedOf = (proprAccountId: string, d: Pick<AcceptedDecision, "coin" | "side" | "stop" | "targets" | "legs">, salt?: string) =>
  [proprAccountId, d.coin, d.side, d.stop, d.targets.join("/"), d.legs.map((l) => `${l.price}x${l.qty}`).join(","), ...(salt ? [salt] : [])].join(":");

/** The id of a clip's entry or stop, known before it is sent (the runner looks for it after a restart). */
export const clipId = (proprAccountId: string, c: ClipOrder, role: "entry" | "stop" | "group") => engineId(idBucket(c.idAt, ENGINE_ID_BUCKET_MS), `${proprAccountId}:${c.algo}:${c.n}`, 0, role);

/** Quantity decimals for the coin: the intent's venue figure when it has one, else the desk's table. */
export const decimalsOf = (d: Pick<AcceptedDecision, "coin" | "avgEntry">, intent: Pick<Intent, "market">): number => intent.market?.szDecimals ?? qtyDecimals(d.coin, d.avgEntry);

/** The slices a leg's quantity is split into across `k` targets: equal, floored to the venue's decimals, the last takes
 * the remainder. A slice that floors to nothing is dropped (the target above it still takes profit on what is left). */
export function slices(qty: number, k: number, szDecimals: number): number[] {
  if (k <= 0) return [];
  const out: number[] = [];
  let left = qty;
  for (let j = 0; j < k; j++) {
    const q = j === k - 1 ? floorQty(left, szDecimals) : floorQty(qty / k, szDecimals);
    left -= q;
    out.push(q);
  }
  return out;
}

export function engineRequests(d: AcceptedDecision, intent: Pick<Intent, "orderType" | "postOnly" | "market" | "idSalt" | "clip" | "exit">, proprAccountId: string, now: number): EngineRequest[] {
  const long = d.side === "long";
  const exit = long ? "sell" : "buy";
  const sz = decimalsOf(d, intent);
  const seed = seedOf(proprAccountId, d, intent.idSalt);
  const t = idBucket(now, ENGINE_ID_BUCKET_MS);
  const market = intent.orderType === "market";
  const c = intent.clip;
  if (c) {
    const leg = d.legs[0]!;
    const common = { accountId: proprAccountId, exchange: "hyperliquid" as const, positionSide: d.side, productType: "perp" as const, asset: d.coin, base: d.coin, quote: "USDC" as const, closePosition: false, quantity: String(leg.qty) };
    return [
      {
        orderGroupId: clipId(proprAccountId, c, "group"),
        orders: [
          { ...common, intentId: clipId(proprAccountId, c, "entry"), type: "limit", side: long ? "buy" : "sell", timeInForce: c.tif, price: String(c.price), reduceOnly: false },
          { ...common, intentId: clipId(proprAccountId, c, "stop"), type: "stop_market", side: exit, timeInForce: "GTC", triggerPrice: String(d.stop), reduceOnly: true },
        ],
      },
    ];
  }
  return d.legs.map((leg, i) => {
    const common = { accountId: proprAccountId, exchange: "hyperliquid" as const, positionSide: d.side, productType: "perp" as const, asset: d.coin, base: d.coin, quote: "USDC" as const, closePosition: false };
    const entry: ProprOrderRequest = market
      ? { ...common, intentId: engineId(t, seed, i, "entry"), type: "market", side: long ? "buy" : "sell", timeInForce: "IOC", quantity: String(leg.qty), reduceOnly: false }
      : { ...common, intentId: engineId(t, seed, i, "entry"), type: "limit", side: long ? "buy" : "sell", timeInForce: intent.postOnly ? "GTX" : "GTC", price: String(leg.price), quantity: String(leg.qty), reduceOnly: false };
    const orders: ProprOrderRequest[] = [entry, { ...common, intentId: engineId(t, seed, i, "stop"), type: "stop_market", side: exit, timeInForce: "GTC", triggerPrice: String(d.stop), quantity: String(leg.qty), reduceOnly: true }];
    // "trail": half comes off at the first target, and the rest has no take-profit (src/desk/exit.ts trails its stop).
    (intent.exit === "trail" ? [floorQty(leg.qty / 2, sz)] : slices(leg.qty, d.targets.length, sz)).forEach((q, j) => {
      if (!(q > 0)) return;
      orders.push({ ...common, intentId: engineId(t, seed, i, `tp${j}`), type: "take_profit_market", side: exit, timeInForce: "GTC", triggerPrice: String(d.targets[j]), quantity: String(q), reduceOnly: true });
    });
    return { orderGroupId: engineId(t, seed, i, "group"), orders };
  });
}

/** The reduce-only market order that undoes exactly `qty` of one leg's entry that filled before its stop was refused:
 * the leg's own coin, side and positionSide, a quantity that is the filled amount and nothing more. The id is the
 * leg's (tag ENG, role "undo"), so it can never be mistaken for another order. */
export function undoCloseRequest(d: Pick<AcceptedDecision, "coin" | "side" | "stop" | "targets" | "legs">, proprAccountId: string, now: number, leg: number, qty: number, salt?: string): ProprOrderRequest {
  const t = idBucket(now, ENGINE_ID_BUCKET_MS);
  return {
    accountId: proprAccountId, exchange: "hyperliquid", positionSide: d.side, productType: "perp", asset: d.coin, base: d.coin, quote: "USDC",
    intentId: engineId(t, seedOf(proprAccountId, d, salt), leg, "undo"), type: "market", side: d.side === "long" ? "sell" : "buy", timeInForce: "IOC",
    quantity: String(qty), reduceOnly: true, closePosition: false,
  };
}
