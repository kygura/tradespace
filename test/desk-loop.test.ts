// The desk's tick loop (src/desk/loop.ts), the parts ported from propr-desk's agent: the spend ledger (budget.ts), the
// fingerprint gate (gate.ts), wake triggers (wake.ts), routing (decide.ts), the screener verdict (screen.ts), the tool
// loop (run.ts), plus rules-only mode and the code-side upkeep alerts. No network: the Anthropic stream is a fake.
import { DEFAULT_QUALITY } from "../src/desk/quality.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { LedgerState } from "../src/desk/ledger.ts";
import { budgetMode, createSpend, fingerprint, loopConfig, parseScreen, route, routinePlan, skipReason, tick, upkeepAlerts, wakeTriggers, type DeskWake, type Snap, type Trigger, type WakeIn, rulesOnly } from "../src/desk/loop.ts";
import { ticketTakes } from "../src/desk/main.ts";
import { freshTakes, takeIntent } from "../src/desk/verdicts.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { recordVerdicts, type VerdictRecord } from "../src/verdicts/record.ts";
import { parseAccount } from "../src/desk/rules.ts";
import type { DeskCtx, Radar } from "../src/desk/tools.ts";
import type { DeskAccount, Ticket } from "../src/desk/types.ts";
import type { MessagesStream } from "../src/research/claude.ts";
import type { Idea } from "../src/types.ts";
import { FORCED_KEY } from "../src/watch/forced-store.ts";
import { flowAt } from "./fixtures/flow.ts";
import { testEngine } from "./fixtures/desk-engine.ts";

const NOW = Date.UTC(2026, 11, 3, 12);
const MIN = 60_000;
const dir = mkdtempSync(join(tmpdir(), "desk-loop-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const policy = { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 };
const bo: DeskAccount = parseAccount({ id: "bo-10k", label: "Breakout 10K", platform: "breakout", broker: "manual", plan: "pro", size: 10_000, stage: "eval", policy });
const state = (over: Partial<LedgerState> = {}): LedgerState => ({ accountId: bo.id, balance: 10_000, equity: 10_000, dayStartBalance: 10_000, highWater: 10_000, positions: [], pending: [], updatedAt: "", dayStartMs: 0, daysTraded: [], closed: [], history: [], ...over });
const pos = (over = {}) => ({ id: "P-T1", accountId: bo.id, coin: "BTC", side: "long" as const, qty: 0.04, entry: 99_000, stop: 98_000, target: 103_000, openedAt: "", ...over });
const idea = (over: Partial<Idea> = {}): Idea => ({ coin: "BTC", side: "long", setup: "flush_reversion", thesis: "flush into the 72h low", entry: 99_500, stop: 98_500, target: 102_500, rr: 3, invalidation: "", signals: [], score: 5, ...over });
const radar = (ideas: Idea[] = []): Radar => ({ at: NOW, universe: ["BTC"], ideas, features: { BTC: { atr1h: 500 } as never }, signals: [] });

describe("spend ledger", () => {
  test("ok below 80%, restricted from 80%, exhausted from 100%", () => {
    expect(budgetMode(3.9, 5)).toBe("ok");
    expect(budgetMode(4, 5)).toBe("restricted");
    expect(budgetMode(5, 5)).toBe("exhausted");
  });

  test("persists, resets the counters at UTC midnight and keeps the memory", () => {
    let t = NOW;
    const f = join(dir, "spend-roll.json");
    const s = createSpend(f, () => t);
    s.add(1.2, "screen");
    s.markSeen(["idea:BTC:long:x"]);
    expect(createSpend(f, () => t).state.usd).toBeCloseTo(1.2);
    t = NOW + 13 * 3_600_000;
    const next = createSpend(f, () => t);
    expect(next.state.usd).toBe(0);
    expect(next.state.seen["idea:BTC:long:x"]).toBe(NOW);
  });

  test("an unreadable spend file fails closed until midnight", () => {
    const f = join(dir, "spend-bad.json");
    writeFileSync(f, "{not json");
    const s = createSpend(f, () => NOW);
    expect(s.mode(5)).toBe("exhausted");
    expect(createSpend(f, () => NOW + 13 * 3_600_000).mode(5)).toBe("ok");
  });
});

describe("fingerprint gate", () => {
  const fp = (now: number, states = [state({ positions: [pos()] })], mids = { BTC: 100_000 }, thesis = "t") => fingerprint({ now, states, mids, thesis, radar: radar() });
  const o = (kinds: Trigger["kind"][]) => ({ kinds, maxIdleMin: 240, atr: { BTC: 500 }, movePct: 2 });
  test("a review with nothing material changed is skipped", () => expect(skipReason(fp(NOW), fp(NOW + 30 * MIN), o(["review"]))).toContain("no material change"));
  test("a fill, a thesis edit, a held coin's move of 0.5 ATR, or the idle cap runs it", () => {
    expect(skipReason(fp(NOW), fp(NOW + MIN, [state()]), o(["review"]))).toBeNull();
    expect(skipReason(fp(NOW), fp(NOW + MIN, undefined, undefined, "new"), o(["review"]))).toBeNull();
    expect(skipReason(fp(NOW), fp(NOW + MIN, undefined, { BTC: 100_300 }), o(["review"]))).toBeNull();
    expect(skipReason(fp(NOW), fp(NOW + 241 * MIN), o(["review"]))).toBeNull();
  });
  test("any other trigger always runs; a quick restart with the same book is free", () => {
    expect(skipReason(fp(NOW), fp(NOW + MIN), o(["review", "radar"]))).toBeNull();
    expect(skipReason(fp(NOW), fp(NOW + 10 * MIN), o(["startup"]))).toContain("restart");
    expect(skipReason(fp(NOW), fp(NOW + 30 * MIN), o(["startup"]))).toBeNull();
  });
});

describe("wake triggers", () => {
  const cfg = loopConfig({});
  const snap = (mids: Record<string, number>, at = NOW, states: Snap["states"] = []): Snap => ({ at, mids, states });
  const wi = (over: Partial<WakeIn> = {}): WakeIn => ({ cfg, last: snap({ BTC: 100_000 }), cur: snap({ BTC: 100_000 }, NOW + MIN), atr: { BTC: 500 }, accounts: [bo], states: [state()], radar: radar(), seen: {}, armed: new Set(), lastReviewAt: NOW, ...over });
  const kinds = (t: Trigger[]) => t.map((x) => `${x.tier}:${x.kind}`);

  test("quiet market, nothing due: no wake", () => expect(wakeTriggers(wi())).toEqual([]));
  test("moves are measured in 1h ATRs: 1.5 ATR soft, 3 ATR hard", () => {
    expect(kinds(wakeTriggers(wi({ cur: snap({ BTC: 100_800 }, NOW + MIN) })))).toEqual(["soft:move"]);
    expect(kinds(wakeTriggers(wi({ cur: snap({ BTC: 101_600 }, NOW + MIN) })))).toEqual(["hard:bigmove"]);
  });
  test("a stop in reach wakes once, and re-arms once price leaves", () => {
    const armed = new Set<string>();
    const near = wi({ states: [state({ positions: [pos()] })], cur: snap({ BTC: 98_100 }, NOW + MIN), last: snap({ BTC: 98_100 }), armed });
    expect(kinds(wakeTriggers(near))).toEqual(["hard:stop"]);
    expect(wakeTriggers(near)).toEqual([]);
    wakeTriggers({ ...near, cur: snap({ BTC: 99_000 }, NOW + MIN), last: snap({ BTC: 99_000 }) });
    expect(kinds(wakeTriggers(near))).toEqual(["hard:stop"]);
  });
  test("a position without a stop is a hard wake", () => expect(kinds(wakeTriggers(wi({ states: [state({ positions: [pos({ stop: null })] })] })))).toEqual(["hard:nostop"]));
  test("the owner's fill changes the book: hard", () => expect(kinds(wakeTriggers(wi({ last: snap({ BTC: 100_000 }, NOW, [state()]), states: [state({ positions: [pos()] })] })))).toEqual(["hard:fill"]));
  test("fresh radar ideas above the bar wake soft, once", () => {
    const r = radar([idea(), idea({ coin: "ETH", score: 1 }), idea({ coin: "SOL", repeat: true })]);
    expect(wakeTriggers(wi({ radar: r })).map((t) => t.key)).toEqual(["idea:BTC:long:flush_reversion"]);
    expect(wakeTriggers(wi({ radar: r, seen: { "idea:BTC:long:flush_reversion": NOW } }))).toEqual([]);
  });
  test("the daily reset coming with risk open, and the review backstop", () => {
    const before = Date.UTC(2026, 11, 4, 0, 0); // Breakout resets 00:30 UTC
    const t = wakeTriggers(wi({ states: [state({ positions: [pos()] })], last: snap({ BTC: 100_000 }, before - MIN), cur: snap({ BTC: 100_000 }, before), lastReviewAt: null }));
    expect(kinds(t)).toEqual(["hard:reset", "soft:review"]);
  });
});

describe("route", () => {
  const hard = (kind: Trigger["kind"]): Trigger => ({ tier: "hard", kind, key: kind, reason: kind });
  const soft: Trigger = { tier: "soft", kind: "radar", key: "r", reason: "radar" };
  const full = [NOW - 50 * MIN, NOW - 40 * MIN, NOW - 30 * MIN, NOW - 20 * MIN];
  test("hard goes to the decider, soft to the screener", () => {
    expect(route([hard("bigmove"), soft], "ok", [], NOW, 4).run).toBe("decider");
    expect(route([soft], "ok", [], NOW, 4).run).toBe("screen");
  });
  test("at the hourly cap: a hard trigger about open risk still runs, others are dropped", () => {
    expect(route([hard("bigmove")], "ok", full, NOW, 4)).toMatchObject({ run: null, dropped: true });
    expect(route([hard("stop")], "ok", full, NOW, 4).run).toBe("decider");
    expect(route([soft], "ok", full, NOW, 4).run).toBeNull();
  });
  test("restricted: only open-risk triggers; exhausted: nothing", () => {
    expect(route([hard("bigmove"), soft], "restricted", [], NOW, 4).run).toBeNull();
    expect(route([hard("fill")], "restricted", [], NOW, 4).run).toBe("decider");
    expect(route([hard("manual")], "exhausted", [], NOW, 4).run).toBeNull();
  });
});

test("screener verdicts are read tolerantly; junk is a no", () => {
  expect(parseScreen('sure: {"escalate": true, "reason": "BTC at the 72h low"}')).toEqual({ escalate: true, reason: "BTC at the 72h low" });
  expect(parseScreen("no json")).toBeNull();
  expect(parseScreen('{"escalate": "yes"}')).toBeNull();
});

// ---------- the tick, with a fake Anthropic stream ----------

const usage = { input_tokens: 1000, output_tokens: 100 };
const msg = (content: unknown[], stop: string, model = "claude-opus-5-5") => ({ model, usage, stop_reason: stop, content }) as unknown as BetaMessage;

function deskFixture(o: { ideas?: Idea[] } = {}) {
  const states = [state()];
  const lines: string[] = [];
  const { engine, sent } = testEngine({ accounts: [bo], states, now: () => NOW });
  const ctx: DeskCtx = {
    accounts: [bo],
    book: { states: () => states, has: (_a, id) => states[0]!.pending.some((t) => t.id === id), record: (t) => void states[0]!.pending.push(t) },
    broker: () => ({ kind: "manual", send: async (t) => (states[0]!.pending.push(t), { status: "sent", detail: t.id }) }),
    engine,
    market: {
      mids: async () => ({ BTC: 100_000 }),
      candles: async () => Array.from({ length: 48 }, (_, i) => ({ t: NOW - i * 3_600_000, o: 100_000, h: 100_250, l: 99_750, c: 100_000, v: 1 })),
      radar: async () => radar(o.ideas ?? []),
    },
    guards: loopConfig({}).guards,
    journal: (l) => void lines.push(l),
    thesisFile: join(dir, "THESIS.md"),
    now: () => NOW,
  };
  return { ctx, sent, lines };
}

/** A fake stream that answers from a script and records each request. */
function scripted(answers: BetaMessage[]) {
  const asked: Array<{ model: string; tools?: unknown[]; messages: unknown[] }> = [];
  const call: MessagesStream = async (p) => {
    asked.push(p as never);
    const a = answers.shift();
    if (!a) throw new Error("no more scripted answers");
    return a;
  };
  return { call, asked };
}

const deps = (f: ReturnType<typeof deskFixture>, call: MessagesStream | null, file: string | null = null) => ({ cfg: loopConfig({ DESK_DECIDER: "api" }), ctx: f.ctx, spend: createSpend(file, () => NOW), call, thesis: () => "", journalTail: () => "" });
const radarWake: Trigger = { tier: "soft", kind: "radar", key: "idea:BTC:long:flush_reversion", reason: "radar: BTC long" };

describe("tick", () => {
  test("screener says hold: no decider, the idea is remembered, the call is paid", async () => {
    const f = deskFixture({ ideas: [idea()] });
    const s = scripted([msg([{ type: "text", text: '{"escalate": false, "reason": "no level"}' }], "end_turn", "claude-haiku-5-5")]);
    const d = deps(f, s.call);
    const r = await tick(d, [radarWake]);
    expect(r.ran).toBe("screen");
    expect(s.asked.length).toBe(1);
    expect(s.asked[0]!.model).toBe("claude-haiku-5-5");
    expect(d.spend.state.seen[radarWake.key]).toBe(NOW);
    expect(d.spend.state.usd).toBeGreaterThan(0);
    expect(d.spend.state.decisions).toBe(0);
  });

  test("screener escalates: the decider's tool calls run and a ticket goes out", async () => {
    const f = deskFixture({ ideas: [idea()] });
    const s = scripted([
      msg([{ type: "text", text: '{"escalate": true, "reason": "BTC at the range low"}' }], "end_turn", "claude-haiku-5-5"),
      msg([{ type: "tool_use", id: "u1", name: "propose_order", input: { coin: "BTC", side: "long", order_type: "limit", entry: 99_500, stop: 98_500, targets: [102_500], reason: "range low" } }], "tool_use"),
      msg([{ type: "tool_use", id: "u2", name: "write_journal", input: { text: "long BTC at the range low" } }], "tool_use"),
      msg([{ type: "text", text: "Proposed one long." }], "end_turn"),
    ]);
    const d = deps(f, s.call);
    const r = await tick(d, [radarWake]);
    expect(r).toMatchObject({ ran: "decider", text: "Proposed one long." });
    expect(f.sent.length).toBe(1);
    expect(f.sent[0]!.intent).toMatchObject({ kind: "open", coin: "BTC" });
    expect(d.spend.state.decisions).toBe(1);
    expect(f.lines).toContain("long BTC at the range low");
    const results = (s.asked[2]!.messages[2] as { content: Array<{ tool_use_id: string; is_error: boolean }> }).content;
    expect(results[0]).toMatchObject({ tool_use_id: "u1", is_error: false });
    expect(s.asked[1]!.tools!.length).toBe(11);
  });

  test("the turn cap ends a decider that keeps calling tools", async () => {
    const f = deskFixture();
    const loop = Array.from({ length: 20 }, (_, i) => msg([{ type: "tool_use", id: `u${i}`, name: "get_radar", input: {} }], "tool_use"));
    const d = { ...deps(f, scripted(loop).call), cfg: { ...loopConfig({ DESK_DECIDER: "api" }), maxTurns: 3 } };
    const r = await tick(d, [{ tier: "hard", kind: "manual", key: "manual", reason: "manual" }]);
    expect(r.ran).toBe("decider");
    expect(f.lines.at(-1)).toContain("max_turns");
  });

  test("an exhausted budget calls nothing", async () => {
    const f = deskFixture();
    const s = scripted([]);
    const d = { ...deps(f, s.call), cfg: { ...loopConfig({ DESK_DECIDER: "api" }), dailyBudgetUsd: 0 } };
    expect((await tick(d, [{ tier: "hard", kind: "bigmove", key: "b", reason: "big" }])).ran).toBe("none");
    expect(s.asked).toEqual([]);
  });

  test("rules-only (no API key): the best fresh idea goes through the guards to a ticket", async () => {
    const f = deskFixture({ ideas: [idea({ score: 4 }), idea({ coin: "BTC", side: "long", setup: "sweep_reclaim", score: 6, entry: 99_400, stop: 98_400, target: 102_400 }), idea({ coin: "ETH", score: 1 })] });
    const d = deps(f, null);
    const r = await tick(d, [radarWake]);
    expect(r.ran).toBe("rules");
    expect(f.sent.length).toBe(1);
    expect(f.sent[0]!.intent).toMatchObject({ kind: "open", setup: "sweep_reclaim", entry: 100_000 });
    expect(d.spend.state.seen["idea:BTC:long:sweep_reclaim"]).toBe(NOW);
    expect(d.spend.state.seen["idea:ETH:long:flush_reversion"]).toBeUndefined(); // under the score bar
  });
});

describe("upkeep alerts", () => {
  test("a crossed stop alerts once and re-arms when price comes back", () => {
    const alerted = new Set<string>();
    const i = { accounts: [bo], states: [state({ positions: [pos()] })], mids: { BTC: 97_900 }, now: NOW, expired: [], alerted };
    expect(upkeepAlerts(i).map((a) => a.title)).toEqual(["Breakout 10K · BTC long crossed its stop"]);
    expect(upkeepAlerts(i)).toEqual([]);
    upkeepAlerts({ ...i, mids: { BTC: 99_000 } });
    expect(upkeepAlerts(i).length).toBe(1);
  });
  test("worst-case room inside the buffer alerts the daily limit once a firm day", () => {
    const alerted = new Set<string>();
    const deep = state({ balance: 9_800, equity: 9_800, positions: [pos({ qty: 0.1, entry: 99_000, stop: 98_000 })] });
    const out = upkeepAlerts({ accounts: [bo], states: [deep], mids: { BTC: 99_000 }, now: NOW, expired: [], alerted });
    expect(out.map((a) => a.priority)).toEqual(["urgent"]);
    expect(out[0]!.title).toContain("DAILY");
  });
});

// ---------- routine mode (the default): no model call, one desk_wake on the queue, takes become tickets ----------

describe("routine mode", () => {
  const routineDeps = (f: ReturnType<typeof deskFixture>, wakes: DeskWake[]) => ({ cfg: loopConfig({}), ctx: f.ctx, spend: createSpend(null, () => NOW), call: null, thesis: () => "", journalTail: () => "", wake: async (w: DeskWake) => (wakes.push(w), true) });
  const hard = (kind: Trigger["kind"]): Trigger => ({ tier: "hard", kind, key: kind, reason: `${kind} happened` });

  test("DESK_DECIDER defaults to routine; api needs saying", () => {
    expect(loopConfig({}).decider).toBe("routine");
    expect(loopConfig({ DESK_DECIDER: "API" }).decider).toBe("api");
    expect(loopConfig({ DESK_DECIDER: "nonsense" }).decider).toBe("routine");
  });

  test("a hard trigger queues one high wake with the snapshot; nothing is called or spent", async () => {
    const f = deskFixture();
    const wakes: DeskWake[] = [];
    const d = routineDeps(f, wakes);
    const r = await tick(d, [hard("bigmove")]);
    expect(r).toMatchObject({ ran: "routine", costUsd: 0 });
    expect(wakes.length).toBe(1);
    expect(wakes[0]!.severity).toBe("high");
    expect(wakes[0]!.detail.snapshot).toContain("routine mode");
    expect(d.spend.state.usd).toBe(0);
    expect(f.lines.at(-1)).toContain("ROUTINE WAKE high");
  });

  test("watch signals and a flat-book review are not re-sent (the watch already wakes on those)", async () => {
    const f = deskFixture();
    const wakes: DeskWake[] = [];
    const sig: Trigger = { tier: "soft", kind: "signal", key: "s1", reason: "oi spike" };
    expect((await tick(routineDeps(f, wakes), [sig])).ran).toBe("none");
    expect((await tick(routineDeps(f, wakes), [{ tier: "soft", kind: "review", key: "review", reason: "review" }])).ran).toBe("none");
    expect(wakes).toEqual([]);
  });

  test("a wake about a fill is marked to stay on the queue; one about a move is not", async () => {
    const wakes: DeskWake[] = [];
    await tick(routineDeps(deskFixture(), wakes), [hard("fill")]);
    await tick(routineDeps(deskFixture(), wakes), [hard("bigmove")]);
    expect(wakes.map((w) => w.keep ?? false)).toEqual([true, false]);
  });

  test("the hourly cap holds back a wake unless it is about open risk", () => {
    const full = [NOW - 50 * MIN, NOW - 40 * MIN, NOW - 30 * MIN, NOW - 20 * MIN];
    const o = { riskOpen: true, skip: null, wakeTimes: full, now: NOW, maxPerHour: 4 };
    expect(routinePlan([hard("bigmove")], o).send).toBeNull();
    expect(routinePlan([hard("stop")], o).send?.length).toBe(1);
    expect(routinePlan([{ tier: "soft", kind: "move", key: "m", reason: "m" }], { ...o, wakeTimes: [] })).toMatchObject({ severity: "medium" });
  });

  test("a resting entry the market ran 1 ATR away from wakes once, re-arms under half an ATR", () => {
    const armed = new Set<string>();
    const t = { id: "T1", status: "sent", intent: { kind: "open", coin: "BTC", side: "long", entry: 99_000 } } as never;
    const snap = (m: number): Snap => ({ at: NOW, mids: { BTC: m }, states: [] });
    const wi = (m: number): WakeIn => ({ cfg: loopConfig({}), last: snap(m), cur: snap(m), atr: { BTC: 500 }, accounts: [bo], states: [state({ pending: [t] })], radar: radar(), seen: {}, armed, lastReviewAt: NOW });
    expect(wakeTriggers(wi(99_600)).map((x) => x.kind)).toEqual(["runaway"]);
    expect(wakeTriggers(wi(99_600))).toEqual([]);
    wakeTriggers(wi(99_100));
    expect(wakeTriggers(wi(99_600)).map((x) => x.kind)).toEqual(["runaway"]);
  });
});

describe("routine take verdicts become tickets", () => {
  const v = (over: Partial<VerdictRecord> = {}): VerdictRecord => ({ id: "sig-1", coin: "BTC", kind: "oi_spike" as never, severity: "high", ts: new Date(NOW - 5 * MIN).toISOString(), px: 100_000, signalSide: "long", verdict: "take", side: "long", kill: 98_500, target: 103_500, reason: "reclaim of the range low", at: new Date(NOW - 2 * MIN).toISOString(), mark: 99_800, pTarget: 0.55, ...over });

  test("only fresh, unseen takes with a kill and a target; oldest first", () => {
    const items = [v({ id: "a", at: new Date(NOW - 3 * MIN).toISOString() }), v({ id: "b", verdict: "watch" }), v({ id: "c", at: new Date(NOW - 60 * MIN).toISOString() }), v({ id: "d", target: null }), v({ id: "e", at: new Date(NOW - 4 * MIN).toISOString() })];
    const r = freshTakes(items, { "verdict:a": NOW }, NOW);
    expect(r.take.map((x) => x.id)).toEqual(["e"]);
    expect(r.skipped).toEqual([{ id: "d", why: "a take needs a kill and a target to be sized" }]);
  });

  test("the entry is a limit at the better of the judged mark and the mid: it never chases", () => {
    expect(takeIntent(v(), 100_200)).toMatchObject({ orderType: "limit", entry: 99_800, stop: 98_500, targets: [103_500] });
    expect(takeIntent(v(), 99_500).entry).toBe(99_500);
    expect(takeIntent(v({ side: "short", kill: 101_500, target: 96_000 }), 100_200).entry).toBe(100_200);
  });

  test("a take recorded by the routine goes through proposeOpen to one ticket, once", async () => {
    const f = deskFixture();
    const kv = new MemoryKv(() => NOW);
    await recordVerdicts(kv, [v()], new Date(NOW).toISOString());
    const d = { kv, cfg: loopConfig({}), ctx: f.ctx, spend: createSpend(null, () => NOW), inspect: false };
    await kv.set(FORCED_KEY, { at: new Date(NOW).toISOString(), coins: { BTC: flowAt("BTC", NOW) } });
    const out = await ticketTakes(d);
    expect(out.length).toBe(1);
    expect(f.sent.length).toBe(1);
    expect(f.sent[0]!.intent).toMatchObject({ kind: "open", coin: "BTC", side: "long", setup: "routine_oi_spike" });
    expect(await ticketTakes(d)).toEqual([]);
    expect(f.sent.length).toBe(1);
  });

  test("the crowded-side gate again at ticket time: against crowded longs that are not breaking, no ticket, marked seen", async () => {
    const f = deskFixture();
    const kv = new MemoryKv(() => NOW);
    await recordVerdicts(kv, [v({ side: "short", kill: 101_500, target: 96_000, mark: 100_200 })], new Date(NOW).toISOString());
    await kv.set(FORCED_KEY, { at: new Date(NOW).toISOString(), coins: { BTC: flowAt("BTC", NOW, { crowd: "long" }) } });
    const d = { kv, cfg: loopConfig({}), ctx: f.ctx, spend: createSpend(null, () => NOW), inspect: false };
    expect(await ticketTakes(d)).toEqual(["take sig-1 not ticketed: code: against crowded longs on BTC (crowding 0.7), trapped side not breaking yet"]);
    expect(f.sent.length).toBe(0);
    expect(await ticketTakes(d)).toEqual([]);
    // Breaking, with backed proof: it goes through.
    await recordVerdicts(kv, [v({ id: "sig-2", side: "short", kill: 101_500, target: 96_000, mark: 100_200 })], new Date(NOW).toISOString());
    await kv.set(FORCED_KEY, { at: new Date(NOW).toISOString(), coins: { BTC: flowAt("BTC", NOW, { crowd: "long", breaking: true }) } });
    expect((await ticketTakes(d)).length).toBe(1);
    expect(f.sent.length).toBe(1);
  });

  test("the odds test again at ticket time: a take that does not beat its break-even odds, or has none to test, gets no ticket and is marked seen", async () => {
    const f = deskFixture();
    const kv = new MemoryKv(() => NOW);
    await recordVerdicts(kv, [v({ id: "long-shot", pTarget: 0.2 }), v({ id: "no-p", pTarget: null })], new Date(NOW).toISOString());
    await kv.set(FORCED_KEY, { at: new Date(NOW).toISOString(), coins: { BTC: flowAt("BTC", NOW) } });
    const d = { kv, cfg: loopConfig({}), ctx: f.ctx, spend: createSpend(null, () => NOW), inspect: false };
    const out = await ticketTakes(d);
    expect(out.find((x) => x.includes("long-shot"))).toMatch(/^take long-shot not ticketed: code: p_target 0\.2 does not beat the break-even odds/);
    expect(out.find((x) => x.includes("no-p"))).toMatch(/^take no-p not ticketed: code: no p_target/);
    expect(f.sent).toEqual([]);
    expect(await ticketTakes(d)).toEqual([]);
  });

  test("the take's timeframe goes with the entry", () => {
    expect(takeIntent(v({ timeframe: "4h" }), 100_000).timeframe).toBe("4h");
    expect(takeIntent(v(), 100_000).timeframe).toBeUndefined();
  });

  test("api or rules mode never reads verdicts", async () => {
    const f = deskFixture();
    const kv = new MemoryKv(() => NOW);
    await recordVerdicts(kv, [v()], new Date(NOW).toISOString());
    expect(await ticketTakes({ kv, cfg: loopConfig({ DESK_DECIDER: "api" }), ctx: f.ctx, spend: createSpend(null, () => NOW), inspect: false })).toEqual([]);
  });
});

// ---------- routine mode with the desk dry: setups keep coming, thesis rewrites get a wake ----------

describe("routine mode, dry desk", () => {
  const logged: Array<{ source: string; coin: string }> = [];
  const deps = (f: ReturnType<typeof deskFixture>, wakes: DeskWake[], spend = createSpend(null, () => NOW), postIdeas = true) => ({
    cfg: loopConfig({}),
    ctx: { ...f.ctx, setups: async (x: Array<{ source: string; coin: string }>) => void logged.push(...x) } as DeskCtx,
    spend, call: null, thesis: () => "", journalTail: () => "", wake: async (w: DeskWake) => (wakes.push(w), true), postIdeas,
  });

  test("a radar wake also logs the idea as a rules setup, once, and still wakes the routine", async () => {
    logged.length = 0;
    const f = deskFixture({ ideas: [idea()] });
    const wakes: DeskWake[] = [];
    const spend = createSpend(null, () => NOW);
    const r = await tick(deps(f, wakes, spend), [radarWake]);
    expect(r.ran).toBe("routine");
    expect(wakes).toHaveLength(1);
    expect(logged.map((x) => [x.source, x.coin])).toEqual([["rules", "BTC"]]);
    expect(f.lines.some((l) => l.startsWith("RULES-ONLY setup: BTC long"))).toBe(true);
    expect(spend.state.seen[radarWake.key]).toBe(NOW);
    await tick(deps(f, wakes, spend), [{ tier: "hard", kind: "bigmove", key: "b", reason: "big move" }]);
    expect(logged).toHaveLength(1);
  });

  // 22 Dec 2026: BTC at 46,650, short, stop 47,131; the desk moved the limit to an unrelated 4h swing at 47,306, past the stop.
  test("the setup decides the entry: its own level, or the current price", async () => {
    const at = async (over: Partial<Idea>, quality = true) => {
      const f = deskFixture();
      const swings = (_c: string, _iv: string, n: number) => Promise.resolve(Array.from({ length: n }, (_, i) => ({ t: NOW - (n - i + 1) * 4 * 3_600_000, o: 100_000, h: 101_400, l: 98_600, c: 100_000, v: 1 })));
      const ctx = { ...f.ctx, market: { ...f.ctx.market, candles: swings }, ...(quality ? { quality: { ...DEFAULT_QUALITY, minConfidence: 0 } } : {}) } as DeskCtx;
      const seen: number[] = [];
      ctx.engine = async (i, o) => (o?.preview || seen.push(i.entry!), []);
      await rulesOnly(ctx, radar([idea(over)]), {}, 1);
      return seen;
    };
    const mid = (await deskFixture().ctx.market.mids()).BTC!;
    const short = { side: "short" as const, stop: mid + 1_000, target: mid - 3_000, zone: mid + 700 };
    const long = { side: "long" as const, stop: mid - 1_000, target: mid + 3_000, zone: mid - 700 };
    for (const setup of ["fade_extension", "sweep_reclaim", "long_squeeze_loading"] as const) expect(await at({ ...short, setup })).toEqual([mid]);
    for (const setup of ["flush_reversion", "sweep_reclaim", "climax_buy"] as const) expect(await at({ ...long, setup })).toEqual([mid]);
    for (const setup of ["trend_pullback", "balance_breakout"] as const) {
      expect(await at({ ...short, setup, stop: mid + 2_000 })).toEqual([mid + 700]);
      expect(await at({ ...long, setup, stop: mid - 2_000 })).toEqual([mid - 700]);
      // price has already gone past the level: a better price, taken now
      expect(await at({ ...short, setup, zone: mid - 500 })).toEqual([mid]);
      expect(await at({ ...long, setup, zone: mid + 500 })).toEqual([mid]);
      // the level is past the stop: no trade, the entry is not moved
      expect(await at({ ...short, setup, zone: mid + 1_200 })).toEqual([]);
      expect(await at({ ...long, setup, zone: mid - 1_200 })).toEqual([]);
    }
  });

  test("with no wake to send, the setup is still logged; without postIdeas nothing is", async () => {
    logged.length = 0;
    const f = deskFixture({ ideas: [idea()] });
    const wakes: DeskWake[] = [];
    const r = await tick(deps(f, wakes), [{ tier: "soft", kind: "review", key: "review", reason: "review" }]);
    expect([r.ran, wakes.length, logged.length]).toEqual(["rules", 0, 1]);
    logged.length = 0;
    const off = await tick(deps(deskFixture({ ideas: [idea()] }), wakes, createSpend(null, () => NOW), false), [{ tier: "soft", kind: "review", key: "review", reason: "review" }]);
    expect([off.ran, logged.length]).toEqual(["none", 0]);
  });

  test("a thesis rewrite due is a soft wake once per key, and it reaches the routine", async () => {
    const base: WakeIn = { cfg: loopConfig({}), last: { at: NOW - MIN, mids: { BTC: 100_000 }, states: [state()] }, cur: { at: NOW, mids: { BTC: 100_000 } }, atr: { BTC: 500 }, accounts: [bo], states: [state()], radar: null, seen: {}, armed: new Set(), lastReviewAt: NOW, thesisDue: [{ key: "thesis:ltf:1", reason: "LTF thesis never written: rewrite due" }] };
    expect(wakeTriggers(base).map((t) => [t.kind, t.tier])).toEqual([["thesis", "soft"]]);
    expect(wakeTriggers({ ...base, seen: { "thesis:ltf:1": NOW } })).toEqual([]);
    const wakes: DeskWake[] = [];
    const spend = createSpend(null, () => NOW);
    const r = await tick(deps(deskFixture(), wakes, spend), wakeTriggers(base));
    expect(r.ran).toBe("routine");
    expect(wakes[0]!.text).toContain("LTF thesis never written");
    expect(spend.state.seen["thesis:ltf:1"]).toBe(NOW);
  });
});
