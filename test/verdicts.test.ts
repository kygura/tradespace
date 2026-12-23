// Verdicts (src/verdicts/): the routine's take/watch/pass per reviewed signal, recorded through the signal ack, and
// their read-time grading on Hyperliquid 1h candles (4h/24h/72h, absolute and vs BTC, first touch of kill vs target,
// clustered by UTC day, interval null under 5 clusters). Fixture candles, a fake Hyperliquid, no network.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { KeyStore } from "../src/core/auth.ts";
import { InputError } from "../src/core/risk.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { CI_MIN_CLUSTERS, clusterStats, dayBucket } from "../src/stats.ts";
import type { Bar } from "../src/types.ts";
import { barTouch, gradeOne, pxAt, signalSide, summarize } from "../src/verdicts/grade.ts";
import { gradedVerdicts } from "../src/verdicts/read.ts";
import { VERDICTS_MAX, VERDICT_KEY, VERDICT_SRC_KEY, addVerdicts, hydrateVerdicts, levelProblem, liveMarks, readVerdicts, recordVerdicts, slimVerdict, upgradeRecord, type VerdictRecord } from "../src/verdicts/record.ts";
import { ackSignalIds, parseAck } from "../src/verdicts/ack.ts";
import { WatchQueue, readQueue, toQueued } from "../src/watch/queue.ts";
import { FORCED_KEY } from "../src/watch/forced-store.ts";
import { flowAt } from "./fixtures/flow.ts";
import { fakeTurso } from "./fixtures/turso.ts";
import { TursoHistory, resetHistory } from "../src/history/turso.ts";
import type { RadarEvent } from "../src/watch/types.ts";

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 20, 0, 0); // an hour open
const t0 = T0 + 10 * 60_000; // the verdict, ten minutes into the hour
const flat = (px: number, from = -2, to = 80): Bar[] => Array.from({ length: to - from + 1 }, (_, k) => ({ t: T0 + (from + k) * H, o: px, h: px, l: px, c: px, v: 0 }));
const patch = (bars: Bar[], i: number, b: Partial<Bar>) => bars.map((x) => (x.t === T0 + i * H ? { ...x, ...b } : x));

// ETH: +4% at the 4h close, a target wick at hour 10, −10% (through the kill) at the 24h close, +2% at 72h.
let eth = flat(100);
eth = patch(eth, 3, { c: 104, h: 104 });
eth = patch(eth, 10, { h: 111 });
eth = patch(eth, 23, { c: 90, l: 90 });
eth = patch(eth, 71, { c: 102, h: 102 });
// BTC: +2% at 4h, −2% at 24h, flat at 72h.
let btc = flat(50_000);
btc = patch(btc, 3, { c: 51_000, h: 51_000 });
btc = patch(btc, 23, { c: 49_000, l: 49_000 });
const LATER = t0 + 80 * H;

describe("grading math", () => {
  test("barTouch: stop first when both are in the bar (ambiguous), a gap fills at the open, a target at the target", () => {
    expect(barTouch(1, 95, 110, { o: 100, h: 111, l: 94 })).toEqual({ exit: "stop", px: 95, ambiguous: true });
    expect(barTouch(1, 95, 110, { o: 93, h: 96, l: 92 })).toEqual({ exit: "stop", px: 93, ambiguous: false });
    expect(barTouch(-1, 105, 90, { o: 107, h: 108, l: 104 })).toEqual({ exit: "stop", px: 107, ambiguous: false });
    expect(barTouch(-1, 105, 90, { o: 100, h: 101, l: 89 })).toEqual({ exit: "target", px: 90, ambiguous: false });
    expect(barTouch(1, 95, null, { o: 100, h: 200, l: 96 })).toBeNull();
  });

  test("pxAt: the close of the last bar closed at or before t, only within the hour", () => {
    expect(pxAt(eth, T0 + 4 * H + 10 * 60_000)).toBe(104);
    expect(pxAt(eth, T0 + 4 * H)).toBe(104);
    expect(pxAt(eth, T0 + 4 * H - 1)).toBe(100);
    expect(pxAt(eth.filter((b) => b.t < T0 + 2 * H), T0 + 4 * H)).toBeNull(); // the last close is two hours stale
  });

  test("a long: returns at 4h/24h/72h absolute and vs BTC; the target wick at hour 10 comes before the kill", () => {
    const g = gradeOne({ coin: "ETH", side: "long", t0, entry: 100, kill: 95, target: 110 }, eth, btc, LATER);
    expect(g.horizons.map((h) => [h.horizon, round(h.ret), round(h.vsBtc)])).toEqual([["4h", 0.04, 0.02], ["24h", -0.1, -0.08], ["72h", 0.02, 0.02]]);
    expect(g.touch).toEqual({ first: "target", px: 110, at: new Date(T0 + 10 * H).toISOString(), ambiguous: false });
  });

  test("the same bars short: signs flip; without a target the 24h bar is the kill (short kill above)", () => {
    const g = gradeOne({ coin: "ETH", side: "short", t0, entry: 100, kill: 103, target: null }, eth, btc, LATER);
    expect(g.horizons.map((h) => [round(h.ret), round(h.vsBtc)])).toEqual([[-0.04, -0.02], [0.1, 0.08], [-0.02, -0.02]]);
    expect(g.touch).toMatchObject({ first: "kill", px: 103, at: new Date(T0 + 3 * H).toISOString() });
  });

  test("horizons not yet reached are null; no touch inside 72h is open, then none; no kill means no touch; BTC has no vs BTC", () => {
    const quiet = flat(100);
    const early = gradeOne({ coin: "ETH", side: "long", t0, entry: 100, kill: 95, target: 110 }, quiet, btc, t0 + 30 * H);
    expect(early.horizons.map((h) => h.ret)).toEqual([0, 0, null]);
    expect(early.touch?.first).toBe("open");
    expect(gradeOne({ coin: "ETH", side: "long", t0, entry: 100, kill: 95, target: 110 }, quiet, btc, LATER).touch?.first).toBe("none");
    expect(gradeOne({ coin: "ETH", side: "long", t0, entry: 100, kill: null, target: null }, quiet, btc, LATER).touch).toBeNull();
    const b = gradeOne({ coin: "BTC", side: "long", t0, entry: 50_000, kill: null, target: null }, btc, btc, LATER);
    expect(b.horizons.map((h) => [round(h.ret), h.vsBtc])).toEqual([[0.02, null], [-0.02, null], [0, null]]);
  });

  test("no entry price given: the coin's price at the start", () => {
    const g = gradeOne({ coin: "ETH", side: "long", t0, entry: null, kill: null, target: null }, eth, btc, LATER);
    expect(g.entry).toBe(100);
    expect(round(g.horizons[0]!.ret)).toBe(0.04);
  });

  test("the bar holding the verdict is not read for touches (it opened before the verdict)", () => {
    const pre = patch(flat(100), 0, { l: 90 });
    expect(gradeOne({ coin: "ETH", side: "long", t0, entry: 100, kill: 95, target: null }, pre, btc, LATER).touch?.first).toBe("none");
  });
});

describe("cluster stats", () => {
  const D = 86_400_000;
  test("one cluster per UTC day: the mean runs over day means, the 95% t interval is null under 5 days", () => {
    const xs = [0.01, 0.02, 0.03, 0.04, 0.05].map((x, i) => ({ x, bucket: dayBucket(T0 + i * D + 5 * H) }));
    const s = clusterStats(xs);
    expect([s.n, s.clusters, round(s.mean), s.hitRate]).toEqual([5, 5, 0.03, 1]);
    expect(s.ci95!.map((v) => Math.round(v * 1e6) / 1e6)).toEqual([0.010371, 0.049629]);
    expect(CI_MIN_CLUSTERS).toBe(5);
    const four = clusterStats(xs.slice(0, 4));
    expect([four.clusters, four.ci95]).toEqual([4, null]);
    // Two values the same day are one cluster: the day's mean counts once.
    const same = clusterStats([{ x: 0.1, bucket: 1 }, { x: -0.1, bucket: 1 }, { x: 0.3, bucket: 2 }]);
    expect([same.n, same.clusters, round(same.mean), round(same.hitRate)]).toEqual([3, 2, 0.15, 0.6667]);
    expect(clusterStats([])).toEqual({ n: 0, clusters: 0, hitRate: null, mean: null, ci95: null });
  });

  test("summarize: one row per group (the given order first, even when empty), touches counted where there are levels", () => {
    const long = gradeOne({ coin: "ETH", side: "long", t0, entry: 100, kill: 95, target: 110 }, eth, btc, LATER);
    const short = gradeOne({ coin: "ETH", side: "short", t0, entry: 100, kill: 103, target: null }, eth, btc, LATER);
    const rows = summarize(
      [
        { group: "take", atMs: t0, grade: long },
        { group: "pass", atMs: t0, grade: short },
        { group: "pass", atMs: t0, grade: null },
      ],
      ["take", "watch", "pass"],
    );
    expect(rows.map((r) => [r.group, r.n, r.graded])).toEqual([["take", 1, 1], ["watch", 0, 0], ["pass", 2, 1]]);
    expect(rows[0]!.touch).toEqual({ kill: 0, target: 1, none: 0, open: 0 });
    expect(rows[2]!.touch).toEqual({ kill: 1, target: 0, none: 0, open: 0 });
    expect(rows[1]!.touch).toBeNull();
    expect(rows[0]!.horizons.find((h) => h.horizon === "24h")!.abs).toMatchObject({ n: 1, clusters: 1, hitRate: 0, ci95: null });
  });

  test("signalSide: the side each kind sets up", () => {
    const e = (kind: RadarEvent["kind"], over: Partial<RadarEvent> = {}) => ({ kind, facts: {}, ...over }) as RadarEvent;
    expect(signalSide(e("move_2sigma", { facts: { z: 3.1 } }))).toBe("short");
    expect(signalSide(e("move_2sigma", { facts: { z: -2.5 } }))).toBe("long");
    expect(signalSide(e("funding_extreme", { side: "long" }))).toBe("short");
    expect(signalSide(e("liq_burst", { side: "long" }))).toBe("long");
    expect(signalSide(e("sweep_abc", { side: "short" }))).toBe("short");
    expect(signalSide(e("oi_drop", { facts: { window: "4h", chg: { h1: 1, h4: -3 } } }))).toBe("long");
    expect(signalSide(e("line_close", { facts: { line: { when: "close_above" } } }))).toBe("long");
    expect(signalSide(e("funding_spread"))).toBeNull();
    expect(signalSide(e("narrative_crowded"))).toBeNull();
  });
});

describe("kill side and the ack schema", () => {
  const v = (over: Record<string, unknown> = {}) => ({ verdict: "take", side: "long", kill: 95, target: 110, reason: "flush into the range low, no news", p_target: 0.5, ...over }) as never;

  test("kill below the live mark for a long and above for a short; the target beyond the mark the other way", () => {
    expect(levelProblem(v(), 100)).toBeNull();
    expect(levelProblem(v({ kill: 100 }), 100)).toMatch(/^kill 100 is not below the mark 100/);
    expect(levelProblem(v({ kill: 101 }), 100)).toMatch(/kill/);
    expect(levelProblem(v({ side: "short", kill: 105, target: 90 }), 100)).toBeNull();
    expect(levelProblem(v({ side: "short", kill: 99, target: 90 }), 100)).toMatch(/^kill 99 is not above the mark 100/);
    expect(levelProblem(v({ target: 99 }), 100)).toMatch(/^target 99 is not above the mark 100/);
    expect(levelProblem(v(), null)).toMatch(/no live mark/);
    // A pass without levels needs no mark.
    expect(levelProblem(v({ verdict: "pass", kill: undefined, target: undefined }), null)).toBeNull();
  });

  test("parseAck: ids alone as before; verdicts strict, one line, kill required for take and watch, only for acked ids", () => {
    expect(parseAck({ ids: ["a"] })).toEqual({ ids: ["a"] });
    expect(parseAck({ ids: ["a"], verdicts: { a: v() } }).verdicts!.a).toMatchObject({ verdict: "take", kill: 95 });
    expect(parseAck({ ids: ["a"], verdicts: { a: v({ verdict: "pass", kill: undefined, target: undefined }) } }).verdicts!.a!.kill).toBeUndefined();
    const refuse = (args: unknown, msg: RegExp) => {
      expect(() => parseAck(args as Record<string, unknown>)).toThrow(InputError);
      expect(() => parseAck(args as Record<string, unknown>)).toThrow(msg);
    };
    for (const bad of [{}, { ids: [] }, { ids: "x" }, { ids: [1] }]) refuse(bad, /signal ids/);
    refuse({ ids: ["a"], verdicts: { a: v({ verdict: "maybe" }) } }, /verdicts\.a\.verdict/);
    refuse({ ids: ["a"], verdicts: { a: v({ kill: undefined }) } }, /verdicts\.a\.kill: required for take and watch/);
    refuse({ ids: ["a"], verdicts: { a: v({ verdict: "watch", kill: undefined }) } }, /verdicts\.a\.kill/);
    // p_target is required on take and watch (verdict version 3), so calibration has a number to grade on every one.
    refuse({ ids: ["a"], verdicts: { a: v({ p_target: undefined }) } }, /verdicts\.a\.p_target: required for take and watch/);
    refuse({ ids: ["a"], verdicts: { a: v({ verdict: "watch", p_target: undefined }) } }, /verdicts\.a\.p_target/);
    expect(parseAck({ ids: ["a"], verdicts: { a: v({ verdict: "pass", kill: undefined, target: undefined, p_target: undefined }) } }).verdicts!.a!.verdict).toBe("pass");
    refuse({ ids: ["a"], verdicts: { a: v({ kill: -1 }) } }, /verdicts\.a\.kill/);
    refuse({ ids: ["a"], verdicts: { a: v({ reason: "two\nlines" }) } }, /verdicts\.a\.reason/);
    refuse({ ids: ["a"], verdicts: { a: v({ reason: "x".repeat(201) }) } }, /verdicts\.a\.reason/);
    refuse({ ids: ["a"], verdicts: { a: v({ entry: 100 }) } }, /verdicts\.a/);
    refuse({ ids: ["a"], verdicts: { a: v({ target: 90 }) } }, /verdicts\.a\.target: on the far side of the kill/);
    refuse({ ids: ["a"], verdicts: { b: v() } }, /verdicts\.b: not in ids/);
    refuse({ ids: ["a"], bogus: 1 }, /bogus/);
  });
});

// ---------- The ack with verdicts, against a queue in memory and a fake Hyperliquid ----------

const event = (coin: string, t: string, over: Partial<RadarEvent> = {}): RadarEvent => ({ id: "e", t, coin, kind: "move_2sigma", severity: "high", text: `${coin} 2σ`, facts: { z: -3 }, ...over });
const sid = (coin: string, t: string, kind = "move_2sigma") => `${t.slice(0, 10)}T${t.slice(11, 19).replaceAll(":", "")}-${coin}-${kind}`;
const S1 = "2026-11-29T19:00:20.000Z";

/** allMids for the main dex, metaAndAssetCtxs for a HIP-3 dex; `down` fails every call. */
function fakeHl(mids: Record<string, number>, opts: { down?: boolean; calls?: string[] } = {}): typeof fetch {
  return (async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (opts.down) return new Response("no", { status: 400 });
    const b = JSON.parse(String(init?.body ?? "{}"));
    opts.calls?.push(b.type + (b.dex ? `:${b.dex}` : ""));
    if (b.type === "allMids") return Response.json(Object.fromEntries(Object.entries(mids).filter(([k]) => !k.includes(":")).map(([k, x]) => [k, String(x)])));
    if (b.type === "metaAndAssetCtxs") {
      const names = Object.keys(mids).filter((k) => k.startsWith(`${b.dex}:`));
      return Response.json([{ universe: names.map((name) => ({ name, maxLeverage: 10 })) }, names.map((n) => ({ markPx: String(mids[n]), oraclePx: "0", funding: "0", openInterest: "0", dayNtlVlm: "0", prevDayPx: "0" }))]);
    }
    return new Response("?", { status: 400 });
  }) as typeof fetch;
}

async function queued(kv: MemoryKv, events: RadarEvent[], snapshotMark = 2950) {
  await new WatchQueue(kv).sync(events.map((e) => toQueued({ event: e, asset: null, snapshot: { mark: snapshotMark }, narratives: [], generatedAt: "" })), { regime: null, profiles: null, at: "" });
}

describe("ack with verdicts", () => {
  const NOW = Date.parse("2026-11-29T20:00:00Z");
  const take = { verdict: "take", side: "long", kill: 2900, target: 3200, reason: "forced flush, no news, 4H low at 2900 holds", p_target: 0.55 };
  /** The trapped-side map as the watch writes it, each coin's reading backed (test/fixtures/flow.ts). */
  const seedMap = (kv: MemoryKv, at: number, coins: Record<string, ReturnType<typeof flowAt>>) => kv.set(FORCED_KEY, { at: new Date(at).toISOString(), coins });

  test("records the verdict with the live mark and the signal, then acks; a second verdict for the id is kept as first written", async () => {
    const kv = new MemoryKv();
    await queued(kv, [event("ETH", S1), event("xyz:NVDA", S1)]);
    await seedMap(kv, NOW, { ETH: flowAt("ETH", NOW), "xyz:NVDA": flowAt("xyz:NVDA", NOW) });
    const [eth, nvda] = [sid("ETH", S1), `${S1.slice(0, 10)}T190020-xyzNVDA-move_2sigma`];
    const calls: string[] = [];
    const f = fakeHl({ ETH: 3000, "xyz:NVDA": 180 }, { calls });
    const r = (await ackSignalIds(kv, { ids: [eth, nvda], verdicts: { [eth]: take, [nvda]: { verdict: "pass", side: "short", reason: "retraced before review" } } }, NOW, { fetch: f })) as Record<string, unknown>;
    expect(r).toMatchObject({ acked: [eth, nvda], verdicts: { recorded: [eth, nvda], already: [] } });
    expect(calls.sort()).toEqual(["allMids", "metaAndAssetCtxs:xyz"]);
    // The document keeps the crowd's conclusion; its readings sit in VERDICT_SRC_KEY and come back with hydrateVerdicts.
    const stored = (await readVerdicts(kv)).items.find((x) => x.id === eth)!;
    expect([stored.crowdStored, stored.crowd?.src, stored.crowd?.crowdSide]).toEqual([true, [], "none"]);
    const doc = { items: await hydrateVerdicts(kv, (await readVerdicts(kv)).items) };
    expect(doc.items.find((x) => x.id === eth)).toEqual({
      id: eth, coin: "ETH", kind: "move_2sigma", severity: "high", ts: S1, px: 2950, signalSide: "long",
      verdict: "take", side: "long", kill: 2900, target: 3200, reason: take.reason, at: new Date(NOW).toISOString(), mark: 3000,
      v: 3, consensus: null, againstConsensus: false, pTarget: 0.55, forced: { trappedSide: "none", breaking: false },
      // Every number code cites carries its source: the mark from Hyperliquid at ack time, the crowd from the map.
      markSrc: { source: "mark (allMids)", venue: "hyperliquid", at: new Date(NOW).toISOString(), raw: 3000 },
      crowd: expect.objectContaining({ coin: "ETH", crowdSide: "none", against: false, src: [expect.objectContaining({ venue: "hyperliquid" })] }),
      consensusBacked: null, gate: { ok: true, reason: "no crowded side on ETH (crowding 0.1)" }, requested: null,
    });
    expect(doc.items.find((x) => x.id === nvda)).toMatchObject({ verdict: "pass", kill: null, target: null, mark: 180 });
    expect((await readQueue(kv)).queue.items.map((x) => [x.id, !!x.reviewedAt, x.verdict])).toEqual([[eth, true, "take"], [nvda, true, "pass"]]);
    const again = (await ackSignalIds(kv, { ids: [eth], verdicts: { [eth]: { ...take, verdict: "watch" } } }, NOW + 60_000, { fetch: f })) as Record<string, unknown>;
    expect(again).toMatchObject({ already: [eth], verdicts: { recorded: [], already: [eth] } });
    expect((await readVerdicts(kv)).items.find((x) => x.id === eth)!.verdict).toBe("take");
  });

  test("version 2: consensus, against_consensus and p_target are recorded, with the trapped-side map at ack time", async () => {
    const kv = new MemoryKv();
    await queued(kv, [event("ETH", S1)]);
    const eth = sid("ETH", S1);
    await seedMap(kv, NOW, { ETH: flowAt("ETH", NOW, { crowd: "short", breaking: true }) });
    const v2 = { ...take, consensus: { side: "short", evidence: "funding -40% APR, OI +6% into the low" }, p_target: 0.55 };
    const r = (await ackSignalIds(kv, { ids: [eth], verdicts: { [eth]: v2 } }, NOW, { fetch: fakeHl({ ETH: 3000 }) })) as Record<string, unknown>;
    expect(r).toMatchObject({ verdicts: { recorded: [eth] } });
    expect(r.downgraded).toBeUndefined();
    // Against crowded shorts that are breaking, with backed proof: the take stands. againstConsensus is code's.
    expect((await readVerdicts(kv)).items[0]).toMatchObject({ v: 3, verdict: "take", consensus: v2.consensus, againstConsensus: true, consensusBacked: true, pTarget: 0.55, forced: { trappedSide: "short", breaking: true }, gate: { ok: true }, requested: null });
  });

  test("the crowded-side gate in code: a take against a crowded side that is not breaking is recorded as a watch, with code's reason", async () => {
    const kv = new MemoryKv();
    await queued(kv, [event("ETH", S1)]);
    const eth = sid("ETH", S1);
    await seedMap(kv, NOW, { ETH: flowAt("ETH", NOW, { crowd: "short" }) });
    // The model calls the crowd long: code's map says short, so its consensus is marked unbacked.
    const r = (await ackSignalIds(kv, { ids: [eth], verdicts: { [eth]: { ...take, consensus: { side: "long", evidence: "felt crowded" } } } }, NOW, { fetch: fakeHl({ ETH: 3000 }) })) as Record<string, unknown>;
    expect(r).toMatchObject({ verdicts: { recorded: [eth] }, downgraded: [{ id: eth, reason: "against crowded shorts on ETH (crowding 0.7), trapped side not breaking yet" }] });
    expect((await readVerdicts(kv)).items[0]).toMatchObject({ verdict: "watch", requested: "take", againstConsensus: true, consensusBacked: false, gate: { ok: false } });
    expect((await readQueue(kv)).queue.items[0]!.verdict).toBe("watch");
  });

  test("a coin cooling down after a stop-out, and a repeat take on the same coin and side within 24h, are recorded as watches", async () => {
    const kv = new MemoryKv();
    const S2 = "2026-11-29T19:30:20.000Z", S3 = "2026-11-29T19:40:20.000Z";
    // Three ETH signals of different kinds (one kind would fold into its newest: foldRepeats).
    await queued(kv, [event("ETH", S1), event("ETH", S2, { kind: "level_sweep" }), event("ETH", S3, { kind: "liq_burst" }), event("SOL", S1, { blockedBy: ["stop-out 2026-11-29T18:00Z"] })]);
    await seedMap(kv, NOW, { ETH: flowAt("ETH", NOW), SOL: flowAt("SOL", NOW) });
    const [a, b, c, sol] = [sid("ETH", S1), sid("ETH", S2, "level_sweep"), sid("ETH", S3, "liq_burst"), sid("SOL", S1)];
    const short = { ...take, side: "short", kill: 3100, target: 2800 };
    const r = (await ackSignalIds(kv, { ids: [a, b, c, sol], verdicts: { [a]: take, [b]: take, [c]: short, [sol]: { ...take, kill: 90, target: 120 } } }, NOW, { fetch: fakeHl({ ETH: 3000, SOL: 100 }) })) as Record<string, unknown>;
    expect(r.downgraded).toEqual([
      { id: b, reason: `a long take on ETH already stands from the last 24h (${a})` },
      { id: sol, reason: "SOL is cooling down after a stop-out" },
    ]);
    const by = new Map((await readVerdicts(kv)).items.map((x) => [x.id, x.verdict]));
    expect([by.get(a), by.get(b), by.get(c), by.get(sol)]).toEqual(["take", "watch", "take", "watch"]);
  });

  test("the odds test: a take whose p_target does not beat its own R:R's break-even is a watch, listed with the figures; a likely 1.8 to 1 stands", async () => {
    const kv = new MemoryKv();
    await queued(kv, [event("ETH", S1), event("SOL", S1), event("BTC", S1), event("HYPE", S1)]);
    await seedMap(kv, NOW, Object.fromEntries(["ETH", "SOL", "BTC", "HYPE"].map((c) => [c, flowAt(c, NOW)])));
    const [eth, sol, btc, hype] = [sid("ETH", S1), sid("SOL", S1), sid("BTC", S1), sid("HYPE", S1)];
    const at100 = { ...take, kill: 95 };
    const r = await ackSignalIds(kv, { ids: [eth, sol, btc, hype], verdicts: {
      [eth]: { ...at100, target: 109, p_target: 0.5 }, // 1.8 to 1 and likely
      [sol]: { ...at100, target: 115, p_target: 0.2 }, // 3 to 1 and a long shot
      [btc]: { ...at100, side: "short", kill: 105, target: 85, p_target: 0.2 }, // the same trade short
      [hype]: { ...at100, target: undefined },
    } }, NOW, { fetch: fakeHl({ ETH: 100, SOL: 100, BTC: 100, HYPE: 100 }) });
    expect(r.acked.length).toBe(4);
    expect(r.downgraded!.map((x) => x.id)).toEqual([sol, btc, hype]);
    expect(r.downgraded![0]!.reason).toMatch(/^p_target 0\.2 does not beat the break-even odds 0\.2\d+ of its R:R 2\.\d+ after fees/);
    expect(r.downgraded![1]!.reason).toMatch(/^p_target 0\.2 does not beat/);
    expect(r.downgraded![2]!.reason).toContain("no target");
    const by = new Map((await readVerdicts(kv)).items.map((x) => [x.id, x]));
    expect(by.get(eth)).toMatchObject({ verdict: "take", gate: { ok: true } });
    expect(by.get(sol)).toMatchObject({ verdict: "watch", requested: "take", pTarget: 0.2, gate: { ok: false } });
    expect((await readQueue(kv)).queue.items.find((x) => x.id === sol)!.verdict).toBe("watch");
  });

  test("the odds test touches takes only, and a take it turned into a watch does not count as standing", async () => {
    const kv = new MemoryKv();
    const S2 = "2026-11-29T19:30:20.000Z", S3 = "2026-11-29T19:40:20.000Z";
    await queued(kv, [event("ETH", S1), event("ETH", S2, { kind: "level_sweep" }), event("ETH", S3, { kind: "liq_burst" })]);
    await seedMap(kv, NOW, { ETH: flowAt("ETH", NOW) });
    const [a, b, c] = [sid("ETH", S1), sid("ETH", S2, "level_sweep"), sid("ETH", S3, "liq_burst")];
    const r = await ackSignalIds(kv, { ids: [a, b, c], verdicts: { [a]: { ...take, p_target: 0.05 }, [b]: take, [c]: { ...take, verdict: "watch", p_target: 0.05 } } }, NOW, { fetch: fakeHl({ ETH: 3000 }) });
    expect(r.downgraded!.map((x) => x.id)).toEqual([a]);
    expect((await readVerdicts(kv)).items.find((x) => x.id === b)!.verdict).toBe("take");
  });

  test("a verdict's timeframe is recorded when given; an unknown one is refused by name", async () => {
    const kv = new MemoryKv();
    await queued(kv, [event("ETH", S1)]);
    await seedMap(kv, NOW, { ETH: flowAt("ETH", NOW) });
    const eth = sid("ETH", S1);
    await ackSignalIds(kv, { ids: [eth], verdicts: { [eth]: { ...take, timeframe: "4h" } } }, NOW, { fetch: fakeHl({ ETH: 3000 }) });
    expect((await readVerdicts(kv)).items[0]!.timeframe).toBe("4h");
    expect(() => parseAck({ ids: ["a"], verdicts: { a: { ...take, timeframe: "3d" } } })).toThrow(/verdicts\.a\.timeframe/);
  });

  test("no map, a stale map or a map written before provenance: the crowd is unknown, a take is recorded as a watch", async () => {
    const stale = flowAt("ETH", NOW - 3 * H);
    const old = { ...flowAt("ETH", NOW), at: undefined } as unknown as ReturnType<typeof flowAt>;
    const cases: Array<[ReturnType<typeof flowAt> | null, RegExp]> = [[null, /no trapped-side map for ETH/], [stale, /180m old \(max 120m\)/], [old, /no reading time/]];
    for (const [f, msg] of cases) {
      const kv = new MemoryKv();
      await queued(kv, [event("ETH", S1)]);
      const eth = sid("ETH", S1);
      if (f) await seedMap(kv, NOW, { ETH: f });
      const r = (await ackSignalIds(kv, { ids: [eth], verdicts: { [eth]: take } }, NOW, { fetch: fakeHl({ ETH: 3000 }) })) as { downgraded: Array<{ reason: string }> };
      expect(r.downgraded[0]!.reason).toMatch(msg);
      expect((await readVerdicts(kv)).items[0]).toMatchObject({ verdict: "watch", requested: "take", againstConsensus: null, consensusBacked: null });
    }
  });

  test("version 1 and 2 verdicts both parse; bad version 2 fields are refused", () => {
    const one = parseAck({ ids: ["a"], verdicts: { a: take } });
    expect(one.verdicts!.a).toEqual(take as never);
    const two = parseAck({ ids: ["a"], verdicts: { a: { ...take, consensus: { side: "none", evidence: "flat funding" }, against_consensus: false, p_target: 0.4 } } });
    expect(two.verdicts!.a).toMatchObject({ p_target: 0.4, against_consensus: false });
    expect(() => parseAck({ ids: ["a"], verdicts: { a: { ...take, p_target: 1 } } })).toThrow(/p_target/);
    expect(() => parseAck({ ids: ["a"], verdicts: { a: { ...take, p_target: 0 } } })).toThrow(/p_target/);
    expect(() => parseAck({ ids: ["a"], verdicts: { a: { ...take, consensus: { side: "long", evidence: "x" }, against_consensus: true } } })).toThrow(/against_consensus/);
    expect(() => parseAck({ ids: ["a"], verdicts: { a: { ...take, consensus: { side: "up", evidence: "x" } } } })).toThrow(/consensus/);
  });

  test("a stored version 1 record reads with the version 2 fields as null", () => {
    const r = { id: "x", coin: "ETH", kind: "move_2sigma", severity: "high", ts: S1, px: 1, signalSide: "long", verdict: "take", side: "long", kill: 1, target: 2, reason: "r", at: S1, mark: 1 } as VerdictRecord;
    expect(upgradeRecord(r)).toMatchObject({ v: 1, consensus: null, againstConsensus: null, pTarget: null, forced: null });
  });

  test("a stock perp queued under its symbol (META) is priced under its HIP-3 market (xyz:META) from radar/assets.json", async () => {
    const kv = new MemoryKv();
    await queued(kv, [event("META", S1), event("GOOGL", S1)], 660);
    const [meta, googl] = [sid("META", S1), sid("GOOGL", S1)];
    const calls: string[] = [];
    // Only the HIP-3 dex lists them: a lookup on the main perps would find no mark and refuse the ack.
    const f = fakeHl({ BTC: 47_500, "xyz:META": 665.17, "xyz:GOOGL": 291.17 }, { calls });
    const r = (await ackSignalIds(kv, {
      ids: [meta, googl],
      verdicts: {
        [meta]: { verdict: "watch", side: "short", kill: 690, target: 620, reason: "pre-FOMC drift, no catalyst", p_target: 0.4 },
        [googl]: { verdict: "take", side: "long", kill: 280, target: 310, reason: "held the 4H low into the open", p_target: 0.5 },
      },
    }, NOW, { fetch: f })) as Record<string, unknown>;
    expect(r).toMatchObject({ acked: [meta, googl], verdicts: { recorded: [meta, googl], already: [] } });
    expect(calls).toEqual(["metaAndAssetCtxs:xyz"]);
    const doc = await readVerdicts(kv);
    expect(doc.items.map((x) => [x.coin, x.mark])).toEqual([["META", 665.17], ["GOOGL", 291.17]]);
  });

  test("liveMarks maps symbols to markets, keeps the coin as asked and reads an unmapped name as its own market", async () => {
    const f = fakeHl({ ETH: 3000, "xyz:META": 665, "xyz:NVDA": 180 });
    expect(await liveMarks(["ETH", "META", "xyz:NVDA", "GOOGL"], f, { META: "xyz:META", ETH: "ETH" })).toEqual({ ETH: 3000, META: 665, "xyz:NVDA": 180, GOOGL: null });
    expect(await liveMarks(["META"], fakeHl({}, { down: true }), { META: "xyz:META" })).toEqual({ META: null });
  });

  test("a kill on the wrong side, an unknown id or no live mark refuses the whole ack: nothing acked, nothing recorded", async () => {
    const kv = new MemoryKv();
    await queued(kv, [event("ETH", S1)]);
    const eth = sid("ETH", S1);
    const cases: Array<[Record<string, unknown>, typeof fetch, RegExp]> = [
      [{ ids: [eth], verdicts: { [eth]: { ...take, kill: 3050 } } }, fakeHl({ ETH: 3000 }), /kill 3050 is not below the mark 3000/],
      [{ ids: [eth, "nope"], verdicts: { [eth]: take, nope: take } }, fakeHl({ ETH: 3000 }), /not in the signal queue/],
      [{ ids: [eth], verdicts: { [eth]: take } }, fakeHl({}, { down: true }), /no live mark for ETH/],
    ];
    for (const [args, f, msg] of cases) {
      const r = (await ackSignalIds(kv, args, NOW, { fetch: f })) as { status: string; code: string; errors: Array<{ id: string; error: string }> };
      expect([r.status, r.code]).toEqual(["refused", "verdict_refused"]);
      expect(r.errors.map((e) => e.error).join(" ")).toMatch(msg);
    }
    expect((await readQueue(kv)).queue.items[0]!.reviewedAt).toBeNull();
    expect((await readVerdicts(kv)).items).toEqual([]);
    expect(await kv.get(VERDICT_KEY)).toBeNull();
  });

  test("an ack without verdicts reads no mark and writes no verdict document", async () => {
    const kv = new MemoryKv();
    await queued(kv, [event("ETH", S1)]);
    const r = await ackSignalIds(kv, { ids: [sid("ETH", S1)] }, NOW, { fetch: fakeHl({}, { down: true }) });
    expect(r).toMatchObject({ acked: [sid("ETH", S1)] });
    expect((await kv.getVersioned(VERDICT_KEY)).version).toBe(0);
  });

  test("the verdict document is capped: the oldest go first", () => {
    const rec = (i: number): VerdictRecord => ({ id: `s${i}`, coin: "ETH", kind: "move_2sigma", severity: "high", ts: S1, px: null, signalSide: null, verdict: "pass", side: "long", kill: null, target: null, reason: "r", at: new Date(NOW + i).toISOString(), mark: null });
    // Full, newest first: s999 .. s0.
    const doc = { items: Array.from({ length: VERDICTS_MAX }, (_, i) => rec(VERDICTS_MAX - 1 - i)), updatedAt: "x" };
    const r = addVerdicts(doc, [rec(VERDICTS_MAX), rec(3)], "y");
    expect([r.recorded, r.already]).toEqual([[`s${VERDICTS_MAX}`], ["s3"]]);
    expect(r.doc.items.length).toBe(VERDICTS_MAX);
    expect(r.doc.items[0]!.id).toBe(`s${VERDICTS_MAX}`);
    expect(r.doc.items.some((x) => x.id === "s0")).toBe(false);
  });
});

describe("GET /api/v1/verdicts and the operator mirror", () => {
  const NOW = t0 + 80 * H;
  const ENV_KEY = "k".repeat(16) + "0123456789abcdef";

  async function setup() {
    const kv = new MemoryKv();
    const ks = new KeyStore(kv);
    const readKey = (await ks.create("reader", ["journal:read"])).key;
    const ts = new Date(t0).toISOString();
    // ETH: a signal with a take on it; SOL: a signal never answered (raw only); a funding spread (no side).
    await queued(kv, [event("ETH", ts), event("SOL", ts, { facts: { z: 2.5 } }), event("BTC", ts, { kind: "funding_spread", severity: "low" })], 100);
    const f = fakeHl({ ETH: 100 });
    await kv.set(FORCED_KEY, { at: ts, coins: { ETH: flowAt("ETH", t0) } });
    await ackSignalIds(kv, { ids: [sid("ETH", ts)], verdicts: { [sid("ETH", ts)]: { verdict: "take", side: "long", kill: 95, target: 110, reason: "flush", p_target: 0.6 } } }, t0, { fetch: f });
    const candles = async (coin: string) => (coin === "BTC" ? btc : coin === "ETH" ? eth : flat(100));
    const app = createApp({ env: { THESIS_AGENT_KEY: ENV_KEY }, journal: new Journal(kv), readRegimeFn: async (_e, now) => ({ at: now, m: null, error: null }), agent: { editor: null, now: () => NOW, fetch: f }, verdictCandles: candles });
    const call = (path: string, key?: string, init: { method?: string; json?: unknown } = {}) =>
      app(new Request(`https://desk.example${path}`, { method: init.method ?? "GET", headers: key ? { authorization: `Bearer ${key}` } : {}, body: init.json === undefined ? undefined : JSON.stringify(init.json) }));
    return { kv, call, readKey, candles };
  }

  test("graded: per verdict and per kind, the take's first touch, raw signals graded on their own side", async () => {
    const { kv, candles } = await setup();
    const r = await gradedVerdicts(kv, { graded: "1", days: "30" }, { now: NOW, candles });
    expect(r.verdicts!.map((x) => [x.coin, x.verdict, x.grade?.touch?.first])).toEqual([["ETH", "take", "target"]]);
    expect(r.signals!.map((x) => [x.coin, x.kind, x.side, x.verdict, round(x.grade?.horizons[0]!.ret)])).toEqual([
      ["BTC", "funding_spread", null, null, null],
      ["ETH", "move_2sigma", "long", "take", 0.04],
      ["SOL", "move_2sigma", "short", null, -0],
    ]);
    const take = r.summary!.byVerdict.find((x) => x.group === "take")!;
    expect([take.n, take.graded, take.touch]).toEqual([1, 1, { kill: 0, target: 1, none: 0, open: 0 }]);
    expect(r.summary!.byKind.map((x) => [x.group, x.n, x.graded])).toEqual([["move_2sigma", 2, 2], ["funding_spread", 1, 0]]);
  });

  test("a tsk_ read key and the desk's session read it (brief leaves out the lists); THESIS_AGENT_KEY may not", async () => {
    const { call, readKey } = await setup();
    let r = await call("/api/v1/verdicts?graded=1&brief=1", readKey);
    expect(r.status).toBe(200);
    const body = await r.json();
    expect([body.verdicts, body.signals, body.counts]).toEqual([undefined, undefined, { verdicts: 1, signals: 3 }]);
    expect(body.summary.byVerdict.map((x: { group: string }) => x.group)).toEqual(["take", "watch", "pass"]);
    r = await call("/api/server?__path=/api/verdicts&graded=1");
    expect([r.status, (await r.json()).verdicts.length]).toEqual([200, 1]);
    r = await call("/api/verdicts");
    expect((await r.json()).summary).toBeUndefined(); // not graded: no candles read
    r = await call("/api/v1/verdicts", ENV_KEY);
    expect([r.status, (await r.json()).code]).toEqual([403, "thesis_key_scope"]);
  });

  test("calibration and the trapped-side map: the desk's session and a read key; THESIS_AGENT_KEY may not", async () => {
    const { call, readKey } = await setup();
    let r = await call("/api/calibration");
    let body = await r.json();
    expect([r.status, body.windows.map((w: { days: number }) => w.days), body.excluded.noP]).toEqual([200, [30, 90], 0]); // every take and watch carries p_target now
    r = await call("/api/v1/calibration", readKey);
    expect(r.status).toBe(200);
    r = await call("/api/v1/calibration", ENV_KEY);
    expect([r.status, (await r.json()).code]).toEqual([403, "thesis_key_scope"]);
    r = await call("/api/forced");
    body = await r.json();
    expect([r.status, Object.keys(body.coins), body.coins.ETH.crowdingSrc[0].venue]).toEqual([200, ["ETH"], "hyperliquid"]);
  });

  test("THESIS_AGENT_KEY writes verdicts only through the ack: 422 with nothing acked on a wrong-side kill, 200 once right; the desk's ack too", async () => {
    const { call } = await setup();
    const post = (path: string, json: unknown, key?: string) => call(path, key, { method: "POST", json });
    const sol = sid("SOL", new Date(t0).toISOString());
    const v = { verdict: "watch", side: "short", kill: 99, reason: "no cause found yet", p_target: 0.3 }; // the fake Hyperliquid quotes ETH only
    let r = await post("/api/v1/signals/ack", { ids: [sol], verdicts: { [sol]: v } }, ENV_KEY);
    expect([r.status, (await r.json()).errors[0].error]).toEqual([422, "no live mark for SOL to check the levels against; retry in a minute"]);
    r = await post("/api/signals/ack", { ids: [sol], verdicts: { [sol]: { ...v, bogus: 1 } } });
    expect([r.status, (await r.json()).error]).toEqual([400, `verdicts.${sol}.bogus: unknown field`]);
    r = await post("/api/signals/ack", { ids: [sol], verdicts: { [sol]: { ...v, verdict: "pass", kill: undefined, p_target: undefined } } });
    expect([r.status, (await r.json()).verdicts]).toEqual([200, { recorded: [sol], already: [] }]);
  });
});

function round(x: number | null | undefined): number | null {
  return x == null ? null : Math.round(x * 1e4) / 1e4;
}

describe("the watch and scan images install no packages", () => {
  // deploy/watch.Dockerfile and deploy/scan.Dockerfile copy src/ with no install step, so nothing they load may import a
  // package (zod lives in src/verdicts/ack.ts and record.ts, which only the API loads).
  function packagesOf(entry: string): string[] {
    const seen = new Set<string>();
    const pkgs = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = readFileSync(file, "utf8");
      for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)(\s+type\b)?[^;]*?from\s*["']([^"']+)["']/g)) {
        if (m[1]) continue; // type-only: erased
        const spec = m[2]!;
        if (spec.startsWith(".")) walk(resolve(dirname(file), spec));
        else if (!spec.startsWith("node:") && !spec.startsWith("bun:")) pkgs.add(spec);
      }
    };
    walk(resolve(entry));
    return [...pkgs];
  }
  test("src/watch-cli.ts and src/scheduler.ts", () => {
    expect(packagesOf("src/watch-cli.ts")).toEqual([]);
    expect(packagesOf("src/scheduler.ts")).toEqual([]);
    expect(packagesOf("src/journal/app.ts")).toContain("zod"); // the walk does see packages
  });
});

describe("the off-server history behind the verdict views", () => {
  const NOW = t0 + 80 * H;
  const withHistory = () => {
    const t = fakeTurso();
    const h = new TursoHistory("libsql://db-org.turso.io", "tok", 90 * 86_400_000, t.client, () => {});
    resetHistory(h);
    return { t, h };
  };
  afterEach(() => resetHistory());

  test("an ack writes the full record to the history, crowd readings included, while the document stays slim", async () => {
    const { h } = withHistory();
    const kv = new MemoryKv();
    const ts = new Date(t0).toISOString();
    await queued(kv, [event("ETH", ts)], 100);
    await kv.set(FORCED_KEY, { at: ts, coins: { ETH: flowAt("ETH", t0) } });
    await ackSignalIds(kv, { ids: [sid("ETH", ts)], verdicts: { [sid("ETH", ts)]: { verdict: "watch", side: "long", kill: 95, target: 110, reason: "flush", p_target: 0.6 } } }, t0, { fetch: fakeHl({ ETH: 100 }) });
    const stored = (await readVerdicts(kv)).items[0]!;
    expect([stored.crowdStored, stored.crowd?.src.length]).toEqual([true, 0]);
    const [row] = (await h.verdictsSince(0)) as VerdictRecord[];
    expect(row!.id).toBe(sid("ETH", ts));
    expect(row!.crowdStored).toBeUndefined();
    expect(row!.crowd!.src.length).toBeGreaterThan(0);
    expect(row!.crowd!.src[0]).toMatchObject({ venue: "hyperliquid" });
  });

  test("signals the queue let go still count, from the history's signal rows; the live queue wins per id", async () => {
    const { h } = withHistory();
    const kv = new MemoryKv();
    const ts = new Date(t0).toISOString();
    // SOL is still in the live queue (and in the history with an older copy); ETH and BTC only in the history.
    await queued(kv, [event("SOL", ts, { facts: { z: 2.5 } })], 100);
    const solId = sid("SOL", ts);
    await h.signals([
      { id: solId, ts, coin: "SOL", kind: "move_2sigma", severity: "low", side: "long", px: 1, text: "stale copy", facts: null },
      { id: sid("ETH", ts), ts, coin: "ETH", kind: "move_2sigma", severity: "high", side: "long", px: 100, text: "ETH 2σ", facts: { z: -3 } },
      { id: "desk-ev", ts, coin: "", kind: "sector_stage", severity: "low", side: null, px: null, text: "desk", facts: null },
      { id: "too-old", ts: new Date(NOW - 40 * 86_400_000).toISOString(), coin: "ETH", kind: "move_2sigma", severity: "high", side: "long", px: 100, text: "old", facts: null },
    ]);
    const candles = async (coin: string) => (coin === "BTC" ? btc : coin === "ETH" ? eth : flat(100));
    const r = await gradedVerdicts(kv, { graded: "1", days: "30" }, { now: NOW, candles });
    expect(r.signals!.map((x) => [x.coin, x.severity, x.side, x.px])).toEqual([
      ["ETH", "high", "long", 100],
      ["SOL", "high", "short", 100],
    ]);
    expect(round(r.signals![0]!.grade?.horizons[0]!.ret)).toBe(0.04);
    expect(r.summary!.byKind.map((x) => [x.group, x.n, x.graded])).toEqual([["move_2sigma", 2, 2]]);
  });
});
