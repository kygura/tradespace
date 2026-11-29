import { describe, expect, test } from "bun:test";
import { ASK_GAP_MS, createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { LOCK_KEY, LOCK_STALE_MS, STATE_KEY, runScanJob } from "../src/scan-job.ts";
import type { scan } from "../src/scan.ts";
import type { Idea, Report } from "../src/types.ts";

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
  test("reads and saves state in the store, fires the routine, leaves the executor off", async () => {
    const kv = new MemoryKv();
    await kv.set(STATE_KEY, { hlOi: {}, sent: { old: { t: 1, entry: 2 } } });
    const seen: unknown[] = [];
    const { f, calls } = net();
    let executed = false;
    const res = await runScanJob({ env: ROUTINE, kv, fetch: f, now: NOW, scanFn: fakeScan([idea()], seen), executorFn: (async () => ((executed = true), {})) as never });
    expect(res.status).toBe("done");
    expect(seen[0]).toMatchObject({ sent: { old: { t: 1, entry: 2 } } });
    expect(await kv.get(STATE_KEY)).toMatchObject({ hlOi: { BTC: { oi: 1 } } });
    expect(await kv.get(LOCK_KEY)).toBeNull();
    expect(executed).toBe(false);
    expect(calls.filter((c) => c.url.includes("/routines/")).length).toBe(1);
    if (res.status === "done") expect(res.log).toContain("executor: off (CRON_EXECUTE is not true)");
  });

  test("one phone push per idea: a routine wake that went covers its ideas, ntfy takes the rest or all when it failed", async () => {
    const ntfyBodies = (calls: Array<{ url: string; body: string }>) => calls.filter((c) => c.url.startsWith("https://ntfy.sh/")).map((c) => c.body);
    const ideas = [idea(), idea({ coin: "ETH", score: 1 })];
    const sent = net();
    await runScanJob({ env: { ...ROUTINE, NTFY_TOPIC: "t" }, kv: new MemoryKv(), fetch: sent.f, now: NOW, scanFn: fakeScan(ideas) });
    const b = ntfyBodies(sent.calls);
    expect(b.length).toBe(1);
    expect([b[0]!.includes("BTC LONG"), b[0]!.includes("ETH LONG")]).toEqual([false, true]);
    // Routine refused: ntfy is the fallback for every fresh idea.
    const down = net();
    const f = (async (url: string, init: RequestInit = {}) => (String(url).includes("/routines/") ? new Response("no", { status: 500 }) : down.f(url, init))) as unknown as typeof fetch;
    await runScanJob({ env: { ...ROUTINE, NTFY_TOPIC: "t" }, kv: new MemoryKv(), fetch: f, now: NOW, scanFn: fakeScan(ideas) });
    const all = ntfyBodies(down.calls);
    expect(all.length).toBe(1);
    expect([all[0]!.includes("BTC LONG"), all[0]!.includes("ETH LONG")]).toEqual([true, true]);
  });

  test("runs the executor only with CRON_EXECUTE=true", async () => {
    let executed = false;
    const exec = (async () => ((executed = true), { mode: "dry_run", modeReason: "x", at: "", decisions: [] })) as never;
    await runScanJob({ env: { CRON_EXECUTE: "true" }, kv: new MemoryKv(), fetch: net().f, now: NOW, scanFn: fakeScan([]), executorFn: exec });
    expect(executed).toBe(true);
  });

  const placed = { mode: "live", modeReason: "x", at: "", decisions: [{ coin: "BTC", side: "long", setup: "fade_extension", status: "placed", reasons: [] }] };
  const DESK = { KV_REST_API_URL: "https://able-cat-123.upstash.io", KV_REST_API_TOKEN: "t" };
  /** net(), with Upstash answering the desk-settings read with `settings` (a Response, or a throw). */
  function deskNet(settings: () => Response) {
    const n = net();
    const f = (async (url: string, init: RequestInit = {}) => (String(url) === DESK.KV_REST_API_URL ? (n.calls.push({ url: String(url), body: String(init.body ?? "") }), settings()) : n.f(url, init))) as unknown as typeof fetch;
    return { f, calls: n.calls };
  }

  test("after the executor has run, a failing store stops nothing: the order is pushed, published and sent to the routine", async () => {
    const kv = new MemoryKv();
    const set = kv.set.bind(kv);
    kv.set = async (key, value) => {
      if (key === STATE_KEY) throw new Error("Storage error: 503");
      return set(key, value);
    };
    const { f, calls } = deskNet(() => new Response(JSON.stringify({ result: null })));
    const env = { ...ROUTINE, ...DESK, CRON_EXECUTE: "true", NTFY_TOPIC: "topic" };
    const res = await runScanJob({ env, kv, fetch: f, now: NOW, scanFn: fakeScan([idea()]), executorFn: (async () => placed) as never });
    expect(res.status).toBe("done");
    if (res.status !== "done") return;
    const ntfy = calls.filter((c) => c.url.startsWith("https://ntfy.sh/"));
    expect(ntfy.some((c) => c.body.includes("SENT BTC LONG"))).toBe(true);
    expect(ntfy.some((c) => c.body.includes("next run can repeat"))).toBe(true);
    expect(calls.some((c) => c.url.endsWith("/pipeline") && c.body.includes("placed"))).toBe(true);
    const routine = calls.find((c) => c.url.includes("/routines/"));
    expect(JSON.parse(routine!.body).text).toContain("placed BTC long");
    expect(res.log).toContain("state: FAILED (Storage error: 503)");
    expect(res.log.findIndex((l) => l.startsWith("ntfy (propr): sent"))).toBeLessThan(res.log.findIndex((l) => l.startsWith("state:")));
    expect(await kv.get(LOCK_KEY)).toBeNull();
  });

  test("an executor that throws is pushed as an error, and the scan's own alerts still go out", async () => {
    const { f, calls } = net();
    const boom = (async () => {
      throw new Error("propr 502");
    }) as never;
    const kv = new MemoryKv();
    const res = await runScanJob({ env: { CRON_EXECUTE: "true", NTFY_TOPIC: "topic" }, kv, fetch: f, now: NOW, scanFn: fakeScan([idea()]), executorFn: boom });
    expect(res.status).toBe("done");
    const bodies = calls.filter((c) => c.url.startsWith("https://ntfy.sh/")).map((c) => c.body);
    expect(bodies.some((b) => b.includes("propr 502") && b.includes("check the Propr account"))).toBe(true);
    expect(bodies.some((b) => b.includes("BTC LONG"))).toBe(true);
    expect(await kv.get(STATE_KEY)).toMatchObject({ hlOi: { BTC: { oi: 1 } } });
  });

  class NoSettingsKv extends MemoryKv {
    override async get(key: string) {
      if (key === "desk:settings") throw new Error("Storage error: 503");
      return super.get(key);
    }
  }
  const malformed = async () => {
    const kv = new MemoryKv();
    await kv.set("desk:settings", "paused");
    return kv;
  };

  test("desk settings that cannot be read, or are not the desk's object: the executor does not run, and the run says so", async () => {
    for (const kv of [new NoSettingsKv(), await malformed()]) {
      const { f, calls } = net();
      let executed = false;
      const env = { ...DESK, CRON_EXECUTE: "true", PROPR_LIVE: "true", PROPR_API_KEY: "k", PROPR_ACCOUNT_ID: "a", NTFY_TOPIC: "topic" };
      const res = await runScanJob({ env, kv, fetch: f, now: NOW, scanFn: fakeScan([idea()]), executorFn: (async () => ((executed = true), placed)) as never });
      expect(executed).toBe(false);
      expect(res.status).toBe("done");
      if (res.status !== "done") return;
      expect(res.report.execution).toBeUndefined();
      expect(res.log.some((l) => l.startsWith("executor: not run, settings unreadable"))).toBe(true);
      const ntfy = calls.filter((c) => c.url.startsWith("https://ntfy.sh/")).map((c) => c.body);
      expect(ntfy.some((b) => b.includes("settings unreadable") && b.includes("No order was sent"))).toBe(true);
      expect(ntfy.some((b) => b.includes("BTC LONG"))).toBe(true);
      expect(calls.find((c) => c.url.endsWith("/pipeline"))!.body).toContain("settings unreadable");
    }
  });

  test("the desk's pause reaches the executor from the desk's own store, whatever the feed is pointed at", async () => {
    // A store on a host the feed does not publish to, a file-store box with no KV variables, and Upstash.
    for (const where of [{ KV_REST_API_URL: "https://redis.internal.example", KV_REST_API_TOKEN: "t" }, {}, DESK]) {
      const kv = new MemoryKv();
      await kv.set("desk:settings", { settings: { paused: true, maxEntriesPerDay: 1 }, updatedAt: new Date(NOW).toISOString() });
      const seen: Array<Record<string, string | undefined>> = [];
      const exec = (async (o: { env: Record<string, string | undefined> }) => (seen.push(o.env), { mode: "killed", modeReason: "x", at: "", decisions: [] })) as never;
      const res = await runScanJob({ env: { ...where, CRON_EXECUTE: "true", PROPR_LIVE: "true", PROPR_API_KEY: "k", PROPR_ACCOUNT_ID: "a" }, kv, fetch: net().f, now: NOW, scanFn: fakeScan([idea()]), executorFn: exec });
      expect(seen).toHaveLength(1);
      expect([seen[0]!.PROPR_KILL, seen[0]!.PROPR_MAX_ENTRIES_PER_DAY]).toEqual(["true", "1"]);
      if (res.status === "done") expect(res.log.join()).not.toContain("feed off");
    }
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
    const env = { JOURNAL_PASSWORD: "pw", CRON_SECRET: "cs" };
    const app = createApp({ env, journal: new Journal(new MemoryKv()), readRegimeFn: regime, scanJob: { fetch: net().f, scanFn: fakeScan([]) } });
    expect((await app(req("/api/cron/scan"))).status).toBe(401);
    expect((await app(req("/api/cron/scan", { headers: { authorization: "Bearer nope" } }))).status).toBe(401);
    const ok = await app(req("/api/cron/scan", { headers: { authorization: "Bearer cs" } }));
    expect(ok.status).toBe(200);
    expect((await ok.json()).status).toBe("done");
    const off = createApp({ env: { JOURNAL_PASSWORD: "pw" }, journal: new Journal(new MemoryKv()), readRegimeFn: regime });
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
