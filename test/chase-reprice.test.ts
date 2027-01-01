// A chase end to end on a Propr account: proposeOpen places a LIMIT at the touch through the engine, runPlans re-prices it
// (withdraw the old order by id first, then a fresh entry), and nothing is entered again when the withdrawal fails, the
// order has filled, or it has filled in part. Stubs: a mutable venue and the engine's own run.
import { describe, expect, test } from "bun:test";
import { chaseConfig, chaseEntry, chaseStore, DEFAULT_CHASE } from "../src/desk/chase.ts";
import { proprAccount, proprCancel, proprClose, type TradeCtx } from "../src/core/propr.ts";
import { proprBroker } from "../src/desk/broker-propr.ts";
import { runPlans } from "../src/desk/main.ts";
import { DEFAULT_GUARDS, proposeOpen, type DeskCtx, type Radar } from "../src/desk/tools.ts";
import type { Trigger } from "../src/desk/loop.ts";
import { ENTRY_THROUGH_MID_PCT, throughMidPct } from "../src/engine/checks.ts";
import { runIntent } from "../src/engine/run.ts";
import { A, acct, LIVE, PA, setup } from "../src/engine/venue.fixture.ts";
import type { Bar } from "../src/types.ts";

const T0 = Date.UTC(2026, 11, 8, 14, 15); // the start of a 15-minute id bucket, with a volatility window open (NYSE open)
const MIN = 60_000;
const BIAS = "## Bias\nBTC: BIAS long above 90,000\n";
const bars = (): Bar[] => Array.from({ length: 48 }, (_, i) => ({ t: T0 - (48 - i) * 3_600_000, o: 100_000, h: 100_300, l: 99_700, c: 100_000, v: 1 }));

const ENV = { ...LIVE, PROPR_API_KEY: "pk_test_x" };
/** The venue behind Propr's REST paths, as the cancel path reads them. */
const http = (v: Awaited<ReturnType<typeof setup>>["v"]) =>
  (async (input: RequestInfo | URL) => {
    const p = decodeURIComponent(new URL(String(input)).pathname).replace("/v1", "");
    const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status });
    const [, id, what, order, act] = /^\/accounts\/([^/]+)(?:\/([a-z-]+))?(?:\/([^/]+)\/(cancel))?$/.exec(p) ?? [];
    if (act) return (await v.port.cancelOrder(id!, order!)) ? json({}) : json({ message: "not cancellable" }, 400);
    if (p === "/challenge-attempts") return json({ data: await v.src.activeAttempts() });
    if (what === "orders") return json({ data: await v.src.orders(id!) });
    if (what === "positions") return json({ data: await v.src.positions(id!) });
    if (what === "trades") return json({ data: [] });
    if (id && !what) return json(await v.src.account(id));
    return json({ message: p }, 404);
  }) as typeof fetch;

async function rig() {
  const t = await setup();
  let now = T0;
  let mid = 100_000;
  const log: string[] = []; // the order the venue saw things in
  const create = t.v.port.createOrders.bind(t.v.port);
  t.v.port.createOrders = async (id, body) => (log.push(`create ${(body.orders[0] as { type: string }).type}`), create(id, body));
  const cancel = t.v.port.cancelOrder.bind(t.v.port);
  t.v.port.cancelOrder = async (a, id) => (log.push(`cancel ${id}`), cancel(a, id));
  const radar: Radar = { at: T0, universe: ["BTC"], ideas: [], features: {}, signals: [] };
  const wakes: Trigger[] = [];
  const chases = chaseStore(null);
  const account = acct(A, PA);
  const ctx = {
    accounts: [account],
    book: { states: () => [], has: () => false, record: () => {} },
    // The desk's own Propr broker over the fake venue: a withdrawal is judged by the code that runs live.
    broker: () => proprBroker({ env: ENV, kv: t.kv, dry: () => false, propr: { proprCancel: (c: TradeCtx, b: Record<string, unknown>) => proprCancel({ ...c, accounts: async () => ({ accounts: [account], manual: [], notes: [], error: null, at: "" }), fetch: http(t.v), now: () => now }, b), proprClose, proprAccount } } as never),
    engine: (intent: Parameters<typeof runIntent>[0], opts?: Parameters<typeof runIntent>[2]) => runIntent(intent, { ...t.deps, now: () => now }, opts),
    market: { mids: async () => ({ BTC: mid }), candles: async () => bars(), radar: async () => radar },
    guards: DEFAULT_GUARDS, journal: (l: string) => void log.push(`journal ${l.slice(0, 60)}`), thesisFile: "/tmp/none/THESIS.md", now: () => now,
    thesisDocs: () => [BIAS], chases, chaseCfg: DEFAULT_CHASE,
  } as unknown as DeskCtx;
  const entries = () => t.v.entries(PA);
  const poll = async () => runPlans({ ctx, inspect: false } as never, { BTC: mid }, wakes);
  const setMid = (m: number, plusMin: number) => ((mid = m), (now = T0 + plusMin * MIN));
  const start = () => proposeOpen(ctx, { origin: "setup", coin: "BTC", side: "long", orderType: "limit", stop: 98_500, targets: [105_000], reason: "volatility breakout", mode: "chase" });
  return { t, ctx, chases, wakes, log, entries, poll, setMid, start };
}

describe("a chase is a limit at the touch that re-prices", () => {
  test("the first entry is a GTC limit at the touch, within the engine's tolerance", async () => {
    const r = await rig();
    const out = await r.start();
    expect(out).not.toContain("REFUSED");
    const [e] = r.entries();
    expect(e).toMatchObject({ type: "limit", timeInForce: "GTC", side: "buy" });
    const px = Number(e!.price);
    expect(px).toBeGreaterThanOrEqual(100_000);
    expect(throughMidPct("long", px, 100_000)).toBeLessThanOrEqual(ENTRY_THROUGH_MID_PCT + 1e-9);
    expect(r.chases.all()).toHaveLength(1);
    expect(r.chases.all()[0]!.orders?.[0]?.orderIds[0]).toBe(String(e!.orderId));
  });

  test("a re-price withdraws the old order by id first, then enters at the new touch; going back to the old price is not a repeat", async () => {
    const r = await rig();
    await r.start();
    const first = r.entries()[0]!;
    r.log.length = 0;
    r.setMid(100_300, 1); // 0.3% up: past the re-price threshold
    await r.poll();
    // old order withdrawn (by its id) before the new entry went out
    expect(r.log.findIndex((l) => l === `cancel ${first.orderId}`)).toBeGreaterThanOrEqual(0);
    expect(r.log.findIndex((l) => l === `cancel ${first.orderId}`)).toBeLessThan(r.log.findIndex((l) => l === "create limit"));
    expect(first.status === undefined ? "?" : (r.t.v.orders.get(PA)!.find((o) => o.orderId === first.orderId)!.status)).toBe("cancelled");
    const open = () => r.entries().filter((e) => e.status === "open");
    expect(open()).toHaveLength(1);
    expect(Number(open()[0]!.price)).toBe(chaseEntry("long", 100_300, DEFAULT_CHASE.slipPct, 5));
    expect(open()[0]!.intentId).not.toBe(first.intentId);
    expect(r.chases.all()[0]).toMatchObject({ n: 1 });
    // price falls back to where it was: the ids are new, so it is entered, not refused as a repeat of the withdrawn order
    r.setMid(100_000, 2);
    await r.poll();
    const now = open();
    expect(now).toHaveLength(1);
    expect(Number(now[0]!.price)).toBe(Number(first.price));
    expect(now[0]!.intentId).not.toBe(first.intentId);
    expect(r.entries()).toHaveLength(3);
    expect(r.chases.all()[0]).toMatchObject({ n: 2 });
    expect(r.wakes).toHaveLength(0);
  });

  test("an entry that has filled is not withdrawn and nothing is entered again", async () => {
    const r = await rig();
    await r.start();
    r.t.v.orders.get(PA)!.find((o) => o.reduceOnly === false)!.status = "filled";
    const before = r.t.v.calls.length;
    r.setMid(100_300, 1);
    await r.poll();
    expect(r.t.v.calls).toHaveLength(before);
    expect(r.entries()).toHaveLength(1);
    expect(r.chases.all()).toHaveLength(0); // the chase ended
    expect(r.wakes.map((w) => w.key).join()).toContain("chase:");
  });

  test("a partly filled entry is not entered twice: the chase ends, its stop is left", async () => {
    const r = await rig();
    await r.start();
    const e = r.t.v.orders.get(PA)!.find((o) => o.reduceOnly === false)!;
    e.cumulativeQuantity = String(Number(e.quantity) / 2);
    const before = r.t.v.calls.length;
    r.setMid(100_300, 1);
    await r.poll();
    expect(r.t.v.calls).toHaveLength(before); // no second entry
    expect(r.chases.all()).toHaveLength(0);
    const stop = r.t.v.orders.get(PA)!.find((o) => o.type === "stop_market")!;
    expect(stop.status).toBe("open"); // the stop that covers the filled part stays
  });

  test("a withdrawal that fails (the venue refuses the cancel) enters nothing", async () => {
    const r = await rig();
    await r.start();
    const e = r.t.v.orders.get(PA)!.find((o) => o.reduceOnly === false)!;
    e.status = "expired";
    const before = r.t.v.calls.length;
    r.setMid(100_300, 1);
    await r.poll();
    expect(r.t.v.calls).toHaveLength(before);
    expect(r.chases.all()).toHaveLength(0);
  });
});

describe("the chase price", () => {
  test("a slip setting above the engine's tolerance is held to it", () => {
    expect(chaseConfig({ DESK_CHASE_SLIP_PCT: "0.3" }, () => null).slipPct).toBe(ENTRY_THROUGH_MID_PCT);
    expect(chaseConfig({ DESK_CHASE_SLIP_PCT: "0.02" }, () => null).slipPct).toBe(0.02);
  });
  test("the tick rounding cannot carry it past the tolerance", () => {
    for (const [mid, sz] of [[1.00006, 0], [1.00004, 0], [100_000, 5], [3_010.7, 4], [0.5321, 0]] as const) {
      for (const side of ["long", "short"] as const) {
        expect(throughMidPct(side, chaseEntry(side, mid, 0.05, sz), mid)).toBeLessThanOrEqual(ENTRY_THROUGH_MID_PCT + 1e-9);
      }
    }
  });
});
