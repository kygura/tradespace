// The signal queue (src/watch/queue.ts), the wake policy over it (queueWake, src/watch/wake.ts) and a simulated day of
// ticks on the real 2026-11-29 signal mix: KV commands per tick and wakes per day stay inside the free tiers' budget, and
// every signal reaches the routine within RADAR_DRAIN_MAX_AGE_MIN plus one tick.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { MemoryKv, RedisKv } from "../src/journal/store.ts";
import { QUEUE_KEY, QUEUE_MAX, WatchQueue, ackSignalIds, ackSignals, appendSignals, emptyQueue, listSignals, readQueue, toQueued, type QueuedSignal } from "../src/watch/queue.ts";
import type { RadarEvent } from "../src/watch/types.ts";
import { queueWake, wakeConfig } from "../src/watch/wake.ts";
import { fakeUpstash } from "./fixtures/upstash.ts";

const M = 60_000;
const H = 60 * M;
const T0 = Date.UTC(2026, 10, 29, 12, 0, 20); // 12:00 UTC = 12:00 Canary in winter, outside quiet hours
const ctx = { regime: null, profiles: null, at: "x" };

const ev = (t: number, severity: RadarEvent["severity"], coin = "BTC", kind: RadarEvent["kind"] = "move_2sigma", over: Partial<RadarEvent> = {}): RadarEvent => ({ id: "e", t: new Date(t).toISOString(), coin, kind, severity, text: `${coin} ${kind}`, facts: {}, ...over });
const item = (t: number, severity: RadarEvent["severity"], over: Partial<QueuedSignal> = {}): QueuedSignal => ({ ...toQueued({ event: ev(t, severity), asset: null, snapshot: null, narratives: [], generatedAt: "" }), ...over });

describe("signal queue", () => {
  test("append: newest first, one item per signal id, capped at 500, regime and profiles once on the queue", () => {
    const a = item(T0, "medium");
    let q = appendSignals(emptyQueue(), [a], { regime: { r: 1 }, profiles: { p: 1 }, at: "t1" });
    q = appendSignals(q, [item(T0 + 5 * M, "high"), { ...a, reviewedAt: null, text: "again" }], ctx);
    expect(q.items.map((x) => [x.id, x.text])).toEqual([["2026-11-29T120520-BTC-move_2sigma", "BTC move_2sigma"], ["2026-11-29T120020-BTC-move_2sigma", "BTC move_2sigma"]]);
    expect([q.regime, q.profiles, q.updatedAt]).toEqual([null, null, "x"]);
    const many = Array.from({ length: QUEUE_MAX + 20 }, (_, i) => item(T0 + i * M, "medium"));
    expect(appendSignals(q, many, ctx).items.length).toBe(QUEUE_MAX);
    expect(appendSignals(q, many, ctx).items[0]!.ts).toBe(new Date(T0 + (QUEUE_MAX + 19) * M).toISOString());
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

  test("the watch's sync: no command when nothing is pending, one HGET while something is, one EVAL per tick that fires", async () => {
    const up = fakeUpstash(() => 0);
    const kv = new RedisKv("https://x.upstash.io", "t", "p:", up.f);
    const cmds = () => up.inits.splice(0).map((i) => JSON.parse(String(i.body))[0]);
    const wq = new WatchQueue(kv);
    await wq.sync([], ctx);
    expect(cmds()).toEqual(["HMGET"]); // the first tick reads the queue once
    await wq.sync([], ctx);
    expect(cmds()).toEqual([]); // nothing unreviewed: nothing to ask
    const q = await wq.sync([item(T0, "high"), item(T0, "medium", { coin: "ETH", id: "eth" })], ctx);
    expect(cmds()).toEqual(["EVAL"]);
    expect(q.items.length).toBe(2);
    await wq.sync([], ctx);
    expect(cmds()).toEqual(["HGET"]); // pending, nothing moved
    // The routine acks one (the second writer): the next tick sees the version move and reads once.
    expect((await ackSignalIds(kv, { ids: ["eth"] }, T0)).acked).toEqual(["eth"]);
    expect(cmds()).toEqual(["HMGET", "EVAL"]);
    expect((await ackSignalIds(kv, { ids: ["eth"] }, T0)).already).toEqual(["eth"]);
    expect(cmds()).toEqual(["HMGET"]); // nothing new to mark: no write
    expect((await wq.sync([], ctx)).items.find((x) => x.id === "eth")!.reviewedAt).not.toBeNull();
    expect(cmds()).toEqual(["HGET", "HMGET"]);
    // An append racing an ack: the lost compare-and-set re-reads and keeps the ack.
    await ackSignalIds(kv, { ids: [q.items.find((x) => x.coin === "BTC")!.id] }, T0);
    cmds();
    const after = await wq.sync([item(T0 + 5 * M, "medium")], ctx);
    expect(cmds()).toEqual(["EVAL", "HMGET", "EVAL"]);
    expect(after.items.filter((x) => x.reviewedAt == null).length).toBe(1);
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
  const rows: Array<[string, QueuedSignal[], number | undefined, boolean, { wake: boolean; reason: string; idle?: boolean }]> = [
    ["empty queue, recent wake", [], t - H, false, { wake: false, reason: "nothing to review" }],
    ["new high, never woken", [item(t, "high")], undefined, false, { wake: true, reason: "high signal" }],
    ["new high, gap passed", [item(t, "high")], t - 60 * M, false, { wake: true, reason: "high signal" }],
    ["new high inside the gap", [item(t, "high")], t - 10 * M, false, { wake: false, reason: "woke less than the minimum gap ago" }],
    ["high already carried by the last wake, unacked", [item(t - 55 * M, "high")], t - 50 * M, false, { wake: false, reason: "woke less than the minimum gap ago" }],
    ["carried batch never acked: sent again after the drain age", [item(t - 70 * M, "high")], t - 60 * M, false, { wake: true, reason: "drain: a signal waited the maximum age" }],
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

  test("quiet hours flag the wake instead of blocking it; the batch is every unreviewed item", () => {
    const night = Date.UTC(2026, 10, 29, 2, 15, 20);
    const items = [item(night, "high"), item(night - 20 * M, "medium", { coin: "ETH", id: "eth" }), item(night - H, "medium", { id: "done", reviewedAt: "x" })];
    const r = queueWake(items, night, night - 2 * H, cfg);
    expect([r.wake, r.quiet, r.batch.map((x) => x.coin)]).toEqual([true, true, ["BTC", "ETH"]]);
    expect(queueWake(items, T0, T0 - 2 * H, cfg).quiet).toBe(false);
  });

  test("RADAR_DRAIN_MAX_AGE_MIN and RADAR_IDLE_WAKE_H set the ages; RADAR_WAKE_SEVERITY the lowest severity queued", () => {
    const c = wakeConfig({ RADAR_DRAIN_MAX_AGE_MIN: "90", RADAR_IDLE_WAKE_H: "4", RADAR_WAKE_SEVERITY: "high" });
    expect([c.drainMaxAgeMs, c.idleMs, c.minSeverity, cfg.minSeverity]).toEqual([90 * M, 4 * H, "high", "medium"]);
    expect(queueWake([item(t - 60 * M, "medium")], t, t - 2 * H, c).wake).toBe(false);
  });
});

/**
 * One UTC day of 5-minute ticks (288), the watch's sync and wake on a Redis store (the fake answers like Upstash), and
 * the routine acking each batch one tick after its wake. The signals are 2026-11-29's 60 files, at their own times.
 */
async function simulateDay(severityOf: (kind: string, filed: RadarEvent["severity"]) => RadarEvent["severity"], env: Record<string, string> = {}) {
  const dir = "signals/2026-11-29";
  const fired = readdirSync(dir).map((f) => {
    const e = (JSON.parse(readFileSync(`${dir}/${f}`, "utf8")) as { event: RadarEvent }).event;
    return { ...e, severity: severityOf(e.kind, e.severity) };
  });
  const up = fakeUpstash(() => 0);
  const kv = new RedisKv("https://x.upstash.io", "t", "p:", up.f);
  const wq = new WatchQueue(kv);
  const cfg = wakeConfig(env);
  const day = Date.UTC(2026, 10, 29);
  let lastWake: number | undefined = Date.UTC(2026, 10, 28, 20, 0, 20); // the evening before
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
    const fresh = fired.filter((e) => Math.abs(Date.parse(e.t) - now) < 60_000).map((event) => toQueued({ event, asset: null, snapshot: null, narratives: [], generatedAt: "" }));
    const q = await wq.sync(fresh, ctx);
    const call = queueWake(q.items, now, lastWake, cfg, true);
    watchCmds += up.inits.splice(0).length;
    if (call.wake) {
      wakes.push({ at: now, n: call.batch.length, reason: call.reason, quiet: call.quiet });
      lastWake = now;
      for (const x of call.batch) if (!carried.has(x.id)) carried.set(x.id, now - Date.parse(x.ts));
      pendingAck = call.batch.map((x) => x.id);
    }
  }
  const latencies = fired.map((e) => carried.get(toQueued({ event: e, asset: null, snapshot: null, narratives: [], generatedAt: "" }).id));
  return { signals: fired.length, wakes, watchCmds, ackCmds, perTick: watchCmds / 288, maxLatencyMin: Math.max(...latencies.map((l) => (l ?? Infinity) / M)) };
}

describe("a simulated day (2026-11-29: 60 signals, 52 move_2sigma)", () => {
  const cfg = wakeConfig({});
  const bound = (cfg.drainMaxAgeMs + 5 * M) / M;

  test("the brief's mix (2-sigma moves medium, funding extremes high): ≤ 3 KV commands a tick, ≤ 16 wakes, every signal within the drain age plus one tick", async () => {
    const r = await simulateDay((kind) => (kind === "move_2sigma" ? "medium" : "high"));
    console.log(`brief mix: ${r.wakes.length} wakes, ${r.perTick.toFixed(2)} watch kv cmds/tick (${r.watchCmds}), ${r.ackCmds} ack cmds, max latency ${r.maxLatencyMin} min`);
    expect(r.signals).toBe(60);
    expect(r.perTick).toBeLessThanOrEqual(3);
    expect(r.wakes.length).toBeLessThanOrEqual(16);
    expect(r.maxLatencyMin).toBeLessThanOrEqual(bound);
  });

  test("as filed (every one high, 2-sigma moves at 3σ and over), default 60-min gap: ≤ 16 wakes, the same budget per tick, every signal within the bound", async () => {
    const r = await simulateDay((_, filed) => filed);
    console.log(`as filed: ${r.wakes.length} wakes, ${r.perTick.toFixed(2)} watch kv cmds/tick (${r.watchCmds}), ${r.ackCmds} ack cmds, max latency ${r.maxLatencyMin} min`);
    expect(r.perTick).toBeLessThanOrEqual(3);
    expect(r.wakes.length).toBeLessThanOrEqual(16);
    expect(r.maxLatencyMin).toBeLessThanOrEqual(bound);
    // Never two wakes inside the gap.
    for (let i = 1; i < r.wakes.length; i++) expect(r.wakes[i]!.at - r.wakes[i - 1]!.at).toBeGreaterThanOrEqual(cfg.minGapMs);
  });

  test("as filed with RADAR_WAKE_MIN_GAP_MIN=30 set explicitly: faster, at the cost of more wakes", async () => {
    const r = await simulateDay((_, filed) => filed, { RADAR_WAKE_MIN_GAP_MIN: "30" });
    console.log(`as filed, gap 30: ${r.wakes.length} wakes, max latency ${r.maxLatencyMin} min`);
    expect(r.wakes.length).toBe(21);
    expect(r.maxLatencyMin).toBeLessThanOrEqual(30);
  });
});
