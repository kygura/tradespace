// The signal queue (src/watch/queue.ts), the wake policy over it (queueWake, src/watch/wake.ts), the watch's desk side
// (src/watch/desk.ts) and a simulated day of ticks on the real 2026-11-29 signal mix: KV commands per tick and wakes per
// day stay inside the free tiers' budget, and every signal reaches the routine within RADAR_DRAIN_MAX_AGE_MIN plus one
// tick outside quiet hours.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { CAS_SCRIPT, MemoryKv, RedisKv, VERSIONS_SCRIPT, type Kv } from "../src/journal/store.ts";
import { INDEX_KEY } from "../src/thesis/store.ts";
import { WatchDesk, runThesisPass } from "../src/watch/desk.ts";
import { ackSignalIds } from "../src/verdicts/ack.ts";
import { PAYLOAD_KEY, QUEUE_KEY, QUEUE_MAX, WatchQueue, foldRepeats, hydrate, pruneOrphanPayloads, ackSignals, appendItems, deskItem, appendSignals, emptyQueue, listSignals, readQueue, seedFired, toQueued, type QueuedSignal, type SignalPayload } from "../src/watch/queue.ts";
import { runScanJob } from "../src/scan-job.ts";
import { scanItems } from "../src/routine.ts";
import { queueBreaks } from "../src/thesis/recheck.ts";
import { revise } from "../src/thesis/ledger.ts";
import { ThesisStore } from "../src/thesis/store.ts";
import type { scan } from "../src/scan.ts";
import type { Idea, Report } from "../src/types.ts";
import type { RadarEvent } from "../src/watch/types.ts";
import { MAX_CARRIES, isQuiet, queueWake, wakeConfig, type WakeConfig } from "../src/watch/wake.ts";
import { fakeUpstash } from "./fixtures/upstash.ts";

const M = 60_000;
const H = 60 * M;
const T0 = Date.UTC(2026, 10, 29, 12, 0, 20); // 12:00 UTC = 12:00 Canary in winter, outside quiet hours
const ctx = { regime: null, profiles: null, at: "x" };

const ev = (t: number, severity: RadarEvent["severity"], coin = "BTC", kind: RadarEvent["kind"] = "move_2sigma", over: Partial<RadarEvent> = {}): RadarEvent => ({ id: "e", t: new Date(t).toISOString(), coin, kind, severity, text: `${coin} ${kind}`, facts: {}, ...over });
const pay = (e: RadarEvent): SignalPayload => ({ event: e, asset: null, snapshot: null, narratives: [], generatedAt: "" });
const item = (t: number, severity: RadarEvent["severity"], over: Partial<QueuedSignal> = {}): QueuedSignal => ({ ...toQueued(pay(ev(t, severity))), ...over });
/** The commands a fake Upstash saw since the last call, EVALs named by their script. */
const drain = (inits: RequestInit[]) =>
  inits.splice(0).map((i) => {
    const [cmd, script] = JSON.parse(String(i.body)) as string[];
    return cmd !== "EVAL" ? cmd : script === CAS_SCRIPT ? "CAS" : script === VERSIONS_SCRIPT ? "VERSIONS" : "EVAL?";
  });
const ok200 = (() => Promise.resolve(new Response("{}", { status: 200 }))) as unknown as typeof fetch;
const ENV = { CLAUDE_ROUTINE_TOKEN: "tok" };

describe("signal queue", () => {
  test("append: newest first, one item per signal id, regime and profiles once on the queue", () => {
    const a = item(T0, "medium");
    let q = appendSignals(emptyQueue(), [a], { regime: { r: 1 }, profiles: { p: 1 }, at: "t1" });
    q = appendSignals(q, [item(T0 + 5 * M, "high"), { ...a, reviewedAt: null, text: "again" }], ctx);
    expect(q.items.map((x) => [x.id, x.text])).toEqual([["2026-11-29T120520-BTC-move_2sigma", "BTC move_2sigma"], ["2026-11-29T120020-BTC-move_2sigma", "BTC move_2sigma"]]);
    expect([q.regime, q.profiles, q.updatedAt]).toEqual([null, null, "x"]);
  });

  test("a kept desk wake (a fill) is not replaced by a later one, and does not swallow earlier ones", () => {
    const w = (t: number, text: string, keep?: boolean) => deskItem({ kind: "desk_wake", severity: "high", coin: "", text, at: new Date(t).toISOString(), detail: null, keep, id: text });
    let q = appendSignals(emptyQueue(), [w(T0, "move 1")], ctx);
    q = appendSignals(q, [w(T0 + M, "fill", true)], ctx);
    q = appendSignals(q, [w(T0 + 2 * M, "move 2")], ctx);
    expect(q.items.map((x) => [x.text, x.repeats ?? 0])).toEqual([["move 2", 1], ["fill", 0]]);
  });

  test("repeats are dropped: the newest unreviewed item of a coin, kind and severity stands for the older ones and counts them", () => {
    const wire = (t: number, text: string) => deskItem({ kind: "wire_shock", severity: "high", coin: "", text, at: new Date(t).toISOString(), detail: null });
    const thesis = (t: number) => deskItem({ kind: "desk_wake", severity: "medium", coin: "", text: "LTF thesis rewrite due", at: new Date(t).toISOString(), detail: null });
    const review = deskItem({ kind: "desk_wake", severity: "high", coin: "", text: "Setup review", at: new Date(T0 + 2 * H + 1000).toISOString(), detail: null });
    const order = (t: number) => deskItem({ kind: "order_proposed", severity: "high", coin: "BTC", text: "short BTC", at: new Date(t).toISOString(), detail: null });
    let q = emptyQueue();
    q = appendSignals(q, [wire(T0, "a"), thesis(T0), order(T0), item(T0, "medium", { coin: "LIT", kind: "range_break" })], ctx);
    q = appendSignals(q, [wire(T0 + 30 * M, "b"), thesis(T0 + H), order(T0 + H)], ctx);
    q = appendSignals(q, [wire(T0 + 60 * M, "c"), thesis(T0 + 2 * H), review, item(T0 + H, "medium", { coin: "LIT", kind: "range_break" })], ctx);
    const open = q.items.filter((x) => x.reviewedAt == null);
    // One wire item (two earlier), one thesis reminder (two earlier), the setup review apart (another severity), both
    // order proposals (never folded), one LIT range break (one earlier).
    expect(open.map((x) => [x.kind, x.severity, x.text, x.repeats ?? 0]).sort()).toEqual(
      [
        ["desk_wake", "high", "Setup review", 0],
        ["desk_wake", "medium", "LTF thesis rewrite due", 2],
        ["order_proposed", "high", "short BTC", 0],
        ["order_proposed", "high", "short BTC", 0],
        ["range_break", "medium", "BTC move_2sigma", 1],
        ["wire_shock", "high", "c", 2],
      ].sort(),
    );
    // The repeats are gone, payloads and all: 11 items written, 6 stored.
    expect(q.items.length).toBe(6);
    const w = open.find((x) => x.kind === "wire_shock")!;
    expect([w.text, w.repeats, w.since]).toEqual(["c", 2, new Date(T0).toISOString()]);
    // Folding a queue already folded drops nothing more and returns the same items.
    expect(foldRepeats(q.items)).toBe(q.items);
  });

  test("repeats already stored are dropped on the first sync, even with nothing new, and logged with the counts", async () => {
    const kv = new MemoryKv();
    const wire = (t: number, text: string) => deskItem({ kind: "wire_shock", severity: "high", coin: "", text, at: new Date(t).toISOString(), detail: null });
    // A queue written before folding existed: three headlines of one story, one order.
    const old = [wire(T0 + 2 * H, "c"), wire(T0 + H, "b"), wire(T0, "a"), deskItem({ kind: "order_proposed", severity: "high", coin: "BTC", text: "x", at: new Date(T0).toISOString(), detail: null })];
    await kv.setIfVersion(QUEUE_KEY, 0, { ...emptyQueue(), items: old });
    const logs: string[] = [];
    const wq = new WatchQueue(kv, (m) => logs.push(m));
    await wq.sync([], ctx);
    const items = (await readQueue(kv)).queue.items;
    expect(items.map((x) => [x.kind, x.text, x.repeats ?? 0])).toEqual([["wire_shock", "c", 2], ["order_proposed", "x", 0]]);
    expect(logs).toContain("signal queue: dropped 2 repeat(s), 4 → 2 item(s)");
    // Nothing left to drop: the next sync writes nothing.
    const v = (await readQueue(kv)).version;
    await wq.sync([], ctx);
    expect((await readQueue(kv)).version).toBe(v);
  });

  test("the 500 cap evicts reviewed items first, oldest first; then the oldest medium before any high, and says so", () => {
    // 300 reviewed and 200 unreviewed, interleaved; 20 more arrive: the 20 oldest reviewed go, every unreviewed stays.
    // Each on its own coin, so no repeat folds into another (foldRepeats has its own test).
    const base = Array.from({ length: QUEUE_MAX }, (_, i) => item(T0 - i * M, i % 5 < 3 ? "medium" : "high", { id: `old${i}`, coin: `O${i}`, reviewedAt: i % 5 < 3 ? "r" : null }));
    let q = { ...emptyQueue(), items: base };
    const fresh = Array.from({ length: 20 }, (_, i) => item(T0 + (i + 1) * M, "medium", { id: `new${i}`, coin: `N${i}` }));
    const evicted: QueuedSignal[] = [];
    const out = appendSignals(q, fresh, ctx, (x) => evicted.push(...x));
    expect(out.items.length).toBe(QUEUE_MAX);
    const reviewedOldest = base.filter((x) => x.reviewedAt).slice(-20).map((x) => x.id);
    expect(out.items.some((x) => reviewedOldest.includes(x.id))).toBe(false);
    expect(out.items.filter((x) => !x.reviewedAt).length).toBe(220);
    expect(evicted).toEqual([]); // only reviewed ones went: nothing to report
    expect(out.items[0]!.id).toBe("new19"); // still newest first
    // Everything unreviewed: the oldest mediums go before any high, and the eviction is reported.
    const all = Array.from({ length: QUEUE_MAX }, (_, i) => item(T0 - i * M, i >= QUEUE_MAX - 10 ? "high" : "medium", { id: `u${i}`, coin: `U${i}` }));
    q = { ...emptyQueue(), items: all };
    const out2 = appendSignals(q, fresh, ctx, (x) => evicted.push(...x));
    expect(out2.items.length).toBe(QUEUE_MAX);
    expect(out2.items.filter((x) => x.severity === "high").length).toBe(10); // the ten oldest, all high, survive
    expect(evicted.map((x) => x.id)).toEqual(Array.from({ length: 20 }, (_, i) => `u${QUEUE_MAX - 11 - i}`));
    // All high: the oldest high goes.
    const highs = Array.from({ length: QUEUE_MAX }, (_, i) => item(T0 - i * M, "high", { id: `h${i}`, coin: `H${i}` }));
    const out3 = appendSignals({ ...emptyQueue(), items: highs }, [item(T0 + M, "high", { id: "nh" })], ctx);
    expect(out3.items.map((x) => x.id)).not.toContain(`h${QUEUE_MAX - 1}`);
    expect(out3.items[0]!.id).toBe("nh");
  });

  test("ack: sets reviewedAt once, idempotent, unknown ids reported", () => {
    const q = appendSignals(emptyQueue(), [item(T0, "high"), item(T0 + M, "medium")], ctx);
    const [newer, older] = q.items.map((x) => x.id) as [string, string];
    const r1 = ackSignals(q, [older, "nope"], "A");
    expect([r1.acked, r1.already, r1.unknown]).toEqual([[older], [], ["nope"]]);
    const r2 = ackSignals(r1.queue, [older, newer], "B");
    expect([r2.acked, r2.already]).toEqual([[newer], [older]]);
    expect(r2.queue.items.map((x) => x.reviewedAt)).toEqual(["B", "A"]);
  });

  test("the watch's sync: one read on start, then one version check a tick, plus one compare-and-set when it writes", async () => {
    const up = fakeUpstash(() => 0);
    const kv = new RedisKv("https://x.upstash.io", "t", "p:", up.f);
    const cmds = () => drain(up.inits);
    let race: string | null = null;
    const racing = new Proxy(kv, {
      get: (o, p) =>
        p === "versions"
          ? async (keys: string[]) => {
              const v = await o.versions(keys);
              if (race) await ackSignalIds(kv, { ids: [race] }, T0);
              race = null;
              return v;
            }
          : typeof (o as any)[p] === "function" ? (o as any)[p].bind(o) : (o as any)[p],
    }) as Kv;
    const wq = new WatchQueue(racing);
    await wq.sync([], ctx);
    expect(cmds()).toEqual(["HMGET"]); // the first tick reads the queue once
    await wq.sync([], ctx);
    expect(cmds()).toEqual(["VERSIONS"]); // nothing moved: the version check only
    const { queue: q } = await wq.sync([item(T0, "high"), item(T0, "medium", { coin: "ETH", id: "eth" })], ctx);
    expect(cmds()).toEqual(["VERSIONS", "CAS"]);
    expect(q.items.length).toBe(2);
    await wq.sync([], ctx);
    expect(cmds()).toEqual(["VERSIONS"]);
    // The routine acks one (the second writer): the next tick sees the version move and reads once.
    expect((await ackSignalIds(kv, { ids: ["eth"] }, T0)).acked).toEqual(["eth"]);
    expect(cmds()).toEqual(["HMGET", "CAS"]);
    expect((await ackSignalIds(kv, { ids: ["eth"] }, T0)).already).toEqual(["eth"]);
    expect(cmds()).toEqual(["HMGET"]); // nothing new to mark: no write
    expect((await wq.sync([], ctx)).queue.items.find((x) => x.id === "eth")!.reviewedAt).not.toBeNull();
    expect(cmds()).toEqual(["VERSIONS", "HMGET"]);
    // An append racing an ack that lands between the version check and the write: the lost compare-and-set re-reads
    // and keeps the ack.
    race = q.items.find((x) => x.coin === "BTC")!.id;
    const after = await wq.sync([item(T0 + 5 * M, "medium")], ctx);
    expect(cmds()).toEqual(["VERSIONS", "HMGET", "CAS", "CAS", "HMGET", "CAS"]);
    expect(after.queue.items.filter((x) => x.reviewedAt == null).length).toBe(1);
  });

  test("a write by another process is noticed even when nothing held is unreviewed (the fallback queued while Fly ran)", async () => {
    const kv = new MemoryKv();
    const fly = new WatchQueue(kv);
    expect((await fly.sync([], ctx)).queue.items).toEqual([]);
    await new WatchQueue(kv).sync([item(T0, "high")], ctx); // the Actions fallback
    expect((await fly.sync([], ctx)).queue.items.map((x) => x.severity)).toEqual(["high"]);
  });

  test("a failed write keeps the signals in memory and appends them on the next sync", async () => {
    const kv = new MemoryKv();
    let down = true;
    const flaky = new Proxy(kv, { get: (o, p) => (p === "setIfVersion" ? (...a: [string, number, unknown]) => (down ? Promise.reject(new Error("Storage error: 503")) : o.setIfVersion(...a)) : typeof (o as any)[p] === "function" ? (o as any)[p].bind(o) : (o as any)[p]) }) as Kv;
    const logs: string[] = [];
    const wq = new WatchQueue(flaky, (m) => logs.push(m));
    const r = await wq.sync([item(T0, "high"), item(T0, "medium", { id: "eth", coin: "ETH" })], ctx);
    expect(r.error).toContain("503");
    expect(r.queue.items.length).toBe(2); // the wake decision still sees them
    expect((await readQueue(kv)).queue.items).toEqual([]);
    down = false;
    await wq.sync([item(T0 + 5 * M, "medium", { id: "sol", coin: "SOL" })], ctx);
    expect((await readQueue(kv)).queue.items.map((x) => x.id).sort()).toEqual(["2026-11-29T120020-BTC-move_2sigma", "eth", "sol"]);
    // Bounded: past QUEUE_MAX waiting, the high ones are kept first and the count dropped is logged.
    await ackSignalIds(kv, { ids: ["2026-11-29T120020-BTC-move_2sigma", "eth", "sol"] }, T0);
    down = true;
    const many = Array.from({ length: QUEUE_MAX + 20 }, (_, i) => item(T0 + i * M, i < 10 ? "high" : "medium", { id: `m${i}`, coin: `M${i}` }));
    await wq.sync(many, ctx);
    down = false;
    await wq.sync([], ctx);
    const kept = (await readQueue(kv)).queue.items;
    expect(kept.filter((x) => x.id.startsWith("m")).length).toBe(QUEUE_MAX); // the three reviewed made room
    expect(kept.filter((x) => x.severity === "high" && x.id.startsWith("m")).length).toBe(10);
    expect(logs.some((l) => l.includes("dropped 20"))).toBe(true);
  });

  test("seedFired: a restarted watch takes the dedupe marks stored with the queue, the later of the two per key", async () => {
    const kv = new MemoryKv();
    await new WatchQueue(kv).sync([item(T0, "high")], { ...ctx, fired: { "BTC|move_2sigma|1h|up": T0, "ETH|x": T0 - H } });
    const { queue } = await readQueue(kv);
    expect(seedFired({ "ETH|x": T0 }, queue.fired)).toEqual({ "BTC|move_2sigma|1h|up": T0, "ETH|x": T0 });
    expect(seedFired({}, undefined)).toEqual({});
  });

  test("list: newest first, unreviewed only on request, brief without payloads; ack refuses a bad body", async () => {
    const kv = new MemoryKv();
    await new WatchQueue(kv).sync([item(T0, "high"), item(T0 + M, "medium")], ctx);
    const { queue } = await readQueue(kv);
    await ackSignalIds(kv, { ids: [queue.items[0]!.id] }, T0);
    const all = await listSignals(kv, { limit: "10" });
    expect([all.total, all.unreviewed, all.items.length]).toEqual([2, 1, 2]);
    const open = await listSignals(kv, { unreviewed: "1", brief: "1" });
    expect(open.items.map((x) => x.id)).toEqual([queue.items[1]!.id]);
    expect(open.items[0]!.payload).toBeUndefined();
    for (const bad of [{}, { ids: [] }, { ids: "x" }, { ids: [1] }]) await expect(ackSignalIds(kv, bad, T0)).rejects.toThrow("signal ids");
    expect(await kv.version(QUEUE_KEY)).toBe(2);
  });
});

describe("wake policy (queueWake)", () => {
  const cfg = wakeConfig({}); // gap 60 min, drain 60 min, idle 6 h, quiet 23:00-09:00 Canary
  const t = T0;
  const iso = (ms: number) => new Date(ms).toISOString();
  const rows: Array<[string, QueuedSignal[], number | undefined, boolean, { wake: boolean; reason: string; idle?: boolean }]> = [
    ["empty queue, recent wake", [], t - H, false, { wake: false, reason: "nothing to review" }],
    ["new high, never woken", [item(t, "high")], undefined, false, { wake: true, reason: "high signal" }],
    ["new high, gap passed", [item(t, "high")], t - 60 * M, false, { wake: true, reason: "high signal" }],
    ["new high inside the gap", [item(t, "high")], t - 10 * M, false, { wake: false, reason: "woke less than the minimum gap ago" }],
    ["high already carried by the last wake, unacked", [item(t - 55 * M, "high", { wakes: 1, wokeAt: iso(t - 50 * M) })], t - 50 * M, false, { wake: false, reason: "woke less than the minimum gap ago" }],
    ["carried once, never acked: not again before twice the drain age", [item(t - 70 * M, "high", { wakes: 1, wokeAt: iso(t - 60 * M) })], t - 60 * M, false, { wake: false, reason: "waiting to drain" }],
    ["carried once, never acked: again at twice the drain age", [item(t - 130 * M, "high", { wakes: 1, wokeAt: iso(t - 120 * M) })], t - 120 * M, false, { wake: true, reason: "drain: a signal waited the maximum age" }],
    ["carried twice: again at four times the drain age", [item(t - 5 * H, "high", { wakes: 2, wokeAt: iso(t - 4 * H) })], t - 4 * H, false, { wake: true, reason: "drain: a signal waited the maximum age" }],
    ["carried three times: left to the idle wake", [item(t - 10 * H, "high", { wakes: MAX_CARRIES, wokeAt: iso(t - 5 * H) })], t - 5 * H, false, { wake: false, reason: "carried 3 times; left to the idle wake" }],
    ["carried three times, idle passed", [item(t - 10 * H, "high", { wakes: MAX_CARRIES, wokeAt: iso(t - 6 * H) })], t - 6 * H, false, { wake: true, reason: "idle backstop", idle: true }],
    ["fresh medium", [item(t - 30 * M, "medium")], t - 2 * H, false, { wake: false, reason: "waiting to drain" }],
    ["medium waited 60 min", [item(t - 60 * M, "medium")], t - 2 * H, false, { wake: true, reason: "drain: a signal waited the maximum age" }],
    ["reviewed items do not count", [item(t, "high", { reviewedAt: "x" })], t - H, false, { wake: false, reason: "nothing to review" }],
    ["blocked high never wakes", [item(t, "high", { blocked: true })], t - H, false, { wake: false, reason: "only signals on coins cooling down after a stop-out" }],
    ["idle 6 h with an open thesis: empty batch, idle", [], t - 6 * H, true, { wake: true, reason: "idle backstop", idle: true }],
    ["idle 6 h with nothing to review", [], t - 6 * H, false, { wake: false, reason: "nothing to review" }],
    ["idle 6 h with a blocked signal", [item(t, "medium", { blocked: true })], t - 6 * H, false, { wake: true, reason: "idle backstop", idle: true }],
  ];
  for (const [name, items, last, open, want] of rows)
    test(name, () => {
      const r = queueWake(items, t, last, cfg, open);
      expect({ wake: r.wake, reason: r.reason, ...(want.idle ? { idle: r.idle } : {}) }).toEqual(want);
      if (r.wake) expect(r.batch).toEqual(items.filter((x) => !x.reviewedAt));
    });

  test("quiet hours: only a new high wakes (flagged quiet, the whole batch); the rest waits for the first tick after", () => {
    const night = Date.UTC(2026, 10, 29, 2, 15, 20);
    const med = item(night - 2 * H, "medium", { coin: "ETH", id: "eth" });
    const items = [item(night, "high"), med, item(night - H, "medium", { id: "done", reviewedAt: "x" })];
    const r = queueWake(items, night, night - 2 * H, cfg);
    expect([r.wake, r.quiet, r.batch.map((x) => x.coin)]).toEqual([true, true, ["BTC", "ETH"]]);
    // A medium that waited two hours, the idle age long passed, an open thesis: nothing wakes in the night.
    const held = queueWake([med], night, night - 8 * H, cfg, true);
    expect([held.wake, held.reason]).toEqual([false, "quiet hours: only a new high signal wakes"]);
    // 09:00:20 Canary (UTC in winter): the first tick after quiet drains what the night held, even a fresh one.
    const morning = Date.UTC(2026, 10, 29, 9, 0, 20);
    const fresh = item(morning - 30 * M, "medium");
    expect(isQuiet(morning, cfg)).toBe(false);
    const m = queueWake([fresh], morning, night - 8 * H, cfg);
    expect([m.wake, m.reason, m.quiet]).toEqual([true, "quiet hours over: signals held overnight", false]);
    expect(queueWake(items, T0, T0 - 2 * H, cfg).quiet).toBe(false);
  });

  test("RADAR_DRAIN_MAX_AGE_MIN and RADAR_IDLE_WAKE_H set the ages; RADAR_WAKE_SEVERITY the lowest severity queued", () => {
    const c = wakeConfig({ RADAR_DRAIN_MAX_AGE_MIN: "90", RADAR_IDLE_WAKE_H: "4", RADAR_WAKE_SEVERITY: "high" });
    expect([c.drainMaxAgeMs, c.idleMs, c.minSeverity, cfg.minSeverity]).toEqual([90 * M, 4 * H, "high", "medium"]);
    expect(queueWake([item(t - 60 * M, "medium")], t, t - 2 * H, c).wake).toBe(false);
  });

  test("fly.toml leaves RADAR_WAKE_SEVERITY at its default (medium), as the fallback workflow does", () => {
    for (const f of ["fly.toml", ".github/workflows/watch.yml"]) expect(readFileSync(f, "utf8")).not.toContain("RADAR_WAKE_SEVERITY");
  });
});

describe("the watch's desk side (WatchDesk)", () => {
  const cfg = wakeConfig({});
  const tickInput = (now: number, payloads: SignalPayload[] = []) => ({ now, generatedAt: new Date(now).toISOString(), payloads, cfg, regime: null, profiles: null, fired: {} });

  test("the last wake lives on the queue document: a restarted watch does not wake again for what was carried", async () => {
    const kv = new MemoryKv();
    const a = new WatchDesk(kv, { env: ENV, fetch: ok200, log: () => {} });
    const r1 = await a.tick(tickInput(T0, [pay(ev(T0, "high"))]));
    expect(r1.woke).toContain("high signal");
    const { queue } = await readQueue(kv);
    expect(queue.lastWakeAt).toBe(new Date(T0).toISOString());
    expect(queue.items[0]!.wakes).toBe(1);
    // A new process (a deploy, or the Actions fallback): five minutes and an hour later, nothing new, nothing sent.
    const b = new WatchDesk(kv, { env: ENV, fetch: ok200, log: () => {} });
    expect((await b.tick(tickInput(T0 + 5 * M))).call?.wake).toBe(false);
    expect((await b.tick(tickInput(T0 + 65 * M))).call?.wake).toBe(false);
    // And its first tick enqueues what it measured.
    await b.tick(tickInput(T0 + 70 * M, [pay(ev(T0 + 70 * M, "medium", "ETH"))]));
    expect((await readQueue(kv)).queue.items.length).toBe(2);
  });

  test("the wake is recorded before the routine is called; a timeout counts as sent, a refusal rolls it back", async () => {
    const kv = new MemoryKv();
    let seenAt: string | null | undefined;
    const timeout = (async () => {
      seenAt = (await readQueue(kv)).queue.lastWakeAt;
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch;
    const d = new WatchDesk(kv, { env: ENV, fetch: timeout, log: () => {} });
    const r = await d.tick(tickInput(T0, [pay(ev(T0, "high"))]));
    expect(seenAt).toBe(new Date(T0).toISOString());
    expect(r.wakes).toBe(1);
    expect((await readQueue(kv)).queue.lastWakeAt).toBe(new Date(T0).toISOString());
    // Refused (5xx): rolled back, so the next tick past the gap sends it again.
    const kv2 = new MemoryKv();
    let calls = 0;
    const refuse = (async () => (calls++, new Response("overloaded", { status: 529 }))) as unknown as typeof fetch;
    const d2 = new WatchDesk(kv2, { env: ENV, fetch: refuse, log: () => {} });
    const prev = new Date(T0 - 3 * H).toISOString();
    await kv2.setIfVersion(QUEUE_KEY, 0, { ...emptyQueue(), lastWakeAt: prev });
    const r2 = await d2.tick(tickInput(T0, [pay(ev(T0, "high"))]));
    expect([r2.wakes, calls]).toEqual([0, 1]);
    const after = (await readQueue(kv2)).queue;
    expect([after.lastWakeAt, after.items[0]!.wakes ?? 0, after.items[0]!.wokeAt ?? null]).toEqual([prev, 0, null]);
    expect((await d2.tick(tickInput(T0 + 5 * M))).call?.reason).toBe("high signal");
  });

  test("a routine refusing for good (paused) parks wakes: no queue writes until the next try, then doubling up to the cap", async () => {
    const up = fakeUpstash(() => T0);
    const kv = new RedisKv("https://x.upstash.io", "t", "p:", up.f);
    let calls = 0;
    const paused = (async () => (calls++, new Response(JSON.stringify({ error: { message: "Routine is paused.", reason: "routine_paused" } }), { status: 400 }))) as unknown as typeof fetch;
    const d = new WatchDesk(kv, { env: ENV, fetch: paused, log: () => {} });
    const r1 = await d.tick(tickInput(T0, [pay(ev(T0, "high"))]));
    expect([r1.wakes, calls]).toEqual([0, 1]);
    expect(r1.woke).toContain("wakes parked for 1h");
    drain(up.inits);
    // Parked: the policy still wants the wake, but it is held, so a quiet tick is one version check and no write.
    for (let i = 1; i <= 11; i++) {
      const r = await d.tick(tickInput(T0 + i * 5 * M));
      expect(r.call?.wake).toBe(false);
      expect(r.call?.reason).toContain("held: routine paused");
      expect(drain(up.inits)).toEqual(["VERSIONS"]);
    }
    expect(calls).toBe(1);
    // An hour on: one try, refused again, parked for 2h; the signal is still unreviewed.
    const r2 = await d.tick(tickInput(T0 + 60 * M));
    expect([calls, r2.woke.includes("wakes parked for 2h")]).toEqual([2, true]);
    expect((await readQueue(kv)).queue.items[0]!.reviewedAt ?? null).toBe(null);
    expect((await d.tick(tickInput(T0 + 175 * M))).call?.wake).toBe(false);
    await d.tick(tickInput(T0 + 180 * M));
    expect(calls).toBe(3);
    // A routine that answers again clears the park.
    const ok = new WatchDesk(kv, { env: { ...ENV, RADAR_WAKE_PARK: "30m" }, fetch: ok200, log: () => {} });
    expect((await ok.tick(tickInput(T0 + 185 * M))).call?.wake).toBe(true);
  });

  test("RADAR_WAKE_PARK and RADAR_WAKE_PARK_MAX are timeframes; a 5xx is retried next tick, not parked", async () => {
    const kv = new MemoryKv();
    const gone = (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch;
    const d = new WatchDesk(kv, { env: { ...ENV, RADAR_WAKE_PARK: "15m", RADAR_WAKE_PARK_MAX: "20m" }, fetch: gone, log: () => {} });
    expect((await d.tick(tickInput(T0, [pay(ev(T0, "high"))]))).woke).toContain("wakes parked for 15m");
    expect((await d.tick(tickInput(T0 + 15 * M))).woke).toContain("wakes parked for 20m");
  });

  test("an idle tick costs one store command (the version check); the cooldown is read only when something fires", async () => {
    const up = fakeUpstash(() => T0);
    const kv = new RedisKv("https://x.upstash.io", "t", "p:", up.f);
    const d = new WatchDesk(kv, { env: ENV, fetch: ok200, log: () => {} });
    const theses = (now: number) => () => runThesisPass({ kv, now, tape: { now, coins: {} } as never, fired: [], log: () => {} });
    const idle = async (now: number) => {
      const c = await d.cooldown([], "medium", now);
      await d.tick({ ...tickInput(now), theses: theses(now) });
      return c;
    };
    await idle(T0);
    drain(up.inits); // the first tick reads the queue and runs the thesis pass once
    for (let i = 1; i <= 3; i++) {
      await idle(T0 + i * 5 * M);
      expect(drain(up.inits)).toEqual(["VERSIONS"]);
    }
    // A thesis opened elsewhere moves the index: the pass runs again on the next tick.
    await kv.setIfVersion(INDEX_KEY, 0, { subjects: {} });
    drain(up.inits);
    await idle(T0 + 20 * M);
    expect(drain(up.inits).length).toBeGreaterThan(1);
    // The cooldown: one GET when an event at or above the queued severity fired, none otherwise.
    await d.cooldown([ev(T0, "low")], "medium", T0);
    expect(drain(up.inits)).toEqual([]);
    const c = await d.cooldown([ev(T0, "medium")], "medium", T0);
    expect(drain(up.inits)).toEqual(["GET"]);
    expect(c.events[0]!.blockedBy).toBeUndefined();
  });
});

describe("desk events: one channel to the owner (the queue, then the routine's wake)", () => {
  const cfg = wakeConfig({});
  /** Records the routine's fires (their text) and any other request, which must never happen. */
  const recorder = () => {
    const fires: string[] = [];
    const other: string[] = [];
    const f = (async (url: string, init: RequestInit = {}) => {
      if (String(url).includes("/claude_code/routines/")) fires.push(JSON.parse(String(init.body)).text);
      else other.push(String(url));
      return new Response("{}");
    }) as unknown as typeof fetch;
    return { f, fires, other };
  };
  const tickAt = (now: number, theses?: () => Promise<{ line: string; open: number | null; settled: boolean }>) => ({ now, generatedAt: new Date(now).toISOString(), payloads: [], cfg, regime: null, profiles: null, fired: {}, ...(theses ? { theses } : {}) });
  const idea = (over: Partial<Idea> = {}): Idea => ({ coin: "BTC", side: "long", setup: "fade_extension", thesis: "", entry: 68918, stop: 67116, target: 73500, rr: 2.54, invalidation: "", signals: [], score: 6.34, ...over });
  const report = (ideas: Idea[], at = T0): Report => ({ generatedAt: new Date(at).toISOString(), venues: {}, universe: ["BTC"], ideas, watch: [], signals: {}, features: {} });

  test("a high item written by Vercel (an idea above the bar from the scan) wakes the routine on the watch's next tick; the low one rides along", async () => {
    // Fly's watch and Vercel's scan: two processes, one Upstash store.
    const up = fakeUpstash(() => T0);
    const watchKv = new RedisKv("https://x.upstash.io", "t", "p:", up.f);
    const vercelKv = new RedisKv("https://x.upstash.io", "t", "p:", up.f);
    const r = recorder();
    const desk = new WatchDesk(watchKv, { env: ENV, fetch: r.f, log: () => {} });
    await watchKv.setIfVersion(QUEUE_KEY, 0, { ...emptyQueue(), lastWakeAt: new Date(T0 - 2 * H).toISOString() });
    expect((await desk.tick(tickAt(T0))).call?.wake).toBe(false);
    // The scan on Vercel: one idea below the bar and one above it.
    const scanFn = (async () => ({ report: report([idea({ coin: "ETH", side: "short", score: 1 }), idea()], T0 + M), state: {} })) as unknown as typeof scan;
    await runScanJob({ env: {}, kv: vercelKv, fetch: r.f, now: T0 + M, scanFn, noEtf: true });
    expect(r.fires).toEqual([]);
    const items = (await readQueue(watchKv)).queue.items;
    expect(items.map((x) => [x.kind, x.severity])).toEqual([["idea", "high"], ["idea_below_bar", "low"]]);
    // The watch's next tick: its version check sees the write, and the new high item wakes the routine with both.
    const t = await desk.tick(tickAt(T0 + 5 * M));
    expect([t.call?.wake, t.call?.reason, t.wakes]).toEqual([true, "high signal", 1]);
    expect(r.fires).toHaveLength(1);
    expect(r.fires[0]).toContain("high idea BTC");
    expect(r.fires[0]).toContain("low idea_below_bar ETH");
    expect(r.fires[0]).toContain("2 unreviewed signal(s)");
    expect(r.other).toEqual([]);
  });

  test("a thesis break is a high thesis_break item and wakes the routine on the next tick, in quiet hours too", async () => {
    const kv = new MemoryKv();
    const QT = Date.UTC(2026, 10, 29, 23, 30, 20); // 23:30 Canary: quiet hours
    expect(isQuiet(QT, cfg)).toBe(true);
    await revise(new ThesisStore(kv), { kind: "asset", key: "ETH" }, { stance: "long", summary: "Range low holds", reason: "first look", runId: null, author: "agent", addClaims: [{ kind: "invalidation", text: "ETH under 2000", check: { kind: "price_vs_level", asset: "ETH", op: "<", level: 2000 } }], retireClaimIds: [], evidence: [] }, { now: () => new Date(QT - H) });
    const tape = (now: number) => ({ now, coins: { ETH: { snapshot: { coin: "ETH", t: new Date(now).toISOString(), mark: 1990 }, bars1h: [], oiRing: [] } } }) as never;
    const r = recorder();
    const desk = new WatchDesk(kv, { env: ENV, fetch: r.f, log: () => {} });
    const theses = (now: number) => () => runThesisPass({ kv, now, tape: tape(now), fired: [], push: queueBreaks(kv, () => now + 1000), log: () => {} });
    // The tick that sees the break queues it (after this tick's wake decision).
    const t1 = await desk.tick(tickAt(QT, theses(QT)));
    expect(t1.call?.wake).toBe(false);
    expect(t1.theses).toContain("1 alert(s)");
    const [it] = (await readQueue(kv)).queue.items;
    expect([it!.kind, it!.severity, it!.coin]).toEqual(["thesis_break", "high", "ETH"]);
    // The next tick wakes the routine, flagged quiet, and the routine is told the thesis, the claim and the level.
    const t2 = await desk.tick(tickAt(QT + 5 * M, theses(QT + 5 * M)));
    expect([t2.call?.wake, t2.call?.quiet, t2.call?.reason]).toEqual([true, true, "urgent desk event"]);
    expect(r.fires).toHaveLength(1);
    expect(r.fires[0]).toContain("high thesis_break ETH · Thesis invalidated: ETH. Invalidation triggered: ETH under 2000 [price_vs_level ETH < 2000]. Observed 1990");
    // Sent once: later ticks queue nothing more and do not wake again.
    await desk.tick(tickAt(QT + 10 * M, theses(QT + 10 * M)));
    expect((await readQueue(kv)).queue.items).toHaveLength(1);
    expect(r.fires).toHaveLength(1);
    expect(r.other).toEqual([]);
  });

  test("urgent desk events bypass the wake gap, one bypass wake per 10 minutes at most; the rest keeps the gap", () => {
    const W = T0; // the last wake
    const at = (ms: number, kind: "thesis_break" | "order_proposed" | "idea", coin = "ETH") => deskItem({ kind, severity: "high", coin, at: new Date(ms).toISOString(), text: kind, detail: null });
    // A thesis break 5 minutes after a wake: the next tick (10 minutes after it) wakes, past the 60-minute gap.
    const one = queueWake([at(W + 5 * M, "thesis_break")], W + 10 * M, W, cfg);
    expect([one.wake, one.reason]).toEqual([true, "urgent desk event"]);
    // Within the 10-minute floor: no bypass yet.
    expect(queueWake([at(W + 2 * M, "thesis_break")], W + 5 * M, W, cfg).wake).toBe(false);
    // Two breaks 3 minutes apart before the tick: one wake carrying both.
    const two = queueWake([at(W + 8 * M, "thesis_break", "BTC"), at(W + 5 * M, "thesis_break")], W + 10 * M, W, cfg);
    expect([two.wake, two.batch.map((x) => x.coin)]).toEqual([true, ["BTC", "ETH"]]);
    // Carried and never acked: no bypass again; it backs off like any item (drain 120 min after that wake, not before).
    const carried = two.batch.map((x) => ({ ...x, wakes: 1, wokeAt: new Date(W + 10 * M).toISOString() }));
    expect(queueWake(carried, W + 25 * M, W + 10 * M, cfg).wake).toBe(false);
    expect(queueWake(carried, W + 125 * M, W + 10 * M, cfg).wake).toBe(false);
    expect(queueWake(carried, W + 130 * M, W + 10 * M, cfg).reason).toBe("drain: a signal waited the maximum age");
    // A proposal bypasses too, in quiet hours as well; a high scan idea keeps the gap.
    const QT = Date.UTC(2026, 10, 29, 23, 30, 20);
    expect(queueWake([at(QT - 2 * M, "order_proposed")], QT, QT - 15 * M, cfg)).toMatchObject({ wake: true, quiet: true });
    expect(queueWake([at(W + 5 * M, "idea")], W + 10 * M, W, cfg).wake).toBe(false);
  });

  test("two thesis breaks 3 minutes apart, 5 minutes after a wake: the watch's next tick sends one wake carrying both", async () => {
    const kv = new MemoryKv();
    const r = recorder();
    const desk = new WatchDesk(kv, { env: ENV, fetch: r.f, log: () => {} });
    await appendItems(kv, scanItems(report([idea()])), new Date(T0).toISOString());
    expect((await desk.tick(tickAt(T0))).call?.wake).toBe(true); // the wake
    const brk = (coin: string, ms: number) => deskItem({ kind: "thesis_break", severity: "high", coin, at: new Date(ms).toISOString(), text: `Thesis invalidated: ${coin}`, detail: null });
    await appendItems(kv, [brk("ETH", T0 + 5 * M)], new Date(T0 + 5 * M).toISOString());
    await appendItems(kv, [brk("SOL", T0 + 8 * M)], new Date(T0 + 8 * M).toISOString());
    const t = await desk.tick(tickAt(T0 + 10 * M));
    expect([t.call?.reason, t.wakes]).toEqual(["urgent desk event", 1]);
    expect(r.fires).toHaveLength(2);
    expect(r.fires[1]).toContain("thesis_break ETH");
    expect(r.fires[1]).toContain("thesis_break SOL");
    expect((await desk.tick(tickAt(T0 + 15 * M))).call?.wake).toBe(false);
    expect(r.fires).toHaveLength(2);
  });

  test("an idea below the bar is a low item: it never wakes the routine on its own, not even the idle wake", async () => {
    const kv = new MemoryKv();
    const r = recorder();
    const desk = new WatchDesk(kv, { env: ENV, fetch: r.f, log: () => {} });
    const items = scanItems(report([idea({ score: 1 })]));
    expect(items.map((x) => [x.kind, x.severity])).toEqual([["idea_below_bar", "low"]]);
    await appendItems(kv, items, new Date(T0).toISOString());
    for (let i = 1; i <= 8 * 12; i++) expect((await desk.tick(tickAt(T0 + i * 5 * M))).call?.wake).toBe(false);
    expect(r.fires).toEqual([]);
  });

  test("a wake the routine refused leaves the item unreviewed and uncarried, so the next tick wakes again; no second channel", async () => {
    const kv = new MemoryKv();
    let calls = 0;
    const other: string[] = [];
    const refuse = (async (url: string) => (String(url).includes("/routines/") ? (calls++, new Response("overloaded", { status: 529 })) : (other.push(String(url)), new Response("{}")))) as unknown as typeof fetch;
    const desk = new WatchDesk(kv, { env: ENV, fetch: refuse, log: () => {} });
    await appendItems(kv, scanItems(report([idea()])), new Date(T0).toISOString());
    expect((await desk.tick(tickAt(T0 + 5 * M))).wakes).toBe(0);
    const [it] = (await readQueue(kv)).queue.items;
    expect([it!.reviewedAt, it!.wakes ?? 0]).toEqual([null, 0]);
    expect((await desk.tick(tickAt(T0 + 10 * M))).call?.reason).toBe("high signal");
    expect([calls, other]).toEqual([2, []]);
  });

  test("ntfy is gone: no code, config, workflow or doc names it", () => {
    const roots = ["src", "api", "web/src", "deploy", ".github", "docs", "prompts", "test"];
    const files = ["README.md", "fly.toml", "vercel.json", "package.json", ".env.example"];
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`]));
    // Not this test; not docs/CONSOLIDATION.md (a dated audit whose hypertrade column lists that app's own notifiers); not
    // fly-secrets.yml, whose job is to unset the leftover NTFY_TOPIC secret by name. The desk's tickets go through the queue.
    const exempt = new Set(["test/signal-queue.test.ts", "docs/CONSOLIDATION.md", ".github/workflows/fly-secrets.yml"]);
    const all = [...roots.flatMap(walk), ...files].filter((f) => !exempt.has(f) && /\.(ts|tsx|js|json|md|toml|yml|yaml|sh|example|Dockerfile)$|Dockerfile$/.test(f));
    expect(all.length).toBeGreaterThan(100);
    const hits = all.filter((f) => /ntfy|NTFY_/i.test(readFileSync(f, "utf8")));
    expect(hits).toEqual([]);
  });
});

/**
 * One UTC day of 5-minute ticks (288), the watch's desk side on a Redis store (the fake answers like Upstash), and the
 * routine acking each batch one tick after its wake (unless `ack` is false). The signals are 2026-11-29's 60 events (the
 * signal files the watch committed that day, kept in test/fixtures/signals-2026-11-29.json), at
 * their own times. An open thesis all day (so the idle wake is live); the thesis pass itself is left out.
 */
async function simulateDay(severityOf: (kind: string, filed: RadarEvent["severity"]) => RadarEvent["severity"], env: Record<string, string> = {}, ack = true) {
  const fired = (JSON.parse(readFileSync("test/fixtures/signals-2026-11-29.json", "utf8")) as RadarEvent[]).map((e) => ({ ...e, severity: severityOf(e.kind, e.severity) }));
  const up = fakeUpstash(() => 0);
  const kv = new RedisKv("https://x.upstash.io", "t", "p:", up.f);
  const cfg: WakeConfig = wakeConfig(env);
  // The evening before: the last wake.
  await kv.setIfVersion(QUEUE_KEY, 0, { ...emptyQueue(), lastWakeAt: new Date(Date.UTC(2026, 10, 28, 20, 0, 20)).toISOString() });
  up.inits.length = 0;
  const desk = new WatchDesk(kv, { env: ENV, fetch: ok200, log: () => {} });
  const day = Date.UTC(2026, 10, 29);
  let pendingAck: string[] = [];
  let watchCmds = 0;
  let ackCmds = 0;
  const wakes: Array<{ at: number; n: number; reason: string; quiet: boolean }> = [];
  const carried = new Map<string, number>();
  for (let i = 0; i < 288; i++) {
    const now = day + i * 5 * M + 20_000;
    if (pendingAck.length) {
      await ackSignalIds(kv, { ids: pendingAck }, now - 1);
      ackCmds += up.inits.splice(0).length;
      pendingAck = [];
    }
    const fresh = fired.filter((e) => Math.abs(Date.parse(e.t) - now) < 60_000).map(pay);
    const r = await desk.tick({ now, generatedAt: new Date(now).toISOString(), payloads: fresh, cfg, regime: null, profiles: null, fired: {}, theses: async () => ({ line: "", open: 1, settled: false }) });
    watchCmds += up.inits.splice(0).length;
    const call = r.call;
    if (call?.wake) {
      wakes.push({ at: now, n: call.batch.length, reason: call.reason, quiet: call.quiet });
      for (const x of call.batch) if (!carried.has(x.id)) carried.set(x.id, now);
      if (ack) pendingAck = call.batch.map((x) => x.id);
    }
  }
  // A repeat dropped into a newer item of the same coin, kind and severity (foldRepeats) reached the routine with it:
  // with the first later one of that key that a wake carried.
  const key = (e: RadarEvent) => `${e.coin}|${e.kind}|${e.severity}`;
  const carriedAt = (e: RadarEvent): number => {
    let best = carried.get(toQueued(pay(e)).id) ?? Infinity;
    for (const l of fired) if (key(l) === key(e) && Date.parse(l.t) > Date.parse(e.t)) best = Math.min(best, carried.get(toQueued(pay(l)).id) ?? Infinity);
    return best;
  };
  const bound = cfg.drainMaxAgeMs + 5 * M;
  // "Outside quiet hours": the signal fired, and its drain age ran out, outside them (a medium at 22:30 waits for 09:00).
  const lat = fired.map((e) => ({ quiet: isQuiet(Date.parse(e.t), cfg) || isQuiet(Date.parse(e.t) + bound, cfg), night: isQuiet(Date.parse(e.t), cfg), high: e.severity === "high", min: (carriedAt(e) - Date.parse(e.t)) / M }));
  const day_ = lat.filter((l) => !l.quiet);
  return {
    signals: fired.length,
    wakes,
    watchCmds,
    ackCmds,
    perTick: watchCmds / 288,
    maxLatencyMin: Math.max(...day_.map((l) => l.min)),
    maxQuietHighMin: Math.max(0, ...lat.filter((l) => l.night && l.high).map((l) => l.min)),
    maxHeldMin: Math.max(0, ...lat.filter((l) => l.quiet).map((l) => l.min)),
    allCarried: lat.every((l) => Number.isFinite(l.min)),
    quietWakes: wakes.filter((w) => w.quiet),
  };
}

describe("a simulated day (2026-11-29: 60 signals, 52 move_2sigma)", () => {
  const cfg = wakeConfig({});
  const bound = (cfg.drainMaxAgeMs + 5 * M) / M;
  const line = (name: string, r: Awaited<ReturnType<typeof simulateDay>>) =>
    console.log(`${name}: ${r.wakes.length} wakes (${r.quietWakes.length} in quiet hours), ${r.perTick.toFixed(2)} watch kv cmds/tick (${r.watchCmds}), ${r.ackCmds} ack cmds, max latency outside quiet ${r.maxLatencyMin} min, quiet-hours high ${r.maxQuietHighMin} min, longest held overnight ${r.maxHeldMin} min`);

  test("the brief's mix (2-sigma moves medium, funding extremes high): ≤ 3 KV commands a tick, ≤ 16 wakes, every signal within the drain age plus one tick outside quiet hours", async () => {
    const r = await simulateDay((kind) => (kind === "move_2sigma" ? "medium" : "high"));
    line("brief mix", r);
    expect(r.signals).toBe(60);
    expect(r.allCarried).toBe(true);
    expect(r.perTick).toBeLessThanOrEqual(3);
    expect(r.wakes.length).toBeLessThanOrEqual(16);
    expect(r.maxLatencyMin).toBeLessThanOrEqual(bound);
    // In quiet hours only a high wakes, and it goes within the gap.
    for (const w of r.quietWakes) expect(w.reason).toBe("high signal");
    expect(r.maxQuietHighMin).toBeLessThanOrEqual(cfg.minGapMs / M + 5);
  });

  test("as filed (every one high, 2-sigma moves at 3σ and over), default 60-min gap: ≤ 16 wakes, the same budget per tick, every signal within the bound", async () => {
    const r = await simulateDay((_, filed) => filed);
    line("as filed", r);
    expect(r.allCarried).toBe(true);
    expect(r.perTick).toBeLessThanOrEqual(3);
    expect(r.wakes.length).toBeLessThanOrEqual(16);
    expect(r.maxLatencyMin).toBeLessThanOrEqual(bound);
    // Never two wakes inside the gap.
    for (let i = 1; i < r.wakes.length; i++) expect(r.wakes[i]!.at - r.wakes[i - 1]!.at).toBeGreaterThanOrEqual(cfg.minGapMs);
  });

  test("a routine that never acks: each batch backs off (60, 120, 240 min, then the idle wake), ≤ 16 wakes a day", async () => {
    for (const [name, sev] of [["never acked, brief mix", (kind: string) => (kind === "move_2sigma" ? "medium" : "high")], ["never acked, as filed", (_: string, filed: RadarEvent["severity"]) => filed]] as const) {
      const r = await simulateDay(sev, {}, false);
      line(name, r);
      expect(r.allCarried).toBe(true);
      expect(r.wakes.length).toBeLessThanOrEqual(16);
      expect(r.maxLatencyMin).toBeLessThanOrEqual(bound);
    }
  });

  test("as filed with RADAR_WAKE_MIN_GAP_MIN=30 set explicitly: faster, at the cost of more wakes", async () => {
    const r = await simulateDay((_, filed) => filed, { RADAR_WAKE_MIN_GAP_MIN: "30" });
    line("as filed, gap 30", r);
    expect(r.wakes.length).toBeGreaterThan((await simulateDay((_, filed) => filed)).wakes.length);
    expect(r.maxLatencyMin).toBeLessThanOrEqual(35);
  });
});

describe("payloads beside the queue (signals:payloads)", () => {
  const big = (t: number, sev: RadarEvent["severity"] = "high") => {
    const q = toQueued({ ...pay(ev(t, sev)), snapshot: { mark: 100, notes: "y".repeat(2000) }, narratives: [{ n: "z".repeat(500) }] });
    return q;
  };

  test("a written item keeps a slim payload (event, mark) on the document and its whole payload in the hash", async () => {
    const kv = new MemoryKv(() => T0);
    const x = big(T0);
    await appendItems(kv, [x], new Date(T0).toISOString());
    const stored = (await readQueue(kv)).queue.items[0]!;
    expect(stored.payload.stored).toBe(true);
    expect((stored.payload as SignalPayload).event.kind).toBe("move_2sigma");
    expect((stored.payload as SignalPayload).snapshot).toEqual({ mark: 100 });
    expect(JSON.stringify(stored.payload).length).toBeLessThan(800);
    const [whole] = await hydrate(kv, [stored]);
    expect((whole!.payload as SignalPayload).snapshot).toEqual(x.payload.snapshot);
    // The API's full list puts it back; the brief list carries none.
    expect((await listSignals(kv, {})).items[0]!.payload).toEqual(x.payload);
    expect((await listSignals(kv, { brief: true })).items[0]!.payload).toBeUndefined();
  });

  test("a small payload stays whole on the document", async () => {
    const kv = new MemoryKv(() => T0);
    await appendItems(kv, [item(T0, "low")], new Date(T0).toISOString());
    expect((await readQueue(kv)).queue.items[0]!.payload.stored).toBeUndefined();
    expect(await kv.hkeys(PAYLOAD_KEY)).toEqual([]);
  });

  test("an old document with whole payloads moves them to the hash on the next write", async () => {
    const kv = new MemoryKv(() => T0);
    const old = big(T0 - H);
    await kv.setIfVersion(QUEUE_KEY, 0, { ...emptyQueue(), items: [old] });
    await appendItems(kv, [item(T0, "low")], new Date(T0).toISOString());
    const items = (await readQueue(kv)).queue.items;
    expect(items.find((x) => x.id === old.id)!.payload.stored).toBe(true);
    expect(await kv.hkeys(PAYLOAD_KEY)).toEqual([old.id]);
  });

  test("an item that leaves the queue takes its payload with it; orphans are pruned", async () => {
    const kv = new MemoryKv(() => T0);
    const w = new WatchQueue(kv, () => {});
    const first = Array.from({ length: QUEUE_MAX }, (_, i) => ({ ...big(T0 - (QUEUE_MAX - i) * M, "medium"), reviewedAt: "x" }));
    await w.sync(first, ctx);
    expect((await kv.hkeys(PAYLOAD_KEY)).length).toBe(QUEUE_MAX);
    await w.sync([big(T0)], ctx);
    const keys = new Set(await kv.hkeys(PAYLOAD_KEY));
    expect(keys.size).toBe(QUEUE_MAX);
    expect(keys.has(first[0]!.id)).toBe(false);
    await kv.hset(PAYLOAD_KEY, { stray: { generatedAt: "" } });
    expect(await pruneOrphanPayloads(kv)).toBe(1);
    expect((await kv.hkeys(PAYLOAD_KEY)).length).toBe(QUEUE_MAX);
  });
});
