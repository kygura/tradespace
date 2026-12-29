// A paper Propr: a `fetch` that answers Propr's API from the paper book (src/paper/book.ts) and passes every other host
// through. ProprClient, the engine and the order gateway run on it unchanged, so what an agent learns on paper is what the
// live path does. No request for a Propr host ever leaves from here, with one exception: the public leverage table, read
// without a key, so paper has the live caps.
//
// Fills are worked out when the account is read, from Hyperliquid's bars since the last read: nothing runs in between, and
// a restart loses nothing. When the prices cannot be read the call fails, as a Propr outage would.
import { isEntry, isOpen } from "../exec/match.ts";
import type { ProprOrderRequest } from "../exec/propr.ts";
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { hlBook, hlCandles, hlMids } from "../sources/hyperliquid.ts";
import type { Bar } from "../types.ts";
import { PAPER_ACCOUNT } from "./kv.ts";
import { armExits, cancel, dayStart, end, fill, liveCoins, newBook, nextId, positionOf, readFrom, settle, trim, uPnl, walk, type PaperBook, type PaperOrder } from "./book.ts";

export { PAPER_ACCOUNT };
export const BOOK_KEY = "book";
const MIN = 60_000;
const HOUR = 3_600_000;
/** Bars are read once per call for this long (one tool call reads the account several times). */
const BARS_TTL_MS = 3_000;
/** The bar reached is saved at least this often, so a quiet account does not read further back each time. */
const SAVE_EVERY_MS = 30 * MIN;
const TYPES = new Set(["market", "limit", "stop_market", "take_profit_market"]);

/** The finest bars Hyperliquid still has for a span (it keeps the latest 5,000 of each). */
export const barFor = (spanMs: number): { interval: string; ms: number } => (spanMs <= 72 * HOUR ? { interval: "1m", ms: MIN } : spanMs <= 40 * 24 * HOUR ? { interval: "15m", ms: 15 * MIN } : { interval: "1h", ms: HOUR });

class Refusal extends Error {
  constructor(readonly status: number, readonly code: number | null, message: string) {
    super(message);
  }
}
const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });

export type PaperVenue = { fetch: Fetch; /** The settled book, and the marks it was settled at. */ read: () => Promise<{ book: PaperBook; marks: Record<string, number> }>; reset: (start: number) => Promise<PaperBook> };

/** `kv` is the paper store (src/paper/kv.ts). */
export function paperVenue(o: { kv: Kv; fetch: Fetch; now: () => number }): PaperVenue {
  const marks: Record<string, number> = {};
  const cache = new Map<string, { at: number; bars: Promise<{ bars: Bar[]; ms: number }> }>();
  const barsOf = (coin: string, from: number, now: number) => {
    const hit = cache.get(coin);
    if (hit && now - hit.at < BARS_TTL_MS && now >= hit.at) return hit.bars;
    const span = Math.max(now - from, 5 * MIN);
    const { interval, ms } = barFor(span);
    const bars = hlCandles(coin, interval, span / HOUR, o.fetch, now).then((x) => ({ bars: x, ms }));
    cache.set(coin, { at: now, bars });
    bars.catch(() => cache.delete(coin));
    return bars;
  };

  async function settleAll(b: PaperBook, now: number): Promise<void> {
    await Promise.all(
      liveCoins(b).map(async (coin) => {
        const { bars, ms } = await barsOf(coin, readFrom(b, coin), now);
        settle(b, coin, bars, ms, now);
        const mark = bars.at(-1)?.c ?? (await hlMids(o.fetch))[coin];
        if (!(mark != null && mark > 0)) throw new Error(`no price for ${coin}`);
        marks[coin] = mark;
      }),
    );
    trim(b);
  }

  /** Read the book, settle it, run `fn` on it and save what changed. A writer that got there first: all of it again. */
  let tail: Promise<unknown> = Promise.resolve();
  function withBook<T>(fn: (b: PaperBook, now: number) => Promise<T> | T): Promise<T> {
    const run = async () => {
      for (let i = 0; i < 6; i++) {
        const now = o.now();
        const { value, version } = await o.kv.getVersioned(BOOK_KEY);
        const b = value ? (structuredClone(value) as PaperBook) : newBook(now);
        const before = JSON.stringify({ ...b, bars: null });
        const seen = { ...b.bars };
        await settleAll(b, now);
        const out = await fn(b, now);
        const moved = JSON.stringify({ ...b, bars: null }) !== before || Object.entries(b.bars).some(([c, t]) => t - (seen[c] ?? t) > SAVE_EVERY_MS);
        if (!moved || (await o.kv.setIfVersion(BOOK_KEY, version, b))) return out;
      }
      throw new Error("the paper book kept changing: try again");
    };
    const next = tail.then(run, run);
    tail = next.catch(() => {});
    return next;
  }

  async function place(b: PaperBook, now: number, body: { orderGroupId?: string; orders?: ProprOrderRequest[] }): Promise<PaperOrder[]> {
    const reqs = body.orders ?? [];
    if (!reqs.length) throw new Refusal(400, null, "orders: at least one");
    const known = reqs.map((r) => b.orders.find((x) => x.intentId === r.intentId));
    if (known.every((x) => x)) return known as PaperOrder[];
    if (known.some((x) => x)) throw new Refusal(400, null, "some of these intentIds were already used");
    if (reqs.filter(isEntry).length > 1) throw new Refusal(400, 13066, "one entry order per request");
    if (reqs.length > 1 && !body.orderGroupId) throw new Refusal(400, 13059, "orderGroupId is required for several orders");
    for (const r of reqs) {
      if (!TYPES.has(r.type)) throw new Refusal(400, null, `type ${r.type} is not simulated`);
      const needs = r.type === "limit" ? r.price : r.type === "market" ? "1" : r.triggerPrice;
      if (!(Number(r.quantity) > 0) || !(Number(needs) > 0)) throw new Refusal(400, null, "quantity and price: above 0");
      if (r.accountId !== PAPER_ACCOUNT) throw new Refusal(400, null, "the order names another account");
    }
    const coin = reqs[0]!.base;
    const side = reqs[0]!.positionSide;
    if (reqs.some((r) => r.base !== coin || r.positionSide !== side)) throw new Refusal(400, null, "one coin and one side per request");
    const asked = reqs.find(isEntry);
    if (!asked && !positionOf(b, coin, side)) throw new Refusal(400, 13056, "a conditional or reduce-only order needs an open position or an entry in its group");

    const book = await hlBook(coin, o.fetch);
    const bid = book.bids[0]?.px, ask = book.asks[0]?.px;
    if (!bid || !ask) throw new Refusal(400, null, `${coin} has no two-sided book now`);
    marks[coin] ??= (bid + ask) / 2;
    const group = body.orderGroupId ?? null;
    const at = new Date(now).toISOString();
    const row = (r: ProprOrderRequest): PaperOrder => ({
      orderId: nextId(b, "order"), orderGroupId: group, intentId: r.intentId, type: r.type, side: r.side, positionSide: r.positionSide, base: r.base, asset: r.asset, quantity: r.quantity,
      ...(r.price != null ? { price: r.price } : {}), ...(r.triggerPrice != null ? { triggerPrice: r.triggerPrice } : {}),
      timeInForce: r.timeInForce, reduceOnly: r.reduceOnly === true, closePosition: r.closePosition === true, status: "open", cumulativeQuantity: "0", createdAt: at, updatedAt: at, activeFrom: asked && !isEntry(r) ? null : now,
    });
    const rows = reqs.map(row);
    b.orders.push(...rows);

    /** Fill at once what the book fills at once: market orders, and limits that cross it (never a post-only one). */
    const take = (x: PaperOrder) => {
      const buy = x.side === "buy";
      const crosses = x.type === "market" || (x.type === "limit" && (buy ? Number(x.price) >= ask : Number(x.price) <= bid));
      if (!crosses) return x.timeInForce === "IOC" && x.type === "limit" ? end(x, now) : undefined;
      if (x.timeInForce === "GTX") return end(x, now, "rejected");
      const held = positionOf(b, coin, side)?.qty ?? 0;
      const qty = x.reduceOnly ? (x.closePosition ? held : Math.min(held, Number(x.quantity))) : Number(x.quantity);
      const px = walk(buy ? book.asks : book.bids, qty, x.type === "limit" ? { px: Number(x.price), buy } : undefined);
      if (px == null || !(qty > 0)) return end(x, now, "rejected");
      fill(b, x, qty, px, now);
    };
    const entry = rows.find(isEntry);
    if (entry) {
      const lev = b.leverage[coin] ?? 1;
      const equity = b.positions.reduce((t, p) => t + uPnl(p, marks[p.coin] ?? p.entry), b.cash);
      const used = b.positions.reduce((t, p) => t + (p.qty * p.entry) / (b.leverage[p.coin] ?? 1), 0);
      const need = (Number(entry.quantity) * (entry.type === "market" ? (entry.side === "buy" ? ask : bid) : Number(entry.price))) / lev;
      if (need > equity - used) throw new Refusal(400, null, `insufficient margin: ${need.toFixed(2)} needed at ${lev}x, ${(equity - used).toFixed(2)} free`);
      take(entry);
      if (entry.status === "filled") armExits(b, entry, now, now);
      else if (!isOpen(entry)) for (const x of rows) if (x !== entry) end(x, now, "rejected");
    }
    for (const x of rows) {
      if (x === entry || !isOpen(x) || x.activeFrom == null) continue;
      if (x.type === "market" || x.type === "limit") take(x);
      // A stop the price is already past would fire at once: refused, as a venue does.
      else if (x.type === "stop_market" && (x.side === "sell" ? Number(x.triggerPrice) >= bid : Number(x.triggerPrice) <= ask)) end(x, now, "rejected");
    }
    return rows;
  }

  async function answer(method: string, path: string, q: URLSearchParams, body: () => unknown): Promise<Response> {
    if (method === "GET" && path === "/health") return json({ status: "OK" });
    if (method === "GET" && path === "/leverage-limits/effective") return o.fetch("https://api.propr.xyz/v1/leverage-limits/effective", { signal: AbortSignal.timeout(10_000) });
    if (method === "GET" && path === "/challenge-attempts") {
      const b = (await o.kv.getVersioned(BOOK_KEY)).value as PaperBook | null;
      return json({ data: [{ attemptId: "paper", accountId: PAPER_ACCOUNT, status: "active", initialBalance: b?.start ?? newBook(0).start, challengeName: "Classic" }], total: 1 });
    }
    const m = /^\/accounts\/([^/]+)(?:\/(.+))?$/.exec(path);
    if (!m || decodeURIComponent(m[1]!) !== PAPER_ACCOUNT) throw new Refusal(404, null, `no ${method} ${path} on the paper account`);
    const what = m[2] ?? "";
    const page = <T>(rows: T[]) => {
      const off = Number(q.get("offset") ?? 0), lim = Number(q.get("limit") ?? 20);
      return json({ data: rows.slice(off, off + lim), total: rows.length });
    };
    if (method === "GET" && !what)
      return withBook((b) => {
        const upnl = b.positions.reduce((t, p) => t + uPnl(p, marks[p.coin]!), 0);
        return json({ accountId: PAPER_ACCOUNT, balance: String(b.cash), totalUnrealizedPnl: String(upnl), marginBalance: String(b.cash + upnl), isolatedPositionMargin: "0" });
      });
    if (method === "GET" && what === "daily-metrics") return withBook((b, now) => json({ date: new Date(now).toISOString().slice(0, 10), startingBalance: String(dayStart(b, now)), startingIsolatedPositionMargin: "0" }));
    if (method === "GET" && what === "positions")
      return withBook((b) =>
        page(b.positions.map((p) => ({ positionId: p.positionId, base: p.coin, asset: p.coin, positionSide: p.side, quantity: String(p.qty), entryPrice: String(p.entry), markPrice: String(marks[p.coin]), unrealizedPnl: String(uPnl(p, marks[p.coin]!)), leverage: String(b.leverage[p.coin] ?? 1), status: "open", createdAt: p.createdAt }))),
      );
    if (method === "GET" && what === "orders") return withBook((b) => page([...b.orders].reverse().filter((x) => !q.get("status") || x.status === q.get("status"))));
    if (method === "GET" && what === "trades") return withBook((b) => page([...b.trades].reverse()));
    if (method === "POST" && what === "orders") return withBook(async (b, now) => json({ data: structuredClone(await place(b, now, body() as never)) }, 201));
    const c = /^orders\/([^/]+)\/cancel$/.exec(what);
    if (method === "POST" && c)
      return withBook((b, now) => {
        if (!cancel(b, decodeURIComponent(c[1]!), now)) throw new Refusal(400, 13053, "order already filled, cancelled or expired");
        return json({}, 201);
      });
    const mc = /^margin-config\/([^/]+)$/.exec(what);
    if (mc && method === "GET") {
      const coin = decodeURIComponent(mc[1]!);
      return withBook((b) => json({ configId: `paper-${coin}`, leverage: String(b.leverage[coin] ?? 1), marginMode: "cross" }));
    }
    if (mc && method === "PUT")
      return withBook((b) => {
        const x = body() as { asset?: string; leverage?: number };
        if (!x?.asset || !(Number(x.leverage) >= 1)) throw new Refusal(400, null, "asset and leverage");
        b.leverage[x.asset] = Number(x.leverage);
        return json({});
      });
    throw new Refusal(404, null, `no ${method} ${path} on the paper account`);
  }

  const paperFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    // Every Propr host is answered here, whatever the path.
    if (!/(^|\.)propr\.xyz$/i.test(url.hostname)) return o.fetch(input, init);
    try {
      return await answer((init?.method ?? "GET").toUpperCase(), url.pathname.replace(/^\/v1/, ""), url.searchParams, () => JSON.parse(String(init?.body ?? "null")));
    } catch (e) {
      if (e instanceof Refusal) return json({ code: e.code, message: e.message }, e.status);
      return json({ message: `paper account: ${e instanceof Error ? e.message : String(e)}` }, 503);
    }
  }) as Fetch;

  return {
    fetch: paperFetch,
    read: () => withBook((b) => ({ book: structuredClone(b), marks: { ...marks } })),
    reset: async (start) => {
      for (let i = 0; i < 6; i++) {
        const { version } = await o.kv.getVersioned(BOOK_KEY);
        const b = newBook(o.now(), start);
        if (await o.kv.setIfVersion(BOOK_KEY, version, b)) return b;
      }
      throw new Error("the paper book kept changing: try again");
    },
  };
}
