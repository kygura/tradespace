import { describe, expect, test } from "bun:test";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { DAY } from "../src/eval/collect.ts";
import { maybeRefreshEval, refreshEval } from "../src/eval/refresh.ts";
import { EvalStore, emptySeries, panelOf, upsert } from "../src/eval/store.ts";
import { buildView, evalFeeds, FEED_TTL_MS, loadPanels } from "../src/eval/service.ts";
import { levelsFor, readLive, type LiveMarket } from "../src/eval/levels.ts";

const NOW = Date.UTC(2026, 10, 20, 13, 13);
const TODAY = Math.floor(NOW / DAY) * DAY;
const DAYS = 300;
const days = Array.from({ length: DAYS }, (_, i) => TODAY - (DAYS - i) * DAY);
const px = (base: number, i: number) => base * (1 + 0.2 * Math.sin(i / 17) + i / 2000);

/** Answers every source the refresh reads, from `days`; records each call. */
function net() {
  const calls: string[] = [];
  const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push(body?.type ? `${url} ${body.type} ${body.coin ?? body.req?.coin}` : url);
    const ok = (x: unknown) => new Response(JSON.stringify(x), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("coinmetrics")) {
      const btc = url.includes("assets=btc");
      return ok({ data: days.map((t, i) => ({ time: new Date(t).toISOString(), PriceUSD: String(px(btc ? 60000 : 1800, i)), CapMVRVCur: "1.4" })) });
    }
    if (url.includes("deribit")) return ok({ result: { data: days.map((t, i) => [t, 50, 52, 48, 45 + (i % 10)]), continuation: null } });
    if (url.includes("alternative.me")) return ok({ data: days.map((t, i) => ({ value: String(20 + (i % 50)), timestamp: String(t / 1000) })) });
    if (url.includes("bitcoin-data")) return ok(days.map((t, i) => ({ d: new Date(t).toISOString().slice(0, 10), unixTs: String(t / 1000), sthRealizedPrice: String(px(70000, i)) })));
    if (body?.type === "candleSnapshot") return ok([...days, TODAY].map((t, i) => ({ t, c: String(px(40, i)) })));
    if (body?.type === "fundingHistory") {
      const start = Math.max(body.startTime, days[0]!);
      const rows: Array<{ time: number; fundingRate: string }> = [];
      for (let t = start; t < NOW && rows.length < 500; t += 3_600_000) rows.push({ time: t, fundingRate: "0.00001" });
      return ok(rows);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}

describe("eval store", () => {
  test("upsert grows the calendar both ways and keeps the last write", () => {
    const s = emptySeries("btc", Date.UTC(2026, 0, 10));
    upsert(s, "price", [{ t: Date.UTC(2026, 0, 12), v: 2 }]);
    upsert(s, "price", [{ t: Date.UTC(2026, 0, 8), v: 1 }, { t: Date.UTC(2026, 0, 12), v: 3 }]);
    expect(s.t0).toBe(Date.UTC(2026, 0, 8));
    expect(s.cols.price).toEqual([1, null, null, null, 3]);
    expect(s.cols.iv).toEqual([null, null]);
    expect(s.through.price).toBe(Date.UTC(2026, 0, 12));
  });

  test("a series becomes a panel starting at its first price", () => {
    const s = emptySeries("ETH", days[0]!);
    upsert(s, "fng", days.map((t) => ({ t, v: 30 })));
    upsert(s, "price", days.slice(10).map((t, i) => ({ t, v: 100 + i })));
    const p = panelOf(s)!;
    expect(p.t[0]).toBe(days[10]!);
    expect(p.price.length).toBe(DAYS - 10);
    expect(p.ivSource).toBe("realized");
  });
});

describe("eval refresh", () => {
  test("a first scheduled run pulls each source and stores the series", async () => {
    const kv = new MemoryKv();
    const { f, calls } = net();
    const r = await refreshEval({ kv, fetch: f, now: NOW });
    expect(r.status).toBe("done");
    expect(r.notes).toEqual([]);
    expect(r.days).toEqual({ BTC: DAYS, ETH: DAYS, HYPE: DAYS });
    const store = new EvalStore(kv);
    const btc = (await store.series("BTC"))!;
    expect(btc.through.sth).toBe(days.at(-1)!);
    const { panels } = await loadPanels(store);
    const view = buildView(panels, { n: 50 }, [], NOW);
    expect(await kv.get("eval:view")).toBeNull();
    expect(view.assets.map((a) => a.asset)).toEqual(["BTC", "ETH", "HYPE"]);
    expect(panels[0]!.sthSource).toBe("stored");
    expect(view.assets[0]!.cost!.source).toBe("measured");
    expect(view.assets[2]!.ivSource).toBe("realized");
    // HYPE's open day from Hyperliquid is left out.
    expect((await store.series("HYPE"))!.through.price).toBe(days.at(-1)!);
    expect(calls.filter((c) => c.includes("alternative.me")).length).toBe(1);
  });

  test("the next day asks only for new days and skips the weekly STH", async () => {
    const kv = new MemoryKv();
    await refreshEval({ kv, fetch: net().f, now: NOW });
    const { f, calls } = net();
    await refreshEval({ kv, fetch: f, now: NOW + DAY });
    expect(calls.some((c) => c.includes("bitcoin-data"))).toBe(false);
    const cm = calls.find((c) => c.includes("coinmetrics"))!;
    expect(cm).toContain(`start_time=${new Date(days.at(-1)! - 3 * DAY).toISOString().slice(0, 10)}`);
  });

  test("once per UTC day, and a failing source is a note", async () => {
    const kv = new MemoryKv();
    const { f } = net();
    const broken = (async (u: string | URL | Request, i?: RequestInit) => (String(u).includes("deribit") ? new Response("down", { status: 503 }) : f(u, i))) as typeof fetch;
    const first = await maybeRefreshEval({ kv, fetch: broken, now: NOW });
    expect(first.notes.some((n) => n.startsWith("BTC iv"))).toBe(true);
    expect((await maybeRefreshEval({ kv, fetch: broken, now: NOW + 60_000 })).status).toBe("skipped");
  });
});

describe("eval on the desk's server", () => {
  const env = { APP_PASSWORD: "pw", CRON_SECRET: "cs" };
  const req = (path: string, headers: Record<string, string> = {}) => new Request(`http://localhost${path}`, { headers });

  test("the scan's schedule refreshes the eval after the scan, unless EVAL_REFRESH=off", async () => {
    const seen: number[] = [];
    const fn = (async () => {
      seen.push(1);
      return { status: "done", notes: [] };
    }) as unknown as typeof maybeRefreshEval;
    const scanFn = (async () => ({ report: { generatedAt: new Date(NOW).toISOString(), venues: {}, universe: [], ideas: [], watch: [], signals: {}, features: {} }, state: { hlOi: {}, sent: {} } })) as never;
    const app = createApp({ env, journal: new Journal(new MemoryKv()), scanJob: { scanFn, fetch: net().f }, evalRefresh: { fn } });
    const r = await app(req("/api/cron/scan", { authorization: "Bearer cs" }));
    expect((await r.json()).log.at(-1)).toBe("eval: done");
    expect(seen.length).toBe(1);
    const off = createApp({ env: { ...env, EVAL_REFRESH: "off" }, journal: new Journal(new MemoryKv()), scanJob: { scanFn, fetch: net().f }, evalRefresh: { fn } });
    await off(req("/api/cron/scan", { authorization: "Bearer cs" }));
    expect(seen.length).toBe(1);
  });

  test("GET /api/eval needs a session and answers with the desk's levels or the caller's", async () => {
    const kv = new MemoryKv();
    await refreshEval({ kv, fetch: net().f, now: NOW });
    const app = createApp({ env, journal: new Journal(kv), evalLive: async () => ({ live: {}, errors: ["BTC: down"] }) });
    expect((await app(req("/api/eval"))).status).toBe(401);
    const login = await app(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ password: "pw" }) }));
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const stored = await (await app(req("/api/eval", { cookie }))).json();
    expect(stored.view.assets.length).toBe(3);
    expect(stored.view.assets[0].live).toBe(false);
    const mine = await (await app(req("/api/eval?horizon=30&levels=BTC:50000", { cookie }))).json();
    expect(mine.view.horizon).toBe(30);
    expect(mine.view.assets[0].paths.levels.map((l: { level: number }) => l.level)).toEqual([50000]);
  });
});

describe("path odds start at the market now", () => {
  /** Closed 4h and daily candles swinging around `mid`, and an open one trading at `last`. */
  const market = (mid: number, last: number, now = NOW): LiveMarket => {
    const bars = (span: number, n: number) => {
      const open = Math.floor(now / span) * span;
      return Array.from({ length: n }, (_, i) => {
        const c = mid * (1 + 0.05 * Math.sin(i / 5));
        return i === n - 1 ? { t: open, o: c, h: Math.max(c, last), l: Math.min(c, last), c: last, v: 1 } : { t: open - (n - 1 - i) * span, o: c, h: c * 1.01, l: c * 0.99, c, v: 1 };
      });
    };
    return { price: last, at: now, c4h: bars(4 * 3_600_000, 180), c1d: bars(DAY, 90) };
  };
  const filled = async () => {
    const kv = new MemoryKv();
    await refreshEval({ kv, fetch: net().f, now: NOW });
    return new EvalStore(kv);
  };

  test("the price, the fan and every level follow the live price, whatever the stored close says", async () => {
    const store = await filled();
    const { panels } = await loadPanels(store);
    for (const k of [0.5, 1, 3]) {
      const mid = 60000 * k;
      const a = buildView(panels.slice(0, 1), { n: 200, live: { BTC: market(mid, mid * 1.002) } }, [], NOW).assets[0]!;
      expect([a.spot, a.live, a.paths.bands[0]!.p50]).toEqual([mid * 1.002, true, a.spot]);
      const traded = a.paths.levels.filter((l) => /week|high|low/i.test(l.name!));
      expect(traded.length).toBeGreaterThanOrEqual(2);
      for (const l of traded) expect(Math.abs(l.level / a.spot - 1)).toBeLessThan(0.08);
    }
  });

  test("levels are traded or paid prices, never a percentage from the price", async () => {
    const { panels } = await loadPanels(await filled());
    const m = market(60000, 60100);
    const got = levelsFor(panels[0]!, m);
    const real = new Set([...m.c4h, ...m.c1d].flatMap((b) => [b.h, b.l]));
    for (const l of got) if (!/average|cost/.test(l.name)) expect(real.has(l.level)).toBe(true);
    expect(got.some((l) => /200-day average/i.test(l.name))).toBe(true);
    expect(got.map((l) => l.level)).toEqual(got.map((l) => l.level).sort((a, b) => b - a));
    // Without candles: closes the panel holds.
    const closes = levelsFor(panels[0]!).filter((l) => /close/.test(l.name));
    expect(closes.length).toBe(2);
    for (const l of closes) expect(panels[0]!.price).toContain(l.level);
  });

  test("one answer per question for five minutes, then a new price", async () => {
    let asked = 0;
    const ask = evalFeeds(await filled(), async (coins, _f, now = NOW) => ({ live: Object.fromEntries(coins.map((c) => [c, market(100 * ++asked, 100 * asked, now)])), errors: [] }));
    const q = new URLSearchParams("horizon=5");
    const first = await ask(q, NOW);
    expect(await ask(q, NOW + FEED_TTL_MS - 1)).toBe(first);
    expect(asked).toBe(3);
    const later = await ask(q, NOW + FEED_TTL_MS);
    expect(asked).toBe(6);
    expect(later.view!.assets[0]!.spot).not.toBe(first.view!.assets[0]!.spot);
  });

  test("a market that doesn't answer falls back to the dated close, and is asked again", async () => {
    let asked = 0;
    const ask = evalFeeds(await filled(), async () => (asked++, { live: {}, errors: ["BTC: down"] }));
    const q = new URLSearchParams("horizon=5");
    const a = (await ask(q, NOW)).view!;
    expect(a.assets.every((x) => !x.live && x.asOf === new Date(days.at(-1)!).toISOString().slice(0, 10))).toBe(true);
    expect(a.notes).toContain("BTC: down");
    await ask(q, NOW + 1000);
    expect(asked).toBe(2);
  });

  test("an old candle is no live price", async () => {
    const old = (async () => Response.json([{ t: NOW - 3 * DAY, o: "1", h: "1", l: "1", c: "1", v: "1" }])) as unknown as typeof fetch;
    expect(await readLive(["BTC"], old, NOW)).toEqual({ live: {}, errors: ["BTC: no recent candle"] });
  });

  test("a throttled coin is asked once more, and one that stays down doesn't take the others with it", async () => {
    let first = true;
    const f = (async (_u: string, init?: RequestInit) => {
      const coin = JSON.parse(String(init?.body)).req.coin;
      if (coin === "ETH" || first) {
        first = false;
        return new Response("slow down", { status: 429 });
      }
      return Response.json([{ t: NOW, o: "2", h: "2", l: "2", c: "2", v: "1" }]);
    }) as unknown as typeof fetch;
    const r = await readLive(["BTC", "ETH"], f, NOW, 0);
    expect(r.live.BTC!.price).toBe(2);
    expect(Object.keys(r.live)).toEqual(["BTC"]);
    expect(r.errors.length).toBe(1);
  });
});
