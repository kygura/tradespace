// The desk's tick loop (src/desk/loop.ts), the parts ported from propr-desk's agent: the spend ledger (budget.ts), the
// fingerprint gate (gate.ts), wake triggers (wake.ts), routing (decide.ts), the screener verdict (screen.ts), the tool
// loop (run.ts), plus rules-only mode and the code-side upkeep alerts. No network: the Anthropic stream is a fake.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { LedgerState } from "../src/desk/ledger.ts";
import { budgetMode, createSpend, fingerprint, loopConfig, parseScreen, route, skipReason, tick, upkeepAlerts, wakeTriggers, type Snap, type Trigger, type WakeIn } from "../src/desk/loop.ts";
import { parseAccount } from "../src/desk/rules.ts";
import type { DeskCtx, Radar } from "../src/desk/tools.ts";
import type { DeskAccount, Ticket } from "../src/desk/types.ts";
import type { MessagesStream } from "../src/research/claude.ts";
import type { Idea } from "../src/types.ts";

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
    expect(s.entries.reserve(1)).toBe(true);
    expect(s.entries.reserve(1)).toBe(false);
    expect(createSpend(f, () => t).state.usd).toBeCloseTo(1.2);
    t = NOW + 13 * 3_600_000;
    const next = createSpend(f, () => t);
    expect(next.state.usd).toBe(0);
    expect(next.entries.today()).toBe(0);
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
  const snap = (mids: Record<string, number>, at = NOW, book = "b"): Snap => ({ at, mids, book });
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
  test("the owner's fill changes the book: hard", () => expect(kinds(wakeTriggers(wi({ cur: snap({ BTC: 100_000 }, NOW + MIN, "other") })))).toEqual(["hard:fill"]));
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
  const sent: Ticket[] = [];
  const lines: string[] = [];
  let entries = 0;
  const ctx: DeskCtx = {
    accounts: [bo],
    book: { states: () => states, has: (_a, id) => states[0]!.pending.some((t) => t.id === id), record: (t) => void states[0]!.pending.push(t) },
    broker: () => ({ kind: "manual", send: async (t) => (sent.push(t), states[0]!.pending.push(t), { status: "sent", detail: t.id }) }),
    market: {
      mids: async () => ({ BTC: 100_000 }),
      candles: async () => Array.from({ length: 48 }, (_, i) => ({ t: NOW - i * 3_600_000, o: 100_000, h: 100_250, l: 99_750, c: 100_000, v: 1 })),
      radar: async () => radar(o.ideas ?? []),
    },
    guards: loopConfig({}).guards,
    entries: { today: () => entries, reserve: (max) => (entries < max ? (entries++, true) : false), release: () => void entries-- },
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

const deps = (f: ReturnType<typeof deskFixture>, call: MessagesStream | null, file: string | null = null) => ({ cfg: loopConfig({}), ctx: f.ctx, spend: createSpend(file, () => NOW), call, thesis: () => "", journalTail: () => "" });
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
    expect(s.asked[1]!.tools!.length).toBe(10);
  });

  test("the turn cap ends a decider that keeps calling tools", async () => {
    const f = deskFixture();
    const loop = Array.from({ length: 20 }, (_, i) => msg([{ type: "tool_use", id: `u${i}`, name: "get_radar", input: {} }], "tool_use"));
    const d = { ...deps(f, scripted(loop).call), cfg: { ...loopConfig({}), maxTurns: 3 } };
    const r = await tick(d, [{ tier: "hard", kind: "manual", key: "manual", reason: "manual" }]);
    expect(r.ran).toBe("decider");
    expect(f.lines.at(-1)).toContain("max_turns");
  });

  test("an exhausted budget calls nothing", async () => {
    const f = deskFixture();
    const s = scripted([]);
    const d = { ...deps(f, s.call), cfg: { ...loopConfig({}), dailyBudgetUsd: 0 } };
    expect((await tick(d, [{ tier: "hard", kind: "bigmove", key: "b", reason: "big" }])).ran).toBe("none");
    expect(s.asked).toEqual([]);
  });

  test("rules-only (no API key): the best fresh idea goes through the guards to a ticket", async () => {
    const f = deskFixture({ ideas: [idea({ score: 4 }), idea({ coin: "BTC", side: "long", setup: "sweep_reclaim", score: 6, entry: 99_400, stop: 98_400, target: 102_400 }), idea({ coin: "ETH", score: 1 })] });
    const d = deps(f, null);
    const r = await tick(d, [radarWake]);
    expect(r.ran).toBe("rules");
    expect(f.sent.length).toBe(1);
    expect(f.sent[0]!.intent).toMatchObject({ kind: "open", setup: "sweep_reclaim", entry: 99_400 });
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
