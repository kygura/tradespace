// A Hyperliquid account behind Propr's API: a `fetch` that answers Propr's paths for accounts named hl:0x… and passes the
// rest on, as src/paper/venue.ts does for paper. ProprClient, the engine, the gateway and the algos run on it unchanged, so
// a Hyperliquid account gets the same checks, limits, modes, locks and ids as a Propr one.
//
// What Hyperliquid does differently is settled here:
//   Stops. An entry's stop is sent with it, but Hyperliquid places it only once the entry has filled whole, and drops it when
//   a part-filled entry is cancelled. So `tend` keeps a stop of its own on the filled part until the entry's is there. A
//   market entry gets its stop as soon as its fill is known.
//   Targets go out once the entry is done. Sent with it, one that fills cancels the stop.
//   One net position per coin: an entry against what is held or resting is refused, as it would close it instead.
//   Ids. Every order carries a 128-bit id made from our own (cloid), and that is the order id the rest of Tradespace sees.
// The floor (floor.ts) is checked again on every entry, last thing before it is signed.
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { withLease } from "../exec/lock.ts";
import { isEntry } from "../exec/match.ts";
import type { ProprOrderRequest } from "../exec/propr.ts";
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { HlApi, HlRefused, HlUnsure, fillsSince, isSpot, ownerOf, readMoney, type HlFill, type HlPosition } from "./api.ts";
import { hlAccountId, hlDeskId, isHlAccount } from "./ids.ts";
import { lockedWhy, observe, readFloor, startOf } from "./floor.ts";

type Env = Record<string, string | undefined>;
type Side = "long" | "short";
/** held: kept here, not yet at Hyperliquid. sending: sent, no answer read yet. */
type Status = "held" | "sending" | "open" | "filled" | "cancelled" | "rejected";
export type Kept = {
  intentId: string;
  /** The order id everyone else sees. */
  id: string;
  /** The cloid it works under at Hyperliquid: `id`, or that of the stop that stands in for it. */
  as: string;
  group: string | null;
  type: ProprOrderRequest["type"];
  coin: string;
  side: "buy" | "sell";
  positionSide: Side;
  qty: number;
  price?: string;
  trigger?: string;
  tif: string;
  reduceOnly: boolean;
  closePosition: boolean;
  status: Status;
  filled: number;
  avg?: number;
  /** Stops: how much the one standing in covers. */
  covers?: number;
  /** Stops: sent with the entry, so Hyperliquid places it on a whole fill. */
  native?: boolean;
  at: number;
  updated: number;
  note?: string;
};
type HlOrder = { coin: string; side: "A" | "B"; limitPx: string; sz: string; origSz: string; oid: number; timestamp: number; isTrigger?: boolean; triggerPx?: string; isPositionTpsl?: boolean; reduceOnly?: boolean; orderType?: string; cloid?: string | null };
type Past = { order: HlOrder; status: string; statusTimestamp: number };
type Asset = { name: string; index: number; szDecimals: number; onlyIsolated?: boolean };

const ROWS_KEPT = 300;
/** Ended orders placed outside Tradespace: how many are listed. */
const PAST_KEPT = 300;
/** An order can't be taken this long after it was signed, so one that is not there by then never will be. */
const EXPIRES_MS = 15_000;
const LOST_MS = 60_000;
/** How far through the price a market order may go: entries, and closes, which must get out. */
const SLIP = { entry: 0.02, exit: 0.05, trigger: 0.1 };
const MIN_USD = 10;

class Refusal extends Error {
  constructor(readonly status: number, readonly code: number | null, message: string) {
    super(message);
  }
}
const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const live = (k: Kept) => k.status === "open" || k.status === "sending";
const cloidOf = (s: string) => `0x${bytesToHex(keccak_256(utf8ToBytes(`tradespace:${s}`)).slice(0, 16))}`;
const plain = (x: number, decimals: number) => x.toFixed(decimals).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");

/** A price as Hyperliquid takes it: five significant figures, at most 6 - szDecimals decimals, whole numbers always. */
export function hlPrice(px: number, szDecimals: number): string {
  if (Number.isInteger(px)) return String(px);
  const cut = Number(px.toPrecision(5));
  return plain(cut, Math.max(0, 6 - szDecimals));
}
/** A size, never rounded up. */
export const hlSize = (qty: number, szDecimals: number): string => {
  const p = 10 ** szDecimals;
  return plain(Math.floor(qty * p + 1e-6) / p, szDecimals);
};

export interface HlOptions {
  key: string;
  env: Env;
  kv: Kv;
  fetch: Fetch;
  /** Propr has a key too: its accounts are listed beside this one. */
  propr: boolean;
  now?: () => number;
  cacheMs?: number;
}
export type HlVenue = { fetch: Fetch; /** Keep every filled part under a stop, place targets, follow the floor. Lines worth logging. */ tend: () => Promise<{ busy: boolean; lines: string[] }>; owner: () => Promise<string> };

export function hyperliquidVenue(o: HlOptions): HlVenue {
  const api = new HlApi(o.key, o.env, o.fetch, o.cacheMs);
  const now = o.now ?? Date.now;
  const owner = () => ownerOf(api, o.kv);
  const trading = () => /^(1|true|yes|on)$/i.test(o.env.TRADING_ENABLED?.trim() ?? "");
  const bookKey = (addr: string) => `hl:orders:${hlDeskId(addr)}`;

  // ---------- the record of what was sent ----------

  const load = async (addr: string): Promise<Kept[]> => structuredClone(((await o.kv.getVersioned(bookKey(addr))).value as Kept[] | null) ?? []);
  /** Write these rows over the ones kept under the same intent id. */
  async function save(addr: string, rows: Kept[]): Promise<void> {
    if (!rows.length) return;
    for (let i = 0; i < 8; i++) {
      const { value, version } = await o.kv.getVersioned(bookKey(addr));
      const by = new Map(((value as Kept[] | null) ?? []).map((r) => [r.intentId, r]));
      for (const r of rows) by.set(r.intentId, r);
      const all = [...by.values()].sort((a, b) => b.at - a.at);
      const old = all.filter((r) => !live(r) && r.status !== "held");
      const drop = new Set(old.slice(ROWS_KEPT).map((r) => r.intentId));
      if (await o.kv.setIfVersion(bookKey(addr), version, all.filter((r) => !drop.has(r.intentId)))) return;
    }
    throw new Error("the Hyperliquid order record kept changing");
  }
  const alone = <T>(addr: string, reduce: boolean, fn: () => Promise<T>) => withLease(o.kv, `lock:hl:${hlDeskId(addr)}`, fn, { what: "changing this Hyperliquid account", waitMs: 10_000, ttlMs: 30_000, reduce });

  // ---------- reading ----------

  async function assets(): Promise<Map<string, Asset>> {
    const m = await api.info<{ universe: Array<{ name: string; szDecimals: number; onlyIsolated?: boolean; isDelisted?: boolean }> }>({ type: "meta" }, { keepMs: 10 * 60_000 });
    return new Map(m.universe.map((u, index) => [u.name.toUpperCase(), { name: u.name, index, szDecimals: u.szDecimals, onlyIsolated: u.onlyIsolated }]));
  }
  async function asset(coin: string): Promise<Asset> {
    const a = (await assets()).get(coin.toUpperCase());
    if (!a) throw new Refusal(400, null, `${coin} is not a Hyperliquid perp`);
    return a;
  }
  const workingNow = async (addr: string, fresh = false) => (await api.info<HlOrder[]>({ type: "frontendOpenOrders", user: addr }, { fresh })).filter((x) => !isSpot(x.coin));
  const past = async (addr: string, fresh = false) => (await api.info<Past[]>({ type: "historicalOrders", user: addr }, { fresh })).filter((x) => !isSpot(x.order.coin));

  const endOf = (status: string): Status => (status === "filled" || status === "triggered" ? "filled" : /rejected$/i.test(status) ? "rejected" : status === "open" ? "open" : "cancelled");

  /** Bring the kept rows up to date with what Hyperliquid shows. Returns them all, and the rows that changed. */
  async function settle(addr: string, fresh = false): Promise<{ rows: Kept[]; changed: Kept[]; open: HlOrder[]; hist: Past[] | null }> {
    const [rows, open] = await Promise.all([load(addr), workingNow(addr, fresh)]);
    const byCloid = new Map(open.filter((x) => x.cloid).map((x) => [x.cloid!, x]));
    const changed: Kept[] = [];
    let hist: Past[] | null = null;
    for (const r of rows) {
      if (!live(r)) continue;
      const was = JSON.stringify(r);
      const at = byCloid.get(r.as);
      if (at) {
        r.status = "open";
        if (!at.isTrigger) r.filled = Math.max(r.filled, num(at.origSz) - num(at.sz));
      } else {
        hist ??= await past(addr, fresh);
        let end: { status: string; order: HlOrder; at: number } | null = null;
        const h = hist.find((x) => x.order.cloid === r.as && x.status !== "open");
        if (h) end = { status: h.status, order: h.order, at: h.statusTimestamp };
        else {
          const s = await api.info<{ status: string; order?: { order: HlOrder; status: string; statusTimestamp: number } }>({ type: "orderStatus", user: addr, oid: r.as }, { fresh });
          if (s.status === "order" && s.order) end = { status: s.order.status, order: s.order.order, at: s.order.statusTimestamp };
          else if (r.status === "sending" && now() - r.at > LOST_MS) end = { status: "rejected", order: { origSz: "0", sz: "0" } as HlOrder, at: now() };
        }
        if (end) {
          r.status = endOf(end.status);
          const done = num(end.order.origSz) - num(end.order.sz);
          if (r.status === "filled") r.filled = Math.max(r.filled, isEntry(r) || r.type === "market" ? done || r.qty : r.covers ?? r.qty);
          else if (isEntry(r)) r.filled = Math.max(r.filled, done);
          if (r.status !== "open") r.updated = end.at;
        }
      }
      if (JSON.stringify(r) !== was) changed.push(r);
    }
    // The price of a fill, once, for what filled and has none yet.
    const bare = rows.filter((r) => !live(r) && r.filled > 0 && r.avg == null && now() - r.updated < 60 * 60_000 && (r.type === "limit" || r.type === "market"));
    if (bare.length) {
      const fills = await fillsSince(api, addr, Math.min(...bare.map((r) => r.at)) - 1_000, fresh);
      hist ??= await past(addr, fresh);
      for (const r of bare) {
        const oid = byCloid.get(r.as)?.oid ?? hist.find((x) => x.order.cloid === r.as)?.order.oid;
        const mine = fills.filter((f) => f.oid === oid);
        const sz = mine.reduce((t, f) => t + num(f.sz), 0);
        if (sz > 0) {
          r.avg = mine.reduce((t, f) => t + num(f.sz) * num(f.px), 0) / sz;
          if (!changed.includes(r)) changed.push(r);
        }
      }
    }
    await save(addr, changed);
    return { rows, changed, open, hist };
  }

  const group = (rows: Kept[], r: Kept) => (r.group ? rows.filter((x) => x.group === r.group) : [r]);
  const entryOf = (rows: Kept[], r: Kept) => group(rows, r).find((x) => isEntry(x));

  /** A kept row as Propr lists it; null when Hyperliquid has not shown it yet. */
  function rowOf(rows: Kept[], r: Kept, open: Set<string>): Record<string, unknown> | null {
    const e = entryOf(rows, r);
    let status: string = r.status;
    let qty = r.qty;
    if (r.status === "sending") return null;
    if (r.status === "held") {
      const part = e?.filled ?? 0;
      status = "untriggered";
      if (r.type === "stop_market" && part > 0) {
        // The filled part is only covered by a stop that is there: one that is not must not read as cover.
        if (!(r.as !== r.id && open.has(r.as) && (r.covers ?? 0) >= part * 0.999)) return null;
      }
    } else if (r.status === "open" && r.covers) qty = r.covers;
    else if (r.status === "open" && r.filled > 0) status = "partially_filled";
    return {
      orderId: r.id, orderGroupId: r.group, intentId: r.intentId, type: r.type, side: r.side, positionSide: r.positionSide, base: r.coin, asset: r.coin, quantity: String(qty),
      ...(r.price != null ? { price: r.price } : {}), ...(r.trigger != null ? { triggerPrice: r.trigger } : {}), ...(r.avg != null ? { averageFillPrice: String(r.avg) } : {}),
      timeInForce: r.tif, reduceOnly: r.reduceOnly, closePosition: r.closePosition, status, cumulativeQuantity: String(r.filled), createdAt: new Date(r.at).toISOString(), updatedAt: new Date(r.updated).toISOString(),
      ...(r.note ? { note: r.note } : {}),
    };
  }
  /** An order placed outside Tradespace. */
  function foreignRow(x: HlOrder, status: string, positions: HlPosition[], updated = x.timestamp): Record<string, unknown> {
    const buy = x.side === "B";
    const t = String(x.orderType ?? "Limit").toLowerCase();
    const type = /stop/.test(t) ? (/limit/.test(t) ? "stop_limit" : "stop_market") : /take profit/.test(t) ? (/limit/.test(t) ? "take_profit_limit" : "take_profit_market") : t === "market" ? "market" : "limit";
    const held = positions.find((p) => p.coin === x.coin);
    const orig = num(x.origSz);
    return {
      orderId: String(x.oid), orderGroupId: null, intentId: x.cloid ?? null, type, side: buy ? "buy" : "sell", positionSide: x.reduceOnly ? (buy ? "short" : "long") : buy ? "long" : "short", base: x.coin.toUpperCase(), asset: x.coin.toUpperCase(),
      quantity: String(x.isPositionTpsl && !orig ? Math.abs(num(held?.szi)) : orig), ...(x.isTrigger ? { triggerPrice: x.triggerPx } : { price: x.limitPx }), timeInForce: "GTC", reduceOnly: x.reduceOnly === true, closePosition: x.isPositionTpsl === true && !orig,
      status, cumulativeQuantity: String(Math.max(0, orig - num(x.sz))), createdAt: new Date(x.timestamp).toISOString(), updatedAt: new Date(updated).toISOString(),
    };
  }

  async function orders(addr: string): Promise<Array<Record<string, unknown>>> {
    const { rows, open, hist } = await settle(addr);
    const [ended, money] = await Promise.all([hist ?? past(addr), readMoney(api, addr)]);
    const ours = new Set(rows.flatMap((r) => [r.id, r.as]));
    const here = new Set(open.flatMap((x) => (x.cloid ? [x.cloid] : [])));
    const seen = new Set(open.map((x) => x.oid));
    const other = (x: HlOrder) => !(x.cloid && ours.has(x.cloid));
    const out = [
      ...rows.map((r) => rowOf(rows, r, here)).filter((r) => r != null),
      ...open.filter(other).map((x) => foreignRow(x, num(x.sz) < num(x.origSz) && !x.isTrigger ? "partially_filled" : "open", money.positions)),
      ...ended.filter((x) => x.status !== "open" && !seen.has(x.order.oid) && other(x.order)).filter((x, i, l) => l.findIndex((y) => y.order.oid === x.order.oid) === i).slice(0, PAST_KEPT).map((x) => foreignRow(x.order, endOf(x.status), money.positions, x.statusTimestamp)),
    ];
    return out.sort((a, b) => Date.parse(String(b.createdAt)) - Date.parse(String(a.createdAt)));
  }

  /** The fill that opened each position held now, by coin. */
  function openings(fills: HlFill[]): Map<string, HlFill> {
    const out = new Map<string, HlFill>();
    for (const f of fills) if (num(f.startPosition) === 0 || (num(f.startPosition) > 0 !== (f.side === "B") && num(f.sz) > Math.abs(num(f.startPosition)))) out.set(f.coin, f);
    return out;
  }
  const recentFills = (addr: string) => api.info<HlFill[]>({ type: "userFills", user: addr }).then((l) => l.filter((f) => !isSpot(f.coin) && !f.coin.includes(":")).sort((a, b) => a.time - b.time));

  async function positions(addr: string) {
    const [m, fills] = await Promise.all([readMoney(api, addr), recentFills(addr)]);
    const first = openings(fills);
    return m.positions.map((p) => {
      const f = first.get(p.coin);
      const qty = Math.abs(num(p.szi));
      return {
        positionId: `hl-${p.coin}-${f?.tid ?? (num(p.szi) > 0 ? "long" : "short")}`, base: p.coin.toUpperCase(), asset: p.coin.toUpperCase(), positionSide: num(p.szi) > 0 ? "long" : "short", quantity: String(qty), entryPrice: String(p.entryPx ?? ""),
        markPrice: String(num(p.positionValue) / qty), unrealizedPnl: String(p.unrealizedPnl ?? 0), leverage: String(p.leverage?.value ?? 1), ...(p.liquidationPx ? { liquidationPrice: p.liquidationPx } : {}), status: "open",
        ...(f ? { createdAt: new Date(f.time).toISOString() } : {}),
      };
    });
  }

  /** Fills as Propr's trades, newest first, each under the position it belonged to. */
  async function trades(addr: string) {
    const fills = await recentFills(addr);
    const opened = new Map<string, number>();
    return fills
      .map((f) => {
        const before = num(f.startPosition), buy = f.side === "B";
        const closes = before !== 0 && before > 0 !== buy;
        if (before === 0) opened.set(f.coin, f.tid);
        const id = opened.get(f.coin);
        if (closes && num(f.sz) > Math.abs(before)) opened.set(f.coin, f.tid);
        const side: Side = closes ? (before > 0 ? "long" : "short") : buy ? "long" : "short";
        return { tradeId: String(f.tid), orderId: String(f.oid), positionId: `hl-${f.coin}-${id ?? side}`, base: f.coin.toUpperCase(), asset: f.coin.toUpperCase(), side: buy ? "buy" : "sell", positionSide: side, price: f.px, quantity: f.sz, fee: String(f.feeToken && f.feeToken !== "USDC" ? 0 : num(f.fee)), realizedPnl: String(num(f.closedPnl)), executedAt: new Date(f.time).toISOString() };
      })
      .reverse();
  }

  // ---------- sending ----------

  type Wire = { a: number; b: boolean; p: string; s: string; r: boolean; t: unknown; c: string };
  const slip = (px: number, buy: boolean, by: number) => px * (buy ? 1 + by : 1 - by);
  function wire(a: Asset, r: Pick<Kept, "side" | "type" | "price" | "trigger" | "tif" | "reduceOnly">, qty: number, cloid: string, mid: number): Wire {
    const buy = r.side === "buy";
    const trig = r.type === "stop_market" || r.type === "take_profit_market";
    const px = trig ? slip(Number(r.trigger), buy, SLIP.trigger) : r.type === "market" ? slip(mid, buy, r.reduceOnly ? SLIP.exit : SLIP.entry) : Number(r.price);
    const t = trig ? { trigger: { isMarket: true, triggerPx: hlPrice(Number(r.trigger), a.szDecimals), tpsl: r.type === "stop_market" ? "sl" : "tp" } } : { limit: { tif: r.type === "market" || r.tif === "IOC" ? "Ioc" : r.tif === "GTX" ? "Alo" : "Gtc" } };
    return { a: a.index, b: buy, p: hlPrice(px, a.szDecimals), s: hlSize(qty, a.szDecimals), r: r.reduceOnly, t, c: cloid };
  }
  const send = (orders: Wire[], grouping: "na" | "normalTpsl" = "na") => api.act({ type: "order", orders, grouping }, { expiresAfter: Date.now() + EXPIRES_MS });

  /** What one order's status says. A child of a grouped entry is answered with a word, not an id. */
  function read(s: unknown): { status: Status; filled: number; avg?: number; note?: string } {
    if (typeof s === "string") return { status: "open", filled: 0 };
    const x = (s ?? {}) as { resting?: unknown; filled?: { totalSz?: string; avgPx?: string }; error?: string };
    if (x.filled) return { status: "filled", filled: num(x.filled.totalSz), avg: num(x.filled.avgPx) || undefined };
    if (x.resting) return { status: "open", filled: 0 };
    const note = x.error ?? "not answered";
    return { status: /could not immediately match/i.test(note) ? "cancelled" : "rejected", filled: 0, note };
  }
  const midOf = async (a: Asset) => {
    const m = num((await api.info<Record<string, string>>({ type: "allMids" }, { fresh: true }))[a.name]);
    if (!(m > 0)) throw new Refusal(400, null, `no price for ${a.name}`);
    return m;
  };

  async function place(addr: string, body: { orderGroupId?: string; orders?: ProprOrderRequest[] }): Promise<Kept[]> {
    const reqs = body.orders ?? [];
    if (!reqs.length) throw new Refusal(400, null, "orders: at least one");
    const kept = await load(addr);
    const known = reqs.map((r) => kept.find((x) => x.intentId === r.intentId));
    if (known.every((x) => x)) return known as Kept[];
    if (known.some((x) => x)) throw new Refusal(400, null, "some of these intentIds were already used");
    const entries = reqs.filter(isEntry);
    const coin = reqs[0]!.base.toUpperCase(), side = reqs[0]!.positionSide;
    if (entries.length > 1) throw new Refusal(400, 13066, "one entry order per request");
    if (reqs.some((r) => r.base.toUpperCase() !== coin || r.positionSide !== side)) throw new Refusal(400, null, "one coin and one side per request");
    for (const r of reqs) {
      const px = r.type === "limit" ? r.price : r.type === "market" ? "1" : r.triggerPrice;
      if (!(Number(r.quantity) > 0 || r.closePosition) || !(Number(px) > 0)) throw new Refusal(400, null, "quantity and price: above 0");
      // The side must be the one that opens, or closes, what the order says it does.
      if ((r.side === "buy") !== ((r.positionSide === "long") === isEntry(r))) throw new Refusal(400, null, `a ${r.side} does not ${isEntry(r) ? "open" : "close"} a ${r.positionSide}`);
      if (!isEntry(r) && r.reduceOnly !== true) throw new Refusal(400, null, "a stop or a target must be reduce-only");
    }
    const a = await asset(coin);
    const entry = entries[0];
    const [money, open] = await Promise.all([readMoney(api, addr, true), workingNow(addr, true)]);
    const pos = money.positions.find((p) => p.coin === a.name);
    const held = pos && num(pos.szi) > 0 === (side === "long") ? Math.abs(num(pos.szi)) : 0;
    if (entry) {
      const { floor } = await observe(o.kv, hlDeskId(addr), api, addr, now(), true);
      const locked = lockedWhy(floor);
      if (locked) throw new Refusal(403, null, locked);
      if (!reqs.some((r) => r.type === "stop_market")) throw new Refusal(400, null, "an entry needs its stop in the same request");
      if (!body.orderGroupId) throw new Refusal(400, 13059, "orderGroupId is required for several orders");
      if (pos && !held) throw new Refusal(400, null, `Hyperliquid holds one position per coin: ${coin} is open the other way, so this would close it. Close it first`);
      if (open.some((x) => x.coin === a.name && !x.reduceOnly && !x.isTrigger && (x.side === "B") !== (entry.side === "buy"))) throw new Refusal(400, null, `Hyperliquid holds one position per coin: an entry the other way rests on ${coin}. Cancel it first`);
    } else if (!held) throw new Refusal(400, 13056, "a conditional or reduce-only order needs an open position");

    const t = now();
    const rows = reqs.map((r): Kept => {
      const id = cloidOf(r.intentId);
      const withEntry = !!entry && r !== entry;
      return {
        intentId: r.intentId, id, as: id, group: body.orderGroupId ?? null, type: r.type, coin, side: r.side, positionSide: r.positionSide,
        // Closing never asks for more than is held.
        qty: isEntry(r) || withEntry ? Number(r.quantity) : r.closePosition ? held : Math.min(held, Number(r.quantity)),
        ...(r.price != null ? { price: r.price } : {}), ...(r.triggerPrice != null ? { trigger: r.triggerPrice } : {}), tif: r.timeInForce, reduceOnly: r.reduceOnly, closePosition: r.closePosition, status: withEntry ? "held" : "sending", filled: 0, at: t, updated: t,
      };
    });
    const mid = reqs.some((r) => r.type === "market") ? await midOf(a) : 0;
    const main = entry ? rows.filter((r) => r.intentId === entry.intentId) : rows;
    const stop = entry ? rows.find((r) => r.type === "stop_market")! : null;
    // Only a resting entry takes its stop along; one that fills now gets it for exactly what filled.
    const along = !!stop && entry!.type === "limit" && entry!.timeInForce !== "IOC";
    if (along) stop.native = true;
    // Kept before they go out: an answer that never comes is settled against this.
    await save(addr, rows);
    let answers: unknown[];
    try {
      answers = await send([...main, ...(along ? [stop] : [])].map((r) => wire(a, r, r.qty, r.id, mid)), along ? "normalTpsl" : "na");
    } catch (e) {
      if (e instanceof HlRefused) {
        for (const r of rows) Object.assign(r, { status: "rejected", updated: now(), note: e.message } satisfies Partial<Kept>);
        await save(addr, rows);
        throw new Refusal(400, null, e.message);
      }
      throw e;
    }
    // One error for the whole request comes back alone.
    main.forEach((r, i) => {
      Object.assign(r, read(answers[i] ?? answers[0]), { updated: now() });
      if (r.status === "filled" && r.filled < r.qty * 0.999 && r.type === "limit" && r.tif !== "IOC") r.status = "open";
    });
    if (along) {
      const s = read(answers[1] ?? answers[0]);
      if (s.status === "rejected") Object.assign(stop, { native: false, note: s.note });
      // The entry must not rest with a stop Hyperliquid said no to.
      if (s.status === "rejected" && main[0]!.status === "open") Object.assign(stop, { status: "rejected" });
    }
    if (entry && main[0]!.filled === 0 && !live(main[0]!)) for (const r of rows) if (r !== main[0]) r.status = "cancelled";
    await save(addr, rows);
    if (entry && main[0]!.filled > 0) {
      await tendIn(addr);
      const after = new Map((await load(addr)).map((r) => [r.intentId, r]));
      const out = rows.map((r) => after.get(r.intentId) ?? r);
      const s = out.find((r) => r.intentId === stop!.intentId)!;
      // Filled, and its stop could not be placed: the caller undoes the entry.
      if (s.status === "held" && !((s.covers ?? 0) > 0)) s.status = "rejected";
      return out;
    }
    return rows;
  }

  async function pull(addr: string, coin: string, cloid: string): Promise<boolean> {
    const a = await asset(coin);
    const s = (await api.act({ type: "cancelByCloid", cancels: [{ asset: a.index, cloid }] }))[0];
    return s === "success";
  }

  async function cancel(addr: string, id: string): Promise<boolean> {
    const { rows, open } = await settle(addr, true);
    const r = rows.find((x) => x.id === id);
    if (!r) {
      const x = open.find((y) => String(y.oid) === id);
      if (!x) return false;
      const a = await asset(x.coin);
      return (await api.act({ type: "cancel", cancels: [{ a: a.index, o: x.oid }] }))[0] === "success";
    }
    if (r.status === "held") {
      const covering = r.as !== r.id;
      if (covering) await pull(addr, r.coin, r.as);
      Object.assign(r, { status: "cancelled", updated: now() });
      await save(addr, [r]);
      return true;
    }
    if (!live(r) || !(await pull(addr, r.coin, r.as))) return false;
    if (isEntry(r)) await tendIn(addr);
    else {
      Object.assign(r, { status: "cancelled", updated: now() });
      await save(addr, [r]);
    }
    return true;
  }

  // ---------- keeping stops and targets ----------

  /** One pass over every group still in play. The caller holds the account. */
  async function tendIn(addr: string): Promise<{ busy: boolean; lines: string[] }> {
    const lines: string[] = [];
    const { rows, open } = await settle(addr, true);
    const here = new Set(open.flatMap((x) => (x.cloid ? [x.cloid] : [])));
    const waiting = rows.filter((r) => r.status === "held" && r.group);
    const exits = rows.filter((r) => r.status === "open" && r.reduceOnly);
    if (!waiting.length && !exits.length) return { busy: rows.some(live), lines };
    const money = await readMoney(api, addr, true);
    const heldOn = (r: Kept, a: Asset) => {
      const p = money.positions.find((x) => x.coin === a.name);
      return p && num(p.szi) > 0 === (r.positionSide === "long") ? Math.abs(num(p.szi)) : 0;
    };
    const one = async (r: Kept, a: Asset, qty: number, cloid: string) => {
      const s = read((await send([wire(a, r, qty, cloid, 0)]))[0]);
      if (s.status === "rejected" || s.status === "cancelled") throw new Error(s.note);
    };
    for (const g of new Set(waiting.map((r) => r.group!))) {
      const all = rows.filter((r) => r.group === g);
      const e = all.find((r) => isEntry(r));
      const s = all.find((r) => r.type === "stop_market");
      if (!e || !s || e.status === "sending") continue;
      const a = await asset(e.coin);
      const done = !live(e);
      const drop = (l: Kept[]) => l.forEach((r) => r.status === "held" && Object.assign(r, { status: "cancelled", updated: now() }));
      if (done && !(e.filled > 0)) {
        drop(all);
        await save(addr, all);
        continue;
      }
      if (!(e.filled > 0)) continue;
      const have = heldOn(e, a);
      // The position list can trail the fill by a moment. After that, nothing held means it was closed.
      const lag = now() - e.updated < 10_000;
      const qty = Number(hlSize(have ? Math.min(e.filled, have) : lag ? e.filled : 0, a.szDecimals));
      try {
        if (s.status === "held") {
          const own = here.has(s.id);
          const seen = done && s.native && !own ? await stateOf(addr, s.id) : null;
          if (own || seen === "filled") {
            // Hyperliquid placed the entry's own stop, for all of it: the stand-in goes.
            if (s.as !== s.id && here.has(s.as)) await pull(addr, s.coin, s.as);
            Object.assign(s, { status: own ? "open" : "filled", as: s.id, updated: now() });
            delete s.covers;
          } else {
            const covered = s.as !== s.id && here.has(s.as) ? (s.covers ?? 0) : 0;
            const gone = s.as !== s.id && !here.has(s.as) && (s.covers ?? 0) > 0;
            if (qty > 0 && covered < qty * 0.999 && !(gone && (s.covers ?? 0) >= qty * 0.999)) {
              const cloid = cloidOf(`${s.intentId}:${hlSize(qty, a.szDecimals)}`);
              const old = covered ? s.as : null;
              if (!here.has(cloid)) await one(s, a, qty, cloid);
              Object.assign(s, { as: cloid, covers: qty, updated: now() });
              await save(addr, [s]);
              if (old) await pull(addr, s.coin, old);
            }
            if (done) {
              if (!qty) drop(all);
              else s.status = "open";
            }
          }
          await save(addr, all);
        }
      } catch (err) {
        lines.push(`${e.coin}: NO STOP on ${qty} of the ${e.positionSide} yet (${err instanceof Error ? err.message : String(err)}): trying again`);
        continue;
      }
      if (!done || !qty) continue;
      const targets = all.filter((r) => r.type === "take_profit_market" && r.status === "held");
      if (!targets.length) continue;
      const share = targets.map((x) => Number(hlSize((x.qty * qty) / e.qty, a.szDecimals)));
      share[share.length - 1] = Number(hlSize(qty - share.slice(0, -1).reduce((x, y) => x + y, 0), a.szDecimals));
      // A share too small for Hyperliquid's minimum goes to the nearest target.
      for (let i = 1; i < share.length; i++)
        if (share[i]! * Number(targets[i]!.trigger) < MIN_USD) {
          share[0] = share[0]! + share[i]!;
          share[i] = 0;
        }
      for (const [i, x] of targets.entries()) {
        if (!(share[i]! > 0)) Object.assign(x, { status: "cancelled", updated: now(), note: "too small on its own" });
        else
          try {
            if (!here.has(x.id)) await one(x, a, share[i]!, x.id);
            Object.assign(x, { status: "open", qty: share[i]!, updated: now() });
          } catch (err) {
            if (err instanceof HlUnsure) {
              lines.push(`${x.coin}: target at ${x.trigger} not confirmed: looking again`);
              continue;
            }
            Object.assign(x, { status: "rejected", updated: now(), note: err instanceof Error ? err.message : String(err) });
            lines.push(`${x.coin}: target at ${x.trigger} refused (${x.note}); the stop is in place`);
          }
        await save(addr, [x]);
      }
    }
    // An exit of ours with nothing left to close.
    for (const r of exits) {
      const a = await asset(r.coin);
      if (heldOn(r, a) || now() - r.updated < 10_000 || rows.some((x) => isEntry(x) && live(x) && x.coin === r.coin)) continue;
      if (await pull(addr, r.coin, r.as)) await save(addr, [Object.assign(r, { status: "cancelled" as const, updated: now() })]);
    }
    return { busy: rows.some((r) => live(r) || r.status === "held"), lines };
  }
  async function stateOf(addr: string, cloid: string): Promise<Status | null> {
    const s = await api.info<{ status: string; order?: { status: string } }>({ type: "orderStatus", user: addr, oid: cloid }, { fresh: true });
    return s.status === "order" && s.order ? endOf(s.order.status) : null;
  }

  // ---------- the paths ----------

  /** This account as an entry of Propr's challenge list. */
  async function attempt(addr: string) {
    const id = hlDeskId(addr);
    let f = await readFloor(o.kv, id);
    let note: string | null = null;
    try {
      f = (await observe(o.kv, id, api, addr, now())).floor;
    } catch (e) {
      note = e instanceof Error ? e.message : String(e);
    }
    return { attemptId: id, accountId: hlAccountId(addr), status: "active", venue: "hyperliquid", ...(f ? { initialBalance: startOf(f), maxDrawdownPercent: f.pct, blocked: lockedWhy(f) } : {}), ...(note ? { note } : {}) };
  }

  async function answer(method: string, path: string, q: URLSearchParams, body: () => unknown): Promise<Response> {
    const m = /^\/accounts\/([^/]+)(?:\/(.+))?$/.exec(path);
    const addr = await owner();
    if (!m || decodeURIComponent(m[1]!) !== hlAccountId(addr)) throw new Refusal(404, null, "the saved Hyperliquid key does not reach this account");
    const what = m[2] ?? "";
    const page = <T>(l: T[]) => {
      const off = Number(q.get("offset") ?? 0), lim = Number(q.get("limit") ?? 20);
      return json({ data: l.slice(off, off + lim), total: l.length });
    };
    if (method === "GET") {
      if (!what) {
        const x = await readMoney(api, addr);
        return json({ accountId: hlAccountId(addr), balance: String(x.equity - x.upnl), totalUnrealizedPnl: String(x.upnl), marginBalance: String(x.equity), isolatedPositionMargin: "0" });
      }
      if (what === "positions") return page(await positions(addr));
      if (what === "orders") return page((await orders(addr)).filter((x) => !q.get("status") || x.status === q.get("status")));
      if (what === "trades") return page(await trades(addr));
    }
    const mc = /^margin-config\/([^/]+)$/.exec(what);
    if (mc && method === "GET") {
      const a = await asset(decodeURIComponent(mc[1]!));
      const x = await api.info<{ leverage?: { type?: string; value?: number } }>({ type: "activeAssetData", user: addr, coin: a.name }, { fresh: true });
      // One that only takes isolated margin is as set as it can be.
      return json({ configId: a.name, leverage: String(x.leverage?.value ?? 1), marginMode: a.onlyIsolated ? "cross" : (x.leverage?.type ?? "cross") });
    }
    if (method !== "GET" && !trading()) throw new Refusal(403, null, "TRADING_ENABLED is not true: nothing sent");
    if (method === "POST" && what === "orders") {
      const b = body() as { orderGroupId?: string; orders?: ProprOrderRequest[] };
      const done = await alone(addr, !(b.orders ?? []).some(isEntry), () => place(addr, b));
      return json({ data: done.map((r) => ({ orderId: r.id, intentId: r.intentId, status: r.status === "held" ? "untriggered" : r.status, cumulativeQuantity: String(r.filled), ...(r.note ? { note: r.note } : {}) })) }, 201);
    }
    const c = /^orders\/([^/]+)\/cancel$/.exec(what);
    if (method === "POST" && c) {
      if (!(await alone(addr, true, () => cancel(addr, decodeURIComponent(c[1]!))))) throw new Refusal(400, 13053, "order already filled, cancelled or expired");
      return json({}, 201);
    }
    if (mc && method === "PUT") {
      const x = body() as { asset?: string; leverage?: number };
      const a = await asset(String(x?.asset ?? ""));
      if (!(Number(x.leverage) >= 1)) throw new Refusal(400, null, "leverage: 1 or more");
      await api.act({ type: "updateLeverage", asset: a.index, isCross: !a.onlyIsolated, leverage: Math.floor(Number(x.leverage)) });
      return json({});
    }
    throw new Refusal(404, null, `no ${method} ${what || "account"} on a Hyperliquid account`);
  }

  const venueFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!/(^|\.)propr\.xyz$/i.test(url.hostname)) return o.fetch(input, init);
    const path = url.pathname.replace(/^\/v1/, "");
    const method = (init?.method ?? "GET").toUpperCase();
    const named = /^\/accounts\/([^/]+)/.exec(path);
    try {
      if (method === "GET" && path === "/challenge-attempts") {
        // Read together: Propr's own list decides whether this one worked.
        const mine = owner().then(attempt).catch((e) => ({ hidden: e instanceof Error ? e.message : String(e) }));
        const first = num(url.searchParams.get("offset")) === 0;
        if (!o.propr) return json({ data: first && !("hidden" in (await mine)) ? [await mine] : [], total: "hidden" in (await mine) ? 0 : 1 });
        const r = await o.fetch(input, init);
        if (!r.ok || !first || "hidden" in (await mine)) return r;
        const b = (await r.json()) as { data?: unknown[]; total?: number } | unknown[];
        return json(Array.isArray(b) ? [...b, await mine] : { ...b, data: [...(b.data ?? []), await mine], ...(b.total != null ? { total: b.total + 1 } : {}) });
      }
      if (named && isHlAccount(decodeURIComponent(named[1]!))) return await answer(method, path, url.searchParams, () => JSON.parse(String(init?.body ?? "null")));
      // Without a Propr key only the public pages are asked.
      if (!o.propr && path !== "/leverage-limits/effective" && path !== "/health") throw new Refusal(404, null, "there is no Propr key");
      return await o.fetch(input, init);
    } catch (e) {
      if (e instanceof Refusal) return json({ code: e.code, message: e.message }, e.status);
      if (e instanceof HlRefused) return json({ message: e.message }, 400);
      return json({ message: e instanceof Error ? e.message : String(e) }, 503);
    }
  }) as Fetch;

  return {
    fetch: venueFetch,
    owner,
    tend: async () => {
      const addr = await owner();
      const { floor } = await observe(o.kv, hlDeskId(addr), api, addr, now());
      if (!trading()) return { busy: false, lines: floor.lockedAt ? [lockedWhy(floor)!] : [] };
      // Not while an order is going out: the next pass is seconds away.
      const r = await alone(addr, false, () => tendIn(addr));
      return { busy: r.busy, lines: [...(floor.lockedAt ? [lockedWhy(floor)!] : []), ...r.lines] };
    },
  };
}
