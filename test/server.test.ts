import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv, type Kv } from "../src/journal/store.ts";
import { loadState, recordTicket } from "../src/desk/ledger.ts";
import { setupDesk } from "../src/desk/main.ts";
import { loadDeskConfig, parseAccount, withProfile } from "../src/desk/rules.ts";
import type { Ticket } from "../src/desk/types.ts";
import type { Market } from "../src/desk/tools.ts";
import { deskHttp, DESK_PREFIX } from "../src/server/desk-http.ts";
import { acquireLease, leaseKey, liveHolder, releaseLease, renewLease } from "../src/server/lease.ts";
import { buildServer, DEFAULT_GOALS_TIMES, DEFAULT_SESSION_END_TIMES, healthDetail, healthResponse, parseLoops, webUrl, WEB_URL_DEFAULT } from "../src/server/main.ts";
import { watchStateDir } from "../src/watch/service.ts";
import { DEFAULT_SCAN_TIMES, parseTimes } from "../src/schedule.ts";
import { fileMirror, fileKey, hydrateLedger } from "../src/server/mirror.ts";
import { LEASE_TTL_DEFAULT_MS, slotLoop, Supervisor, type LoopCtx } from "../src/server/supervisor.ts";

const quiet = () => {};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await wait(5);
  }
}
const fast = { backoffMinMs: 10, backoffMaxMs: 40, beatMs: 5, log: quiet };

/** A MemoryKv that counts the store commands a lease costs. */
function countingKv() {
  const kv = new MemoryKv();
  const n = { get: 0, cas: 0, casFailed: 0 };
  const getVersioned = kv.getVersioned.bind(kv);
  const setIfVersion = kv.setIfVersion.bind(kv);
  kv.getVersioned = async (k: string) => (n.get++, getVersioned(k));
  kv.setIfVersion = async (k: string, v: number, val: unknown) => {
    n.cas++;
    const ok = await setIfVersion(k, v, val);
    if (!ok) n.casFailed++;
    return ok;
  };
  return { kv: kv as Kv & MemoryKv, n };
}

/** A loop that beats every few ms until told to stop. */
const beating = (counter?: { n: number }) => async (ctx: LoopCtx) => {
  for (;;) {
    if (counter) counter.n++;
    ctx.ok("tick");
    if (!(await ctx.sleep(5))) return;
  }
};

describe("supervisor", () => {
  test("a crashing loop is restarted and the others keep running", async () => {
    let starts = 0;
    const steady = { n: 0 };
    const sup = new Supervisor(
      [
        {
          name: "flaky",
          staleMs: 1000,
          async run(ctx) {
            starts++;
            if (starts <= 2) throw new Error(`boom ${starts}`);
            await beating()(ctx);
          },
        },
        { name: "steady", staleMs: 1000, run: beating(steady) },
      ],
      fast,
    );
    sup.start();
    await until(() => starts >= 3 && sup.runs("flaky"));
    const before = steady.n;
    await wait(30);
    expect(steady.n).toBeGreaterThan(before);
    const h = sup.health();
    expect(h.loops.flaky!.restarts).toBe(2);
    expect(h.loops.flaky!.lastError?.message).toBe("boom 2");
    expect(h.loops.flaky!.state).toBe("running");
    expect(h.loops.steady!.restarts).toBe(0);
    expect(h.ok).toBe(true);
    await sup.stop();
    expect(sup.health().loops.flaky!.state).toBe("stopped");
  });

  test("a loop that returns on its own counts as a crash", async () => {
    let starts = 0;
    const sup = new Supervisor([{ name: "quitter", staleMs: 1000, run: async () => void starts++ }], fast);
    sup.start();
    await until(() => starts >= 2);
    expect(sup.health().loops.quitter!.lastError?.message).toBe("the loop returned");
    await sup.stop();
  });

  test("/healthz turns 503 when a loop stops beating, and names it", async () => {
    let release!: () => void;
    const hung = new Promise<void>((r) => (release = r));
    const sup = new Supervisor(
      [
        {
          name: "stuck",
          staleMs: 500, // well over what a busy machine takes to get here
          async run(ctx) {
            ctx.ok("first tick");
            await hung; // a tick that never ends: no beat, no sleep
          },
        },
        { name: "fine", staleMs: 5000, run: beating() },
      ],
      fast,
    );
    sup.start();
    await until(() => sup.health().loops.stuck!.lastOkAt != null);
    expect((await healthResponse(sup).json()).ok).toBe(true);
    await until(() => !sup.health().ok);
    const res = healthResponse(sup);
    expect(res.status).toBe(503);
    const body = (await res.json()) as ReturnType<Supervisor["health"]>;
    expect(body.ok).toBe(false);
    expect(body.loops.stuck!.stale).toBe(true);
    expect(((await healthDetail(sup).json()) as ReturnType<Supervisor["health"]>).loops.stuck!.lastOkAt).not.toBeNull();
    expect(body.loops.fine!.stale).toBe(false);
    release();
    await sup.stop(50);
  });

  test("a failed unit of work is recorded without restarting the loop", async () => {
    let n = 0;
    const sup = new Supervisor(
      [
        {
          name: "ticks",
          staleMs: 1000,
          async run(ctx) {
            for (;;) {
              n++;
              if (n === 1) ctx.fail(new Error("venue down"));
              else ctx.ok(`tick ${n}`);
              if (!(await ctx.sleep(5))) return;
            }
          },
        },
      ],
      fast,
    );
    sup.start();
    await until(() => n >= 3);
    const l = sup.health().loops.ticks!;
    expect(l.errors).toBe(1);
    expect(l.restarts).toBe(0);
    expect(l.lastError?.message).toBe("venue down");
    await sup.stop();
  });

  test("with a store, only the lease holder runs a loop; the other waits and takes over", async () => {
    const kv = new MemoryKv();
    const a = { n: 0 }, b = { n: 0 };
    const opts = { ...fast, kv, leaseTtlMs: 300, standbyRetryMs: 20 };
    const one = new Supervisor([{ name: "desk", staleMs: 1000, run: beating(a) }], { ...opts, host: "ample" });
    one.start();
    await until(() => one.runs("desk"));
    const two = new Supervisor([{ name: "desk", staleMs: 1000, run: beating(b) }], { ...opts, host: "laptop" });
    two.start();
    await wait(60);
    expect(two.runs("desk")).toBe(false);
    expect(b.n).toBe(0);
    const st = two.health().loops.desk!;
    expect(st.state).toBe("standby");
    expect(st.lease?.host).toBe("ample");
    expect(st.stale).toBe(false);
    await one.stop(); // gives the lease back
    await until(() => two.runs("desk"));
    expect(b.n).toBeGreaterThan(0);
    await two.stop();
  });

  test("a lease lost to another holder stops the loop (the one-write renewal fails, the read finds the holder)", async () => {
    const kv = new MemoryKv();
    let aborted = false;
    const sup = new Supervisor(
      [
        {
          name: "watch",
          staleMs: 1000,
          async run(ctx) {
            for (;;) if (!(await ctx.sleep(5))) return void (aborted = true);
          },
        },
      ],
      { ...fast, kv, leaseTtlMs: 60, standbyRetryMs: 1000 },
    );
    sup.start();
    await until(() => sup.runs("watch"));
    // Someone else takes the key over (as if ours had expired and another server took it).
    const { version } = await kv.getVersioned("server:lease:watch");
    await kv.setIfVersion("server:lease:watch", version, { owner: "other", host: "fly", since: Date.now(), until: Date.now() + 60_000 });
    await until(() => aborted);
    await until(() => sup.health().loops.watch!.state === "standby");
    expect(sup.health().loops.watch!.restarts).toBe(0);
    await sup.stop(50);
  });

  test("the default lease is 15m; a renewal is one compare-and-set, with no read", async () => {
    const { kv } = countingKv();
    const sup = new Supervisor([{ name: "desk", staleMs: 1000, run: beating() }], { ...fast, kv });
    const t0 = Date.now();
    sup.start();
    await until(() => sup.runs("desk"));
    expect(LEASE_TTL_DEFAULT_MS).toBe(15 * 60_000);
    const until0 = Date.parse(sup.status("desk")!.lease!.until);
    expect(until0 - t0).toBeGreaterThanOrEqual(15 * 60_000 - 50);
    expect(until0 - t0).toBeLessThanOrEqual(15 * 60_000 + 1000);
    await sup.stop();

    // A short lease, so renewals happen during the test: after the first take (read + write), each is one write.
    const c = countingKv();
    const fastLease = new Supervisor([{ name: "desk", staleMs: 1000, run: beating() }], { ...fast, kv: c.kv, leaseTtlMs: 90 });
    fastLease.start();
    await until(() => fastLease.runs("desk"));
    await until(() => c.n.cas >= 5);
    expect(c.n.get).toBe(1); // only the first take read the key
    expect(c.n.casFailed).toBe(0);
    expect((await liveHolder(c.kv, "desk", Date.now()))?.host).toBe("local");
    await fastLease.stop();
    expect(await liveHolder(c.kv, "desk", Date.now())).toBeNull(); // given back on a clean stop
  });

  test("slotLoop runs the job at each slot and records a failed one", async () => {
    let calls = 0;
    const sup = new Supervisor(
      [
        {
          name: "scan",
          staleMs: 1000,
          run: slotLoop({
            times: [0],
            nextRun: (now) => now + 10,
            onStart: true,
            job: async () => {
              calls++;
              if (calls === 2) throw new Error("store refused");
              return `done ${calls}`;
            },
          }),
        },
      ],
      fast,
    );
    sup.start();
    await until(() => calls >= 3);
    const l = sup.health().loops.scan!;
    expect(l.errors).toBe(1);
    expect(l.restarts).toBe(0);
    expect(l.lastOkAt).not.toBeNull();
    await sup.stop();
  });
});

describe("leases", () => {
  test("acquire, renew, refuse, release", async () => {
    const kv = new MemoryKv();
    const t = 1_000_000;
    const a = await acquireLease(kv, "scan", { owner: "a", host: "ample" }, 1000, t);
    expect(a.ok).toBe(true);
    const b = await acquireLease(kv, "scan", { owner: "b", host: "fly" }, 1000, t + 10);
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.holder.host).toBe("ample");
    const renewed = await acquireLease(kv, "scan", { owner: "a", host: "ample" }, 1000, t + 500);
    expect(renewed.ok && renewed.lease.since).toBe(t);
    expect((await liveHolder(kv, "scan", t + 1400))?.owner).toBe("a");
    expect(await liveHolder(kv, "scan", t + 1600)).toBeNull();
    // Expired: someone else may take it.
    expect((await acquireLease(kv, "scan", { owner: "b", host: "fly" }, 1000, t + 1600)).ok).toBe(true);
    await releaseLease(kv, "scan", "a", t + 1700); // not a's any more: no effect
    expect((await liveHolder(kv, "scan", t + 1700))?.owner).toBe("b");
    await releaseLease(kv, "scan", "b", t + 1700);
    expect(await liveHolder(kv, "scan", t + 1700)).toBeNull();
  });

  test("renewLease: one compare-and-set at the remembered version; a lost one reads and decides", async () => {
    const { kv, n } = countingKv();
    const me = { owner: "a", host: "ample" };
    const t = 1_000_000;
    const first = await acquireLease(kv, "desk", me, 1000, t);
    if (!first.ok) throw new Error("not taken");
    expect(first.version).toBe(await kv.version(leaseKey("desk")));
    n.get = n.cas = 0;
    const r1 = await renewLease(kv, "desk", me, first, 1000, t + 300);
    if (!r1.ok) throw new Error("not renewed");
    expect([n.get, n.cas]).toEqual([0, 1]);
    expect([r1.lease.since, r1.lease.until, r1.version]).toEqual([t, t + 1300, first.version + 1]);
    // Someone else wrote the key since (a stale version): the blind write fails, then it reads and finds the holder.
    const { version } = await kv.getVersioned(leaseKey("desk"));
    await kv.setIfVersion(leaseKey("desk"), version, { owner: "b", host: "fly", since: t, until: t + 60_000 });
    n.get = n.cas = n.casFailed = 0;
    const lost = await renewLease(kv, "desk", me, r1, 1000, t + 600);
    expect(lost.ok).toBe(false);
    if (!lost.ok) expect(lost.holder.host).toBe("fly");
    expect([n.casFailed, n.get]).toEqual([1, 1]);
    // Our own lease under a moved version (rewritten by us elsewhere): the fallback takes it again, keeping since.
    const kv2 = new MemoryKv();
    const a = await acquireLease(kv2, "desk", me, 1000, t);
    if (!a.ok) throw new Error("not taken");
    await kv2.setIfVersion(leaseKey("desk"), a.version, { ...a.lease });
    const back = await renewLease(kv2, "desk", me, a, 1000, t + 100);
    expect(back.ok && [back.lease.since, back.version]).toEqual([t, a.version + 2]);
  });

  test("Vercel's cron routes stand down while the server's loop holds the lease", async () => {
    const kv = new MemoryKv();
    const env = { CRON_SECRET: "s3cret", APP_PASSWORD: "pw" };
    const scanFn = async () => {
      throw new Error("the scan ran");
    };
    const vercel = createApp({ env, journal: new Journal(kv), scanJob: { scanFn } });
    const call = (app: ReturnType<typeof createApp>) => app(new Request("http://x/api/cron/scan", { headers: { authorization: "Bearer s3cret" } }));
    // No lease: Vercel runs it.
    expect((await (await call(vercel)).json()).error).toBe("the scan ran");
    await acquireLease(kv, "scan", { owner: "srv", host: "ample" }, 60_000, Date.now());
    const skipped = await call(vercel);
    expect(skipped.status).toBe(200);
    expect(await skipped.json()).toMatchObject({ status: "skipped" });
    // A wrong secret is not told anything about the lease.
    expect((await vercel(new Request("http://x/api/cron/scan", { headers: { authorization: "Bearer nope" } }))).status).toBe(401);
    // The server itself (it runs the loop) goes ahead.
    const server = createApp({ env, journal: new Journal(kv), scanJob: { scanFn }, server: { runs: (l) => l === "scan" } });
    expect((await (await call(server)).json()).error).toBe("the scan ran");
    // The other cron routes have their own lease.
    await acquireLease(kv, "session-end", { owner: "srv", host: "ample" }, 60_000, Date.now());
    const se = await vercel(new Request("http://x/api/cron/session-end", { headers: { authorization: "Bearer s3cret" } }));
    expect(await se.json()).toMatchObject({ status: "skipped" });
  });
});

describe("SERVER_LOOPS", () => {
  test("all, none, a list, and a typo", () => {
    expect([...parseLoops(undefined)].sort()).toEqual(["algos", "chain", "desk", "goals", "guard", "scan", "session-end", "watch"]);
    expect(parseLoops("none").size).toBe(0);
    expect([...parseLoops("watch, desk")]).toEqual(["watch", "desk"]);
    // stops is opt-in: "all" leaves it out, naming it turns it on.
    expect(parseLoops("all").has("stops")).toBe(false);
    expect([...parseLoops("desk,watch,stops")]).toEqual(["desk", "watch", "stops"]);
    expect(() => parseLoops("watch,scanner")).toThrow(/unknown loop "scanner"/);
  });
});

describe("the server's slots match the Vercel schedules they replace", () => {
  const vercel = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as { schedules?: Record<string, { schedule: string }> };
  /** "m h,h * * *" or "m * * * *" → minutes after midnight. */
  const minutes = (cron: string) => {
    const [m = "", h = ""] = cron.split(" ");
    const hours = h === "*" ? Array.from({ length: 24 }, (_, i) => i) : h.split(",").map(Number);
    return hours.map((x) => x * 60 + Number(m)).sort((a, b) => a - b);
  };
  for (const [name, spec] of [["scan", DEFAULT_SCAN_TIMES], ["session-end", DEFAULT_SESSION_END_TIMES], ["goals", DEFAULT_GOALS_TIMES]] as const) {
    test(name, () => {
      const v = vercel.schedules?.[name];
      // Once the cut-over removes a schedule from vercel.json there is nothing left to match.
      if (v) expect(parseTimes(spec)).toEqual(minutes(v.schedule));
    });
  }
});

describe("risk profiles", () => {
  const profiles = {
    "breakout-eval": { platform: "breakout", broker: "manual", plan: "pro", stage: "eval", policy: { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 } },
    funded: { stage: "funded", policy: { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.75, minRR: 2, protectNearTargetPct: 0 } },
  };
  test("an account takes its profile's fields and overrides any of them", () => {
    const a = parseAccount({ id: "bo", label: "BO", profile: "breakout-eval", size: 25_000, policy: { riskPctPerTrade: 0.75 } }, profiles);
    expect([a.platform, a.broker, a.plan, a.stage]).toEqual(["breakout", "manual", "pro", "eval"]);
    expect(a.policy).toEqual({ riskPctPerTrade: 0.75, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 });
    const f = parseAccount({ id: "f", label: "F", profile: "funded", platform: "breakout", broker: "manual", plan: "pro", size: 25_000 }, profiles);
    expect(f.rules.targetPct).toBeNull();
    expect(() => withProfile({ id: "x", profile: "nope" }, profiles)).toThrow(/no profile "nope"/);
  });
  test("the repo's accounts file resolves to the same eval limits as before", () => {
    const by = Object.fromEntries(loadDeskConfig("test/fixtures/desk-accounts.json").accounts.map((a) => [a.id, a]));
    expect(by["breakout-10k-pro"]!.policy.riskPctPerTrade).toBe(0.5);
    expect(by["breakout-25k-pro"]!.policy.riskPctPerTrade).toBe(0.5);
    expect(by["breakout-25k-pro"]!.broker).toBe("manual");
    expect(by["breakout-25k-pro"]!.policy.eventBlackout).toBe(false);
    expect(Object.keys(by)).toEqual(["breakout-10k-pro", "breakout-25k-pro"]);
    // Propr accounts come from the API, under the same policy.
    const pr = loadDeskConfig("test/fixtures/desk-accounts.json").propr;
    expect([pr.fromApi, pr.policy.riskPctPerTrade, pr.policy.eventBlackout]).toEqual([true, 0.5, false]);
  });
});

describe("mirror", () => {
  test("files go to the store when they change and come back on a fresh disk", async () => {
    const kv = new MemoryKv();
    const dir = mkdtempSync(join(tmpdir(), "mirror-"));
    const f = join(dir, "spend.json");
    const log = join(dir, "journal.md");
    const m = fileMirror(kv, [{ path: f }, { path: log, maxBytes: 20 }], quiet);
    writeFileSync(f, '{"usd":1}');
    writeFileSync(log, "line one\nline two\nline three\n");
    expect(await m.flush()).toBe(2);
    expect(await m.flush()).toBe(0); // unchanged
    expect(((await kv.get(fileKey(log))) as { text: string }).text).toBe("line three\n");
    // A fresh host: nothing on disk.
    const dir2 = mkdtempSync(join(tmpdir(), "mirror-"));
    const f2 = join(dir2, "spend.json");
    await kv.set(fileKey(f2), await kv.get(fileKey(f)));
    const m2 = fileMirror(kv, [{ path: f2 }], quiet);
    expect(await m2.hydrate()).toEqual([f2]);
    expect(readFileSync(f2, "utf8")).toBe('{"usd":1}');
    // A newer local file is kept.
    writeFileSync(f2, '{"usd":2}');
    utimesSync(f2, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    expect(await m2.hydrate()).toEqual([]);
    expect(readFileSync(f2, "utf8")).toBe('{"usd":2}');
  });

  test("a file with its own store key keeps that name wherever it lives on disk", async () => {
    const kv = new MemoryKv();
    const old = mkdtempSync(join(tmpdir(), "mirror-"));
    const before = fileMirror(kv, [{ path: join(old, "watch.json"), key: "state/watch.json" }], quiet);
    writeFileSync(join(old, "watch.json"), '{"fired":{}}');
    expect(await before.flush()).toBe(1);
    expect(await kv.get(fileKey(join(old, "watch.json")))).toBeNull();
    // The watch moved to the volume (RADAR_STATE_DIR): the copy pushed under the old name comes back there.
    const vol = join(mkdtempSync(join(tmpdir(), "mirror-")), "watch");
    const after = fileMirror(kv, [{ path: join(vol, "watch.json"), key: "state/watch.json" }], quiet);
    expect(await after.hydrate()).toEqual([join(vol, "watch.json")]);
    expect(readFileSync(join(vol, "watch.json"), "utf8")).toBe('{"fired":{}}');
  });

  test("the server mirrors the watch's files from RADAR_STATE_DIR under their state/ names", () => {
    const dir = mkdtempSync(join(tmpdir(), "srv-"));
    const env = { SERVER_LOOPS: "none", SERVER_LEASES: "off", JOURNAL_DATA: join(dir, "journal.json"), DESK_STATE_DIR: join(dir, "desk") };
    const files = (e: Record<string, string>) => buildServer(e, { mirror: true, log: quiet }).mirror!.files.filter((f) => f.key?.startsWith("state/"));
    expect(files({ ...env, RADAR_STATE_DIR: "/data/watch" })).toEqual([{ path: "/data/watch/watch.json", key: "state/watch.json" }, { path: "/data/watch/novelty.json", key: "state/novelty.json" }]);
    expect(files(env).map((f) => f.path)).toEqual(["state/watch.json", "state/novelty.json"]);
    expect(watchStateDir({})).toBe("state");
  });

  test("the ledger comes back from desk:state:<id> when the store's copy is newer", async () => {
    const kv = new MemoryKv();
    const dir = mkdtempSync(join(tmpdir(), "ledger-"));
    await kv.set("desk:state:breakout-10k-pro", { accountId: "breakout-10k-pro", balance: 10_123, updatedAt: "2026-12-03T10:00:00.000Z" });
    expect(await hydrateLedger(kv, [{ id: "breakout-10k-pro" }, { id: "breakout-25k-pro" }], dir)).toEqual(["breakout-10k-pro"]);
    expect(JSON.parse(readFileSync(join(dir, "breakout-10k-pro.json"), "utf8")).balance).toBe(10_123);
    expect(existsSync(join(dir, "breakout-25k-pro.json"))).toBe(false);
    // Already current on disk: untouched.
    expect(await hydrateLedger(kv, [{ id: "breakout-10k-pro" }], dir)).toEqual([]);
  });
});

describe("the desk on the server's own store", () => {
  test("whatever the store's kind, the desk gets the server's kv: queue sink, setups log, ledger copy; no file mirror", async () => {
    const dir = mkdtempSync(join(tmpdir(), "server-desk-"));
    const accounts = join(dir, "accounts.json");
    copyFileSync("test/fixtures/desk-accounts.json", accounts);
    const s = buildServer({ SERVER_LOOPS: "desk", SERVER_LEASES: "off", CHAIN: "off", DESK_DECIDER: "routine", JOURNAL_DATA: join(dir, "journal.json"), DESK_STATE_DIR: join(dir, "desk"), DESK_ACCOUNTS_PATH: accounts, SERVER_STATIC_DIR: join(dir, "none") }, { log: quiet });
    expect(s.kv.kind).toBe("file");
    expect(s.mirror).toBeNull();
    // No network: the first tick would read live exchanges, and stop() waits for it past the test's 5s when one is slow.
    const realFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async () => { throw new Error("no network in this test"); }, { preconnect: () => {} }) as typeof fetch;
    await s.start();
    try {
      const d = s.desk!;
      expect(d).not.toBeNull();
      expect(d.kv).toBe(s.kv);
      expect(d.sinks.map((x) => x.name)).toEqual(["console", "queue"]);
      expect(d.ctx.setups).toBeDefined();
      expect(d.ledger.mirror).toBe(s.kv);
    } finally {
      await s.stop();
      globalThis.fetch = realFetch;
    }
  });
});

describe("health", () => {
  test("/healthz answers states only; the owner's view adds the notes", async () => {
    const sup = new Supervisor([{ name: "desk", staleMs: 1000, run: beating() }], fast);
    sup.start();
    await wait(10);
    const pub = (await healthResponse(sup, "on").json()) as Record<string, any>;
    expect(Object.keys(pub).sort()).toEqual(["desk", "failing", "loops", "ok", "uptimeSec"]);
    expect(Object.keys(pub.loops.desk).sort()).toEqual(["failing", "stale", "state"]);
    expect(Object.keys(((await healthDetail(sup).json()) as Record<string, any>).loops.desk)).toEqual(expect.arrayContaining(["note", "lastError", "lease"]));
    await sup.stop();
  });

  test("/api/desk/health needs the owner's sign-in, and answers with the desk off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "health-"));
    const s = buildServer({ APP_PASSWORD: "pw", SERVER_LOOPS: "none", SERVER_LEASES: "off", JOURNAL_DATA: join(dir, "journal.json"), DESK_STATE_DIR: join(dir, "desk"), SERVER_STATIC_DIR: join(dir, "none") }, { log: quiet });
    const url = "https://x.ample.run/api/desk/health";
    expect((await s.fetch(new Request(url))).status).toBe(401);
    const r = await s.fetch(new Request(url, { headers: { authorization: `Basic ${btoa("me:pw")}` } }));
    expect(r.status).toBe(200);
    expect(((await r.json()) as { desk: string }).desk).toBe("off");
  });
});

describe("pages with no frontend built here", () => {
  const parts = (extra: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "web-"));
    return buildServer({ SERVER_LOOPS: "none", SERVER_LEASES: "off", JOURNAL_DATA: join(dir, "journal.json"), DESK_STATE_DIR: join(dir, "desk"), SERVER_STATIC_DIR: join(dir, "none"), ...extra }, { log: quiet });
  };

  test("go to the Vercel site with the same path and query; /healthz and /api stay here", async () => {
    const s = parts();
    const r = await s.fetch(new Request("https://x.ample.run/setups?coin=BTC"));
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe(`${WEB_URL_DEFAULT}/setups?coin=BTC`);
    expect((await s.fetch(new Request("https://x.ample.run/"))).headers.get("location")).toBe(`${WEB_URL_DEFAULT}/`);
    expect((await s.fetch(new Request("https://x.ample.run/healthz"))).status).not.toBe(302);
    expect((await s.fetch(new Request("https://x.ample.run/api/nothing"))).status).not.toBe(302);
    expect((await s.fetch(new Request("https://x.ample.run/", { method: "POST" }))).status).toBe(404);
  });

  test("SERVER_WEB_URL moves it or turns it off", async () => {
    expect(webUrl({ SERVER_WEB_URL: "https://example.vercel.app/ignored/path" })).toBe("https://example.vercel.app");
    expect(webUrl({ SERVER_WEB_URL: "off" })).toBeNull();
    expect(webUrl({ SERVER_WEB_URL: "javascript:alert(1)" })).toBeNull();
    expect((await parts({ SERVER_WEB_URL: "off" }).fetch(new Request("https://x.ample.run/"))).status).toBe(404);
  });
});

describe("desk owner endpoints", () => {
  const T = Date.parse("2026-12-03T10:00:00Z");
  const market: Market = {
    mids: async () => ({ BTC: 90_000 }),
    candles: async () => [],
    radar: async () => ({ at: T, universe: [], ideas: [], features: {}, signals: [] }) as never,
  };
  const ticket = (id: string, accountId = "breakout-25k-pro"): Ticket => ({
    id, accountId, intent: { kind: "open", coin: "BTC", side: "long", orderType: "limit", entry: 90000, stop: 89000, targets: [93000], reason: "t" },
    qty: 0.1, notionalUsd: 9000, leverage: 10, riskUsd: 100, riskPct: 0.4, rr: 3, checks: [], warnings: [], createdAt: new Date(T).toISOString(), expiresAt: new Date(T + 3_600_000).toISOString(), status: "sent",
  });
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "desk-http-"));
    const env = { APP_PASSWORD: "pw", DESK_STATE_DIR: dir, DESK_ACCOUNTS_PATH: "test/fixtures/desk-accounts.json" };
    const desk = setupDesk(env, { dry: false, market, call: null, now: () => T });
    desk.ledger.mirror = null;
    let changes = 0;
    const handle = deskHttp({ desk, mids: async () => ({ BTC: 90_000 }), onChange: () => void changes++ });
    const app = createApp({ env, journal: new Journal(new MemoryKv()), server: { ownerRoutes: { prefix: DESK_PREFIX, handle } } });
    const basic = `Basic ${Buffer.from("me:pw").toString("base64")}`;
    const req = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      app(new Request(`http://x${path}`, { method, headers: { authorization: basic, ...(body !== undefined && typeof body !== "string" ? { "content-type": "application/json" } : {}), ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }));
    return { desk, app, req, changes: () => changes };
  }

  test("behind the password", async () => {
    const { app } = setup();
    expect((await app(new Request("http://x/api/desk/status"))).status).toBe(401);
    const wrong = `Basic ${Buffer.from("me:nope").toString("base64")}`;
    expect((await app(new Request("http://x/api/desk/status", { headers: { authorization: wrong } }))).status).toBe(401);
  });

  test("fill, close, balance, skip and status, as from the phone", async () => {
    const { desk, req, changes } = setup();
    recordTicket(ticket("T1"), desk.ledger);
    recordTicket(ticket("T2"), desk.ledger);

    const fill = await req("POST", "/api/desk/fill", { ticket: "t1", price: 90000 });
    expect(fill.status).toBe(200);
    const f = (await fill.json()) as { position: { id: string; stop: number }; text: string };
    expect(f.position.id).toBe("P-T1");
    expect(f.text).toContain("opened P-T1");

    // A form body (a phone shortcut) works too.
    const close = await req("POST", "/api/desk/close", "position=P-T1&price=91000", { "content-type": "application/x-www-form-urlencoded" });
    expect(close.status).toBe(200);
    expect(((await close.json()) as { closed: { pnl: number } }).closed.pnl).toBeCloseTo(85.52, 2);

    const skip = await req("POST", "/api/desk/skip?ticket=T2&format=text");
    expect(skip.headers.get("content-type")).toContain("text/plain");
    expect(await skip.text()).toBe("ticket T2 skipped\n");

    const bal = await req("POST", "/api/desk/balance", { account: "breakout-10k-pro", balance: "10,250" });
    expect(bal.status).toBe(200);
    expect(loadState("breakout-10k-pro", desk.ledger).balance).toBe(10_250);
    expect(changes()).toBe(4);

    const status = await req("GET", "/api/desk/status");
    expect(status.status).toBe(200);
    const s = (await status.json()) as { text: string; accounts: { accountId: string }[] };
    expect(s.text).toContain("room daily");
    expect(s.accounts.map((a) => a.accountId)).toContain("breakout-25k-pro");
    expect((await req("GET", "/api/desk/path")).status).toBe(200);
  });

  test("bad input is a 400, the wrong method a 405, an unknown command a 404", async () => {
    const { req, changes } = setup();
    expect((await req("POST", "/api/desk/fill", { ticket: "NOPE", price: 1 })).status).toBe(400);
    expect((await req("POST", "/api/desk/close", { position: "P-X" })).status).toBe(400);
    expect((await req("POST", "/api/desk/balance", { account: "breakout-10k-pro", balance: -5 })).status).toBe(400);
    expect((await req("POST", "/api/desk/balance", { account: "ghost", balance: 5 })).status).toBe(400);
    expect((await req("POST", "/api/desk/fill", "{not json")).status).toBe(400);
    expect((await req("GET", "/api/desk/fill")).status).toBe(405);
    expect((await req("POST", "/api/desk/status")).status).toBe(405);
    expect((await req("GET", "/api/desk/selfdestruct")).status).toBe(404);
    expect(changes()).toBe(0);
  });

  test("with no password set there is no owner: refused", async () => {
    const { desk } = setup();
    const app = createApp({ env: {}, journal: new Journal(new MemoryKv()), server: { ownerRoutes: { prefix: DESK_PREFIX, handle: deskHttp({ desk }) } } });
    expect((await app(new Request("http://x/api/desk/status"))).status).toBe(403);
  });
});
