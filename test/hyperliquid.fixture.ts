// A small Hyperliquid for tests, following its docs where they matter here: one net position per coin; the stop sent with an
// entry is placed only when the entry has filled whole and dies with one that is cancelled; reduce-only orders never open;
// answers come as statuses[]. Prices move only when a test moves them. Propr answers as down unless `propr` is given.
import { expect } from "bun:test";

type Row = Record<string, any>;
type O = { oid: number; cloid: string | null; coin: string; side: "A" | "B"; px: number; sz: number; orig: number; tif: string; r: boolean; trig?: { px: number; tpsl: string }; status: string; at: number; end: number; parent?: number; waits?: boolean };
export const OWNER = `0x${"ab".repeat(20)}`;
export const HL_ID = "hl-abababab";
export const HL_ACCOUNT = `hl:${OWNER}`;
const UNIVERSE = [{ name: "BTC", maxLeverage: 40, szDecimals: 5 }, { name: "ETH", maxLeverage: 25, szDecimals: 4 }];
const TAKER = 0.00045;

export function fakeHl(o: { now: number; cash?: number; mode?: string; propr?: (path: string, init?: RequestInit) => Response | null }) {
  const st = {
    now: o.now, cash: o.cash ?? 10_000, spot: 0, mode: o.mode ?? "disabled", mids: { BTC: 90_000, ETH: 3_000 } as Record<string, number>,
    pos: {} as Record<string, { szi: number; entry: number }>, orders: [] as O[], fills: [] as Row[], ledger: [] as Row[], funding: [] as Row[], lev: {} as Record<string, number>,
    actions: [] as Row[], seen: [] as string[], down: false, lose: 0, role: { role: "agent", data: { user: OWNER } } as unknown,
    /** Makes an order fail: the words Hyperliquid answers with, or null. */
    refuse: (_: O): string | null => null,
    /** How much of a crossing order fills at once, as a share. */
    depth: 1,
  };
  let oid = 100, tid = 1;
  const upnl = () => Object.entries(st.pos).reduce((t, [c, p]) => t + p.szi * (st.mids[c]! - p.entry), 0);
  const fill = (x: O, sz: number, px: number) => {
    const p = (st.pos[x.coin] ??= { szi: 0, entry: 0 });
    const d = x.side === "B" ? sz : -sz;
    const before = p.szi;
    const closed = before && Math.sign(before) !== Math.sign(d) ? Math.min(Math.abs(d), Math.abs(before)) : 0;
    const pnl = closed * Math.sign(before) * (px - p.entry), fee = sz * px * TAKER;
    p.szi = Math.round((before + d) * 1e8) / 1e8;
    if (!closed) p.entry = (Math.abs(before) * p.entry + sz * px) / Math.abs(p.szi);
    if (!p.szi) delete st.pos[x.coin];
    st.cash += pnl - fee;
    x.sz = Math.round((x.sz - sz) * 1e8) / 1e8;
    st.fills.push({ coin: x.coin, px: String(px), sz: String(sz), side: x.side, time: st.now, startPosition: String(before), closedPnl: String(pnl), fee: String(fee), feeToken: "USDC", oid: x.oid, tid: tid++ });
    if (!x.sz) {
      finish(x, "filled");
      for (const k of st.orders.filter((y) => y.parent === x.oid && y.waits)) k.waits = false;
    }
    if (!st.pos[x.coin]) for (const y of st.orders) if (y.coin === x.coin && y.r && y.status === "open" && !y.waits) finish(y, "reduceOnlyCanceled");
  };
  const finish = (x: O, status: string) => {
    Object.assign(x, { status, end: st.now });
    if (status !== "filled") for (const k of st.orders.filter((y) => y.parent === x.oid && y.waits)) Object.assign(k, { status: "canceled", end: st.now });
  };
  const room = (x: O) => (x.r ? Math.min(x.sz, Math.max(0, (x.side === "A" ? 1 : -1) * (st.pos[x.coin]?.szi ?? 0))) : x.sz);
  const wire = (x: O) => ({ coin: x.coin, side: x.side, limitPx: String(x.px), sz: String(x.sz), origSz: String(x.orig), oid: x.oid, timestamp: x.at, isTrigger: !!x.trig, triggerPx: String(x.trig?.px ?? 0), isPositionTpsl: false, reduceOnly: x.r, orderType: x.trig ? (x.trig.tpsl === "sl" ? "Stop Market" : "Take Profit Market") : "Limit", tif: x.tif, cloid: x.cloid, children: [] });
  const open = () => st.orders.filter((x) => x.status === "open" && !x.waits);

  function place(a: Row): unknown[] {
    let parent: O | null = null;
    return a.orders.map((w: Row, i: number) => {
      expect(Object.keys(w)).toEqual(["a", "b", "p", "s", "r", "t", "c"]);
      const u = UNIVERSE[w.a]!;
      for (const v of [w.p, w.t.trigger?.triggerPx].filter(Boolean)) if (!Number.isInteger(Number(v))) expect([v, v.replace(/^0\.0*|\./g, "").length <= 5 && (v.split(".")[1] ?? "").length <= 6 - u.szDecimals]).toEqual([v, true]);
      expect((w.s.split(".")[1] ?? "").length).toBeLessThanOrEqual(u.szDecimals);
      const trig = w.t.trigger && { px: Number(w.t.trigger.triggerPx), tpsl: w.t.trigger.tpsl };
      const x: O = { oid: oid++, cloid: w.c, coin: u.name, side: w.b ? "B" : "A", px: Number(w.p), sz: Number(w.s), orig: Number(w.s), tif: w.t.limit?.tif ?? "Gtc", r: w.r, trig, status: "open", at: st.now, end: st.now };
      const no = st.refuse(x) ?? (x.sz * x.px < 10 && !x.r ? "Order must have minimum value of $10." : null) ?? (x.r && !parent && !room(x) ? "Reduce only order would increase position." : null);
      if (no) return { error: no };
      st.orders.push(x);
      if (a.grouping === "normalTpsl" && i > 0) {
        Object.assign(x, { parent: parent!.oid, waits: parent!.status !== "filled" });
        return "waitingForFill";
      }
      parent = x;
      if (trig) return { resting: { oid: x.oid, cloid: x.cloid } };
      const mid = st.mids[x.coin]!;
      if (x.side === "B" ? x.px >= mid : x.px <= mid) {
        if (x.tif === "Alo") return finish(x, "badAloPxRejected"), { error: "Post only order would have immediately matched" };
        const sz = Math.floor(room(x) * st.depth * 1e5) / 1e5;
        if (sz > 0) fill(x, sz, mid);
        if (x.tif === "Ioc" && x.status === "open") finish(x, "canceled");
        if (x.orig > x.sz) return { filled: { totalSz: String(Math.round((x.orig - x.sz) * 1e8) / 1e8), avgPx: String(mid), oid: x.oid } };
      } else if (x.tif === "Ioc") return finish(x, "iocCancelRejected"), { error: "Order could not immediately match against any resting orders." };
      return { resting: { oid: x.oid, cloid: x.cloid } };
    });
  }

  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const ok = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
    if (url.pathname.endsWith("/leverage-limits/effective")) return ok({ defaultMax: 5, overrides: {} });
    if (!url.hostname.includes("hyperliquid")) return o.propr?.(url.pathname.replace(/^\/v1/, ""), init) ?? ok({ message: "down" }, 500);
    const body = String(init?.body);
    st.seen.push(body);
    const b = JSON.parse(body) as Row;
    if (st.down) return ok({}, 500);
    if (url.pathname === "/exchange") {
      expect(Object.keys(b.signature)).toEqual(["r", "s", "v"]);
      st.actions.push(b.action);
      const a = b.action as Row;
      const statuses = a.type === "order" ? place(a) : a.type === "updateLeverage" ? ((st.lev[UNIVERSE[a.asset]!.name] = a.leverage), undefined) : (a.cancels as Row[]).map((c) => {
        const x = st.orders.find((y) => (c.cloid ? y.cloid === c.cloid : y.oid === c.o) && y.status === "open");
        return x ? (finish(x, "canceled"), "success") : { error: "Order was never placed, already canceled, or filled." };
      });
      // The answer is lost on the way back: the order is there all the same.
      if (st.lose > 0 && st.lose--) return ok({}, 502);
      return ok({ status: "ok", response: { type: a.type, ...(statuses ? { data: { statuses } } : {}) } });
    }
    const span = (l: Row[]) => l.filter((x) => x.time >= (b.startTime ?? 0) && x.time <= (b.endTime ?? Infinity));
    const value = st.cash + upnl();
    const user = b.user === OWNER;
    switch (b.type) {
      case "userRole": return ok(st.role);
      case "extraAgents": return ok([]);
      case "userAbstraction": return ok(st.mode);
      case "meta": return ok({ universe: UNIVERSE });
      case "allMids": return ok(Object.fromEntries(Object.entries(st.mids).map(([k, v]) => [k, String(v)])));
      case "l2Book": return ok({ coin: b.coin, time: st.now, levels: [[{ px: String(st.mids[b.coin]! - 0.5), sz: "50", n: 9 }], [{ px: String(st.mids[b.coin]! + 0.5), sz: "50", n: 9 }]] });
      case "metaAndAssetCtxs": return ok([{ universe: UNIVERSE }, UNIVERSE.map((u) => ({ markPx: String(st.mids[u.name]), oraclePx: String(st.mids[u.name]), funding: "0", openInterest: "1", dayNtlVlm: "1", prevDayPx: String(st.mids[u.name]) }))]);
      case "candleSnapshot": {
        const step = ({ "1m": 1, "15m": 15, "30m": 30, "1h": 60, "4h": 240, "1d": 1440 } as Record<string, number>)[b.req.interval]! * 60_000, m = st.mids[b.req.coin]!;
        return ok(Array.from({ length: 60 }, (_, i) => ({ t: Math.floor(st.now / step) * step - (59 - i) * step, o: String(m), h: String(m * 1.001), l: String(m * 0.999), c: String(m), v: "10" })));
      }
      case "clearinghouseState": return ok({ marginSummary: { accountValue: String(st.mode === "unifiedAccount" ? 0 : value) }, time: st.now, assetPositions: Object.entries(st.pos).map(([coin, p]) => ({ position: { coin, szi: String(p.szi), entryPx: String(p.entry), unrealizedPnl: String(p.szi * (st.mids[coin]! - p.entry)), positionValue: String(Math.abs(p.szi) * st.mids[coin]!), leverage: { type: "cross", value: st.lev[coin] ?? 20 } } })) });
      case "spotClearinghouseState": return ok({ balances: [{ coin: "USDC", total: String(st.mode === "unifiedAccount" ? value : st.spot) }] });
      case "activeAssetData": return ok({ leverage: { type: "cross", value: st.lev[b.coin] ?? 20 } });
      case "frontendOpenOrders": return ok(user ? open().map(wire) : []);
      case "historicalOrders": return ok(st.orders.filter((x) => x.status !== "open").map((x) => ({ order: wire(x), status: x.status, statusTimestamp: x.end })));
      case "orderStatus": {
        const x = st.orders.find((y) => y.cloid === b.oid && !y.waits);
        return ok(x ? { status: "order", order: { order: wire(x), status: x.status, statusTimestamp: x.end } } : { status: "unknownOid" });
      }
      case "userFills": return ok([...st.fills].reverse());
      case "userFillsByTime": return ok(span(st.fills));
      case "userNonFundingLedgerUpdates": return ok(span(st.ledger));
      case "userFunding": return ok(span(st.funding));
    }
    return ok([]);
  }) as typeof fetch;

  return {
    st, f, open,
    /** Fill part of a resting entry. */
    part: (sz: number, coin = "BTC") => {
      const x = open().find((y) => y.coin === coin && !y.trig && !y.r)!;
      fill(x, sz, x.px);
    },
    /** Move the price: resting orders and triggers it reaches fill. */
    move: (px: number, coin = "BTC") => {
      st.now += 60_000;
      st.mids[coin] = px;
      for (const x of open().filter((y) => y.coin === coin)) {
        if (x.status !== "open") continue;
        const buy = x.side === "B";
        const hit = x.trig ? ((x.trig.tpsl === "sl") === buy ? px >= x.trig.px : px <= x.trig.px) : buy ? px <= x.px : px >= x.px;
        const sz = room(x);
        if (hit && sz > 0) {
          x.sz = sz;
          fill(x, sz, x.trig ? px : x.px);
        }
      }
    },
    /** Money in or out, as Hyperliquid records it. */
    pay: (usd: number, note = true) => {
      st.now += 1_000;
      st.cash += usd;
      if (note) st.ledger.push({ time: st.now, delta: usd > 0 ? { type: "deposit", usdc: String(usd) } : { type: "withdraw", usdc: String(-usd), fee: "1.0" } });
    },
    value: () => st.cash + upnl(),
  };
}
