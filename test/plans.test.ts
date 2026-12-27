// The board (src/desk/plan.ts, src/desk/plan-store.ts): what is the same plan, what the checker's answer holds back, its
// packet and the past fires, and the score. No network.
import { describe, expect, test } from "bun:test";
import { inboxCfg, runInbox, type InboxDeps, type Wake } from "../src/desk/inbox-run.ts";
import { readCases, readChecker, runCases, type Case } from "../src/desk/cases.ts";
import { rulesCfg, rulesDecider } from "../src/desk/decider.ts";
import { armSetup, cancelSetup, changeSetup, INBOX_KEY, newSetup, readInbox, submitSetup, updateSetup, type ManualSetup } from "../src/desk/inbox.ts";
import { checkerScore, closesOf, planGate, planKey, samePlan, SCORE_AFTER } from "../src/desk/plan.ts";
import { checkPacket, filePlans, pastFires, writeCheck } from "../src/desk/plan-store.ts";
import { ROUTINE_KEY_ID } from "../src/agent/env-key.ts";
import { subjectOfInbox } from "../src/desk/grade.ts";
import { DEFAULT_GUARDS, type DeskCtx } from "../src/desk/tools.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { FORCED_KEY } from "../src/watch/forced-store.ts";
import { setupZones } from "../src/watch/zones.ts";
import type { StoredRead } from "../src/charts/store.ts";
import type { Bar } from "../src/types.ts";
import { flowAt } from "./fixtures/flow.ts";

const H = 3_600_000;
const NOW = Date.UTC(2026, 10, 16, 12); // a 4h close
const iso = (t: number) => new Date(t).toISOString();
const O = { now: NOW, by: "4h reader", key: ROUTINE_KEY_ID };
type I = StoredRead["ideas"][number];
const idea = (over: Partial<I> = {}): I => ({ coin: "ETH", side: "long", setup: "Swept low", state: "waiting", condition: "a 4h close back over 100", trigger: { close: "above", level: 100 }, entry: 100, stop: 90, target: 120, kills: "a close under the low", why: "the low was swept", ...over });
const file = (kv: MemoryKv, ideas: I[], tf: StoredRead["tf"] = "4h", now = NOW, exit: "target" | "owner" = "target") => filePlans(kv, { tf, ideas }, { exit }, { ...O, now });
const items = async (kv: MemoryKv) => (await readInbox(kv)).items;
const live = async (kv: MemoryKv) => (await items(kv)).filter((s) => s.state === "logged" || s.state === "armed");
const answer = (s: ManualSetup, call: "keep" | "drop" = "keep", now = NOW, over: object = {}) => ({ id: s.id, key: planKey(s), call, objection: "it lost the last time it fired", why: "and nothing is different now", past: "1 of 3 made money", data_at: iso(now), ...over });
const check = (kv: MemoryKv, s: ManualSetup, call: "keep" | "drop" = "keep", now = NOW) => changeSetup(kv, s.id, now, (x) => writeCheck(x, answer(x, call, now), { now, by: "routine" }));
const arm = (kv: MemoryKv, id: string, key: string, now = NOW) => changeSetup(kv, id, now, (x) => armSetup(x, { now, by: key, key }));
/** Hourly bars from closes; each opens where the last one closed. */
const hourly = (from: number, closes: number[], wick = 0.5): Bar[] => closes.map((c, i) => { const o = closes[i - 1] ?? c; return { t: from + i * H, o, h: Math.max(o, c) + wick, l: Math.min(o, c) - wick, c, v: 1 }; });

describe("filing a chart's ideas", () => {
  test("each idea is a logged plan that waits for the checker", async () => {
    const kv = new MemoryKv();
    expect((await file(kv, [idea(), idea({ coin: "BTC", side: "short", stop: 110, target: 80, trigger: null })])).map((x) => x.is)).toEqual(["new", "new"]);
    const s = (await items(kv))[0]!;
    expect(s).toMatchObject({ state: "logged", timeframe: "4h", needsPreview: false, checkDue: { why: "new" }, plan: { from: "reader", waits: { op: "above", level: 100, tf: "4h", closedAt: null } } });
    expect(planGate(s)?.waits).toBe("checker");
  });

  test("the same plan again writes nothing, a tick apart too", async () => {
    const kv = new MemoryKv();
    await file(kv, [idea()]);
    const before = JSON.stringify(await kv.getVersioned(INBOX_KEY));
    expect((await file(kv, [idea({ entry: 101, stop: 90.5, why: "worded another way" })], "4h", NOW + 4 * H)).map((x) => x.is)).toEqual(["same"]);
    expect(JSON.stringify(await kv.getVersioned(INBOX_KEY))).toBe(before);
  });

  test("a changed entry, stop, target or trigger is a new plan in the old one's place; one left out is withdrawn", async () => {
    for (const over of [{ entry: 104 }, { stop: 86 }, { target: 130 }, { trigger: { close: "above" as const, level: 104 } }, { trigger: null }]) {
      const kv = new MemoryKv();
      await file(kv, [idea()]);
      const old = (await items(kv))[0]!;
      await check(kv, old);
      const [f] = await file(kv, [idea(over)], "4h", NOW + 4 * H);
      expect(f!.is).toBe("changed");
      const now = await items(kv);
      expect(now.find((x) => x.id === f!.id)).toMatchObject({ replaces: [old.id], checkDue: { why: "changed" } });
      expect(now.find((x) => x.id === old.id)).toMatchObject({ state: "cancelled", replacedBy: f!.id, check: { call: "keep" }, plan: { over: { at: iso(NOW + 4 * H) } } });
      await file(kv, [], "4h", NOW + 8 * H);
      expect(await live(kv)).toEqual([]);
    }
  });

  test("another chart's plan on the coin, and one the owner armed, are left alone", async () => {
    const kv = new MemoryKv();
    await file(kv, [idea()]);
    await file(kv, [idea({ entry: 98 })], "1d", NOW, "owner");
    const four = (await items(kv)).find((x) => x.timeframe === "4h")!;
    await arm(kv, four.id, "owner");
    await file(kv, [idea({ stop: 80 })], "4h", NOW + 4 * H);
    expect((await live(kv)).map((x) => [x.timeframe, x.state, x.stop]).sort()).toEqual([["1d", "logged", 90], ["4h", "armed", 90], ["4h", "logged", 80]]);
  });

  test("one the owner dropped doesn't come back at the same prices", async () => {
    const kv = new MemoryKv();
    await file(kv, [idea()]);
    const s = (await items(kv))[0]!;
    await changeSetup(kv, s.id, NOW, (x) => cancelSetup(x, { now: NOW, by: "you", reason: "", key: "owner" }));
    expect((await file(kv, [idea()], "4h", NOW + 4 * H)).map((x) => x.is)).toEqual(["dropped_by_owner"]);
    expect((await file(kv, [idea({ stop: 80 })], "4h", NOW + 8 * H)).map((x) => x.is)).toEqual(["new"]);
  });

  test("a daily plan with no target stands, and can't be armed before it has a first level", async () => {
    const kv = new MemoryKv();
    await file(kv, [idea({ target: null })], "1d", NOW, "owner");
    const s = await check(kv, (await items(kv))[0]!);
    expect(samePlan(s, { ...s, targets: [130] })).toBe(true);
    await expect(arm(kv, s.id, "owner")).rejects.toThrow("names no target");
    await changeSetup(kv, s.id, NOW, (x) => updateSetup(x, { id: s.id, targets: [130] }, { now: NOW, by: "you", key: "owner" }));
    expect((await arm(kv, s.id, "owner")).state).toBe("armed");
  });

  test("the run's own setup is a plan too; the owner's isn't", async () => {
    const kv = new MemoryKv(), raw = { coin: "ETH", side: "long", entries: [100], stop: 90, targets: [120], timeframe: "4h", rationale: "x", arm: false };
    const put = (key: string) => submitSetup(kv, NOW, "x", (taken) => newSetup(raw, { now: NOW, by: "x", key, taken }));
    const a = await put(ROUTINE_KEY_ID);
    expect([a.plan?.from, planGate(a)?.waits, (await put(ROUTINE_KEY_ID)).id]).toEqual(["run", "checker", a.id]);
    const mine = await put("owner");
    expect([mine.plan, planGate(mine)]).toEqual([undefined, null]);
  });

  test("a plan nobody armed gives the watch no zone to wake a run on", async () => {
    const kv = new MemoryKv();
    await file(kv, [idea()]);
    expect(setupZones(await items(kv), [], NOW)).toEqual([]);
    await check(kv, (await items(kv))[0]!);
    await arm(kv, (await items(kv))[0]!.id, "owner");
    expect(setupZones(await items(kv), [], NOW)).toHaveLength(1);
  });
});

describe("the checker's answer", () => {
  const one = async () => { const kv = new MemoryKv(); await file(kv, [idea()]); return { kv, s: (await items(kv))[0]! }; };

  test("counts once, for the levels it names, on data under 30 minutes old", async () => {
    const { s } = await one();
    const write = (over: object, x = s) => () => writeCheck(x, answer(s, "keep", NOW, over), { now: NOW, by: "routine" });
    expect(write({ data_at: iso(NOW - 31 * 60_000) })).toThrow("Older than 30 is unknown");
    expect(write({ key: "old" })).toThrow("changed since that packet");
    expect(write({ call: "maybe" })).toThrow();
    expect(write({ confidence: 0.8 })).toThrow();
    const done = write({ data_at: iso(NOW - 29 * 60_000) })();
    expect([done.checkDue, done.check!.call]).toEqual([null, "keep"]);
    expect(write({}, done)).toThrow("already has the checker's answer");
  });

  test("an agent can't arm without a keep; the owner can over a drop, and that is kept on it", async () => {
    const { kv, s } = await one();
    await expect(arm(kv, s.id, "key_1")).rejects.toThrow("no answer from the checker yet");
    await check(kv, s, "drop");
    await expect(arm(kv, s.id, "key_1")).rejects.toThrow("Only the owner arms it");
    const armed = await arm(kv, s.id, "owner");
    expect([armed.state, armed.check!.owner?.at, planGate(armed)]).toEqual(["armed", iso(NOW), null]);
  });

  test("an edit clears it, and small edits can't add up to another plan unseen", async () => {
    const { kv, s } = await one();
    await check(kv, s);
    const stop = (px: number) => changeSetup(kv, s.id, NOW, (x) => updateSetup(x, { id: s.id, stop: px }, { now: NOW, by: "routine", key: "key_1" }));
    expect((await stop(88.5)).check).toBeTruthy();
    expect(await stop(87)).toMatchObject({ check: null, checkDue: { why: "changed" } });
  });
});

describe("the desk loop", () => {
  function desk(kv: MemoryKv, o: { mid: number; bars?: Bar[] }) {
    const wakes: Wake[] = [];
    let now = NOW, asked = 0;
    const ctx = { accounts: [], engine: null as never, book: { states: () => [], has: () => false, record: () => {} }, broker: () => null as never, market: { mids: async () => ({ ETH: o.mid }), candles: async () => [], radar: async () => ({ at: now, universe: [], ideas: [], features: {}, signals: [] }) }, guards: DEFAULT_GUARDS, journal: () => {}, thesisFile: "/tmp/none", now: () => now } as unknown as DeskCtx;
    const d: InboxDeps = { kv, ctx, cfg: inboxCfg({}), decider: rulesDecider(rulesCfg({})), wake: async (w) => (wakes.push(w), true), forced: async (c) => flowAt(c, now), bars: async (_c, from) => (asked++, (o.bars ?? []).filter((b) => b.t >= from - H && b.t + H <= now)) };
    return { wakes, asked: () => asked, at: (t: number) => (now = t), run: () => runInbox(d, { ETH: o.mid }) };
  }

  test("a plan left unanswered queues one wake, once", async () => {
    const kv = new MemoryKv(), d = desk(kv, { mid: 105 });
    await file(kv, [idea()]);
    await d.run();
    expect(d.wakes).toEqual([]);
    d.at(NOW + 31 * 60_000);
    await d.run();
    await d.run();
    expect(d.wakes.filter((w) => w.detail?.type === "plan_check")).toHaveLength(1);
  });

  test("an armed plan isn't decided before a keep and its own close, and its candles are read once a bar", async () => {
    const kv = new MemoryKv();
    // Closes over 100 inside the bar that ends at +4h, back under at its end; the next 4h bar closes over it.
    const d = desk(kv, { mid: 99.9, bars: hourly(NOW, [98, 101, 101, 99, 101, 102, 101, 101]) });
    await file(kv, [idea()]);
    const id = (await items(kv))[0]!.id, now = async () => (await items(kv)).find((x) => x.id === id)!;
    await arm(kv, id, "owner");
    await d.run(); // sized
    await d.run();
    expect((await now()).state).toBe("armed");
    await check(kv, await now());
    d.at(NOW + 4 * H);
    await d.run();
    await d.run();
    expect([(await now()).plan!.waits!.closedAt, (await now()).decision, d.asked()]).toEqual([null, null, 1]);
    d.at(NOW + 8 * H);
    await d.run();
    expect((await now()).plan!.waits!.closedAt).toBe(iso(NOW + 8 * H));
    await d.run();
    expect((await now()).decision).not.toBeNull();
  });

  test("a drop holds an armed plan until the owner says so", async () => {
    const kv = new MemoryKv(), d = desk(kv, { mid: 99.9 });
    await file(kv, [idea({ trigger: null })]);
    const id = (await items(kv))[0]!.id;
    await arm(kv, id, "owner");
    await check(kv, (await items(kv))[0]!, "drop");
    await d.run();
    await d.run();
    expect((await items(kv))[0]!.decision).toBeNull();
    await arm(kv, id, "owner");
    await d.run();
    expect((await items(kv))[0]!.decision).not.toBeNull();
  });

  test("price past the stop doesn't end a plan whose trigger hasn't come", async () => {
    const kv = new MemoryKv(), d = desk(kv, { mid: 85 });
    await file(kv, [idea(), idea({ coin: "ETH", side: "long", entry: 99, trigger: null, stop: 88 })]);
    await d.run();
    expect((await live(kv)).map((x) => x.stop)).toEqual([90]);
  });
});

describe("the packet", () => {
  const start = NOW - 60 * 4 * H;
  /** A sweep and a 4h close back over 100 twice: the first ran to 120, the second fell to its stop. */
  const history = () => {
    const c = Array.from({ length: 240 }, () => 97);
    for (let i = 40; i < 48; i++) c[i] = 101;
    c[48] = 99.8; for (let i = 49; i < 60; i++) c[i] = 122;
    for (let i = 60; i < 120; i++) c[i] = 97;
    for (let i = 120; i < 124; i++) c[i] = 101;
    for (let i = 124; i < 160; i++) c[i] = 89;
    return hourly(start, c);
  };

  test("the past fires of a trigger are graded like any trade, and its own bar is not one of them", async () => {
    const kv = new MemoryKv();
    await file(kv, [idea()]);
    const p = pastFires((await items(kv))[0]!, history(), NOW)!;
    expect(p).toMatchObject({ what: "a 4h close above 100", times: 2, made_money: 1, lost: 1 });
    expect(p.latest.map((x) => x.result)).toEqual(["hit its target", "hit its stop"]);
    expect(closesOf("4h", history(), NOW).every((x) => new Date(x.at).getUTCHours() % 4 === 0)).toBe(true);
  });

  test("a ready plan keeps the trigger that came: no wait, the same plan as before the close, and its own close is not its past", async () => {
    const kv = new MemoryKv();
    await file(kv, [idea()], "4h", start + 124 * H);
    const before = (await items(kv))[0]!;
    expect((await file(kv, [idea({ state: "ready" })], "4h", start + 124 * H)).map((x) => x.is)).toEqual(["same"]);
    const other = new MemoryKv();
    await file(other, [idea({ state: "ready" })], "4h", start + 124 * H);
    const s = (await items(other))[0]!;
    expect([s.plan!.waits!.closedAt, planKey(s)]).toEqual([s.createdAt, planKey(before)]);
    expect(subjectOfInbox(s).after).toBeUndefined();
    expect(pastFires(s, history(), NOW)).toMatchObject({ what: "a 4h close above 100", times: 1, made_money: 1, lost: 0 });
  });

  test("holds only plans with no answer, and an old reading is unknown, not given", async () => {
    const kv = new MemoryKv();
    await file(kv, [idea(), idea({ coin: "BTC" })]);
    await kv.set(FORCED_KEY, { at: iso(NOW - 45 * 60_000), coins: { ETH: flowAt("ETH", NOW) } });
    await check(kv, (await items(kv)).find((x) => x.coin === "BTC")!);
    const read = (now = NOW) => checkPacket({ kv, now, candles: async () => history() });
    const got = await read();
    expect(got.plans.map((p) => [p.coin, p.crowd, p.price?.px])).toEqual([["ETH", null, 97]]);
    expect(got.plans[0]!.unknown).toEqual(["the crowd: its map is 45 minutes old", "options and dealer gamma: the board could not be read"]);
    const rows = [{ coin: "ETH", exp: NOW + 24 * H, k: 100, call: true, oi: 5, iv: 60, fwd: 100 }];
    const [p] = (await checkPacket({ kv, now: NOW, candles: async () => history(), options: async () => ({ at: NOW, rows, trades: [], noFlow: [], gaps: [] }) })).plans;
    expect([p!.options!.expiries, p!.options!.assumes.dealers.length > 0, p!.unknown.length]).toEqual([1, true, 1]);
    expect(got.charts["ETH 4h"]).toHaveLength(30);
    expect((await read(NOW + 5 * H)).plans[0]!.price).toBeNull();
    expect((await checkPacket({ kv, now: NOW, candles: async () => { throw new Error("down"); } })).plans[0]!.unknown).toContain("the price now");
  });

  test("a changed plan comes with the objection to the one before it", async () => {
    const kv = new MemoryKv();
    await file(kv, [idea()]);
    await check(kv, (await items(kv))[0]!, "drop");
    await file(kv, [idea({ stop: 85 })], "4h", NOW + 4 * H);
    expect((await checkPacket({ kv, now: NOW + 4 * H, candles: async () => history() })).plans[0]!.before).toMatchObject({ call: "drop", stop: 90 });
  });
});

describe("the score", () => {
  const c = (call: "keep" | "drop", netR: number | null): Pick<Case, "check" | "written"> => ({ check: { call, objection: "" }, written: { final: true, ungraded: netR == null ? "not_filled" : null, fill: null, exit: null, netR, maeR: null, mfeR: null } });

  test("counts plans that filled and ended; the rest are shown apart", () => {
    const s = checkerScore([c("keep", 2), c("keep", -1), c("drop", -1), c("drop", null), { check: null, written: c("keep", 1).written }]);
    expect(s).toMatchObject({ finished: 3, ready: false, keep: { plans: 2, made_money: 1, lost: 1, avg_r: 0.5 }, drop: { plans: 1, lost: 1, not_filled: 1 } });
    expect(checkerScore(Array.from({ length: SCORE_AFTER }, () => c("keep", 1))).ready).toBe(true);
  });

  test("a checked plan is followed at its own levels from its trigger, replaced or not, and the 20th asks once", async () => {
    const kv = new MemoryKv();
    // 20 coins, one plan each: the close comes, the entry fills, the stop trades.
    const coins = Array.from({ length: SCORE_AFTER }, (_, i) => `C${i}`);
    await file(kv, coins.map((coin) => idea({ coin })));
    for (const s of await items(kv)) await check(kv, s, s.coin === "C0" ? "drop" : "keep");
    const bars = hourly(NOW - 4 * H, [97, 97, 97, 97, 97, 100, 100, 101, 99, 89, ...Array.from({ length: 200 }, () => 89)]);
    await file(kv, [], "4h", NOW + 12 * H);
    const pass = (n: number) => runCases({ kv, now: n, candles: async (_c, from) => bars.filter((b) => b.t >= from), accounts: [] });
    const r = await pass(NOW + 40 * H);
    expect(r.failed).toEqual({});
    expect(r.due).toMatchObject({ finished: 20, ready: true, keep: { plans: 19, lost: 19 }, drop: { plans: 1, lost: 1 } });
    expect((await pass(NOW + 41 * H)).due).toBeUndefined();
    expect((await readChecker(kv)).finished).toBe(20);
    expect((await readCases(kv)).items.every((x) => x.written!.fill!.at === iso(NOW + 4 * H))).toBe(true);
  });

  test("one withdrawn before it could fill is not a result", async () => {
    const kv = new MemoryKv();
    await file(kv, [idea()]);
    await check(kv, (await items(kv))[0]!);
    await file(kv, [], "4h", NOW + 2 * H);
    await runCases({ kv, now: NOW + 100 * H, candles: async () => hourly(NOW - 4 * H, [97, 97, 97, 97, 97, 100, 100, 101, 99, 89, ...Array.from({ length: 200 }, () => 89)]), accounts: [] });
    expect((await readChecker(kv)).keep).toMatchObject({ plans: 0, not_filled: 1 });
  });
});
