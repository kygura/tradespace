// Running algos: the pure plans, the volume schedule, and the whole path (tool, engine, runner, gateway) on paper.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proprLadder } from "../src/core/ladder.ts";
import { createApp } from "../src/journal/app.ts";
import { AgentJournal } from "../src/core/journal.ts";
import { KeyStore } from "../src/core/auth.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { algoPass } from "../src/algo/pass.ts";
import { SWEEP_CAP_PCT, accrue, dueShare, slotMs, step, sweepMs, type AlgoSpec, type Look, type Progress } from "../src/algo/plan.ts";
import { roomFor, tickAlgos, withoutOwn } from "../src/algo/run.ts";
import { ACTIVE_KEY, withAlgos, type Algo } from "../src/algo/store.ts";
import { keyGate, keyResults, withBudget } from "../src/agent/key-limits.ts";
import { readQueue } from "../src/watch/queue.ts";
import { paperCtx } from "../src/paper/index.ts";
import { slotOf, volumeWeights } from "../src/algo/volume.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 18, 10, 0);
const prog = (spec: AlgoSpec, o: Partial<Progress> = {}): Progress => ({ id: "al_1", spec, buy: true, qty: 1, filled: 0, startedAt: 0, sweeps: 0, issued: 0, owed: 0, owedBefore: 0, ...o });
const look = (o: Partial<Look> = {}): Look => ({ now: 0, bid: 99.99, ask: 100.01, szDecimals: 4, minUsd: 0.05, resting: null, ...o });

describe("plans", () => {
  test("twap: equal parts against a cumulative target, a missed one rolls on, all of it due at the end", () => {
    const s: AlgoSpec = { type: "twap", minutes: 5 };
    expect(step(prog(s), look()).take).toMatchObject({ qty: 0.1, times: 1 });
    expect(step(prog(s, { filled: 0.1 }), look({ now: 29_000 })).take).toBeUndefined();
    expect(step(prog(s, { filled: 0.1 }), look({ now: 90_000 })).take!.qty).toBeCloseTo(0.3, 6);
    expect(step(prog(s, { filled: 0.5 }), look({ now: 5 * MIN })).take!.qty).toBeCloseTo(0.5, 6);
    expect(step(prog(s, { filled: 1 }), look({ now: 1 })).done).toBe("filled");
    expect(step(prog(s, { filled: 0.5 }), look({ now: 8 * MIN })).done).toBe("time is up");
  });
  test("randomized slots stay in order, within a fifth, and are the same after a restart", () => {
    const s: AlgoSpec = { type: "twap", minutes: 60, randomize: true };
    let last = 0;
    for (let k = 0; k < 120; k++) {
      const due = dueShare(s, "seed", k * 30_000 + 15_000);
      expect(due).toBe(dueShare(s, "seed", k * 30_000 + 15_000));
      expect((due - last) * 120).toBeGreaterThan(0.79);
      expect((due - last) * 120).toBeLessThan(1.21);
      last = due;
    }
    expect(last).toBe(1);
  });
  test("a market clip is capped near the touch and never past the limit; past it, it waits", () => {
    const s: AlgoSpec = { type: "twap", minutes: 5 };
    expect(step(prog(s), look()).take!.px).toBeLessThanOrEqual(100.01 * (1 + SWEEP_CAP_PCT / 100));
    expect(step(prog({ ...s, limit: 100.1 }), look()).take!.px).toBe(100.1);
    expect(step(prog({ ...s, limit: 99 }), look())).toMatchObject({ note: "paused: the price is past the limit" });
    expect(step(prog({ ...s, limit: 100.5 }, { buy: false }), look()).take).toBeUndefined();
  });
  test("chase_twap: rests at the touch, then sweeps only what the last interval missed", () => {
    const s: AlgoSpec = { type: "chase_twap", minutes: 5 };
    expect(step(prog(s), look()).rest).toEqual({ qty: 0.1, px: 99.99, tif: "GTX" });
    expect(step(prog(s), look({ now: 30_000 })).take!.qty).toBeCloseTo(0.1, 6);
    expect(step(prog(s, { sweeps: 1 }), look({ now: 31_000 })).rest!.qty).toBeCloseTo(0.2, 6);
    expect([sweepMs({ type: "chase_twap", minutes: 30 }), sweepMs({ type: "chase_twap", minutes: 180 }), sweepMs({ type: "chase_twap", minutes: 1440 }), slotMs({ type: "twap", minutes: 1440 })]).toEqual([30_000, 60_000, 6 * MIN, 6 * MIN]);
  });
  test("chase: one tick ahead, joins a one-tick spread, only moves toward the market, stops at the limit", () => {
    const s: AlgoSpec = { type: "chase" };
    expect(step(prog(s), look({ bid: 99, ask: 101 })).rest!.px).toBe(99.01);
    expect(step(prog(s), look({ bid: 99.98, ask: 99.99 })).rest!.px).toBe(99.98);
    // Its own order is the touch: it does not outbid itself. The market falls: it stays.
    expect(step(prog(s), look({ bid: 99.01, ask: 101, resting: { px: 99.01, left: 1 } })).rest!.px).toBe(99.01);
    expect(step(prog(s), look({ bid: 98, ask: 100, resting: { px: 99.01, left: 1 } })).rest!.px).toBe(99.01);
    expect(step(prog({ ...s, limit: 99.5 }), look({ bid: 99.6, ask: 101 })).done).toBe("the market passed the limit");
    expect(step(prog(s, { buy: false }), look({ bid: 99, ask: 101 })).rest!.px).toBe(100.99);
  });
  test("iceberg shows one clip; swarm sends a few, each once", () => {
    const ice: AlgoSpec = { type: "iceberg", clips: 10, limit: 99 };
    expect(step(prog(ice), look()).rest).toEqual({ qty: 0.1, px: 99, tif: "GTC" });
    expect(step(prog(ice, { filled: 0.95 }), look()).rest!.qty).toBeCloseTo(0.05, 6);
    const sw: AlgoSpec = { type: "swarm", clips: 100, aggression: 3 };
    expect(step(prog(sw), look()).take).toMatchObject({ qty: 0.01, times: 5 });
    expect(step(prog(sw, { issued: 98 }), look()).take!.times).toBe(2);
    expect(step(prog(sw, { issued: 100, filled: 0.7 }), look()).done).toBe("every clip was sent");
  });
  test("pov: a share of the volume inside the limit, an old backlog is dropped, no last sweep", () => {
    const p = prog({ type: "pov", rate: 10 }, { qty: 1000 });
    expect(accrue(p, { h: 101, l: 99, v: 50 }, 0.001)).toBeCloseTo(5, 6);
    expect(accrue({ ...p, spec: { ...p.spec, limit: 100 } }, { h: 101, l: 99, v: 50 }, 0.001)).toBeCloseTo(2.5, 6);
    expect(accrue({ ...p, owed: 500 }, { h: 101, l: 99, v: 50 }, 0.001)).toBeCloseTo(10, 6);
    expect(step(prog({ type: "pov", rate: 10, minutes: 60 }, { owed: 0.5 }), look({ now: 60 * MIN })).done).toBe("time is up");
  });
  test("a part too small to send is carried, and the last one takes the rest", () => {
    const s: AlgoSpec = { type: "twap", minutes: 5 };
    expect(step(prog(s), look({ minUsd: 25 })).note).toBe("on schedule");
    expect(step(prog(s), look({ minUsd: 25, now: 61_000 })).take!.qty).toBeCloseTo(0.3, 6);
    expect(step(prog(s, { filled: 0.65 }), look({ minUsd: 11, now: 4 * MIN })).take!.qty).toBeCloseTo(0.35, 6);
    expect(step(prog(s, { filled: 0.8 }), look({ minUsd: 11, now: 5 * MIN })).take!.qty).toBeCloseTo(0.2, 6);
  });
});

describe("volume by time of day", () => {
  const bars = (weeks: number, end: number, v: (t: number) => number) => Array.from({ length: weeks * 7 * 48 }, (_, i) => end - (i + 1) * 30 * MIN).reverse().map((t) => ({ t, o: 1, h: 1, l: 1, c: 1, v: v(t) }));
  test("New York half hours, the day turning at 8 PM", () => {
    // 01:00 UTC on Saturday is 8 PM on Friday in New York: Saturday's day has begun.
    expect(slotOf(Date.UTC(2026, 10, 21, 1, 0))).toEqual({ day: "sat", slot: 40 });
    expect(slotOf(Date.UTC(2026, 10, 21, 0, 30))).toEqual({ day: "week", slot: 39 });
  });
  test("follows the usual volume, floors a dead hour, sums to 1, and needs a week", () => {
    const busy = (t: number) => (slotOf(t).slot === 20 ? 1000 : slotOf(t).slot === 21 ? 0 : 100);
    const start = Date.UTC(2026, 10, 18, 15, 0);
    const w = volumeWeights(bars(8, start, busy), start, 180);
    expect(w).toHaveLength(6);
    expect(w.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
    expect(w[0]! / w[2]!).toBeCloseTo(10, 6);
    expect(w[1]!).toBeGreaterThan(0);
    expect(() => volumeWeights(bars(1, start, busy).slice(200), start, 180)).toThrow(/a week/);
  });
});

describe("what an algo counts for", () => {
  const a = { id: "al_1", accountId: "A", coin: "BTC", side: "long", reduce: false, status: "running", qty: 1, filled: 0.4, cost: 40, live: [], lastFillAt: T0, decision: { qty: 1, riskUsd: 100, stop: 90 } } as unknown as Algo;
  const s = { id: "A", positions: [{ coin: "BTC", side: "long", qty: 0.4 }], working: ["BTC"], resting: [], pendingEntries: 0, pendingRiskUsd: 0, entriesToday: 1 } as never;
  test("its unsent part is pending risk for every other entry; one waiting on a trigger is not", () => {
    expect(withAlgos(s, [a])).toMatchObject({ pendingRiskUsd: 60, working: ["BTC"], entriesToday: 1 });
    expect(withAlgos(s, [a], "al_1")).toBe(s);
    expect(withAlgos(s, [{ ...a, status: "waiting" }])).toBe(s);
  });
  test("judging the whole again leaves its own position and entry out", () => {
    const mine = { ...a, orderedAt: T0, firstFillAt: T0 };
    expect(withoutOwn(s, mine, T0)).toMatchObject({ positions: [], entriesToday: 0 });
    // Someone else's order on the coin still counts, and so does an entry it never made.
    expect(withoutOwn(s, mine, T0)).toMatchObject({ working: ["BTC"] });
    expect(withoutOwn(s, { ...a, filled: 0 }, T0)).toMatchObject({ entriesToday: 1 });
  });
  test("room: the risk allowed less the risk held, under the notional ceiling", () => {
    const x = { qty: 10, filled: 0, cost: 0 };
    expect(roomFor(x, { riskUsd: 50, stop: 90, ceilingUsd: null }, "long", 100)).toBe(5);
    expect(roomFor({ qty: 10, filled: 2, cost: 200 }, { riskUsd: 50, stop: 90, ceilingUsd: null }, "long", 100)).toBe(3);
    expect(roomFor({ qty: 10, filled: 2, cost: 200 }, { riskUsd: 50, stop: 90, ceilingUsd: 300 }, "long", 100)).toBe(1);
    expect(roomFor(x, { riskUsd: 50, stop: 90, ceilingUsd: null }, "long", 89)).toBe(0);
  });
});

// ---------- the whole path, on paper ----------

function market() {
  const st = { now: T0, mid: 90_000, bars: [] as Array<{ t: number; o: number; h: number; l: number; c: number; v: number }>, vol: 1, real: [] as string[] };
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const ok = (x: unknown) => new Response(JSON.stringify(x), { headers: { "content-type": "application/json" } });
    if (url.endsWith("/leverage-limits/effective")) return ok({ defaultMax: 2, overrides: { BTC: 5 } });
    if (!url.includes("hyperliquid")) {
      st.real.push(url);
      return new Response("{}", { status: 500 });
    }
    const b = JSON.parse(String(init?.body)) as { type: string; req?: { interval: string; startTime: number } };
    if (b.type === "l2Book") return ok({ levels: [[{ px: String(st.mid - 5), sz: "50" }], [{ px: String(st.mid + 5), sz: "50" }]] });
    if (b.type === "allMids") return ok({ BTC: String(st.mid) });
    if (b.type === "candleSnapshot") {
      const step = b.req!.interval === "30m" ? 30 * MIN : 60 * MIN;
      if (b.req!.interval !== "1m") return ok(Array.from({ length: step === 30 * MIN ? 2688 : 60 }, (_, i) => ({ t: Math.floor(st.now / step) * step - i * step, o: "90000", h: "90090", l: "89910", c: "90000", v: "10" })).reverse());
      const rows = [...st.bars, { t: Math.floor(st.now / MIN) * MIN, o: st.mid, h: st.mid, l: st.mid, c: st.mid, v: st.vol }].filter((x) => x.t >= b.req!.startTime - MIN && x.t <= st.now);
      return ok(rows.map((x) => ({ t: x.t, o: String(x.o), h: String(x.h), l: String(x.l), c: String(x.c), v: String(x.v) })));
    }
    return ok([{ universe: [{ name: "BTC", maxLeverage: 40, szDecimals: 5 }] }, [{ markPx: String(st.mid), oraclePx: String(st.mid), funding: "0", openInterest: "1", dayNtlVlm: "1", prevDayPx: String(st.mid) }]]);
  }) as typeof fetch;
  return { st, f };
}

async function desk(env: Record<string, string | undefined> = {}) {
  const m = market();
  const kv = new MemoryKv();
  const e = { APP_PASSWORD: "pw", ...env };
  const made = await new KeyStore(kv).create("trader", ["trade:read", "trade:execute"]);
  const app = createApp({ env: e, journal: new Journal(kv), readRegimeFn: async (_e, now) => ({ at: now, m: null, error: null }), agent: { editor: null, fetch: m.f, now: () => m.st.now } });
  const call = async (method: string, path: string, json?: unknown) => {
    const [p, q] = path.split("?");
    const r = await app(new Request(`https://desk.example/api/server?__path=/api/v1/propr/${p}${q ? `&${q}` : ""}`, { method, headers: { authorization: `Bearer ${made.key}`, ...(json ? { "content-type": "application/json" } : {}) }, ...(json ? { body: JSON.stringify(json) } : {}) }));
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const logs: string[] = [];
  const pass = () => algoPass({ env: e, kv, journal: new AgentJournal(kv, null), fetch: m.f, now: () => m.st.now, caller: { keyId: "system", name: "algos" } }, (x) => logs.push(x)).catch((x) => void logs.push(String(x)));
  await pass();
  /** Run the loop for `ms`, one pass every `every`; `each` runs before a pass. */
  const run = async (ms: number, every = 10_000, each?: () => void) => {
    for (const end = m.st.now + ms; m.st.now < end; ) {
      const t = Math.floor(m.st.now / MIN);
      m.st.now += every;
      if (Math.floor(m.st.now / MIN) !== t && !m.st.bars.some((b) => b.t === t * MIN)) m.st.bars.push({ t: t * MIN, o: m.st.mid, h: m.st.mid, l: m.st.mid, c: m.st.mid, v: m.st.vol });
      each?.();
      await pass();
    }
  };
  /** The minute the clock is in trades through this range, and the clock moves past it. */
  const bar = (h: number, l: number, c = m.st.mid) => {
    const t = Math.floor(m.st.now / MIN) * MIN + MIN;
    m.st.bars.push({ t, o: m.st.mid, h, l, c, v: m.st.vol });
    m.st.mid = c;
    m.st.now = t + MIN + 5_000;
  };
  const algo = async (id: string) => {
    const r = (await call("GET", `algos?account=paper&id=${id}`)).body;
    return (r.active[0] ?? r.ended[0]) as Record<string, any>;
  };
  const start = async (x: Record<string, unknown>) => {
    const r = await call("POST", "algos", { ...BUY, dry_run: false, ...x });
    expect(r.body).toMatchObject({ status: "placed", paper: true });
    return r.body.accounts[0].algo_id as string;
  };
  const position = async () => (await call("GET", "positions?account=paper")).body.positions as Array<Record<string, any>>;
  const orders = async () => (await call("GET", "orders?account=paper")).body.orders as Array<Record<string, any>>;
  return { ...m, kv, call, pass, run, bar, algo, start, position, orders, logs, key: made };
}
const BUY = { symbol: "BTC", side: "long", risk_pct: 0.4, stop: 88_000, targets: [96_000], leverage: 3, reason: "test", accounts: ["paper"] };
const EXIT = { symbol: "BTC", account: "paper", reduce_only: true, dry_run: false };
const covered = (os: Array<Record<string, any>>) => os.filter((o) => String(o.type).startsWith("stop")).reduce((t, o) => t + Number(o.qty ?? o.quantity), 0);

describe("the releases in radar/events.json", () => {
  test("reach the blackout of a new ladder and of an algo's next clip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "events-"));
    const env = { RADAR_CONTROL_DIR: dir };
    const d = await desk(env);
    const c = paperCtx({ env, kv: d.kv, journal: new AgentJournal(d.kv, null), fetch: d.f, now: () => d.st.now, caller: { keyId: "t", name: "t" } });
    const strict = { ...c, accounts: async () => { const r = await c.accounts!(); return { ...r, accounts: r.accounts.map((a) => ({ ...a, policy: { ...a.policy, eventBlackout: true } })) }; } };
    const id = await d.start({ type: "twap", minutes: 5 });
    writeFileSync(join(dir, "events.json"), JSON.stringify({ events: [{ id: "ecb-x", name: "ECB test", kind: "ecb", at: new Date(T0 + 10 * MIN).toISOString(), impact: "high" }] }));
    await tickAlgos(strict, { auditKv: d.kv });
    expect((await d.algo(id)).note).toContain("ECB test");
    const { accounts: _a, ...one } = BUY;
    expect(JSON.stringify(await proprLadder(strict, { ...one, range_low: 89_000, range_high: 89_000, orders: 1, dry_run: true }))).toContain("ECB test");
  });
});

describe("entries on paper", () => {
  test("twap: the preview starts nothing; live, it buys the whole in parts, one stop and the targets at the end, and one entry of the day", async () => {
    const x = await desk({ TRADING_ENABLED: "false" });
    const pre = await x.call("POST", "algos", { ...BUY, type: "twap", minutes: 5 });
    expect(pre.body.status).toBe("dry_run");
    expect(await x.kv.get(`paper:${ACTIVE_KEY}`)).toBeNull();
    const id = await x.start({ type: "twap", minutes: 5 });
    await x.run(MIN);
    const mid = await x.algo(id);
    expect(mid.status).toBe("running");
    expect(mid.filled_pct).toBeGreaterThan(15);
    expect(mid.filled_pct).toBeLessThan(35);
    expect(covered(await x.orders())).toBeCloseTo(mid.filled, 5);
    await x.run(5 * MIN);
    const end = await x.algo(id);
    expect(end).toMatchObject({ status: "filled" });
    const [p] = await x.position();
    expect(Number(p!.qty)).toBeCloseTo(end.filled, 5);
    const os = await x.orders();
    expect(os.map((o) => o.type).sort()).toEqual(["stop_market", "take_profit_market"]);
    expect(covered(os)).toBeCloseTo(end.filled, 5);
    // Never more than the whole was allowed to lose.
    expect(end.filled * (end.average_price - 88_000)).toBeLessThanOrEqual(end.risk_usd * 1.01);
    const acct = (await x.call("GET", "account?account=paper")).body;
    expect(acct.entries_today ?? 1).toBe(1);
    expect(x.st.real).toEqual([]);
    const log = ((await x.kv.list("agent:audit", 100)) as Array<{ tool: string; via: string; ok: boolean }>).filter((r) => r.tool === "algo_clip");
    expect(log.length).toBe(end.orders_sent);
    expect(log.every((r) => r.via === "algo" && r.ok)).toBe(true);
  });
  test("a second entry on the coin is refused while one runs, and no order goes out twice when two runners overlap", async () => {
    const x = await desk();
    const id = await x.start({ type: "twap", minutes: 10 });
    expect((await x.call("POST", "algos", { ...BUY, type: "twap", minutes: 10, dry_run: false })).body.reasons.join()).toMatch(/same_coin|already runs/);
    await Promise.all([x.pass(), x.pass()]);
    await x.run(2 * MIN);
    const a = await x.algo(id);
    const [p] = await x.position();
    expect(Number(p!.qty)).toBeCloseTo(a.filled, 5);
    expect(a.filled_pct).toBeLessThan(35);
  });
  test("a restart between the send and the save finds the order by its id instead of sending it again", async () => {
    const x = await desk();
    const id = await x.start({ type: "twap", minutes: 10 });
    const set = x.kv.setIfVersion.bind(x.kv);
    // Everything after the clip was stored is lost, as if the process died with the order out.
    let dead = false;
    x.kv.setIfVersion = async (k, v, val) => {
      if (dead && k === `paper:${ACTIVE_KEY}`) throw new Error("died");
      const ok = await set(k, v, val);
      if (k === `paper:${ACTIVE_KEY}` && (val as Record<string, Algo>)[id]?.live.length) dead = true;
      return ok;
    };
    await x.pass();
    expect(dead).toBe(true);
    x.kv.setIfVersion = set;
    x.st.now += 5_000;
    await x.pass();
    const a = await x.algo(id);
    expect(a.orders_sent).toBe(1);
    const [p] = await x.position();
    if (p) expect(Number(p.qty)).toBeCloseTo(a.filled, 5);
    await x.run(10 * MIN);
    expect((await x.algo(id)).status).toBe("filled");
  });
  test("chase_twap rests post-only, sweeps the misses, ends on time", async () => {
    const x = await desk();
    const id = await x.start({ type: "chase_twap", minutes: 5 });
    await x.pass();
    expect((await x.algo(id)).resting[0]).toMatchObject({ price: 89_995 });
    await x.run(6 * MIN, 5_000);
    expect(await x.algo(id)).toMatchObject({ status: "filled" });
    expect(covered(await x.orders())).toBeCloseTo((await x.algo(id)).filled, 5);
  });
  test("vwap and pov run on the volume", async () => {
    const x = await desk();
    const v = await x.start({ type: "vwap", minutes: 180 });
    await x.run(60 * MIN, 60_000);
    const a = await x.algo(v);
    expect(a.filled_pct).toBeGreaterThan(28);
    expect(a.filled_pct).toBeLessThan(39);
    const y = await desk();
    y.st.vol = 0.01;
    const p = await y.start({ type: "pov", rate: 10, minutes: 30 });
    await y.run(10 * MIN);
    const b = await y.algo(p);
    // 10% of 0.01 a minute for about ten minutes.
    expect(b.filled).toBeGreaterThan(0.005);
    expect(b.filled).toBeLessThan(0.011);
  }, 20_000);
  test("chase follows the market up to the limit and no further", async () => {
    const x = await desk();
    const id = await x.start({ type: "chase", limit: 90_100 });
    await x.pass();
    const first = (await x.algo(id)).resting[0].price;
    expect(first).toBe(89_996);
    x.st.mid = 90_050;
    x.st.now += 10_000;
    await x.pass();
    expect((await x.algo(id)).resting[0].price).toBe(90_046);
    x.st.mid = 90_300;
    x.st.now += 10_000;
    await x.pass();
    expect(await x.algo(id)).toMatchObject({ status: "ended", note: "the market passed the limit", filled: 0 });
    expect(await x.orders()).toEqual([]);
  });
  test("iceberg refills after each fill; swarm sends every clip once", async () => {
    const x = await desk();
    const id = await x.start({ type: "iceberg", clips: 10, limit: 89_900 });
    await x.pass();
    const one = (await x.algo(id)).resting[0];
    for (let i = 0; i < 3; i++) {
      x.bar(90_010, 89_800, 90_000);
      await x.pass();
    }
    const a = await x.algo(id);
    expect(a.filled).toBeCloseTo(one.quantity * 3, 4);
    expect(a.resting).toHaveLength(1);
    const y = await desk();
    const s = await y.start({ type: "swarm", clips: 8, aggression: 3 });
    await y.run(MIN);
    expect(await y.algo(s)).toMatchObject({ orders_sent: 8 });
    expect((await y.algo(s)).filled_pct).toBeGreaterThan(98);
  });
  test("a trigger starts it when the price gets there", async () => {
    const x = await desk();
    const id = await x.start({ type: "market", trigger_price: 90_500 });
    await x.run(MIN);
    expect(await x.algo(id)).toMatchObject({ status: "waiting", orders_sent: 0 });
    x.st.mid = 90_510;
    await x.run(4 * MIN);
    // Filled at the ask, a little past the price it was sized at: the last sliver is left, not bought over the risk cap.
    const a = await x.algo(id);
    expect(a).toMatchObject({ status: "ended" });
    expect(a.filled_pct).toBeGreaterThan(98);
    expect(a.filled * (a.average_price - 88_000)).toBeLessThanOrEqual(a.risk_usd);
    expect(await x.position()).toHaveLength(1);
  });
  test("its stop hit: it ends and never buys back; paused: nothing rests and the clock stops", async () => {
    const x = await desk();
    const id = await x.start({ type: "twap", minutes: 20 });
    await x.run(2 * MIN);
    x.bar(90_000, 87_000, 87_500);
    await x.run(MIN);
    expect((await x.algo(id)).status).toBe("ended");
    expect(await x.position()).toEqual([]);

    const y = await desk();
    const p = await y.start({ type: "chase_twap", minutes: 20 });
    await y.pass();
    expect((await y.call("POST", `algos/${p}/pause`)).body).toMatchObject({ status: "asked", paper: true });
    await y.run(10 * MIN);
    const held = await y.algo(p);
    expect(held).toMatchObject({ status: "paused" });
    expect(held.resting).toBeUndefined();
    await y.call("POST", `algos/${p}/resume`);
    await y.run(20_000);
    expect((await y.algo(p)).filled_pct).toBeLessThan(15);
  });
  test("the kill switch holds every clip and takes the resting one off", async () => {
    const x = await desk();
    const id = await x.start({ type: "chase", limit: 91_000 });
    await x.pass();
    expect(await x.orders()).not.toEqual([]);
    await x.kv.set("desk:settings", { settings: { paused: true } });
    await x.run(30_000);
    const a = await x.algo(id);
    expect(a.note).toMatch(/kill switch/);
    expect(await x.orders()).toEqual([]);
  });
  test("close by hand stops the algo first; cancel leaves it running unless told", async () => {
    const x = await desk();
    const id = await x.start({ type: "chase", limit: 91_000 });
    await x.pass();
    const c = (await x.call("POST", "cancel", { account: "paper", symbol: "BTC", dry_run: false })).body;
    expect(c).toMatchObject({ algos_running: [id], cancelled: [] });
    expect((await x.algo(id)).resting).toHaveLength(1);
    expect((await x.call("POST", "cancel", { account: "paper", symbol: "BTC", algos: true, dry_run: false })).body.algos_stopped).toEqual([id]);
    await x.run(10_000);
    expect(await x.algo(id)).toMatchObject({ status: "cancelled" });
    x.st.now += 20 * MIN;
    await x.pass();
    const two = await x.start({ type: "twap", minutes: 10 });
    await x.run(MIN);
    expect((await x.call("POST", "close", { account: "paper", symbol: "BTC", dry_run: false })).body).toMatchObject({ status: "closed", algos_stopped: [two] });
    await x.run(2 * MIN);
    expect(await x.position()).toEqual([]);
    expect(await x.orders()).toEqual([]);
  });
  test("a revoked key: what it is buying stops, the position keeps its stop, an exit goes on", async () => {
    const x = await desk();
    const id = await x.start({ type: "twap", minutes: 10 });
    await x.run(MIN);
    await new KeyStore(x.kv).revoke(x.key.record.id);
    await x.run(20_000);
    const done = ((await x.kv.list("paper:algo:done", 5)) as Array<Record<string, any>>)[0]!;
    expect(done).toMatchObject({ id, outcome: "cancelled" });
    expect(done.why).toMatch(/revoked/);
  });
  test("a revoked key does not stop an exit it started", async () => {
    const x = await desk();
    await x.call("POST", "order", { ...BUY, type: "market", dry_run: false });
    x.st.now += 10_000;
    await x.pass();
    expect((await x.call("POST", "algos", { ...EXIT, type: "twap", minutes: 2 })).body.status).toBe("started");
    await new KeyStore(x.kv).revoke(x.key.record.id);
    await x.run(4 * MIN);
    expect((await x.kv.list("paper:algo:done", 5))[0]).toMatchObject({ outcome: "filled" });
  });
  const LAST = new Date(T0).toISOString().slice(0, 10);
  const unreadable = (kv: MemoryKv) => {
    const get = kv.get.bind(kv);
    kv.get = (async (k: string) => { if (k === "agent:keys") throw new Error("store down"); return get(k); }) as typeof kv.get;
    return () => void (kv.get = get);
  };
  test("a key past its last day: what it was buying stops, its exit goes on", async () => {
    const x = await desk();
    await new KeyStore(x.kv).setLimits(x.key.record.id, { until: LAST });
    const id = await x.start({ type: "twap", minutes: 10 });
    await x.run(MIN);
    expect((await x.algo(id)).status).toBe("running");
    const held = (await x.position())[0]!;
    x.st.now = Date.parse(LAST) + 86_400_000 + MIN;
    await x.pass();
    expect((await x.kv.list("paper:algo:done", 5))[0]).toMatchObject({ id, outcome: "cancelled", why: `its agent key trader ended on ${LAST}` });
    expect((await x.position())[0]).toMatchObject({ qty: held.qty, stop: held.stop });
    expect((await x.call("POST", "algos", { ...BUY, type: "twap", minutes: 10, dry_run: false })).status).toBe(403);
    expect((await x.call("POST", "algos", { ...EXIT, type: "twap", minutes: 2 })).body.status).toBe("started");
    await x.run(4 * MIN);
    expect(await x.position()).toEqual([]);
  });
  test("keys that can't be read: an entry waits and goes on after, an exit isn't held", async () => {
    const x = await desk();
    const id = await x.start({ type: "twap", minutes: 20 });
    await x.run(MIN);
    const before = (await x.algo(id)).filled;
    const back = unreadable(x.kv);
    await x.run(MIN);
    const a = Object.values(((await x.kv.get(`paper:${ACTIVE_KEY}`)) ?? {}) as Record<string, Algo>).flat()[0];
    expect([a?.filled, a?.note]).toEqual([before, "waiting: the agent keys can't be read"]);
    back();
    await x.run(MIN);
    expect((await x.algo(id)).filled).toBeGreaterThan(before);

    const y = await desk();
    await y.call("POST", "order", { ...BUY, type: "market", dry_run: false });
    y.st.now += 10_000;
    await y.pass();
    await y.call("POST", "algos", { ...EXIT, type: "twap", minutes: 2 });
    unreadable(y.kv);
    await y.run(4 * MIN);
    expect((await y.kv.list("paper:algo:done", 5))[0]).toMatchObject({ outcome: "filled" });
  });
  test("a paused key's algo goes on", async () => {
    const x = await desk();
    const id = await x.start({ type: "twap", minutes: 5 });
    await new KeyStore(x.kv).pause(x.key.record.id, true);
    await x.run(7 * MIN);
    expect((await x.kv.list("paper:algo:done", 5))[0]).toMatchObject({ id, outcome: "filled" });
  });
  test("an algo's many orders are one trade of its key", async () => {
    const x = await desk();
    await x.start({ type: "twap", minutes: 5 });
    await x.run(7 * MIN);
    expect((await keyResults(x.kv))[x.key.record.id]!.paper).toMatchObject({ closed: 0, open: 1, untied: 0 });
    await x.call("POST", "close", { account: "paper", symbol: "BTC", dry_run: false });
    await x.run(2 * MIN);
    expect((await keyResults(x.kv))[x.key.record.id]!.paper).toMatchObject({ closed: 1, open: 0, untied: 0 });
  });
  test("a loss budget: its trades are its own, the loss ends its entries, tells the owner once, and only he starts it again", async () => {
    const x = await desk();
    const { id } = x.key.record, keys = new KeyStore(x.kv);
    await keys.tie(id, "paper");
    const allow = async (lossUsd: number) => keys.setLimits(id, await withBudget(x.kv, id, { lossUsd }, x.st.now));
    const order = () => x.call("POST", "order", { ...BUY, type: "market", dry_run: false });
    const buy = async () => {
      // Past the venue's own slot, so that it is a new trade.
      x.st.now += 15 * MIN;
      await x.pass();
      return order();
    };
    const of = async () => (await keyResults(x.kv))[id]!;
    const said = async () => (await readQueue(x.kv)).queue.items.filter((q) => q.id.startsWith("agent-budget-"));
    await allow(20);
    expect((await buy()).body.status).toBe("placed");
    x.st.now += MIN;
    await x.pass();
    expect((await of()).paper).toMatchObject({ closed: 0, open: 1, untied: 0 });
    // The price goes through its stop.
    x.bar(90_000, 87_000, 90_000);
    await x.run(3 * MIN);
    const r = await of();
    expect(r.paper).toMatchObject({ closed: 1, open: 0, untied: 0 });
    expect(r.real).toBeUndefined();
    const { book } = await paperCtx({ env: {}, kv: x.kv, journal: new AgentJournal(x.kv, null), fetch: x.f, now: () => x.st.now, caller: { keyId: "system", name: "t" } }).venue.read();
    expect(r.paper!.net).toBeCloseTo(book.cash - book.start, 2);
    expect(r.lost).toBeCloseTo(-r.paper!.net, 4);
    expect(r.lost).toBeGreaterThan(20);
    const no = await buy();
    expect([no.status, no.body.error]).toEqual([403, "This key has lost the $20 it may lose, so it can't open anything new. It can still close, cancel and read."]);
    expect((await keyGate(x.kv, x.st.now))(id)).toEqual({ why: "its agent key trader has lost the $20 it may lose", over: true });
    expect((await x.call("POST", "cancel", { account: "paper", symbol: "BTC", dry_run: false })).status).toBe(200);
    expect(await said()).toHaveLength(1);
    // The same amount or a lower one goes on from where it was; a higher one starts the count again.
    for (const same of [20, 19, 19]) {
      await allow(same);
      expect((await buy()).status).toBe(403);
    }
    await allow(30);
    expect((await of()).lost).toBe(0);
    await x.run(2 * MIN);
    expect(await said()).toHaveLength(1);
    expect((await buy()).body.status).toBe("placed");
  });
  test("no runner: nothing starts", async () => {
    const x = await desk();
    x.st.now += 10 * MIN;
    const r = await x.call("POST", "algos", { ...BUY, type: "twap", minutes: 5, dry_run: false });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/SERVER_LOOPS/);
  });
});

describe("when the venue misbehaves", () => {
  /** The paper venue behind a fault: `bad` may answer a call itself, or change the answer it got. */
  const faulty = async (spec: Record<string, unknown>, bad: (url: string, init: RequestInit | undefined, go: () => Promise<Response>) => Promise<Response>) => {
    const x = await desk();
    const id = await x.start(spec);
    const run = async (ms: number, every = 5_000) => {
      for (const end = x.st.now + ms; x.st.now < end; x.st.now += every) {
        const c = paperCtx({ env: { APP_PASSWORD: "pw" }, kv: x.kv, journal: new AgentJournal(x.kv, null), fetch: x.f, now: () => x.st.now, caller: { keyId: "system", name: "algos" } });
        const good = c.fetch!;
        const f = (async (i: RequestInfo | URL, init?: RequestInit) => bad(String(i instanceof Request ? i.url : i), init, () => good(i, init))) as typeof fetch;
        await tickAlgos({ ...c, fetch: f }, { auditKv: x.kv });
      }
    };
    const book = async () => (await paperCtx({ env: {}, kv: x.kv, journal: new AgentJournal(x.kv, null), fetch: x.f, now: () => x.st.now, caller: { keyId: "", name: "" } }).venue.read()).book;
    return { ...x, id, run, book };
  };
  const isSend = (url: string, init?: RequestInit) => init?.method === "POST" && /\/orders$/.test(url);
  test("an order taken whose answer is lost is counted once, never sent again", async () => {
    let lost = 0;
    const x = await faulty({ type: "twap", minutes: 5 }, async (url, init, go) => {
      const r = await go();
      if (isSend(url, init) && lost++ % 2 === 0) return new Response("{}", { status: 504 });
      return r;
    });
    await x.run(7 * MIN);
    const a = await x.algo(x.id);
    expect(lost).toBeGreaterThan(1);
    expect(a.status).toBe("filled");
    const held = (await x.book()).positions[0]!;
    expect(held.qty).toBeCloseTo(a.filled, 5);
    expect(a.filled).toBeLessThanOrEqual(a.quantity + 1e-9);
  });
  test("five refusals in a row end it, and what filled keeps its stop", async () => {
    let sends = 0;
    const x = await faulty({ type: "twap", minutes: 10 }, async (url, init, go) => (isSend(url, init) && String(init?.body).includes('"IOC"') && ++sends > 2 ? new Response(JSON.stringify({ message: "no" }), { status: 400 }) : go()));
    await x.run(8 * MIN);
    const a = await x.algo(x.id);
    expect(a).toMatchObject({ status: "error" });
    expect(sends).toBe(7);
    expect(a.filled).toBeGreaterThan(0);
    expect(covered(await x.orders())).toBeCloseTo(a.filled, 5);
  });
  test("a position that shows its fill a few seconds late does not end the algo or cost it a stop", async () => {
    let fillAt = 0;
    const x = await faulty({ type: "twap", minutes: 5 }, async (url, init, go) => {
      if (isSend(url, init)) fillAt = now();
      if (/\/positions/.test(url) && now() - fillAt < 4_000 && fillAt) return new Response(JSON.stringify({ data: [] }), { headers: { "content-type": "application/json" } });
      return go();
    });
    const now = () => x.st.now;
    await x.run(7 * MIN);
    const a = await x.algo(x.id);
    expect(a.filled).toBeGreaterThan(0);
    expect(covered(await x.orders())).toBeCloseTo((await x.book()).positions[0]!.qty, 5);
    expect(a.note).not.toMatch(/outside the algo/);
  });
});

describe("found in review", () => {
  const J = (o: unknown) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
  /** A desk whose loop runs through `bad`, a fault in front of the paper venue. */
  const behind = async (bad: (url: string, init: RequestInit | undefined, go: () => Promise<Response>) => Promise<Response>) => {
    const x = await desk();
    const ctx = () => paperCtx({ env: { APP_PASSWORD: "pw" }, kv: x.kv, journal: new AgentJournal(x.kv, null), fetch: x.f, now: () => x.st.now, caller: { keyId: "system", name: "algos" } });
    const tick = async (ms = 5_000) => {
      x.st.now += ms;
      const c = ctx();
      const good = c.fetch!;
      await tickAlgos({ ...c, fetch: (async (i: RequestInfo | URL, init?: RequestInit) => bad(String(i instanceof Request ? i.url : i), init, () => good(i, init))) as typeof fetch }, { auditKv: x.kv });
    };
    return { ...x, ctx, tick };
  };
  test("an algo that waits for its trigger can be paused, and goes back to waiting", async () => {
    const x = await desk();
    const id = await x.start({ type: "market", trigger_price: 90_500 });
    await x.call("POST", `algos/${id}/pause`);
    await x.run(20_000);
    x.st.mid = 90_510;
    await x.run(60_000);
    expect(await x.algo(id)).toMatchObject({ status: "paused", orders_sent: 0 });
    x.st.mid = 90_000;
    await x.call("POST", `algos/${id}/resume`);
    await x.run(20_000);
    expect(await x.algo(id)).toMatchObject({ status: "waiting", orders_sent: 0 });
  });
  test("a pause whose cancel fails stays a pause, and the order is taken off on the next pass", async () => {
    let fail = false;
    const x = await behind(async (u, _i, go) => (fail && /\/cancel$/.test(u) ? new Response("{}", { status: 504 }) : go()));
    const id = await x.start({ type: "chase" });
    await x.tick();
    fail = true;
    await x.call("POST", `algos/${id}/pause`);
    await x.tick();
    expect((await x.algo(id)).status).toBe("paused");
    expect(await x.orders()).not.toEqual([]);
    fail = false;
    x.st.mid += 300;
    await x.tick();
    expect(await x.algo(id)).toMatchObject({ status: "paused", orders_sent: 1 });
    expect(await x.orders()).toEqual([]);
  });
  test("a trigger that fires while another entry rests on the coin buys nothing", async () => {
    const x = await desk();
    const id = await x.start({ type: "twap", minutes: 5, trigger_price: 90_500 });
    expect((await x.call("POST", "order", { ...BUY, type: "limit", price: 89_500, dry_run: false })).body.status).toBe("placed");
    x.st.mid = 90_510;
    await x.run(40_000);
    const a = await x.algo(id);
    expect(a.filled).toBe(0);
    expect(a.note).toMatch(/same_coin/);
  });
  test("cancelled while the position still shows less than it filled: the stop is not cut to the stale size", async () => {
    let stale: unknown = null;
    const x = await behind(async (u, _i, go) => (stale && /\/positions/.test(u) ? J(stale) : go()));
    const id = await x.start({ type: "twap", minutes: 5 });
    for (let i = 0; i < 14; i++) await x.tick();
    const c = x.ctx();
    stale = await (await c.fetch!("https://api.propr.xyz/v1/accounts/urn%3Aprp-account%3Apaper/positions")).json();
    const before = (await x.algo(id)).filled;
    for (let i = 0; i < 12 && (await x.algo(id)).filled === before; i++) await x.tick();
    expect((await x.algo(id)).filled).toBeGreaterThan(before);
    await x.call("POST", `algos/${id}/cancel`);
    await x.tick();
    const held = async () => (await x.ctx().venue.read()).book.positions[0]!.qty;
    expect(covered(await x.orders())).toBeGreaterThanOrEqual((await held()) * 0.999);
    // Even when it never catches up, no stop goes.
    for (let i = 0; i < 5; i++) await x.tick();
    expect((await x.algo(id)).status).toBe("cancelled");
    expect(covered(await x.orders())).toBeGreaterThanOrEqual((await held()) * 0.999);
  });
  test("a post-only order the venue cancels at once counts as a refusal, however late the loop sees it", async () => {
    let seen = 0;
    const x = await behind(async (u, i, go) => {
      const r = await go();
      if (!/\/orders\?/.test(u) || i?.method === "POST") return r;
      const j = (await r.json()) as { data: Array<Record<string, unknown>> };
      if (++seen > 2) for (const o of j.data) if (o.timeInForce === "GTX" && o.status === "open") Object.assign(o, { status: "cancelled", updatedAt: o.createdAt });
      return J(j);
    });
    const id = await x.start({ type: "chase" });
    for (let i = 0; i < 3; i++) await x.tick();
    const a = await x.algo(id);
    expect(a.status).toBe("running");
    expect(a.orders_sent).toBeGreaterThan(1);
  });
  test("many clips leave one expiry record", async () => {
    const x = await desk();
    await x.start({ type: "chase", limit: 99_000 });
    await x.run(2 * MIN, 10_000, () => void (x.st.mid += 20));
    expect((await x.kv.get("paper:engine:resting")) as unknown[]).toHaveLength(1);
  });
});

describe("exits on paper", () => {
  const open = async () => {
    const x = await desk();
    expect((await x.call("POST", "order", { ...BUY, type: "market", dry_run: false })).body.status).toBe("placed");
    x.st.now += 10_000;
    await x.pass();
    const [p] = await x.position();
    return { ...x, qty: Number(p!.qty) };
  };
  test("a reduce-only twap takes off a part, then the rest, and never flips the position", async () => {
    const x = await open();
    const r = await x.call("POST", "algos", { ...EXIT, type: "twap", minutes: 2, percent: 50 });
    expect(r.body.status).toBe("started");
    await x.run(3 * MIN);
    expect(await x.algo(r.body.algo_id)).toMatchObject({ status: "filled" });
    expect(Number((await x.position())[0]!.qty)).toBeCloseTo(x.qty / 2, 4);
    const two = await x.call("POST", "algos", { ...EXIT, type: "chase" });
    x.bar(90_200, 89_990, 90_000);
    await x.pass();
    await x.run(5 * MIN, 10_000, () => void 0);
    x.bar(90_200, 89_990, 90_000);
    await x.run(MIN);
    expect((await x.algo(two.body.algo_id)).status).toBe("filled");
    expect(await x.position()).toEqual([]);
    expect(await x.orders()).toEqual([]);
  });
  test("a trailing stop only tightens and closes at market; the position's own stop stays until then", async () => {
    const x = await open();
    const r = (await x.call("POST", "trailing-stop", { account: "paper", symbol: "BTC", trail_usd: 500, dry_run: false })).body;
    expect(r.status).toBe("started");
    expect((await x.call("POST", "trailing-stop", { account: "paper", symbol: "BTC", trail_usd: 900, dry_run: false })).status).toBe(409);
    x.st.mid = 91_000;
    await x.run(20_000);
    expect(await x.algo(r.algo_id)).toMatchObject({ best_price: 91_000, triggers_at: 90_500, status: "waiting" });
    x.st.mid = 90_700;
    await x.run(20_000);
    expect(await x.algo(r.algo_id)).toMatchObject({ triggers_at: 90_500, status: "waiting" });
    expect(covered(await x.orders())).toBeCloseTo(x.qty, 5);
    x.st.mid = 90_400;
    await x.run(20_000);
    expect((await x.algo(r.algo_id)).status).toBe("filled");
    expect(await x.position()).toEqual([]);
  });
  test("a trailing stop closes what was added after it was set", async () => {
    const x = await open();
    const r = (await x.call("POST", "trailing-stop", { account: "paper", symbol: "BTC", trail_usd: 500, dry_run: false })).body;
    const c = paperCtx({ env: {}, kv: x.kv, journal: new AgentJournal(x.kv, null), fetch: x.f, now: () => x.st.now, caller: { keyId: "", name: "" } });
    const o = { accountId: "urn:prp-account:paper", exchange: "hyperliquid", type: "market", side: "buy", positionSide: "long", productType: "perp", timeInForce: "IOC", asset: "BTC", base: "BTC", quote: "USDC", quantity: "0.001", reduceOnly: false, closePosition: false, intentId: "added" };
    const res = await c.fetch!("https://api.propr.xyz/v1/accounts/urn%3Aprp-account%3Apaper/orders", { method: "POST", body: JSON.stringify({ orders: [o] }) });
    expect(res.status).toBeLessThan(300);
    x.st.mid = 89_400;
    await x.run(30_000);
    expect((await x.algo(r.algo_id)).status).toBe("filled");
    expect(await x.position()).toEqual([]);
  });
  test("exits: the stop moves up, never down; a part is added to what is there", async () => {
    const x = await open();
    const set = (b: Record<string, unknown>) => x.call("POST", "exits", { account: "paper", symbol: "BTC", dry_run: false, ...b });
    expect((await set({ stop: 87_000 })).status).toBe(409);
    expect((await set({ stop: 90_500 })).status).toBe(400);
    expect((await set({ stop: 89_000, take_profit: 95_000 })).body.status).toBe("set");
    const os = await x.orders();
    expect(os.filter((o) => String(o.type).startsWith("stop"))).toHaveLength(1);
    expect(os.filter((o) => String(o.type).startsWith("take"))).toHaveLength(1);
    expect((await set({ stop: 89_500, percent: 50 })).body.status).toBe("set");
    expect((await x.orders()).filter((o) => String(o.type).startsWith("stop"))).toHaveLength(2);
    expect((await set({ stop: 88_500, percent: 50 })).status).toBe(409);
  });
});

describe("request_id, rates and skew", () => {
  test("a skewed ladder puts its weight at the low end", async () => {
    const x = await desk();
    const r = await x.call("POST", "ladder", { ...BUY, range_low: 89_000, range_high: 89_800, orders: 3, skew: 3 });
    const q = r.body.plan.rungs.map((o: { qty: number }) => o.qty) as number[];
    expect(q[2]! / q[0]!).toBeGreaterThan(2.7);
    expect(q[2]! / q[0]!).toBeLessThan(3.3);
    expect((await x.call("POST", "ladder", { ...BUY, range_low: 89_000, range_high: 89_800, orders: 3, skew: 30 })).status).toBe(400);
  });
  test("a resend answers with the first result; a refused one may be tried again; other arguments are an error", async () => {
    const x = await desk();
    const b = { ...BUY, type: "twap", minutes: 10, dry_run: false, request_id: "r1" };
    const one = await x.call("POST", "algos", b);
    const two = await x.call("POST", "algos", b);
    expect(two.body).toMatchObject({ repeated: true, status: "placed" });
    expect(two.body.accounts[0].algo_id).toBe(one.body.accounts[0].algo_id);
    // The text "false" is live too, so it is the same protection.
    expect((await x.call("POST", "algos", { ...b, dry_run: "false", request_id: "r3" })).status).toBe(422);
    const c = { account: "paper", symbol: "BTC", take_profit: 95_000, percent: 50, dry_run: "false", request_id: "r4" };
    await x.run(MIN);
    expect((await x.call("POST", "exits", c)).body.status).toBe("set");
    expect((await x.call("POST", "exits", c)).body.repeated).toBe(true);
    expect((await x.call("POST", "algos", { ...b, minutes: 20 })).status).toBe(409);
    const bad = { ...BUY, type: "market", dry_run: false, request_id: "r2" };
    expect((await x.call("POST", "order", bad)).status).toBe(422);
    expect((await x.call("POST", "order", bad)).body.repeated).toBeUndefined();
  });
  test("out of orders, a key can still get out", async () => {
    const x = await desk();
    for (let i = 0; i < 30; i++) await x.call("POST", "order", { symbol: "BTC" });
    expect((await x.call("POST", "order", { symbol: "BTC" })).status).toBe(429);
    expect((await x.call("POST", "close", { account: "paper", symbol: "BTC" })).status).toBe(400);
    expect((await x.call("POST", "algos", { ...EXIT, type: "twap", minutes: 5 })).status).toBe(400);
  });
  test("a field the type does not take is an error, not ignored", async () => {
    const x = await desk();
    for (const bad of [{ type: "twap" }, { type: "twap", minutes: 5, rate: 3 }, { type: "vwap", minutes: 60 }, { type: "iceberg", clips: 10 }, { type: "swarm" }, { type: "market" }, { type: "chase", trigger_price: 91_000 }, { type: "pov", rate: 50 }, { type: "chase", limit: 87_000 }])
      expect((await x.call("POST", "algos", { ...BUY, ...bad })).status).toBe(400);
  });
});
