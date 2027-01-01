// A plan that runs for weeks (docs/plans.md), on the real paper account's code against a made-up market whose clock is moved
// by hand. The market has one price path; every candle, book and tape is read off it.
import { describe, expect, test } from "bun:test";
import { AgentJournal } from "../src/core/journal.ts";
import type { TradeCtx } from "../src/core/propr.ts";
import { algoPass } from "../src/algo/pass.ts";
import { BEAT_KEY } from "../src/algo/store.ts";
import { carryOutPlans, tryNow } from "../src/goals/carry.ts";
import { evaluateLive, liveLevel, parseLiveCheck, parseStep, plainText, type LiveCheck } from "../src/goals/plan.ts";
import { goalsPass } from "../src/goals/recheck.ts";
import { goalService } from "../src/goals/service.ts";
import { keyResults } from "../src/agent/key-limits.ts";
import { KeyStore } from "../src/core/auth.ts";
import { Journal } from "../src/journal/store.ts";
import { createApp } from "../src/journal/app.ts";
import { lookAtPlans } from "../src/goals/steps.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { PAPER_ID, paperCtx } from "../src/paper/index.ts";
import { proprClose, proprOrders, proprPositions } from "../src/core/propr.ts";
import { setExits } from "../src/algo/api.ts";
import { ACTS } from "../src/say/agent.ts";
import { TOOLS } from "../src/agent/tools.ts";
import { readQueue } from "../src/watch/queue.ts";
import type { Tape } from "../src/thesis/checks.ts";

type Row = Record<string, any>;
const H = 3_600_000;
const DAY = 24 * H;
/** A Monday, well ahead of the real clock's day so that nothing leans on it. */
const now0 = Date.now() + 40 * DAY;
const MON = Math.floor((now0 - 4 * DAY) / (7 * DAY)) * 7 * DAY + 4 * DAY;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const json = (x: unknown) => new Response(JSON.stringify(x), { headers: { "content-type": "application/json" } });

/** `path`: [day, factor] points, straight lines between. A short is the same path turned over. */
function world(path: Array<[number, number]>, side: "long" | "short" = "long") {
  const st = { now: MON + 60_000, funding: 5, down: false, blind: false };
  const at = (t: number) => {
    const d = (t - MON) / DAY;
    const i = path.findIndex(([x]) => x > d);
    const [a, b] = i < 0 ? [path.at(-1)!, path.at(-1)!] : i === 0 ? [path[0]!, path[0]!] : [path[i - 1]!, path[i]!];
    const f = a[0] === b[0] ? a[1] : a[1] + ((b[1] - a[1]) * (d - a[0])) / (b[0] - a[0]);
    return 3000 * (side === "long" ? f : 2 - f);
  };
  const bars = (ms: number, from: number, to: number) => {
    const out = [];
    for (let t = Math.floor(from / ms) * ms; t <= to; t += ms) {
      const end = Math.min(t + ms, to);
      const pts = Array.from({ length: 25 }, (_, i) => at(t + ((end - t) * i) / 24));
      out.push({ t, o: at(t), h: Math.max(...pts) * 1.0005, l: Math.min(...pts) * 0.9995, c: at(end), v: 1 });
    }
    return out;
  };
  const MS: Row = { "1m": 60_000, "15m": 15 * 60_000, "1h": H, "4h": 4 * H, "1d": DAY, "1w": 7 * DAY };
  const sent: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("leverage-limits")) return json({ defaultMax: 5, overrides: {} });
    if (!url.includes("hyperliquid")) return sent.push(url), new Response("{}", { status: 500 });
    if (st.down) return new Response("{}", { status: 400 });
    const b = JSON.parse(String(init?.body)) as Row;
    const mid = at(st.now);
    if (b.type === "candleSnapshot") return json(bars(MS[b.req.interval], b.req.startTime, st.now).map((x) => ({ ...x, o: `${x.o}`, h: `${x.h}`, l: `${x.l}`, c: `${x.c}`, v: "1" })));
    if (b.type === "allMids") return json({ ETH: `${mid}` });
    if (b.type === "l2Book") return json({ levels: [-1, 1].map((s) => [1, 2, 3].map((i) => ({ px: `${(mid * (1 + s * i * 0.0001)).toFixed(2)}`, sz: "500", n: 1 }))) });
    return json([{ universe: [{ name: "ETH", maxLeverage: 25, szDecimals: 4 }] }, [{ markPx: `${mid}`, oraclePx: `${mid}`, midPx: `${mid}`, funding: "0.00001", openInterest: "1000", dayNtlVlm: "1", prevDayPx: `${mid}` }]]);
  }) as typeof fetch;
  const kv = new MemoryKv();
  const ctx = { env: {}, kv, journal: new AgentJournal(kv, null), caller: { keyId: "system", name: "algos" }, fetch: f, now: () => st.now } as unknown as TradeCtx;
  const tape = (): Tape => ({
    now: st.now,
    coins: st.blind ? {} : { ETH: { snapshot: { coin: "ETH", t: new Date(st.now).toISOString(), mark: at(st.now), chg: {}, funding: { hl: side === "long" ? st.funding : -st.funding, binance: null, bybit: null, okx: null, spread: null }, oi: {}, liq: null } as never, bars1h: bars(H, st.now - 45 * DAY, st.now - H).filter((x) => x.t + H <= st.now), oiRing: [], liq: null } },
  });
  const goals = goalService(kv, () => st.now);
  /** One look by the watch, then the order loop. */
  const look = async () => {
    await kv.set(BEAT_KEY, st.now);
    const w = await lookAtPlans(kv, tape());
    await algoPass(ctx, () => {});
    await carryOutPlans(kv, paperCtx(ctx));
    return w;
  };
  /** Moves the clock, looking every six hours. */
  const until = async (d: number) => {
    while (st.now < MON + d * DAY) {
      st.now += 6 * H;
      await look();
    }
  };
  const c = () => paperCtx(ctx);
  const position = async () => ((await proprPositions(c(), PAPER_ID)) as Row).positions?.[0] as Row | undefined;
  return { st, at, kv, ctx, c, goals, look, until, position, tape, sent };
}

const L = (side: "long" | "short", x: string) => (side === "long" ? x : x.replace(/low|high/, (w) => (w === "low" ? "high" : "low")));
const OP = (side: "long" | "short", op: ">" | "<") => (side === "long" ? op : op === ">" ? "<" : ">");
/** The worked example in docs/plans.md, either side. */
function example(side: "long" | "short" = "long", o: Row = {}): Row {
  const breaks: LiveCheck = { kind: "price_vs_live", asset: "ETH", op: OP(side, ">"), ref: L(side, "week_high"), close: "1d" };
  const cool = { kind: "metric_threshold", series: "funding_apr:ETH", op: OP(side, "<"), value: side === "long" ? 20 : -20 };
  const under = { ref: L(side, "week_low"), room_atr: 0.5 };
  return {
    title: "Build ETH over two months", said: "Build an ETH position over the next two months. $5,000 is where I'd love to sell, 90% sure.", coin: "eth", side, timeframe: "1d", until: day(MON + 60 * DAY), why: "The range broke and funding is calm.",
    ends: [{ text: "Loses the 20-day level on a daily close", check: { kind: "price_vs_live", asset: "ETH", op: OP(side, "<"), ref: L(side, "20d_low"), close: "1d" } }],
    steps: [
      { title: "Start", do: { act: "open", risk_pct: 0.5, stop: under }, waits: [{ text: "A daily close past last week", check: breaks }, { text: "Funding is calm", check: cool }] },
      { title: "Protect", do: { act: "stop", stop: { at: "entry" } }, waits: [{ text: "5% up", check: { kind: "since_entry", op: ">=", pct: 5 } }] },
      { title: "Take some off", do: { act: "reduce", percent: 33 }, wait_days: 7, waits: [{ text: "10% up", check: { kind: "since_entry", op: ">=", pct: 10 } }] },
      { title: "Let it run", do: { act: "trail", percent: 8 }, waits: [{ text: "15% up", check: { kind: "since_entry", op: ">=", pct: 15 } }] },
    ],
    ...o,
  };
}
// Flat for a week, a break on day 9, up from there for weeks, then a fall.
const RUN: Array<[number, number]> = [[-46, 1], [-20, 0.98], [-14, 1], [-7, 0.985], [0, 1], [8, 1], [9.5, 1.03], [16, 1.09], [30, 1.17], [38, 1.25], [42, 1.05]];
const start = async (w: ReturnType<typeof world>, p: Row = example()) => (await w.goals.createPlan(p, "agent", { account: PAPER_ID, open: null })).goal.id;
const steps = (d: Row) => d.nodes.filter((n: Row) => n.step);

describe("the worked example, run for weeks", () => {
  for (const side of ["long", "short"] as const)
    test(`a ${side}: starts, protects, adds, trails and ends by itself, each once`, async () => {
      const w = world(RUN, side);
      const id = await start(w, example(side));
      await w.until(8);
      expect(await w.position()).toBeUndefined();
      // It breaks out while funding runs hot: the start waits for both.
      w.st.funding = 40;
      await w.until(10.5);
      expect(await w.position()).toBeUndefined();
      w.st.funding = 5;
      await w.until(11);
      const a = (await w.position())!;
      expect([a.symbol, a.side]).toEqual(["ETH", side]);
      const first = await w.goals.read(id);
      const [s1] = steps(first);
      expect([s1.status, s1.step.ran.words]).toEqual(["met", expect.stringMatching(new RegExp(`^${side === "long" ? "Bought" : "Sold"} [\\d.]+ ETH, stop [\\d.,]+, \\$[\\d.]+ at risk$`))]);
      // Sized to lose about 0.5% of the 10,000 at the stop, which is the week's level with its room and no target.
      const risk = Math.abs(a.entry - a.stop) * a.qty;
      expect(risk).toBeGreaterThan(30);
      expect(risk).toBeLessThan(56);
      const orders = ((await proprOrders(w.c(), null, PAPER_ID)) as Row).orders as Row[];
      expect(orders.some((o) => String(o.type).startsWith("take_profit"))).toBe(false);
      await w.until(18);
      expect((await w.position())!.stop).toBeCloseTo(a.entry, 0);
      const before = steps(await w.goals.read(id)).map((n: Row) => n.step.ran?.at);
      expect(before.filter(Boolean)).toHaveLength(2);
      expect((await w.position())!.qty).toBe(a.qty);
      await w.until(29);
      expect((await w.position())!.qty / a.qty).toBeCloseTo(0.67, 2);
      await w.until(38);
      expect(steps(await w.goals.read(id)).map((n: Row) => n.status)).toEqual(["met", "met", "met", "met"]);
      expect((await w.goals.read(id)).plan!.state).toBe("running");
      await w.until(43);
      expect(await w.position()).toBeUndefined();
      const d = await w.goals.read(id);
      expect([d.plan!.state, d.goal.status]).toEqual(["ended", "met"]);
      // The log has the plan, its four steps and its end, and the owner's words are as they were.
      expect(d.revisions.map((r) => r.reason.split(":")[0]).reverse()).toEqual(["Plan written from what you said", "Start", "Protect", "Take some off", "Let it run", expect.stringContaining("Plan over")]);
      expect(d.goal.statement).toBe(example().said);
      expect(w.sent).toEqual([]);
      expect((await readQueue(w.kv)).queue.items.filter((q: Row) => q.kind === "goal_review" && String(q.id).startsWith("plan-")).length).toBeGreaterThan(0);
    }, 120_000);
});

describe("when it does nothing", () => {
  test("the check that ends it holds first: over, with nothing bought", async () => {
    const w = world([[-46, 1], [0, 1], [3, 0.9]]);
    const id = await start(w);
    await w.until(5);
    const d = await w.goals.read(id);
    expect([d.plan!.state, d.plan!.why]).toEqual(["ended", expect.stringContaining("20-day low")]);
    expect(await w.position()).toBeUndefined();
    expect(steps(d).every((n: Row) => n.status === "dropped")).toBe(true);
  });
  test("no data is never a yes, and never the end", async () => {
    const w = world(RUN);
    const id = await start(w);
    w.st.blind = true;
    await w.until(12);
    expect(await w.position()).toBeUndefined();
    expect((await w.goals.read(id)).plan!.state).toBe("running");
  });
  test("met but reached late goes back to waiting; a price feed that is down is tried again", async () => {
    const w = world(RUN);
    const id = await start(w);
    w.st.now = MON + 10 * DAY + 60_000;
    await w.kv.set(BEAT_KEY, w.st.now);
    expect((await lookAtPlans(w.kv, w.tape())).met).toBe(1);
    w.st.now += 20 * 60_000;
    await carryOutPlans(w.kv, w.c());
    expect(await w.position()).toBeUndefined();
    expect(steps(await w.goals.read(id))[0].step.metAt).toBeUndefined();
    await lookAtPlans(w.kv, w.tape());
    w.st.down = true;
    await expect(carryOutPlans(w.kv, w.c())).rejects.toThrow();
    expect(steps(await w.goals.read(id))[0].step.ran).toBeUndefined();
    w.st.down = false;
    await w.look();
    expect(await w.position()).toBeDefined();
  });
  test("two loops at once do a step once; one cut off is not tried again but asked about", async () => {
    const w = world(RUN);
    const id = await start(w);
    w.st.now = MON + 10 * DAY + 60_000;
    await w.kv.set(BEAT_KEY, w.st.now);
    await lookAtPlans(w.kv, w.tape());
    await Promise.all([carryOutPlans(w.kv, w.c()), carryOutPlans(w.kv, w.c())]);
    const d = await w.goals.read(id);
    expect(d.revisions.filter((r) => r.reason.startsWith("Start:"))).toHaveLength(1);
    const x = world(RUN);
    const id2 = await start(x);
    const doc = (await x.kv.get(`goal:d:${id2}`)) as Row;
    steps(doc)[0].step.metAt = steps(doc)[0].step.actingAt = new Date(x.st.now - 5 * 60_000).toISOString();
    await x.kv.set(`goal:d:${id2}`, doc);
    await x.look();
    expect((await x.goals.read(id2)).plan).toMatchObject({ state: "paused", pausedBy: "desk", why: expect.stringContaining("may or may not") });
    expect(await x.position()).toBeUndefined();
  });
});

describe("the owner's hand on it", () => {
  async function open(o: Row = {}, path = RUN) {
    const w = world(path);
    const id = await start(w, example("long", o));
    await w.until(10.5);
    expect(await w.position()).toBeDefined();
    return { w, id };
  }
  const plan = (state: string) => ({ reason: "asked", ops: [{ op: "update_plan", state }] });
  test("ended: the trade stays with its stop, or is closed when that was asked for", async () => {
    const a = await open();
    await a.w.goals.revise(a.id, plan("ended"), "operator");
    await a.w.look();
    expect((await a.w.goals.read(a.id)).plan).toMatchObject({ state: "ended", why: expect.stringContaining("stays open, with its stop") });
    expect((await a.w.position())!.stop).toBeGreaterThan(0);
    const b = await open({ on_end: "close" });
    await b.w.goals.revise(b.id, plan("ended"), "operator");
    await b.w.look();
    expect(await b.w.position()).toBeUndefined();
  });
  test("paused: no step runs, what ends it still does; going on picks it up", async () => {
    const a = await open();
    await a.w.goals.revise(a.id, plan("paused"), "operator");
    await a.w.until(20);
    expect(steps(await a.w.goals.read(a.id))[1].status).toBe("active");
    await expect(a.w.goals.revise(a.id, plan("running"), "agent", { alone: true })).rejects.toThrow(/owner's to decide/);
    await a.w.goals.revise(a.id, plan("running"), "operator");
    await a.w.look();
    expect(steps(await a.w.goals.read(a.id))[1].status).toBe("met");
  });
  test("they close the trade by hand: the plan is over and opens nothing more", async () => {
    const { w, id } = await open();
    await proprClose(w.c(), { symbol: "ETH", account: PAPER_ID, dry_run: false, reason: "by hand" });
    await w.until(27);
    expect(await w.position()).toBeUndefined();
    expect((await w.goals.read(id)).plan).toMatchObject({ state: "ended", why: expect.stringContaining("by hand") });
  });
  test("a stop they put nearer stays", async () => {
    const { w, id } = await open();
    await w.goals.revise(id, { reason: "asked", ops: [{ op: "update_node", node: "n3", step: { do: { act: "stop", stop: { ref: "week_low" } } } }] }, "operator");
    const p = (await w.position())!;
    const near = Math.round(p.mark * 0.995 * 10) / 10;
    await setExits(w.c(), { symbol: "ETH", account: PAPER_ID, stop: near, dry_run: false });
    // Same day's price: the step's own level is further away.
    const doc = (await w.kv.get(`goal:d:${id}`)) as Row;
    steps(doc)[1].step.metAt = new Date(w.st.now).toISOString();
    await w.kv.set(`goal:d:${id}`, doc);
    await carryOutPlans(w.kv, w.c());
    expect((await w.position())!.stop).toBeCloseTo(near, 1);
    expect(steps(await w.goals.read(id))[1].step.ran.words).toContain("stayed at");
  });
  test("its last day passes, and a year ahead nothing in it runs", async () => {
    const { w, id } = await open();
    w.st.now += 365 * DAY;
    await w.look();
    expect((await w.goals.read(id)).plan).toMatchObject({ state: "ended" });
    const events = (await readQueue(w.kv)).queue.items.length;
    await goalsPass({ kv: w.kv, now: w.st.now + DAY, sources: { tape: w.tape() }, reviews: true });
    expect((await readQueue(w.kv)).queue.items.length).toBe(events);
  });
});

describe("the key that wrote it is over", () => {
  const written = async () => {
    const w = world(RUN);
    const { record } = await new KeyStore(w.kv).create("claude", ["trade:read", "trade:execute"], "paper");
    const id = (await w.goals.createPlan(example(), "agent", { account: PAPER_ID, open: null, key: record.id })).goal.id;
    return { w, id, key: record.id };
  };
  test("before it opened: it pauses with the reason and buys nothing, until the owner lets it go on", async () => {
    const { w, id, key } = await written();
    await new KeyStore(w.kv).revoke(key);
    await w.until(10.5);
    expect(await w.position()).toBeUndefined();
    expect((await w.goals.read(id)).plan).toMatchObject({ state: "paused", pausedBy: "desk", why: expect.stringContaining("its agent key claude was revoked") });
    await w.goals.revise(id, { reason: "mine now", ops: [{ op: "update_plan", state: "running" }] }, "operator");
    await w.look();
    expect(await w.position()).toBeDefined();
  }, 60_000);
  test("with the trade open: its stop, its part close and its trail go on", async () => {
    const { w, id, key } = await written();
    await w.until(11);
    const a = (await w.position())!;
    await new KeyStore(w.kv).revoke(key);
    await w.until(38);
    expect(steps(await w.goals.read(id)).map((n: Row) => n.status)).toEqual(["met", "met", "met", "met"]);
    expect((await w.position())!.qty).toBeLessThan(a.qty);
    expect((await keyResults(w.kv))[key]!.paper).toMatchObject({ closed: 0, open: 1, untied: 0 });
  }, 120_000);
  test("keys that can't be read: it waits, and isn't paused", async () => {
    const { w, id } = await written();
    const get = w.kv.get.bind(w.kv);
    w.kv.get = (async (k: string) => { if (k === "agent:keys") throw new Error("down"); return get(k); }) as typeof get;
    w.st.now = MON + 10 * DAY + 60_000;
    await expect(w.look()).rejects.toThrow("the agent keys can't be read");
    expect(await w.position()).toBeUndefined();
    w.kv.get = get;
    await w.look();
    expect(await w.position()).toBeDefined();
    expect((await w.goals.read(id)).plan!.state).toBe("running");
  });
});

describe("changes by Claude", () => {
  const alone = { alone: true };
  test("on its own it may change what hasn't run, and every change is logged with its reason", async () => {
    const w = world(RUN);
    const id = await start(w);
    const r = await w.goals.revise(id, { reason: "Funding climbed", ops: [{ op: "remove_check", node: "n2", check: "c2" }, { op: "add_check", node: "n2", text: "Funding is lower still", check: { kind: "metric_threshold", series: "funding_apr:ETH", op: "<", value: 12 } }, { op: "add_node", kind: "action", horizon: "short", parent: "n1", title: "Take half", step: { do: { act: "reduce", percent: 50 } }, before: "n5" }, { op: "review", node: "n1" }] }, "agent", alone);
    expect(steps(r.goal).map((n: Row) => n.title)).toEqual(["Start", "Protect", "Take some off", "Take half", "Let it run"]);
    expect(r.goal.revisions[0]).toMatchObject({ author: "agent", reason: "Funding climbed" });
    // The owner reads the log: what is different in the plan, and no ids.
    expect(r.changes.join(" ")).toMatch(/"Start" no longer waits for: .*"Start" now waits for: .*New step "Take half": Close 50% of the trade/);
    expect(r.changes.join(" ")).not.toMatch(/\b[nco]\d\b/);
  });
  test("what is the owner's to decide is refused on its own, and allowed when they asked", async () => {
    const w = world(RUN);
    const id = await start(w);
    const ops: Row[] = [
      { op: "update_node", node: "n2", step: { do: { act: "open", risk_pct: 1, stop: { ref: "week_low" } } } },
      { op: "remove_check", node: "n1", check: "c1" },
      { op: "update_plan", until: day(MON + 90 * DAY) },
      { op: "update_plan", on_end: "close" },
      { op: "update_goal", statement: "Other words" },
    ];
    for (const op of ops) await expect(w.goals.revise(id, { reason: "x", ops: [...(op.op === "remove_check" ? [{ op: "add_check", node: "n1", text: "A day under", check: { kind: "since_entry", op: "<", pct: -5 } }] : []), op] }, "agent", alone)).rejects.toThrow(/owner's to decide/);
    for (const op of ops.slice(0, 4).filter((o) => o.op !== "remove_check")) await w.goals.revise(id, { reason: "asked", ops: [op] }, "agent");
    expect((await w.goals.read(id)).plan).toMatchObject({ riskPct: 1, on_end: "close" });
    await expect(w.goals.revise(id, { reason: "x", ops: [{ op: "remove_check", node: "n1", check: "c1" }] }, "operator")).rejects.toThrow(/at least one check/);
    await expect(w.goals.revise(id, { reason: "x", ops: [{ op: "remove_node", node: "n1" }] }, "operator")).rejects.toThrow(/it stays/);
  });
  test("a step that ran is a fact", async () => {
    const w = world(RUN);
    const id = await start(w);
    await w.until(10.5);
    for (const op of [{ op: "update_node", node: "n2", title: "Other" }, { op: "remove_node", node: "n2" }, { op: "add_node", kind: "action", horizon: "short", title: "Earlier", step: { do: { act: "trail", percent: 5 } }, before: "n2" }]) await expect(w.goals.revise(id, { reason: "x", ops: [op] }, "operator")).rejects.toThrow(/stays as it was/);
  });
});

describe("what a plan may say", () => {
  const w = world(RUN);
  const no = (o: Row, why: RegExp) => expect(w.goals.createPlan(example("long", o), "agent", { account: PAPER_ID, open: null })).rejects.toThrow(why);
  test("no price, no odds, no take profit on a daily plan; on a 4h plan a target is needed", async () => {
    await no({ why: "It holds 2,900 and runs." }, /no price/);
    await no({ why: "High conviction long." }, /no probability/);
    await no({ steps: [{ title: "Start", do: { act: "open", risk_pct: 0.5, stop: { at: 2900 } } }] }, /never typed/);
    await no({ steps: [{ title: "Start", do: { act: "open", risk_pct: 0.5, stop: { ref: "week_low" }, target_r: 3 } }] }, /no fixed take profit/);
    await no({ timeframe: "4h", steps: [{ title: "Start", do: { act: "open", risk_pct: 0.5, stop: { ref: "week_low" } } }] }, /needs target_r/);
    await no({ steps: [{ title: "Out", do: { act: "close" } }] }, /has to open one/);
    const [first] = example().steps;
    await no({ steps: [first, { ...first, title: "Add" }] }, /never adds to it/);
    await no({ ends: [{ text: "Under a level", check: { kind: "price_vs_level", asset: "ETH", op: "<", level: 2900 } }] }, /./);
    await no({ until: day(MON - 2 * DAY) }, /from today/);
    await no({ thesis_ref: "asset:ETH" }, /no open thesis/);
    expect(() => parseStep({ do: { act: "open", risk_pct: 0.5, stop: { at: "entry" } } }, "s")).toThrow(/no entry/);
    expect(() => parseLiveCheck({ kind: "price_vs_live", asset: "ETH", op: ">", ref: "31d_low" }, "c")).toThrow(/Never a price/);
    expect(() => plainText("By 2027 the 20-day low is under funding of 20%", "t")).not.toThrow();
  });
  test("out and in again within one plan", async () => {
    const x = world(RUN);
    const [first] = example().steps;
    const id = await start(x, example("long", { steps: [first, { title: "Out", do: { act: "close" }, waits: [{ text: "5% up", check: { kind: "since_entry", op: ">=", pct: 5 } }] }, { ...first, title: "In again", wait_days: 3, do: { act: "open", risk_pct: 0.5, stop: { atr: 2 } } }] }));
    await x.until(24);
    const d = await x.goals.read(id);
    expect(steps(d).map((n: Row) => n.status)).toEqual(["met", "met", "met"]);
    expect([d.plan!.state, d.plan!.riskPct]).toEqual(["running", 1]);
    expect(d.plan!.positionId).toBe((await x.position())!.position_id);
  });
  test("written, its first step is tried against the market now: taken, or refused with the reason; nothing is sent", async () => {
    const say = async (stop: Row, path = RUN) => {
      const x = world(path);
      await x.look();
      const [first] = example().steps;
      const d = await x.goals.createPlan(example("long", { steps: [{ ...first, do: { act: "open", risk_pct: 0.5, stop } }] }), "agent", { account: PAPER_ID, open: null });
      const out = await tryNow(x.kv, x.c(), d);
      expect(await x.position()).toBeUndefined();
      return out;
    };
    expect(await say({ ref: "week_low", room_atr: 0.5 })).toMatch(/would go through now, with its stop at/);
    expect(await say({ atr: 12 }, [[-46, 1.6], [0, 1]])).toMatch(/would be refused now, and the plan would pause: The stop is too far/);
  });
  test("a coin may have many: only the very same one twice is refused, however it is worded", async () => {
    const x = world(RUN);
    await start(x);
    await expect(start(x, example("long", { title: "Another name", why: "Other words.", narratives: ["a-story"] }))).rejects.toThrow(/already runs with the same steps/);
    await start(x, example("short"));
    await start(x, example("long", { timeframe: "1w" }));
    expect((await x.goals.list()).filter((g) => g.plan === "running")).toHaveLength(3);
  });
});

describe("many plans on one coin (docs/setups.md)", () => {
  /** Up and down 2% a day, going nowhere. */
  const FLAT = Array.from({ length: 212 }, (_, i): [number, number] => [-46 + i / 2, i % 2 ? 1.01 : 0.99]);
  const now = (title: string, side: "long" | "short", o: Row = {}) => example(side, { title, ends: [{ text: "Far off", check: { kind: "price_vs_live", asset: "ETH", op: side === "long" ? "<" : ">", ref: side === "long" ? "30d_low" : "30d_high" } }], steps: [{ title: "In", do: { act: "open", risk_pct: 0.5, stop: { atr: 2 } }, waits: [{ text: "Funding is calm", check: { kind: "metric_threshold", series: "funding_apr:ETH", op: "<", value: 20 } }] }], ...o });
  for (const [first, other] of [["long", "short"], ["short", "long"]] as const)
    test(`the ${first} that is ready first has the coin; a ${other} waits without pausing, says so once, and goes in after`, async () => {
      const w = world(FLAT);
      const a = await start(w, now("First", first));
      w.st.now += 60_000;
      const b = await start(w, now("Second", other, { timeframe: "1w" }));
      await w.until(3);
      expect((await w.position())!.side).toBe(first);
      const held = await w.goals.read(b);
      expect([held.plan!.state, held.plan!.positionId]).toEqual(["running", null]);
      const said = held.revisions.filter((r: Row) => /was ready and waits for/.test(r.reason));
      expect(said.map((r: Row) => r.reason)).toEqual([`"In" was ready and waits for the ETH ${first} of "First" to close. An account holds one trade a coin.`]);
      expect(await tryNow(w.kv, w.c(), held)).toMatch(/would wait now for the ETH/);
      // It takes the coin once the first is out, and the first knows the trade is no longer its own.
      await proprClose({ ...w.c(), caller: { keyId: "k", name: "owner" } } as never, { account: PAPER_ID, symbol: "ETH", dry_run: false, reason: "out" } as never);
      await w.until(4);
      expect((await w.position())!.side).toBe(other);
      expect([(await w.goals.read(a)).plan!.state, (await w.goals.read(b)).plan!.positionId]).toEqual(["ended", (await w.position())!.position_id]);
    });
  test("a trade no plan opened holds one back too, and is not taken over by a plan that opens its own", async () => {
    const w = world(FLAT);
    await start(w, now("Gone", "long"));
    await w.until(1);
    const id = (await w.goals.list())[0]!.id;
    await w.goals.revise(id, { reason: "enough", ops: [{ op: "update_plan", state: "ended" }] }, "operator");
    await w.until(1.5);
    // The list says it is over too, so nothing counts it as running.
    expect(await w.goals.list()).toMatchObject([{ id, plan: "ended", status: "met" }]);
    const b = await start(w, now("Next", "long"));
    await w.until(2);
    const d = await w.goals.read(b);
    expect([d.plan!.state, d.plan!.positionId]).toEqual(["running", null]);
    expect(d.revisions.some((r: Row) => /the ETH long already open to close/.test(r.reason))).toBe(true);
  });
});

describe("live levels", () => {
  test("whole days and weeks only, as they were when the bar opened, and nothing when bars are missing", () => {
    const bars = Array.from({ length: 24 * 21 }, (_, i) => ({ t: MON - 21 * DAY + i * H, o: 1, h: 100 + Math.floor(i / 24), l: 50 - Math.floor(i / 24), c: 60 + Math.floor(i / 24), v: 1 }));
    expect([liveLevel("day_high", bars, MON + H), liveLevel("week_low", bars, MON + H), liveLevel("2d_low", bars, MON), liveLevel("week_high", bars, MON - 1)]).toEqual([120, 30, 30, 113]);
    expect(liveLevel("30d_low", bars, MON)).toBeNull();
    expect(liveLevel("day_low", bars.filter((b) => b.t !== MON - 3 * H), MON)).toBeNull();
    const tape = { now: MON + 60_000, coins: { ETH: { snapshot: { mark: 200 }, bars1h: bars } } } as never;
    // Sunday's close against the high of the days before it, not its own.
    expect(evaluateLive({ kind: "price_vs_live", asset: "ETH", op: "<", ref: "day_high", close: "1d" }, tape)).toMatchObject({ state: "true", value: "80 against 119" });
    expect(evaluateLive({ kind: "since_entry", op: ">", pct: 1 }, tape, null).state).toBe("unknown");
    expect(evaluateLive({ kind: "since_entry", op: "<", pct: 0 }, tape, { coin: "ETH", side: "short", entry: 100, positionId: "1" })).toMatchObject({ state: "true", value: "-100%" });
  });
});

test("only the desk's agent on paper can write one: the tools refuse a real account", async () => {
  const t = TOOLS.find((x) => x.name === "plan_write")!;
  await expect(t.run({ ...example(), account: "propr-real" }, {} as never)).rejects.toThrow(/paper account only/);
  expect(ACTS).toContain("plan_write");
  expect(t.scope).toBe("trade:execute");
});

describe("a plan a view suggested (docs/setups.md)", () => {
  test("starts from the page with every check a plan has, runs like any other, and says where it came from", async () => {
    const w = world(RUN);
    const { said: _s, ...draft } = example();
    const write = TOOLS.find((t) => t.name === "desk_frame_write")!;
    const md = "## Read\nUp.\n\n## Levels\n| Level | ETH | What happens |\n| --- | --- | --- |\n| low | 1 | holds |\n";
    await write.run({ frame: "htf", coin: "ETH", bias: "long", markdown: md, reason: "r", drafts: [draft] }, { ...w.ctx, caller: { keyId: "k", name: "routine" } } as never);
    const app = createApp({ env: { APP_PASSWORD: "pw" }, journal: new Journal(w.kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), agent: { editor: null, fetch: w.ctx.fetch!, now: () => w.st.now }, goals: { now: w.st.now } });
    const login = await app(new Request("http://x/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) }));
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const call = async (method: string, path: string, c = cookie) => {
      const r = await app(new Request(`http://x/api/board${path}`, { method, headers: { "content-type": "application/json", cookie: c, origin: "http://x" }, ...(method === "POST" ? { body: "{}" } : {}) }));
      return { status: r.status, body: (await r.json()) as Row };
    };
    const { id } = (await call("GET", "")).body.drafts[0];
    expect((await call("POST", `/drafts/${id}/start`, "")).status).toBe(401);
    // Nobody would carry it out, so it stays a suggestion.
    expect(await call("POST", `/drafts/${id}/start`)).toMatchObject({ status: 409, body: { error: expect.stringContaining("order loop is off") } });
    expect((await call("GET", "")).body).toMatchObject({ drafts: [{ id }], plans: [] });
    await w.until(8);
    const r = await call("POST", `/drafts/${id}/start`);
    expect(r).toMatchObject({ status: 201, body: { status: "running", paper: true } });
    expect((await call("GET", "")).body).toMatchObject({ drafts: [], plans: [{ goal: { id: r.body.id }, plan: { account: PAPER_ID, view: { frame: "htf" } } }] });
    expect((await call("POST", `/drafts/${id}/start`)).status).toBe(400);
    await w.until(11);
    expect((await w.position())!.side).toBe("long");
  });
});
