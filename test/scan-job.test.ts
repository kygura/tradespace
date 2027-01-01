import { describe, expect, spyOn, test } from "bun:test";
import { ASK_GAP_MS, createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { LOCK_KEY, LOCK_STALE_MS, STATE_KEY, runScanJob } from "../src/scan-job.ts";
import type { scan } from "../src/scan.ts";
import type { Idea, Report } from "../src/types.ts";
import { readQueue } from "../src/watch/queue.ts";

const NOW = Date.UTC(2026, 10, 17, 17, 13);
const ROUTINE = { CLAUDE_ROUTINE_URL: "https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire", CLAUDE_ROUTINE_TOKEN: "sk-ant-oat01-TEST" };

const idea = (over: Partial<Idea> = {}): Idea => ({
  coin: "BTC",
  side: "long",
  setup: "fade_extension",
  thesis: "",
  entry: 68918,
  stop: 67116,
  target: 73500,
  rr: 2.54,
  invalidation: "",
  signals: [],
  score: 6.34,
  ...over,
});

const report = (ideas: Idea[]): Report => ({ generatedAt: new Date(NOW).toISOString(), venues: {}, universe: ["BTC"], ideas, watch: [], signals: {}, features: {} });

/** A scan that records the state it was handed and returns a fixed report and a new state. */
function fakeScan(ideas: Idea[], seen: unknown[] = []): typeof scan {
  return (async (opts: { state?: unknown } = {}) => {
    seen.push(opts.state);
    return { report: report(ideas), state: { hlOi: { BTC: { t: NOW, oi: 1 } }, sent: {} } };
  }) as unknown as typeof scan;
}

const queued = async (kv: MemoryKv) => (await readQueue(kv)).queue.items;

/** Records every request; answers the routine with a session URL and anything else with 200. */
function net() {
  const calls: Array<{ url: string; body: string }> = [];
  const f = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), body: String(init.body ?? "") });
    if (String(url).includes("/claude_code/routines/")) return new Response(JSON.stringify({ type: "routine_fire", claude_code_session_url: "https://claude.ai/code/session_X" }));
    return new Response("{}");
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe("scheduled scan job", () => {
  test("reads and saves state in the store, queues its ideas instead of firing the routine, and places no order", async () => {
    const kv = new MemoryKv();
    await kv.set(STATE_KEY, { hlOi: {}, sent: { old: { t: 1, entry: 2 } } });
    const seen: unknown[] = [];
    const { f, calls } = net();
    const res = await runScanJob({ env: ROUTINE, kv, fetch: f, now: NOW, scanFn: fakeScan([idea()], seen) });
    expect(res.status).toBe("done");
    expect(seen[0]).toMatchObject({ sent: { old: { t: 1, entry: 2 } } });
    expect(await kv.get(STATE_KEY)).toMatchObject({ hlOi: { BTC: { oi: 1 } } });
    expect(await kv.get(LOCK_KEY)).toBeNull();
    // One wake path: the watch wakes the routine with the queue; the scan never calls it.
    expect(calls.filter((c) => c.url.includes("/routines/")).length).toBe(0);
    expect((await queued(kv)).map((x) => [x.kind, x.severity, x.coin])).toEqual([["idea", "high", "BTC"]]);
    if (res.status === "done") expect(res.log.join("\n")).not.toMatch(/executor|order/i);
  });

  test("ideas at or above ROUTINE_MIN_SCORE are high items, those below low; a second delivery of the run queues nothing twice", async () => {
    const kv = new MemoryKv();
    const ideas = [idea(), idea({ coin: "ETH", score: 1 }), idea({ coin: "SOL", score: 9, repeat: true })];
    const res = await runScanJob({ env: ROUTINE, kv, fetch: net().f, now: NOW, scanFn: fakeScan(ideas) });
    expect((await queued(kv)).map((x) => [x.coin, x.kind, x.severity])).toEqual([
      ["BTC", "idea", "high"],
      ["ETH", "idea_below_bar", "low"],
    ]);
    if (res.status === "done") expect(res.log).toContain("queue: 2 new of 2 (1 high, 0 medium, 1 low)");
    await runScanJob({ env: ROUTINE, kv, fetch: net().f, now: NOW, scanFn: fakeScan(ideas) });
    expect((await queued(kv)).length).toBe(2);
  });

  test("the scan places no order whatever the environment says: the old executor variables do nothing", async () => {
    const kv = new MemoryKv();
    const { f, calls } = net();
    const env = { ...ROUTINE, CRON_EXECUTE: "true", TRADING_ENABLED: "true", PROPR_API_KEY: "k", PROPR_ACCOUNT_ID: "a" };
    const res = await runScanJob({ env, kv, fetch: f, now: NOW, scanFn: fakeScan([idea()]) });
    expect(res.status).toBe("done");
    expect(calls.some((c) => /propr/i.test(c.url))).toBe(false);
    const items = await queued(kv);
    expect(items.map((x) => x.kind)).toEqual(["idea"]);
    if (res.status === "done") expect(res.report).not.toHaveProperty("execution");
  });

  const DESK = { KV_REST_API_URL: "https://able-cat-123.upstash.io", KV_REST_API_TOKEN: "t" };
  /** net(), with Upstash answering the desk-settings read with `settings` (a Response, or a throw). */
  function deskNet(settings: () => Response) {
    const n = net();
    const f = (async (url: string, init: RequestInit = {}) => (String(url) === DESK.KV_REST_API_URL ? (n.calls.push({ url: String(url), body: String(init.body ?? "") }), settings()) : n.f(url, init))) as unknown as typeof fetch;
    return { f, calls: n.calls };
  }

  test("a failing store stops nothing: the ideas are queued and published, the lost state queued", async () => {
    const kv = new MemoryKv();
    const set = kv.set.bind(kv);
    kv.set = async (key, value) => {
      if (key === STATE_KEY) throw new Error("Storage error: 503");
      return set(key, value);
    };
    const { f, calls } = deskNet(() => new Response(JSON.stringify({ result: null })));
    const env = { ...ROUTINE, ...DESK };
    const res = await runScanJob({ env, kv, fetch: f, now: NOW, scanFn: fakeScan([idea()]) });
    expect(res.status).toBe("done");
    if (res.status !== "done") return;
    const items = await queued(kv);
    expect(items.find((x) => x.kind === "idea")).toMatchObject({ severity: "high", coin: "BTC" });
    expect(items.find((x) => x.kind === "scan_unsaved")).toMatchObject({ severity: "medium", text: expect.stringContaining("next run can repeat") });
    // The run lands in the desk's own store's feed (no Upstash REST call).
    expect(((await kv.list("feed:runs", 1)) as unknown[]).length).toBe(1);
    expect(res.log).toContain("feed: memory sent");
    expect(calls.some((c) => c.url.endsWith("/pipeline"))).toBe(false);
    expect(calls.some((c) => c.url.includes("/routines/"))).toBe(false);
    expect(res.log).toContain("state: FAILED (Storage error: 503)");
    expect(res.log.findIndex((l) => l.startsWith("queue: "))).toBeLessThan(res.log.findIndex((l) => l.startsWith("state:")));
    expect(await kv.get(LOCK_KEY)).toBeNull();
  });

  test("the same slot delivered twice at once runs once", async () => {
    const kv = new MemoryKv();
    const seen: unknown[] = [];
    const job = () => runScanJob({ env: {}, kv, fetch: net().f, now: NOW, scanFn: fakeScan([idea()], seen) });
    const res = await Promise.all([job(), job()]);
    expect(res.map((r) => r.status).sort()).toEqual(["busy", "done"]);
    expect(seen.length).toBe(1);
    const busy = res.find((r) => r.status === "busy");
    if (busy?.status === "busy") expect(busy.startedAt).toBe(new Date(NOW).toISOString());
  });

  test("a held lock means busy; one whose holder died expires and is taken over", async () => {
    let t = NOW;
    const kv = new MemoryKv(() => t);
    await kv.setNx(LOCK_KEY, { startedAt: NOW, id: "dead" }, LOCK_STALE_MS);
    t = NOW + 60_000;
    expect((await runScanJob({ env: {}, kv, fetch: net().f, now: t, scanFn: fakeScan([]) })).status).toBe("busy");
    expect(await kv.get(LOCK_KEY)).toMatchObject({ id: "dead" });
    t = NOW + LOCK_STALE_MS;
    expect((await runScanJob({ env: {}, kv, fetch: net().f, now: t, scanFn: fakeScan([]) })).status).toBe("done");
  });

  test("a run that outlived its lock leaves the next run's lock alone", async () => {
    let t = NOW;
    const kv = new MemoryKv(() => t);
    const slow = (async () => {
      t = NOW + LOCK_STALE_MS + 1;
      await kv.setNx(LOCK_KEY, { startedAt: t, id: "next" }, LOCK_STALE_MS);
      return { report: report([]), state: { hlOi: {}, sent: {} } };
    }) as unknown as typeof scan;
    await runScanJob({ env: {}, kv, fetch: net().f, now: NOW, scanFn: slow });
    expect(await kv.get(LOCK_KEY)).toMatchObject({ id: "next" });
  });

  test("a state that cannot be read fails the run and is never written over", async () => {
    const kv = new MemoryKv();
    const real = { hlOi: {}, sent: { old: { t: 1, entry: 2 } } };
    await kv.set(STATE_KEY, real);
    const get = kv.get.bind(kv);
    kv.get = async (k: string) => {
      if (k === STATE_KEY) throw new Error("store down");
      return get(k);
    };
    await expect(runScanJob({ env: {}, kv, fetch: net().f, now: NOW, scanFn: fakeScan([]) })).rejects.toThrow("store down");
    expect(await get(STATE_KEY)).toEqual(real);
    expect(await get(LOCK_KEY)).toBeNull();
  });

  test("a run that goes on renews its lock before it expires", async () => {
    const kv = new MemoryKv();
    const ticks: Array<() => void> = [];
    const every = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms: number) => (expect(ms).toBeLessThan(LOCK_STALE_MS), ticks.push(fn), 0)) as never);
    const renewed: string[] = [];
    const renewIf = kv.renewIf.bind(kv);
    kv.renewIf = async (k, v, ttl) => (renewed.push(k), renewIf(k, v, ttl));
    const long = (async () => (ticks.forEach((t) => t()), { report: report([]), state: { hlOi: {}, sent: {} } })) as unknown as typeof scan;
    try {
      await runScanJob({ env: {}, kv, fetch: net().f, now: NOW, scanFn: long });
    } finally {
      every.mockRestore();
    }
    expect(renewed).toEqual([LOCK_KEY]);
  });

  test("the lock is released when the scan throws", async () => {
    const kv = new MemoryKv();
    const boom = (async () => {
      throw new Error("hyperliquid down");
    }) as unknown as typeof scan;
    await expect(runScanJob({ env: {}, kv, fetch: net().f, now: NOW, scanFn: boom })).rejects.toThrow("hyperliquid down");
    expect(await kv.get(LOCK_KEY)).toBeNull();
  });
});

describe("desk routes", () => {
  const req = (path: string, init?: RequestInit) => new Request("https://j.example" + path, init);
  const regime = async () => ({ at: NOW, m: null, error: null });

  test("/api/cron/scan needs CRON_SECRET as a bearer token, and skips the session", async () => {
    const env = { APP_PASSWORD: "pw", CRON_SECRET: "cs" };
    const app = createApp({ env, journal: new Journal(new MemoryKv()), readRegimeFn: regime, scanJob: { fetch: net().f, scanFn: fakeScan([]) } });
    expect((await app(req("/api/cron/scan"))).status).toBe(401);
    expect((await app(req("/api/cron/scan", { headers: { authorization: "Bearer nope" } }))).status).toBe(401);
    const ok = await app(req("/api/cron/scan", { headers: { authorization: "Bearer cs" } }));
    expect(ok.status).toBe(200);
    expect((await ok.json()).status).toBe("done");
    const off = createApp({ env: { APP_PASSWORD: "pw" }, journal: new Journal(new MemoryKv()), readRegimeFn: regime });
    expect((await off(req("/api/cron/scan", { headers: { authorization: "Bearer " } }))).status).toBe(503);
  });

  test("/api/routine fires one asked idea from the feed, then waits a minute", async () => {
    const kv = new MemoryKv();
    await kv.set("feed:runs", [{ generated_at: "2026-11-17T17:13:00Z", mode: null, report: { generatedAt: "2026-11-17T17:13:00Z", ideas: [idea({ coin: "ETH", side: "short" })], watch: [], features: {}, execution: null, regime: null } }]);
    const { f, calls } = net();
    const app = createApp({ env: ROUTINE, journal: new Journal(kv), readRegimeFn: regime, routineFetch: f });
    expect(await (await app(req("/api/routine"))).json()).toEqual({ enabled: true });
    const post = (body: unknown) => app(req("/api/routine", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    expect((await post({ coin: "SOL" })).status).toBe(404);
    const r = await post({ coin: "eth", side: "short", setup: "fade_extension" });
    expect(r.status).toBe(200);
    expect((await r.json()).sessionUrl).toBe("https://claude.ai/code/session_X");
    const text = JSON.parse(calls[0]!.body).text as string;
    expect(text.split("\n")[0]).toContain("asked ETH short");
    expect(JSON.parse(text.slice(text.indexOf("\n\n") + 2)).events[0].asked).toBe(true);
    expect((await post({ coin: "ETH" })).status).toBe(429);
    expect(ASK_GAP_MS).toBe(60_000);
  });

  test("/api/routine is off without the two settings", async () => {
    const app = createApp({ env: {}, journal: new Journal(new MemoryKv()), readRegimeFn: regime });
    expect(await (await app(req("/api/routine"))).json()).toEqual({ enabled: false });
    expect((await app(req("/api/routine", { method: "POST", body: "{}" }))).status).toBe(503);
  });
});
