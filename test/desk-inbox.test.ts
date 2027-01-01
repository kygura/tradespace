// The setups inbox (src/desk/inbox.ts), its decider (src/desk/decider.ts), the desk-loop pass (src/desk/inbox-run.ts)
// and the agent tools over it (src/agent/setup-tools.ts). No network: market, brokers and Claude are fakes.
import { describe, expect, test } from "bun:test";
import type { BrokerResult } from "../src/desk/broker.ts";
import type { LedgerState } from "../src/desk/ledger.ts";
import { parseAccount } from "../src/desk/rules.ts";
import { DEFAULT_GUARDS, type DeskCtx, type Radar } from "../src/desk/tools.ts";
import type { DeskAccount } from "../src/desk/types.ts";
import type { Bar } from "../src/types.ts";
import { KeyStore } from "../src/core/auth.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { addSetup, annotateSetup, armSetup, changeSetup, deadBy, freshRead, holdSetup, releaseSetup, INBOX_STATE_KEY, newSetup, updateSetup, readInbox, readSetupWrite, readUnlocks, setMode, SetupError, type ManualSetup } from "../src/desk/inbox.ts";
import { codeGate, llmDecider, rulesCfg, rulesDecider, type DeciderInput } from "../src/desk/decider.ts";
import { inboxCfg, liveRecheck, runInbox, type InboxDeps, type Wake } from "../src/desk/inbox-run.ts";
import { SETUP_TOOLS, ROUTINE_KEY_ID } from "../src/agent/setup-tools.ts";
import type { ToolCtx } from "../src/agent/tools.ts";
import { InputError } from "../src/core/risk.ts";
import { NotFound } from "../src/core/journal.ts";
import { Refused } from "../src/core/propr.ts";
import { flowAt } from "./fixtures/flow.ts";
import { testEngine } from "./fixtures/desk-engine.ts";
import { ProposalStore } from "../src/exec/approvals.ts";

const NOW = Date.UTC(2026, 11, 7, 3);
const iso = (t: number) => new Date(t).toISOString();
const policy = { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 };
const acct = (id: string, size: number): DeskAccount => parseAccount({ id, label: id, platform: "propr", broker: "manual", plan: "pro", size, stage: "eval", enabled: true, policy });
const state = (a: DeskAccount): LedgerState => ({ accountId: a.id, balance: a.size, equity: a.size, dayStartBalance: a.size, highWater: a.size, positions: [], pending: [], updatedAt: "", dayStartMs: 0, daysTraded: [], closed: [], history: [] });
const bars = (c: number, tr: number): Bar[] => Array.from({ length: 48 }, (_, i) => ({ t: NOW - (48 - i) * 3_600_000, o: c, h: c + tr / 2, l: c - tr / 2, c, v: 1 }));

const PLAN = { coin: "btc", side: "long", entries: [99_500], stop: 98_500, targets: [102_500], rationale: "range low reclaim after the sweep", accounts: [] as string[] };
const mk = (over: Record<string, unknown> = {}, by = "you") => newSetup({ ...PLAN, ...over }, { now: NOW, by, taken: new Set() });
const READ = { verdict: "go", bias: "long", thesis: "shorts paid, OI reset after the flush", evidence: ["funding -0.01%/h"], sources: ["https://example.com/a"] };

function fixture(o: { mid?: number; live?: number } = {}) {
  const accounts = [acct("propr-10k", 10_000)];
  const states = accounts.map(state);
  const kv = new MemoryKv();
  // The desk's one engine over the same store the inbox keeps its modes in: an account is dry until setMode says more.
  const { engine, sent } = testEngine({ accounts, states, kv, mode: null, now: () => NOW });
  const radar: Radar = { at: NOW, universe: ["BTC"], ideas: [], features: { BTC: { atr1h: 500 } as never }, signals: [] };
  let calls = 0;
  const ctx: DeskCtx = {
    accounts,
    engine,
    book: { states: () => states, has: (id, t) => states.some((s) => s.accountId === id && s.pending.some((x) => x.id === t)), record: (t) => states.find((s) => s.accountId === t.accountId)!.pending.push(t) },
    broker: () => ({ kind: "manual", send: async (): Promise<BrokerResult> => ({ status: "sent", detail: "unused" }) }),
    // the first mids() call is the loop's own read; later ones are the live re-check
    market: { mids: async () => ({ BTC: calls++ === 0 ? (o.mid ?? 99_450) : (o.live ?? o.mid ?? 99_450) }), candles: async () => bars(99_500, 500), radar: async () => radar },
    guards: DEFAULT_GUARDS,
    journal: () => {},
    thesisFile: "/tmp/desk-inbox-test/THESIS.md",
    now: () => NOW,
  };
  const wakes: Wake[] = [];
  const deps: InboxDeps = {
    kv, ctx, cfg: inboxCfg({}), decider: rulesDecider(rulesCfg({})),
    wake: async (w) => (wakes.push(w), true),
    forced: async (c) => flowAt(c, NOW),
  };
  return { deps, kv, sent, wakes, mids: { BTC: o.mid ?? 99_450 } };
}

const input = (s: ManualSetup, mid: number, perp: DeciderInput["market"]["perp"] = null): DeciderInput => ({
  version: 1, at: iso(NOW), setup: s, trigger: null, market: { coin: s.coin, mid, atr1h: 500, rr: null, signals: [], idea: null, perp }, accounts: [],
  guards: { ...DEFAULT_GUARDS, maxFiresPerWindow: 2, windowMin: 360, firesInWindow: 0 } as DeciderInput["guards"],
});

describe("the model's own numbers are refused, not weighed", () => {
  test("a read with a confidence, a size or a probability is refused whole", () => {
    for (const x of [{ confidence: 0.9 }, { size_mult: 0.5 }, { p_target: 0.6 }]) expect(() => readSetupWrite(mk(), { id: "X", ...READ, ...x }, { now: NOW, by: "routine" })).toThrow();
  });
  test("a setup stored with an old read still runs, and its old numbers change nothing", () => {
    const old = readSetupWrite(mk(), { id: "X", ...READ }, { now: NOW, by: "routine" });
    const s = { ...old, read: { ...old.read!, pTarget: 0.05, confidence: 0.1, sizeMult: 0.1 } } as ManualSetup;
    expect(codeGate(input(s, 99_450), rulesCfg({}))).toBeNull();
  });
});

describe("a setup's timeframe", () => {
  test("kept on submit, changed and cleared on update, refused when unknown", () => {
    const s = mk({ timeframe: "1w" });
    expect(s.timeframe).toBe("1w");
    expect(mk().timeframe).toBeNull();
    expect(updateSetup(s, { id: "X", stop: 98_400 }, { now: NOW, by: "you" }).timeframe).toBe("1w");
    expect(updateSetup(s, { id: "X", timeframe: "4h" }, { now: NOW, by: "you" }).timeframe).toBe("4h");
    expect(updateSetup(s, { id: "X", timeframe: null }, { now: NOW, by: "you" }).timeframe).toBeNull();
    expect(() => mk({ timeframe: "3d" })).toThrow();
  });
  test("the preview says which ATR it used: a weekly setup's stop fails on weekly noise, one with no timeframe says 1h", async () => {
    const line = async (over: Record<string, unknown>) => {
      const f = fixture({ mid: 99_800 });
      f.deps.ctx.market.candles = async (_c, iv) => bars(99_500, iv === "1w" ? 15_000 : 500);
      await addSetup(f.kv, NOW, (taken) => newSetup({ ...PLAN, ...over }, { now: NOW, by: "you", taken }));
      return (await runInbox(f.deps, f.mids)).join();
    };
    expect(await line({ timeframe: "1w" })).toContain("1w ATR 15000");
    expect(await line({})).toContain("no timeframe given");
  });
});

describe("inbox transitions and the read", () => {
  test("a submit is armed, uppercased and waits for its preview", () => {
    const s = mk();
    expect([s.coin, s.state, s.needsPreview, s.read]).toEqual(["BTC", "armed", true, null]);
  });
  test("the stop must sit on the right side", () => expect(() => mk({ stop: 100_000 })).toThrow());
  test("a read is data on the setup, the newest replaces the last, and it ages out", () => {
    const s = readSetupWrite(mk(), { id: "X", ...READ }, { now: NOW, by: "routine" });
    expect(s.state).toBe("armed");
    expect(s.read).toMatchObject({ verdict: "go", bias: "long", by: "routine" });
    expect(freshRead(s, NOW + 60 * 60_000, 180)).not.toBeNull();
    expect(freshRead(s, NOW + 181 * 60_000, 180)).toBeNull();
  });
  test("the read records code's crowd next to the model's consensus: code decides against_consensus on a fresh map, the model's stays marked as the model's without one", () => {
    const c = { consensus: { side: "short", evidence: "funding -40% APR" }, against_consensus: true };
    const fresh = readSetupWrite(mk(), { id: "X", ...READ, ...c }, { now: NOW, by: "routine", forced: flowAt("BTC", NOW, { crowd: "long" }) });
    expect(fresh.read).toMatchObject({ againstConsensus: false, againstBy: "code", consensusBacked: false, crowd: { crowdSide: "long", src: [{ venue: "hyperliquid" }] } });
    const none = readSetupWrite(mk(), { id: "X", ...READ, ...c }, { now: NOW, by: "routine", forced: null });
    expect(none.read).toMatchObject({ againstConsensus: true, againstBy: "model", consensusBacked: null, crowd: null });
  });
  test("the read refuses unknown fields", () => {
    expect(() => readSetupWrite(mk(), { id: "X", ...READ, execute: true }, { now: NOW, by: "routine" })).toThrow();
  });
});

describe("rules decider with the routine's read", () => {
  const d = rulesDecider(rulesCfg({ SETUP_RULES_MAX_FUNDING_BPS: "1" }));
  const withRead = (r: Partial<typeof READ>) => readSetupWrite(mk(), { id: "X", ...READ, ...r }, { now: NOW, by: "routine" });
  test("no read: takes on R:R alone", async () => expect((await d.decide(input(mk(), 99_450))).decision).toBe("take"));
  test("skip, a bias against the side, and hold", async () => {
    expect((await d.decide(input(withRead({ verdict: "skip" }), 99_450))).decision).toBe("skip");
    expect((await d.decide(input(withRead({ bias: "short" }), 99_450))).decision).toBe("skip");
    expect((await d.decide(input(withRead({ verdict: "hold" }), 99_450))).decision).toBe("hold");
  });
  test("a veto annotation skips", async () => {
    const s = annotateSetup(mk(), { id: "X", kind: "risk", view: "against", text: "CPI in 20 minutes", veto: true }, { now: NOW, by: "routine" });
    expect((await d.decide(input(s, 99_450))).decision).toBe("skip");
  });
  test("crowded funding skips a long", async () => {
    const perp = { at: iso(NOW), fundingHourly: 0.0002, oiUsd: 1e9, dayVolumeUsd: 1e9, change24hPct: 1, premiumPct: 0.01 };
    expect((await d.decide(input(mk(), 99_450, perp))).reason).toContain("crowded");
  });
  test("the mark past the stop skips", async () => expect((await d.decide(input(mk(), 98_400))).decision).toBe("skip"));
});

describe("no code R:R bar in the decider (owner: no hard cutoffs)", () => {
  const cfg = rulesCfg({});
  test("rulesCfg has no min R:R and the old env var changes nothing", () => {
    expect("minRR" in cfg).toBe(false);
    expect(rulesCfg({ SETUP_RULES_MIN_RR: "1.5" })).toEqual(cfg);
  });
  test("a setup with no min_rr at R:R 1.1 is not skipped by codeGate, and the rules take it", async () => {
    const s = mk({ targets: [100_600] });
    expect(s.minRR).toBeNull();
    expect(codeGate(input(s, 99_450), cfg)).toBeNull();
    expect((await rulesDecider(cfg).decide(input(s, 99_450))).decision).toBe("take");
  });
  test("a setup with its own min_rr 2 at R:R 1.5 is skipped: the publisher's condition", () => {
    const s = mk({ targets: [101_000], min_rr: 2 });
    expect(codeGate(input(s, 99_450), cfg)).toMatchObject({ decision: "skip", reason: expect.stringContaining("min_rr 2") });
    expect(codeGate(input(mk({ targets: [102_500], min_rr: 2 }), 99_450), cfg)).toBeNull();
  });
  test("no reward to the first target skips", () => {
    const s = mk({ order_type: "market", entries: [], targets: [100_000] });
    expect(codeGate(input(s, 100_200), cfg)).toMatchObject({ decision: "skip", reason: expect.stringContaining("no reward") });
  });
});

describe("the order at the trigger", () => {
  test("a limit's default trigger sits just before its entry, so the order rests", async () => {
    const { triggerOf } = await import("../src/desk/inbox.ts");
    expect(triggerOf(mk())).toEqual({ op: "below", level: 99_748.75 });
  });
  test("rungs the price went through are dropped; all through goes in at market", async () => {
    const { openIn } = await import("../src/desk/inbox-run.ts");
    const s = mk({ entries: [99_500, 99_000] });
    expect(openIn(s, null, "t", NOW, 99_700)).toMatchObject({ orderType: "limit", ladder: [{ price: 99_500 }, { price: 99_000 }] });
    expect(openIn(s, null, "t", NOW, 99_300)).toMatchObject({ orderType: "limit", entry: 99_000 });
    expect(openIn(s, null, "t", NOW, 98_900).orderType).toBe("market");
  });
});

describe("live re-check", () => {
  const trig = { op: "below" as const, level: 99_500 };
  test("no price holds, past the stop skips, a runaway price holds", () => {
    expect(liveRecheck(mk(), trig, 0, 1)).toMatchObject({ ok: false, decision: "hold" });
    expect(liveRecheck(mk(), trig, 98_000, 1)).toMatchObject({ ok: false, decision: "skip" });
    expect(liveRecheck(mk(), trig, 101_500, 1)).toMatchObject({ ok: false, decision: "hold" });
    expect(liveRecheck(mk(), trig, 99_450, 1)).toEqual({ ok: true });
  });
  test("a low R:R is not cut here (it only shrinks size); no reward left skips", () => {
    expect(liveRecheck(mk({ targets: [100_000] }), trig, 99_450, 1)).toEqual({ ok: true }); // R:R 0.5
    expect(liveRecheck(mk({ order_type: "market", entries: [], targets: [100_000] }), null, 100_200, 1)).toMatchObject({ ok: false, decision: "skip", reason: expect.stringContaining("no reward") });
  });
});

describe("llm decider", () => {
  const cfg = { apiKey: "test", model: "claude-opus-5-5", prompt: "p", promptFile: "f", timeoutMs: 5_000 };
  const reply = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  const msg = (text: string, stop = "end_turn") => ({ id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text }], stop_reason: stop, usage: { input_tokens: 1, output_tokens: 1 } });
  test("a valid answer is used", async () => {
    const d = llmDecider(cfg, rulesDecider(rulesCfg({})), null, reply(msg(JSON.stringify({ decision: "hold", reason: "wait for the 1h close", accounts: [], hold_minutes: 2, risk_scale: 1 }))));
    const r = await d.decide(input(mk(), 99_450));
    expect([r.decision, r.hold_minutes]).toEqual(["hold", 5]);
  });
  test("an API error takes nothing unless the owner lets the rules decide", async () => {
    const down = reply({ type: "error", error: { type: "invalid_request_error", message: "credit balance is too low" } }, 400);
    const r = await llmDecider(cfg, rulesDecider(rulesCfg({})), null, down).decide(input(mk(), 99_450));
    expect(r.decision).toBe("hold");
    expect(r.reason).toContain("llm decider unavailable");
    expect((await llmDecider(cfg, rulesDecider(rulesCfg({})), null, down, "rules").decide(input(mk(), 99_450))).decision).toBe("take");
    expect((await llmDecider(cfg, rulesDecider(rulesCfg({})), null, down, "skip").decide(input(mk(), 99_450))).decision).toBe("skip");
  });
  test("bad JSON falls back to the rules", async () => {
    const d = llmDecider(cfg, rulesDecider(rulesCfg({})), null, reply(msg("not json")));
    expect((await d.decide(input(mk(), 99_450))).reason).toContain("llm decider unavailable");
  });
});

describe("a setup whose stop or invalidation has traded is retired", () => {
  const SHORT = { coin: "btc", side: "short", entries: [50_000], stop: 50_300, targets: [48_800], rationale: "short the retest under the breakdown", accounts: [] as string[] };
  test("deadBy: the stop on the wrong side of the window's high or low, then the invalidation level; never once fired", () => {
    const long = mk({ invalidation_level: 99_000 });
    expect(deadBy(long, { hi: 100_200, lo: 99_100 })).toBeNull();
    expect(deadBy(long, { hi: 100_200, lo: 98_999 })).toMatchObject({ why: "invalidation", level: 99_000 });
    expect(deadBy(long, { hi: 100_200, lo: 98_400 })).toMatchObject({ why: "stop", level: 98_500, price: 98_400 });
    const short = newSetup(SHORT, { now: NOW, by: "you", taken: new Set() });
    expect(deadBy(short, { hi: 50_299, lo: 49_000 })).toBeNull();
    expect(deadBy(short, { hi: 50_412, lo: 49_000 })).toMatchObject({ why: "stop", level: 50_300, price: 50_412 });
    expect(deadBy({ ...short, state: "fired" }, { hi: 51_000, lo: 49_000 })).toBeNull();
    expect(deadBy({ ...short, state: "open" }, { hi: 51_000, lo: 49_000 })).toBeNull();
  });
  test("the invalidation level must sit beyond the nearest entry on the stop's side", () => {
    expect(() => mk({ invalidation_level: 99_600 })).toThrow();
    expect(() => newSetup({ ...SHORT, invalidation_level: 49_900 }, { now: NOW, by: "you", taken: new Set() })).toThrow();
  });
  test("runInbox retires it from the window's high (not only the last price), before expiry, and says why", async () => {
    const f = fixture({ mid: 49_900 });
    const froms: number[] = [];
    f.deps.range = async (_c, from) => (froms.push(from), { hi: 50_412, lo: 49_700 });
    await addSetup(f.kv, NOW, (taken) => newSetup({ ...SHORT, expires_in_hours: 0.001 }, { now: NOW - 3_600_000, by: "you", taken }));
    const out = (await runInbox(f.deps, { BTC: 49_900 })).join(" ");
    expect(out).toContain("retired: stop 50300 traded (high 50412)");
    const s = (await readInbox(f.kv)).items[0]!;
    expect([s.state, s.retired?.why, s.retired?.level]).toEqual(["cancelled", "stop", 50_300]);
    expect(froms[0]).toBe(NOW - 3_600_000);
    expect((await runInbox(f.deps, { BTC: 49_900 })).join()).not.toContain("retired");
  });
  test("with no candles, the live mid alone retires it; a level moved later is judged from the move on", async () => {
    const f = fixture({ mid: 98_400 });
    await addSetup(f.kv, NOW, (taken) => newSetup({ ...PLAN, arm: false }, { now: NOW, by: "you", taken }));
    expect((await runInbox(f.deps, { BTC: 98_400 })).join()).toContain("retired: stop 98500 traded (low 98400)");
    const moved = updateSetup(mk({ arm: false }), { id: "x", stop: 98_000 }, { now: NOW + 3_600_000, by: "you" });
    expect(Date.parse(moved.levelsAt!)).toBe(NOW + 3_600_000);
  });
});

describe("runInbox", () => {
  test("previews first, then routes a take by mode: dry by default sends nothing", async () => {
    const f = fixture();
    await addSetup(f.kv, NOW, (taken) => newSetup({ ...PLAN }, { now: NOW, by: "you", taken }));
    const first = await runInbox(f.deps, f.mids);
    expect(first.join()).toContain("previewed");
    const second = await runInbox(f.deps, f.mids);
    expect(second.join()).toContain("fired");
    expect(f.sent).toHaveLength(0);
    expect((await readInbox(f.kv)).items[0]!.state).toBe("fired");
  });
  test("a dry desk logs each preview to the setups log (status dry); otherwise previews stay on the inbox only", async () => {
    for (const logPreviews of [true, false]) {
      const f = fixture({ mid: 99_800 });
      const logged: Array<{ status: string; source: string; accountId: string | null }> = [];
      f.deps.ctx = { ...f.deps.ctx, setups: async (x) => void logged.push(...(x as never[])) };
      f.deps.logPreviews = logPreviews;
      await addSetup(f.kv, NOW, (taken) => newSetup({ ...PLAN }, { now: NOW, by: "routine", taken }));
      expect((await runInbox(f.deps, f.mids)).join()).toContain("previewed");
      expect(logged.map((x) => [x.status, x.source, x.accountId])).toEqual(logPreviews ? [["dry", "manual", "propr-10k"]] : []);
      expect(f.sent).toHaveLength(0);
    }
  });
  test("auto without a fresh read falls back to approve; with one it sends, at the policy's size", async () => {
    for (const withRead of [false, true]) {
      const f = fixture();
      const s = await addSetup(f.kv, NOW, (taken) => newSetup({ ...PLAN }, { now: NOW, by: "you", taken }));
      await setMode(f.kv, NOW, "propr-10k", "auto");
      if (withRead) await changeSetup(f.kv, s.id, NOW, (x) => readSetupWrite(x, { id: s.id, ...READ }, { now: NOW, by: "routine" }));
      await runInbox(f.deps, f.mids);
      await runInbox(f.deps, f.mids);
      const queued = (await new ProposalStore(f.kv).list(NOW)).filter((p) => p.source === "engine");
      // With a read the ticket goes out as auto sends it; without one it is held to approve: queued, nothing sent.
      expect([f.sent.length, queued.length]).toEqual(withRead ? [1, 0] : [0, 1]);
      // The policy's 0.5%, and a little under it: the engine counts the fees in the risk it sizes to.
      if (withRead) expect(f.sent[0]!.riskPct!).toBeGreaterThan(0.4), expect(f.sent[0]!.riskPct!).toBeLessThanOrEqual(0.5);
    }
  });
  test("the crowded-side gate runs in code before any decider: against crowded shorts not breaking holds, and the decider is never asked", async () => {
    // The long setup against crowded shorts: code holds it. A decider that would take is never called.
    for (const [flow, held] of [[flowAt("BTC", NOW, { crowd: "short" }), true], [flowAt("BTC", NOW, { crowd: "short", breaking: true }), false], [flowAt("BTC", NOW, { crowd: "long" }), false], [null, true], [flowAt("BTC", NOW - 3 * 3_600_000), true]] as const) {
      const f = fixture();
      let asked = 0;
      f.deps.decider = { name: "llm", decide: async () => (asked++, { decision: "take" as const, reason: "looks good" }) };
      f.deps.forced = async () => flow;
      await addSetup(f.kv, NOW, (taken) => newSetup({ ...PLAN }, { now: NOW, by: "you", taken }));
      await runInbox(f.deps, f.mids);
      const out = (await runInbox(f.deps, f.mids)).join(" ");
      const item = (await readInbox(f.kv)).items[0]!;
      if (held) {
        expect([asked, item.state, out]).toEqual([0, "armed", expect.stringContaining("held")]);
        expect(item.events.at(-1)!.what).toMatch(/crowd is unknown|trapped side not breaking yet/);
        expect(f.wakes.filter((w) => /hold/.test(JSON.stringify(w)))).toHaveLength(0);
      } else expect([asked, item.state]).toEqual([1, "fired"]);
    }
  });
  test("the decider gets the coin's daily volatility and the stop in normal days, and null when the scan has none", async () => {
    const vol = { coin: "BTC", tf: "1d", at: NOW, close: 99_450, range: { abs: 3_800, pct: 3.82, rank: 62, days: 365, trend: "rising" }, realized: { d7: null, d14: null, d30: null }, dvol: null };
    for (const dayVol of [{ BTC: vol }, undefined]) {
      const f = fixture();
      const seen: DeciderInput[] = [];
      f.deps.decider = { name: "llm", decide: async (x) => (seen.push(x), { decision: "hold" as const, reason: "wait", hold_minutes: 15 }) };
      const radar = { ...(await f.deps.ctx.market.radar()), dayVol } as Radar;
      f.deps.ctx.market.radar = async () => radar;
      await addSetup(f.kv, NOW, (taken) => newSetup({ ...PLAN }, { now: NOW, by: "you", taken }));
      await runInbox(f.deps, f.mids);
      await runInbox(f.deps, f.mids);
      expect(seen).toHaveLength(1);
      if (dayVol) expect(seen[0]!.market.volatility).toMatch(/^BTC normal 1d range 3\.8% \(62nd percentile of its 1y, rising\); stop 0\.96% away is 0\.25x a normal 1d range/);
      else expect(seen[0]!.market.volatility).toBeNull();
    }
  });
  test("a setup's own crowd line decides at the trigger: the matching stance fires, with or against, the other one holds; an update can set or clear it", async () => {
    const why = "one line that says why it pays";
    for (const [crowd, stance, fires] of [["short", "against", true], ["short", "with", false], ["long", "with", true], ["long", "against", false], ["none", "none", true], ["none", "against", false]] as const) {
      const f = fixture();
      f.deps.forced = async () => flowAt("BTC", NOW, { crowd });
      await addSetup(f.kv, NOW, (taken) => newSetup({ ...PLAN, crowd: { stance, why } }, { now: NOW, by: "you", taken }));
      await runInbox(f.deps, f.mids);
      await runInbox(f.deps, f.mids);
      expect([crowd, stance, (await readInbox(f.kv)).items[0]!.state]).toEqual([crowd, stance, fires ? "fired" : "armed"]);
    }
    const s = newSetup({ ...PLAN }, { now: NOW, by: "you", taken: new Set() });
    const set = updateSetup(s, { id: s.id, crowd: { stance: "against", why } }, { now: NOW, by: "you" });
    expect([s.crowdClaim, set.crowdClaim, updateSetup(set, { id: s.id, tags: ["x"] }, { now: NOW, by: "you" }).crowdClaim, updateSetup(set, { id: s.id, crowd: null }, { now: NOW, by: "you" }).crowdClaim]).toEqual([null, { stance: "against", why }, { stance: "against", why }, null]);
  });
  describe("the key that armed it is over before the trigger", () => {
    const armed = async (by: "key" | "owner" | "none" = "key") => {
      const f = fixture();
      const keys = new KeyStore(f.kv);
      const { record } = await keys.create("claude", ["journal:write"]);
      await addSetup(f.kv, NOW, (taken) => newSetup({ ...PLAN }, { now: NOW, by: "claude", key: by === "none" ? undefined : record.id, taken }));
      const s = (await readInbox(f.kv)).items[0]!;
      // The owner holds it and lets it go himself: it is his now.
      if (by === "owner") await changeSetup(f.kv, s.id, NOW, (x) => releaseSetup(holdSetup(x, { now: NOW, by: "you", reason: "look" }), { now: NOW, by: "you", key: "owner" }));
      await runInbox(f.deps, f.mids);
      const state = async () => { const out = await runInbox(f.deps, f.mids); const x = (await readInbox(f.kv)).items[0]!; return { out: out.join(), state: x.state, why: x.decision?.reason }; };
      return { f, keys, id: record.id, state };
    };
    test("revoked or past its last day: it stands down and nothing is sent", async () => {
      const a = await armed();
      await a.keys.revoke(a.id);
      expect(await a.state()).toMatchObject({ state: "skipped", why: expect.stringContaining("its agent key claude was revoked") });
      const b = await armed();
      await b.keys.setLimits(b.id, { until: "2026-12-06" });
      expect(await b.state()).toMatchObject({ state: "skipped", why: expect.stringContaining("ended on 2026-12-06") });
      expect([...a.f.sent, ...b.f.sent]).toEqual([]);
      // The owner can still arm it: then it is his.
      await changeSetup(a.f.kv, (await readInbox(a.f.kv)).items[0]!.id, NOW, (x) => armSetup(x, { now: NOW, by: "you", key: "owner" }));
      await a.state();
      expect((await a.state()).state).not.toBe("skipped");
    });
    test("on its last day, paused, the owner's own and one with no key on record: fired as before", async () => {
      const a = await armed();
      await a.keys.setLimits(a.id, { until: "2026-12-07" });
      expect((await a.state()).state).toBe("fired");
      const p = await armed();
      await p.keys.pause(p.id, true);
      expect((await p.state()).state).toBe("fired");
      const o = await armed("owner");
      await o.keys.revoke(o.id);
      expect((await o.state()).state).toBe("fired");
      expect((await (await armed("none")).state()).state).toBe("fired");
    });
    test("what it opens is put down to it, and what the owner took over is not", async () => {
      for (const by of ["key", "owner"] as const) {
        const a = await armed(by);
        const keys: unknown[] = [], engine = a.f.deps.ctx.engine;
        a.f.deps.ctx.engine = (i, o) => (o?.preview || keys.push(o?.key), engine(i, o));
        await a.state();
        expect(keys).toEqual([by === "key" ? a.id : undefined]);
      }
    });
    test("revoked while the decider was thinking: not sent", async () => {
      const a = await armed();
      a.f.deps.decider = { name: "llm", decide: async () => (await a.keys.revoke(a.id), { decision: "take" as const, reason: "looks good" }) };
      expect((await a.state()).state).toBe("skipped");
    });
    test("keys that can't be read: it stays armed and fires once they can", async () => {
      const a = await armed();
      const get = a.f.kv.get.bind(a.f.kv);
      a.f.kv.get = (async (k: string) => { if (k === "agent:keys") throw new Error("down"); return get(k); }) as typeof get;
      expect(await a.state()).toMatchObject({ state: "armed", out: expect.stringContaining("waits: the agent keys can't be read") });
      a.f.kv.get = get;
      expect((await a.state()).state).toBe("fired");
    });
  });
  test("a price that ran away before the send holds the take", async () => {
    const f = fixture({ live: 101_500 });
    await addSetup(f.kv, NOW, (taken) => newSetup({ ...PLAN }, { now: NOW, by: "you", taken }));
    await runInbox(f.deps, f.mids);
    const out = await runInbox(f.deps, f.mids);
    expect(out.join()).toContain("held");
    expect((await readInbox(f.kv)).items[0]!.state).toBe("armed");
  });
  test("near the trigger wakes the routine once", async () => {
    const f = fixture({ mid: 100_000 });
    await addSetup(f.kv, NOW, (taken) => newSetup({ ...PLAN }, { now: NOW, by: "you", taken }));
    await runInbox(f.deps, f.mids);
    await runInbox(f.deps, f.mids);
    await runInbox(f.deps, f.mids);
    expect(f.wakes.filter((w) => w.detail.type === "setup_near")).toHaveLength(1);
  });
  test("the review wake follows the scan schedule, once per slot, and only with something live", async () => {
    const f = fixture({ mid: 120_000 });
    const review = () => f.wakes.filter((w) => w.detail.type === "setup_review");
    await runInbox(f.deps, f.mids);
    expect(review()).toHaveLength(0);
    await addSetup(f.kv, NOW, (taken) => newSetup({ ...PLAN }, { now: NOW, by: "you", taken }));
    await runInbox(f.deps, f.mids);
    await runInbox(f.deps, f.mids);
    expect(review()).toHaveLength(1);
    expect(review()[0]!.text).toContain("on the scan schedule (2h to 4h apart)");
    f.deps.ctx.now = () => NOW + 10 * 60_000; // 03:10, past the 03:05 slot
    await runInbox(f.deps, f.mids);
    f.deps.ctx.now = () => NOW + 60 * 60_000; // 04:00, no new slot
    await runInbox(f.deps, f.mids);
    expect(review()).toHaveLength(2);
  });
  test("desk:inbox:state is read once per process, then kept in memory; a fresh process reads it again", async () => {
    const f = fixture({ mid: 120_000 });
    let stateReads = 0;
    const get = f.kv.get.bind(f.kv);
    f.kv.get = async (k: string) => (k === INBOX_STATE_KEY && stateReads++, get(k));
    await addSetup(f.kv, NOW, (taken) => newSetup({ ...PLAN }, { now: NOW, by: "you", taken }));
    for (let i = 0; i < 4; i++) await runInbox(f.deps, f.mids);
    expect(stateReads).toBe(1);
    expect(f.wakes.filter((w) => w.detail.type === "setup_review")).toHaveLength(1);
    const written = (await get(INBOX_STATE_KEY)) as { lastReviewWakeAt: string | null };
    expect(written.lastReviewWakeAt).not.toBeNull();
    // A restarted desk (a new store client here) reads the state once and does not wake the review again this slot.
    const g = fixture({ mid: 120_000 });
    await g.kv.set(INBOX_STATE_KEY, written);
    await addSetup(g.kv, NOW, (taken) => newSetup({ ...PLAN }, { now: NOW, by: "you", taken }));
    await runInbox(g.deps, g.mids);
    await runInbox(g.deps, g.mids);
    expect(g.wakes.filter((w) => w.detail.type === "setup_review")).toHaveLength(0);
  });
});

describe("who can send, and how often", () => {
  test("one pass never fires more setups than the limit", async () => {
    const f = fixture();
    f.deps.cfg = { ...f.deps.cfg, maxFires: 1 };
    // Two live plans on one side need the second to be submitted by hand into the store.
    const a = mk(), b = { ...mk(), id: "SECOND" };
    await f.kv.setIfVersion("desk:inbox", 0, { items: [a, b].map((s) => ({ ...s, needsPreview: false })), updatedAt: iso(NOW) });
    await runInbox(f.deps, f.mids);
    expect((await readInbox(f.kv)).items.filter((x) => x.state === "fired")).toHaveLength(1);
  });
  test("a send cut off by a restart is settled from the engine's log, or said to be unknown; never sent again", async () => {
    for (const logged of [true, false]) {
      const f = fixture();
      const at = iso(NOW - 6 * 60_000);
      await f.kv.setIfVersion("desk:inbox", 0, { items: [{ ...mk(), state: "fired", fired: { at, lines: ["routing"] } }], updatedAt: iso(NOW) });
      if (logged) await f.kv.setIfVersion("engine:log", 0, [{ at: iso(NOW - 5.5 * 60_000), accountId: "propr-10k", coin: "BTC", side: "long", status: "placed", reasons: ["2 orders"] }]);
      await runInbox(f.deps, f.mids);
      const s = (await readInbox(f.kv)).items[0]!;
      expect(s.state).toBe("fired");
      expect(s.fired!.lines.join()).toContain(logged ? "propr-10k: placed" : "a restart cut the send off");
      expect([f.sent.length, f.wakes.filter((w) => w.id.startsWith("setup-cut-")).length]).toEqual([0, 1]);
    }
  });
  test("new levels clear the read; a note does not", () => {
    const s = readSetupWrite(mk(), { id: "x", ...READ }, { now: NOW, by: "routine" });
    expect(updateSetup(s, { id: "x", stop: 98_000 }, { now: NOW, by: "you" }).read).toBeNull();
    expect(updateSetup(s, { id: "x", rationale: "same trade, better words" }, { now: NOW, by: "you" }).read).not.toBeNull();
  });
  test("a read by the key that armed the setup does not unlock auto; another key's does", async () => {
    for (const reader of ["k1", "k2"]) {
      const f = fixture();
      const s = await addSetup(f.kv, NOW, (taken) => newSetup({ ...PLAN }, { now: NOW, by: "claude-ai", key: "k1", taken }));
      await setMode(f.kv, NOW, "propr-10k", "auto");
      await changeSetup(f.kv, s.id, NOW, (x) => readSetupWrite(x, { id: s.id, ...READ }, { now: NOW, by: "claude-ai", key: reader }));
      await runInbox(f.deps, f.mids);
      await runInbox(f.deps, f.mids);
      expect([reader, f.sent.length]).toEqual([reader, reader === "k1" ? 0 : 1]);
    }
  });
  test("an agent's setup never retires the owner's, and a logged one never retires an armed one", async () => {
    const add = async (first: [string, boolean], second: [string, boolean]) => {
      const kv = new MemoryKv();
      const submit = SETUP_TOOLS.find((t) => t.name === "setup_submit")!;
      for (const [keyId, arm] of [first, second]) await submit.run({ ...PLAN, arm }, { env: {}, kv, journal: null as never, caller: { keyId, name: keyId }, now: () => NOW });
      const [b, a] = (await readInbox(kv)).items;
      return [a!.state, b!.state];
    };
    expect(await add(["owner", true], ["k1", true])).toEqual(["armed", "armed"]);
    expect(await add(["owner", false], ["k1", true])).toEqual(["logged", "armed"]);
    expect(await add(["k1", true], ["k2", false])).toEqual(["armed", "logged"]);
    expect(await add(["k1", true], ["owner", true])).toEqual(["cancelled", "armed"]);
    expect(await add(["k1", true], ["k2", true])).toEqual(["cancelled", "armed"]);
  });
});

describe("agent setup tools", () => {
  const ctx = (kv: MemoryKv, keyId = "k1", env: Record<string, string> = {}): ToolCtx => ({ env, kv, journal: null as never, caller: { keyId, name: "claude-ai" }, now: () => NOW });
  const tool = (n: string) => SETUP_TOOLS.find((t) => t.name === n)!;
  test("submit, read, list; nothing sends", async () => {
    const kv = new MemoryKv();
    const s = (await tool("setup_submit").run({ ...PLAN }, ctx(kv))) as ManualSetup;
    expect(s.state).toBe("armed");
    await tool("setup_read").run({ id: s.id.toLowerCase(), ...READ }, ctx(kv));
    const list = (await tool("setups_inbox").run({}, ctx(kv))) as { items: ManualSetup[] };
    expect(list.items[0]!.read?.verdict).toBe("go");
  });
  test("the routine's key logs a setup without arming it", async () => {
    const kv = new MemoryKv();
    expect(((await tool("setup_submit").run({ ...PLAN }, ctx(kv, ROUTINE_KEY_ID))) as ManualSetup).state).toBe("logged");
    expect(((await tool("setup_submit").run({ ...PLAN, stop: 98_000 }, ctx(kv, ROUTINE_KEY_ID, { SETUP_ROUTINE_ARMS: "1" }))) as ManualSetup).state).toBe("armed");
  });
  test("errors map to the API's statuses", async () => {
    const kv = new MemoryKv();
    await expect(tool("setup_submit").run({ coin: "BTC" }, ctx(kv))).rejects.toBeInstanceOf(InputError);
    await expect(tool("setup_hold").run({ id: "NOPE" }, ctx(kv))).rejects.toBeInstanceOf(NotFound);
    const s = (await tool("setup_submit").run({ ...PLAN }, ctx(kv))) as ManualSetup;
    await tool("setup_cancel").run({ id: s.id }, ctx(kv));
    await expect(tool("setup_hold").run({ id: s.id }, ctx(kv))).rejects.toBeInstanceOf(Refused);
  });
  test("only desk_mode_set needs trade:execute", () => {
    expect(SETUP_TOOLS.filter((t) => t.scope === "trade:execute").map((t) => t.name)).toEqual(["desk_mode_set"]);
    expect(SetupError).toBeDefined();
  });
});

describe("the agent API over the inbox", async () => {
  const { createApp } = await import("../src/journal/app.ts");
  const { Journal } = await import("../src/journal/store.ts");
  const { KeyStore } = await import("../src/core/auth.ts");
  const ENV_KEY = "k".repeat(16) + "0123456789abcdef";
  async function setup(env: Record<string, string> = {}) {
    const kv = new MemoryKv();
    const ks = new KeyStore(kv);
    const writeKey = (await ks.create("claude", ["journal:read", "journal:write"])).key;
    const execKey = (await ks.create("desk", ["trade:read", "trade:execute"])).key;
    const app = createApp({ env: { AGENT_KEY: ENV_KEY, ...env }, journal: new Journal(kv), readRegimeFn: async (_e, now) => ({ at: now, m: null, error: null }), agent: { editor: null, now: () => NOW } });
    const call = (path: string, init: { method?: string; key?: string; json?: unknown } = {}) =>
      app(new Request(`https://desk.example${path}`, { method: init.method ?? "GET", headers: init.key ? { authorization: `Bearer ${init.key}` } : {}, body: init.json === undefined ? undefined : JSON.stringify(init.json) }));
    return { kv, call, writeKey, execKey };
  }
  test("a write key submits, reads and tracks; modes need trade:execute", async () => {
    const { call, writeKey, execKey } = await setup();
    const r = await call("/api/v1/inbox", { method: "POST", key: writeKey, json: PLAN });
    expect(r.status).toBe(201);
    const s = (await r.json()) as ManualSetup;
    expect((await call(`/api/v1/inbox/${s.id}/read`, { method: "POST", key: writeKey, json: READ })).status).toBe(200);
    expect((await call(`/api/v1/inbox/${s.id}/hold`, { method: "POST", key: writeKey, json: { reason: "CPI" } })).status).toBe(200);
    expect((await call("/api/v1/inbox/NOPE", { key: writeKey })).status).toBe(404);
    expect((await call("/api/v1/desk-modes", { method: "PUT", key: writeKey, json: { account: "propr-10k", mode: "auto" } })).status).toBe(403);
    expect((await call("/api/v1/desk-modes", { method: "PUT", key: execKey, json: { account: "propr-10k", mode: "auto" } })).status).toBe(409);
    expect((await call("/api/v1/desk-modes", { method: "PUT", key: execKey, json: { account: "propr-10k", mode: "approve" } })).status).toBe(200);
  });
  test("the routine's key reads, submits (logged), annotates and writes reads; never modes, cancels or MCP", async () => {
    const { call, kv } = await setup();
    const r = await call("/api/v1/inbox", { method: "POST", key: ENV_KEY, json: PLAN });
    const s = (await r.json()) as ManualSetup;
    expect([r.status, s.state]).toEqual([201, "logged"]);
    expect((await call(`/api/v1/inbox/${s.id}/read`, { method: "POST", key: ENV_KEY, json: READ })).status).toBe(200);
    // A setup the routine armed under the key's old name stays locked to its own read: the saved id has not moved.
    expect(readUnlocks({ armKey: "env:THESIS_AGENT_KEY" }, (await readInbox(kv)).items.find((x) => x.id === s.id)!.read)).toBe(false);
    expect((await call(`/api/v1/inbox/${s.id}/annotate`, { method: "POST", key: ENV_KEY, json: { kind: "narrative", view: "supports", text: "shorts crowded into the low" } })).status).toBe(200);
    expect((await call(`/api/v1/inbox/${s.id}/arm`, { method: "POST", key: ENV_KEY })).status).toBe(403);
    expect((await call(`/api/v1/inbox/${s.id}/cancel`, { method: "POST", key: ENV_KEY, json: {} })).status).toBe(403);
    expect((await call("/api/v1/desk-modes", { method: "PUT", key: ENV_KEY, json: { account: "propr-10k", mode: "auto" } })).status).toBe(403);
    expect((await call("/api/mcp", { method: "POST", key: ENV_KEY, json: { jsonrpc: "2.0", id: 1, method: "tools/list" } })).status).toBe(403);
  });
});

describe("one live plan per coin and side", () => {
  const ctx = (kv: MemoryKv): ToolCtx => ({ env: {}, kv, journal: null as never, caller: { keyId: "k1", name: "claude-ai" }, now: () => NOW });
  const tool = (n: string) => SETUP_TOOLS.find((t) => t.name === n)!;
  const items = async (kv: MemoryKv) => (await readInbox(kv)).items;
  test("a new setup retires the live one on the same coin and side, marked with its id", async () => {
    const kv = new MemoryKv();
    const a = (await tool("setup_submit").run({ ...PLAN }, ctx(kv))) as ManualSetup;
    const b = (await tool("setup_submit").run({ ...PLAN, entries: [99_000], stop: 98_000 }, ctx(kv))) as ManualSetup;
    const [nb, na] = await items(kv);
    expect(nb!.id).toBe(b.id);
    expect(nb!.state).toBe("armed");
    expect(nb!.replaces).toEqual([a.id]);
    expect(na!.state).toBe("cancelled");
    expect(na!.replacedBy).toBe(b.id);
    expect(na!.events.at(-1)!.what).toBe(`replaced by ${b.id}`);
  });
  test("another chart is another setup, the owner's own too; the same chart still replaces", async () => {
    const kv = new MemoryKv();
    const put = (timeframe?: string) => tool("setup_submit").run({ ...PLAN, ...(timeframe ? { timeframe } : {}) }, ctx(kv)) as Promise<ManualSetup>;
    const [d, h] = [await put("1d"), await put("1h")];
    const h2 = await put("1h");
    const state = Object.fromEntries((await items(kv)).map((x) => [x.id, x.state]));
    expect([state[d.id], state[h.id], state[h2.id]]).toEqual(["armed", "cancelled", "armed"]);
  });
  test("the other side and other coins stay live", async () => {
    const kv = new MemoryKv();
    await tool("setup_submit").run({ ...PLAN }, ctx(kv));
    await tool("setup_submit").run({ ...PLAN, coin: "eth", entries: [3_000], stop: 2_900, targets: [3_300] }, ctx(kv));
    await tool("setup_submit").run({ ...PLAN, side: "short", entries: [101_000], stop: 102_000, targets: [99_000] }, ctx(kv));
    expect((await items(kv)).map((x) => x.state)).toEqual(["armed", "armed", "armed"]);
  });
  test("replaces names others to retire; open trades are never touched", async () => {
    const kv = new MemoryKv();
    const eth = (await tool("setup_submit").run({ ...PLAN, coin: "eth", entries: [3_000], stop: 2_900, targets: [3_300] }, ctx(kv))) as ManualSetup;
    const open = (await tool("trade_log").run({ coin: "btc", side: "long", fill_price: 99_400, stop: 98_500, rationale: "taken by hand" }, ctx(kv))) as ManualSetup;
    const n = (await tool("setup_submit").run({ ...PLAN, replaces: [eth.id.toLowerCase()] }, ctx(kv))) as ManualSetup;
    const all = await items(kv);
    expect(all.find((x) => x.id === eth.id)!.state).toBe("cancelled");
    expect(all.find((x) => x.id === open.id)!.state).toBe("open");
    expect(n.replaces).toEqual([eth.id]);
  });
  test("the list carries the edge, newest first; nothing under 2:1 is refused", async () => {
    const kv = new MemoryKv();
    const lo = (await tool("setup_submit").run({ ...PLAN, targets: [101_200] }, ctx(kv))) as ManualSetup; // ~1.6R
    const hi = (await tool("setup_submit").run({ ...PLAN, coin: "sol", entries: [100], stop: 95, targets: [115] }, ctx(kv))) as ManualSetup; // ~3R
    await tool("setup_read").run({ id: lo.id, ...READ }, ctx(kv));
    await tool("setup_read").run({ id: hi.id, ...READ }, ctx(kv));
    type E = ManualSetup & { edge: { firms: { breakout: { rr: number } } } };
    const l = (await tool("setups_inbox").run({}, ctx(kv))) as { items: E[] };
    expect(l.items.map((x) => x.id)).toEqual([hi.id, lo.id]);
    expect(l.items[1]!.edge.firms.breakout.rr).toBeLessThan(2);
    expect(l.items[1]!.state).toBe("armed");
  });
});
