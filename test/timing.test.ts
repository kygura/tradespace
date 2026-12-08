// The setup timing layer (src/desk/timing.ts, docs/timing-spec.md section 2): armed, triggered, stale; the decider gate
// in the desk loop; the acceptance ticks from test/fixtures/forced-tick.ts.
import { describe, expect, test } from "bun:test";
import { MemoryKv } from "../src/journal/store.ts";
import { addSetup, newSetup, readInbox, updateSetup, type ManualSetup } from "../src/desk/inbox.ts";
import { checkView, evaluateTiming, hasTiming, timingAllows, timingBrief, timingPass } from "../src/desk/timing.ts";
import { closeThesis, revise } from "../src/thesis/ledger.ts";
import { ThesisStore } from "../src/thesis/store.ts";
import type { RevisionInput } from "../src/thesis/contract.ts";
import type { Tape } from "../src/thesis/checks.ts";
import { forcedOf } from "../src/watch/forced.ts";
import { crowdedLongTick, NOW } from "./fixtures/forced-tick.ts";
import { flowAt } from "./fixtures/flow.ts";
import { inboxCfg, runInbox, type InboxDeps } from "../src/desk/inbox-run.ts";
import type { Decider } from "../src/desk/decider.ts";
import { DEFAULT_GUARDS, type DeskCtx } from "../src/desk/tools.ts";
import { configView, parseConfig, triggeredTtlMin } from "../src/watch/config.ts";

const H = 3_600_000;
const tapeOf = (swept: boolean): Tape => {
  const i = crowdedLongTick(swept);
  return { now: NOW, coins: { BTC: { snapshot: { ...i.snap, forced: forcedOf(i) }, bars1h: i.bars1h, oiRing: i.ring, liq: i.liq } } };
};

// A short into the swept high: trapped longs must break.
const SHORT = { coin: "BTC", side: "short", entries: [104.8], stop: 106.5, targets: [101], rationale: "crowded longs into the 105 pocket", accounts: [] as string[] };
const TIMING = { checks: [{ kind: "funding_sign", asset: "BTC", sign: "positive" }], forced: true };
const mk = (over: Record<string, unknown> = {}) => newSetup({ ...SHORT, timing: TIMING, ...over }, { now: NOW, by: "you", taken: new Set() });

const rev = (over: Partial<RevisionInput> = {}): RevisionInput => ({
  stance: "short", summary: "longs crowded into the high; the sweep should flush them", reason: "funding extreme, OI built", runId: null, author: "agent",
  addClaims: [{ kind: "invalidation", text: "acceptance above 108", check: { kind: "price_vs_level", asset: "BTC", op: ">", level: 108 } }], retireClaimIds: [], evidence: [], ...over,
});
let n = 0;
const deps = () => ({ now: () => new Date(NOW - H), id: () => `id-${++n}` });

async function withThesis(kv = new MemoryKv()) {
  const store = new ThesisStore(kv);
  const r = await revise(store, { kind: "asset", key: "BTC" }, rev(), deps());
  return { kv, store, id: r.thesis.id };
}

describe("setup schema", () => {
  test("timing and thesis_id parse; a check goes through the ledger's own parser", () => {
    const s = mk({ thesis_id: "T1" });
    expect(s.thesisId).toBe("T1");
    expect(s.timing).toEqual({ checks: [{ kind: "funding_sign", asset: "BTC", sign: "positive" }], forced: true });
    expect(hasTiming(s)).toBe(true);
    expect(() => mk({ timing: { checks: [{ kind: "price_vs_level", asset: "BTC", op: "~", level: 1 }] } })).toThrow();
    expect(() => mk({ timing: { checks: [] } })).toThrow(); // no check and no forced
    expect(() => mk({ timing: { ...TIMING, extra: 1 } })).toThrow();
  });
  test("a setup without thesis_id is warned; one without timing runs as before", () => {
    const s = newSetup(SHORT, { now: NOW, by: "you", taken: new Set() });
    expect(s.events.at(-1)!.what).toContain("no thesis_id");
    expect([hasTiming(s), timingAllows(s), timingBrief(s)]).toEqual([false, true, null]);
  });
  test("an old setup (no timing fields) still passes", () => {
    const s = newSetup(SHORT, { now: NOW, by: "you", taken: new Set() }) as Partial<ManualSetup>;
    delete s.thesisId;
    delete s.timing;
    delete s.timingState;
    expect(timingAllows(s as ManualSetup)).toBe(true);
  });
  test("an update to the trigger or the thesis clears the timing state", () => {
    const s = { ...mk(), timingState: { state: "stale" } } as unknown as ManualSetup;
    expect(updateSetup(s, { id: s.id, thesis_id: "T2" }, { now: NOW, by: "you" }).timingState).toBeNull();
    expect(updateSetup(s, { id: s.id, stop: 107 }, { now: NOW, by: "you" }).timingState).toEqual(s.timingState!);
  });
});

describe("state transitions", () => {
  test("acceptance: swept high → trapped long breaking → the short setup goes armed → triggered", async () => {
    const t = tapeOf(true);
    expect(t.coins.BTC!.snapshot.forced).toMatchObject({ trappedSide: "long", breaking: true });
    const { store, id } = await withThesis();
    const doc = await store.read({ kind: "asset", key: "BTC" });
    const lookup = (x: string) => doc!.theses.find((r) => r.thesis.id === x) ?? null;
    const unswept = evaluateTiming(mk({ thesis_id: id }), tapeOf(false), lookup, NOW);
    expect(unswept.state).toBe("armed");
    expect(unswept.reason).toContain("trapped longs not breaking yet");
    const s = { ...mk({ thesis_id: id }), timingState: unswept };
    const v = evaluateTiming(s, t, lookup, NOW);
    expect(v.state).toBe("triggered");
    expect(v.forced).toMatchObject({ need: "long", trappedSide: "long", breaking: true, met: true });
    expect(v.thesis).toMatchObject({ id, status: "open", stance: "short", invalidationTriggered: false });
    // Sticky: the sweep is a moment; triggered holds on the next quiet tick.
    expect(evaluateTiming({ ...s, timingState: v }, tapeOf(false), lookup, NOW + H).state).toBe("triggered");
  });
  test("a triggered setup older than the TTL is read again from scratch: re-armed when the trigger is gone, a new spell when it holds", async () => {
    const { store, id } = await withThesis();
    const doc = await store.read({ kind: "asset", key: "BTC" });
    const lookup = (x: string) => doc!.theses.find((r) => r.thesis.id === x) ?? null;
    const s = mk({ thesis_id: id });
    const v = evaluateTiming(s, tapeOf(true), lookup, NOW, 240);
    expect(v.state).toBe("triggered");
    // Inside the TTL it stays triggered on a quiet tick.
    expect(evaluateTiming({ ...s, timingState: v }, tapeOf(false), lookup, NOW + 3 * H, 240).state).toBe("triggered");
    // Past it, with the trapped side no longer breaking: armed, and the reason says why.
    const old = evaluateTiming({ ...s, timingState: v }, tapeOf(false), lookup, NOW + 4 * H, 240);
    expect(old).toMatchObject({ state: "armed", reason: expect.stringMatching(/^trigger expired after 4h, read again: waiting for trigger: .*trapped longs not breaking yet/) });
    // Past it with every condition still met: triggered again, from now.
    const again = evaluateTiming({ ...s, timingState: v }, tapeOf(true), lookup, NOW + 5 * H, 240);
    expect(again).toMatchObject({ state: "triggered", since: new Date(NOW + 5 * H).toISOString(), reason: expect.stringMatching(/^trigger expired after 4h, read again: triggered/) });
    // No TTL: sticky as before.
    expect(evaluateTiming({ ...s, timingState: v }, tapeOf(false), lookup, NOW + 48 * H).state).toBe("triggered");
  });
  test("radar/config.json timing.triggeredTtl is a timeframe, 15m to 1w; anything else is dropped and named", () => {
    expect(triggeredTtlMin(parseConfig("{}").config)).toBe(240);
    expect(triggeredTtlMin(parseConfig(JSON.stringify({ timing: { triggeredTtl: "1d" } })).config)).toBe(1440);
    for (const bad of ["5m", "2w", 4, "soon"]) {
      const r = parseConfig(JSON.stringify({ timing: { triggeredTtl: bad } }));
      expect([r.dropped, triggeredTtlMin(r.config)]).toEqual([["timing.triggeredTtl"], 240]);
    }
    expect(configView(parseConfig(JSON.stringify({ timing: { triggeredTtl: "2h" } })).config).timing).toEqual({ triggeredTtl: "2h" });
  });
  test("armed shows the distance to each condition", () => {
    const s = mk({ timing: { checks: [{ kind: "price_vs_level", asset: "BTC", op: ">=", level: 105.6 }] } });
    const v = evaluateTiming(s, tapeOf(false), () => null, NOW);
    expect(v.state).toBe("armed");
    expect(v.checks[0]!.away).toMatch(/^mark 104\.4 needs >= 105\.6 \(\+1\.15%/);
  });
  test("a long setup on the same tick needs trapped shorts: armed", () => {
    const s = mk({ side: "long", entries: [103.9], stop: 102, targets: [106] });
    const v = evaluateTiming(s, tapeOf(true), () => null, NOW);
    expect(v.state).toBe("armed");
    expect(v.reason).toContain("trapped side is long, needs short");
  });
  test("an invalidated or closed thesis goes stale, and stale is terminal", async () => {
    const { store, id } = await withThesis();
    await closeThesis(store, id, "done", deps());
    const doc = await store.read({ kind: "asset", key: "BTC" });
    const lookup = (x: string) => doc!.theses.find((r) => r.thesis.id === x) ?? null;
    const v = evaluateTiming(mk({ thesis_id: id }), tapeOf(true), lookup, NOW);
    expect([v.state, v.reason]).toEqual(["stale", `thesis ${id} is closed`]);
    const triggeredBefore = { ...mk({ thesis_id: id }), timingState: { ...v, state: "triggered" as const } };
    expect(evaluateTiming(triggeredBefore, tapeOf(true), lookup, NOW).state).toBe("stale");
    expect(evaluateTiming({ ...mk({ thesis_id: id }), timingState: v }, tapeOf(true), () => null, NOW).state).toBe("stale");
  });
  test("an invalidation true on this tick's tape keeps it armed even before the thesis pass marks it", async () => {
    const { store, id } = await withThesis(new MemoryKv());
    await revise(store, { kind: "asset", key: "BTC" }, rev({ addClaims: [{ kind: "invalidation", text: "above 104", check: { kind: "price_vs_level", asset: "BTC", op: ">", level: 104 } }] }), deps());
    const doc = await store.read({ kind: "asset", key: "BTC" });
    const v = evaluateTiming(mk({ thesis_id: id }), tapeOf(true), (x) => doc!.theses.find((r) => r.thesis.id === x) ?? null, NOW);
    expect(v.state).toBe("armed");
    expect(v.thesis!.invalidationTriggered).toBe(true);
  });
  test("a thesis id the ledger does not have stays armed", () => {
    expect(evaluateTiming(mk({ thesis_id: "nope" }), tapeOf(true), () => null, NOW)).toMatchObject({ state: "armed", reason: expect.stringContaining("not in the ledger") });
  });
  test("checkView: met and unknown checks carry no distance", () => {
    expect(checkView({ kind: "funding_sign", asset: "BTC", sign: "positive" }, tapeOf(false)).away).toBeNull();
    expect(checkView({ kind: "funding_sign", asset: "ETH", sign: "positive" }, tapeOf(false)).status).toBe("unknown");
  });
});

describe("the watch's timing pass and the desk's gate", () => {
  function loop(kv: MemoryKv) {
    let asked = 0;
    const decider: Decider = { name: "spy", decide: async () => (asked++, { decision: "hold", reason: "spy", hold_minutes: 15 }) };
    const ctx = {
      accounts: [], book: { states: () => [], has: () => false, record: () => {} }, broker: () => ({ kind: "manual", send: async () => ({ status: "sent", detail: "" }) }),
      market: { mids: async () => ({ BTC: 104.9 }), candles: async () => [], radar: async () => null },
      guards: DEFAULT_GUARDS, entries: { today: () => 0, reserve: () => true, release: () => {} }, journal: () => {}, thesisFile: "/tmp/timing-test/THESIS.md", now: () => NOW,
    } as unknown as DeskCtx;
    const d: InboxDeps = { kv, ctx, cfg: inboxCfg({}), decider, brokerFor: () => ({ kind: "manual", send: async () => ({ status: "sent", detail: "" }) }) as never, wake: async () => true, forced: async (c) => flowAt(c, NOW) };
    return { d, asked: () => asked };
  }
  // Price already past the short's trigger (104.8 entry): only the timing decides whether the decider is asked.
  async function setup(kv: MemoryKv, id: string) {
    const s = await addSetup(kv, NOW, (taken) => newSetup({ ...SHORT, timing: TIMING, thesis_id: id }, { now: NOW, by: "you", taken }));
    const { changeSetup } = await import("../src/desk/inbox.ts");
    await changeSetup(kv, s.id, NOW, (x) => ({ ...x, needsPreview: false }));
    return s.id;
  }

  test("acceptance: without the sweep it stays armed and the decider is never called", async () => {
    const { kv, id } = await withThesis();
    const sid = await setup(kv, id);
    const r = await timingPass(kv, tapeOf(false), NOW);
    expect(r).toMatchObject({ armed: 1, changed: 1 });
    const l = loop(kv);
    const out = await runInbox(l.d, { BTC: 104.9 });
    expect(out.join()).toContain(`setup ${sid} at its price trigger (104.9), waiting for trigger`);
    expect(l.asked()).toBe(0);
    // The same reason is said once, not every poll.
    expect((await runInbox(l.d, { BTC: 104.9 })).join()).not.toContain("waiting for trigger");
    expect(l.asked()).toBe(0);
  });
  test("acceptance: with the sweep it triggers and the existing flow asks the decider", async () => {
    const { kv, id } = await withThesis();
    const sid = await setup(kv, id);
    await timingPass(kv, tapeOf(false), NOW);
    const r = await timingPass(kv, tapeOf(true), NOW + 60_000);
    expect(r.line).toContain(`${sid} armed→triggered`);
    const s = (await readInbox(kv)).items[0]!;
    expect(s.timingState!.state).toBe("triggered");
    expect(s.events.at(-1)!.what).toContain("timing armed → triggered");
    const l = loop(kv);
    await runInbox(l.d, { BTC: 104.9 });
    expect(l.asked()).toBe(1);
  });
  test("stale never reaches the decider", async () => {
    const { kv, store, id } = await withThesis();
    await setup(kv, id);
    await closeThesis(store, id, "done", deps());
    await timingPass(kv, tapeOf(true), NOW);
    expect((await readInbox(kv)).items[0]!.timingState!.state).toBe("stale");
    const l = loop(kv);
    expect((await runInbox(l.d, { BTC: 104.9 })).join()).not.toContain("waiting for trigger");
    expect(l.asked()).toBe(0);
  });
  test("an unchanged armed setup is not rewritten until the refresh", async () => {
    const { kv, id } = await withThesis();
    await setup(kv, id);
    await timingPass(kv, tapeOf(false), NOW);
    const v1 = (await kv.getVersioned("desk:inbox")).version;
    expect((await timingPass(kv, tapeOf(false), NOW + 60_000)).line).not.toContain("written");
    expect((await kv.getVersioned("desk:inbox")).version).toBe(v1);
  });
  test("no setups with timing: one read, no write", async () => {
    const kv = new MemoryKv();
    await addSetup(kv, NOW, (taken) => newSetup(SHORT, { now: NOW, by: "you", taken }));
    expect((await timingPass(kv, tapeOf(true), NOW)).line).toBe("no setups with timing");
  });
});

describe("the setup read, version 2", () => {
  test("consensus, against_consensus and p_target go on the read; against is derived when left out", async () => {
    const { readSetupWrite } = await import("../src/desk/inbox.ts");
    const base = { id: "X", verdict: "go", bias: "short", confidence: 0.7, thesis: "longs trapped above 104" };
    const s = readSetupWrite(mk(), { ...base, consensus: { side: "long", evidence: "funding 80% APR, OI +10% 24h" }, p_target: 0.45 }, { now: NOW, by: "routine" });
    expect(s.read).toMatchObject({ consensus: { side: "long" }, againstConsensus: true, pTarget: 0.45 });
    expect(readSetupWrite(mk(), base, { now: NOW, by: "routine" }).read).toMatchObject({ consensus: null, againstConsensus: null, pTarget: null });
    expect(() => readSetupWrite(mk(), { ...base, consensus: { side: "long", evidence: "x" }, against_consensus: false }, { now: NOW, by: "routine" })).toThrow();
    expect(() => readSetupWrite(mk(), { ...base, p_target: 0.995 }, { now: NOW, by: "routine" })).toThrow();
  });
});
