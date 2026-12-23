// The trade record (src/desk/cases.ts): one case per idea, what really happened next to what was written, similarity on
// inputs only, recall with both sides, the reason in the agent journal, the routes. No network.
import { describe, expect, test } from "bun:test";
import { AgentJournal } from "../src/core/journal.ts";
import { capCases, CASES_KEY, compare, listCases, placeOf, readCases, recall, reviewCase, reviewDue, runCases, type Case, type Inputs } from "../src/desk/cases.ts";
import { INBOX_KEY, type ManualSetup } from "../src/desk/inbox.ts";
import { SETUPS_KEY, setupEntry, type SetupEntry } from "../src/desk/setups.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import type { Bar } from "../src/types.ts";

const H = 3_600_000, D = 24 * H, T0 = Date.parse("2026-12-01T10:00:00Z");
const iso = (t: number) => new Date(t).toISOString();
const bar = (i: number, o: number, h: number, l: number, c: number): Bar => ({ t: T0 + i * H, o, h, l, c, v: 1 });
const flat = (from: number, to: number, px: number): Bar[] => Array.from({ length: to - from }, (_, k) => bar(from + k, px, px + 0.5, px - 0.5, px));
// Long at 100, stop 95: filled in bar 1, stopped in bar 3, then up to 112.
const LOSS = [bar(-2, 102, 103, 101, 102), bar(-1, 102, 103, 101, 102), bar(0, 102, 103, 101, 102), bar(1, 101, 101, 99, 100), bar(2, 100, 101, 98, 99), bar(3, 99, 99, 94, 95), bar(4, 96, 112, 96, 110), ...flat(5, 200, 105)];

const entry = (at: number, over: Partial<SetupEntry> = {}): SetupEntry => ({
  ...setupEntry({ at: iso(at), source: "rules", coin: "BTC", side: "long", orderType: "limit", entry: 100, stop: 95, targets: [120], setup: "sweep_reclaim", trigger: "t", reason: "rules-only", invalidation: "" }, { status: "dry" }), ...over,
});
const setup = (over: Partial<ManualSetup>): ManualSetup => ({
  id: "S1", createdAt: iso(T0), updatedAt: iso(T0), by: "you", state: "closed", accounts: [], coin: "BTC", side: "long", orderType: "limit", entries: [100], stop: 95, targets: [120], trigger: null, expiresAt: null, maxRiskPct: null, minRR: null,
  rationale: "mine", invalidation: null, tags: [], annotations: [], read: null, hold: null, preview: null, needsPreview: false, nearWakeAt: null, decision: null, fired: null, fill: null, close: null, events: [], ...over,
});
const store = async (o: { inbox?: ManualSetup[]; log?: SetupEntry[]; trades?: unknown[] }) => {
  const kv = new MemoryKv();
  if (o.inbox) await kv.setIfVersion(INBOX_KEY, 0, { items: o.inbox, updatedAt: null });
  for (const e of o.log ?? []) await kv.push(SETUPS_KEY, e, 500);
  if (o.trades) await kv.set("journal", { version: 1, trades: o.trades });
  return kv;
};
const pass = (kv: MemoryKv, now: number, bars: Bar[] = LOSS, accounts: Array<{ id: string; proprAccountId?: string }> = []) => runCases({ kv, now, candles: async () => bars, accounts });
const only = async (kv: MemoryKv) => { const { items } = await readCases(kv); expect(items).toHaveLength(1); return items[0]!; };

const I: Inputs = { side: "long", timeframe: "1d", setup: "range low", evidence: "exchange_net low", crowd: "against" };
const made = (id: string, r: number | null, over: Partial<Case> = {}): Case => ({
  id, at: iso(T0), source: "conjecture", coin: "BTC", inputs: I, horizonH: 336, entry: 100, stop: 95, target: null, idea: "", taken: "real", passedWhy: null, ideas: [id], written: null, real: [], paper: null,
  result: r == null ? { outcome: "not_filled", basis: "as_written", r: null, how: null, note: "" } : { outcome: r > 0 ? "made_money" : "lost", basis: "real", r, how: r > 0 ? "by_hand" : "stop", note: "" }, parts: null, after: null, past: null, review: null, done: true, settled: true, ...over,
});

describe("the record", () => {
  test("a stopped idea keeps how far price then went its way, and is left alone once its horizon is over", async () => {
    const kv = await store({ log: [entry(T0)] });
    await pass(kv, T0 + 4 * H);
    expect(await only(kv)).toMatchObject({ result: { outcome: "lost", basis: "as_written", how: "stop" }, after: null, done: true, settled: false });
    await pass(kv, T0 + 5 * D);
    expect(await only(kv)).toMatchObject({ after: { r: 2.4 }, settled: true });
    const { version } = await kv.getVersioned(CASES_KEY);
    await pass(kv, T0 + 6 * D);
    expect(await kv.version(CASES_KEY)).toBe(version);
  });
  test("one idea on two accounts, and the same idea raised again within a day, is one case; a day later it is another", async () => {
    const kv = await store({ log: [entry(T0, { id: "a", accountId: "x" }), entry(T0, { id: "b", accountId: "y", status: "refused" }), entry(T0 + 3 * H, { entry: 101 }), entry(T0 + 30 * H, { entry: 102 })] });
    await pass(kv, T0 + 5 * D);
    await pass(kv, T0 + 5 * D);
    expect((await readCases(kv)).items.map((c) => c.ideas.length)).toEqual([1, 2]);
  });
  test("ideas nobody took are graded with why they were passed on; waiting and replaced ones are no case", async () => {
    const kv = await store({ log: [entry(T0, { status: "refused", refusal: "too close" })], inbox: [setup({ id: "W", state: "armed" }), setup({ id: "R", state: "cancelled", replacedBy: "W" }), setup({ id: "E", state: "expired", expiresAt: iso(T0 + H) })] });
    await pass(kv, T0 + 5 * D);
    const items = (await readCases(kv)).items;
    expect(items.map((c) => [c.source, c.taken, c.passedWhy, c.result.outcome]).sort()).toEqual([["manual", "passed", "expired before it filled", "not_filled"], ["rules", "passed", "too close", "lost"]]);
  });
  test("a real trade is recorded from the firm's own row, net, next to the grade as written", async () => {
    const e = entry(T0, { id: "p", status: "ready", accountId: "propr-1", platform: "propr", riskUsd: 25 });
    const row = { id: "t1", account: "propr", pair: "BTC", side: "long", entry: 100.1, exit: 109, result_pct: 0.8, propr_size: 5000, propr_account: "urn:1", opened: iso(T0 + H), closed: iso(T0 + 2 * D), status: "closed" };
    const acc = [{ id: "propr-1", proprAccountId: "urn:1" }];
    const kv = await store({ log: [e], trades: [{ ...row, id: "other", propr_account: "urn:2" }, row] });
    await pass(kv, T0 + 5 * D, LOSS, acc);
    expect(await only(kv)).toMatchObject({ taken: "real", real: [{ tradeId: "t1", r: 1.6, pctOfAccount: 0.8 }], result: { outcome: "made_money", basis: "real", r: 1.6, how: "by_hand" }, written: { exit: { kind: "stop" } } });
    const open = await store({ log: [e], trades: [{ ...row, status: "open", exit: null, result_pct: null, closed: null }] });
    await pass(open, T0 + 5 * D, LOSS, acc);
    expect(await only(open)).toMatchObject({ taken: "real", result: { outcome: "running" }, done: false, settled: false });
  });
  test("a trade he logged and closed himself counts as real", async () => {
    const kv = await store({ inbox: [setup({ fill: { at: iso(T0), price: 100, qty: 1, accountId: null, note: "" }, close: { at: iso(T0 + D), price: 110, pnlUsd: null, resultPct: null, note: "" } })] });
    await pass(kv, T0 + 5 * D);
    expect(await only(kv)).toMatchObject({ taken: "real", result: { basis: "real", r: 2 } });
  });
  test("the case outlives the logs it came from, and unreadable candles change nothing", async () => {
    const kv = await store({ log: [entry(T0)] });
    await pass(kv, T0 + 4 * H);
    await kv.del(SETUPS_KEY);
    const down = await runCases({ kv, now: T0 + 2 * D, candles: async () => { throw new Error("429"); }, accounts: [] });
    expect(down.failed).toEqual({ BTC: "429" });
    expect((await only(kv)).result.outcome).toBe("lost");
    await pass(kv, T0 + 5 * D);
    expect(await only(kv)).toMatchObject({ taken: "paper", after: { r: 2.4 }, settled: true });
  });
  test("past the cap the ideas nobody took go first", () => {
    const xs = [made("old", 1, { at: iso(T0 - D) }), made("p1", 1, { taken: "passed" }), made("p2", 1, { taken: "passed", at: iso(T0 + D) }), made("run", 1, { done: false, at: iso(T0 - 9 * D) })];
    expect(capCases(xs, 3).map((c) => c.id)).toEqual(["p2", "old", "run"]);
  });
});

describe("similarity and recall", () => {
  test("only inputs are compared: no price decides, and what one side did not say is not a difference", () => {
    expect(placeOf("round:63000")).toBe(placeOf("round:71000"));
    expect([placeOf("range:1d:20:low"), placeOf("range12w_low"), placeOf("chain:realized")]).toEqual(["range low", "range low", "chain:realized"]);
    expect(compare(I, { ...I, timeframe: null, crowd: "with" })).toEqual({ same: ["side", "setup", "evidence"], different: ["crowd: with then, against now"] });
    const a = recall([made("a", 1)], I), b = recall([made("a", 1, { entry: 5, stop: 4 })], I);
    expect(b).toEqual(a);
  });
  test("winners and losers side by side with their counts, closest first, and no rate anywhere", () => {
    const xs = [...Array.from({ length: 6 }, (_, i) => made(`l${i}`, -1)), made("far", -1, { inputs: { ...I, crowd: "with", timeframe: "1w" } }), made("w", 2), made("n", null), made("no", 2, { inputs: { side: "long", timeframe: "4h", setup: "x", evidence: "y", crowd: "with" } }), made("run", 1, { done: false })];
    const r = recall(xs, I);
    expect(r).toMatchObject({ alike: 9, made_money: 1, lost: 7, not_filled: 1 });
    expect(r.cases.map((c) => c.id)).toEqual(["w", "l0", "l1", "l2", "n"]);
    expect(JSON.stringify(r)).not.toMatch(/rate|probab|%/);
    expect(recall(xs, I, { exclude: "w" }).made_money).toBe(0);
  });
  test("a long and a short are read the same way", () => {
    const flip = (c: Case): Case => ({ ...c, inputs: { ...c.inputs, side: "short" } });
    const xs = [made("a", 1), made("b", -1)];
    expect(recall(xs.map(flip), { ...I, side: "short" })).toEqual(recall(xs, I));
  });
  test("each case says what was different, which part held, why, and that price later went its way", () => {
    const p = (state: "held" | "broke") => ({ state, note: "n" });
    const c = made("a", -1, { inputs: { ...I, crowd: "with" }, after: { r: 2.5, untilAt: iso(T0) }, parts: { pricedIn: p("held"), notPricedIn: p("held"), confirmation: p("held"), kill: p("broke") }, review: { at: "", by: "", text: "stop inside the noise", entryId: null, afterR: null }, past: { ids: [], different: "wider stop" } });
    expect(recall([c], I).cases[0]).toMatchObject({ different: ["crowd: with then, against now"], result: "-1R, stopped out (real trade); price then went +2.5R its way before the horizon was over", parts: { kill: "broke: n" }, why: "stop inside the noise", said_different: "wider stop" });
  });
});

describe("the reason", () => {
  test("saved once as a linked trade_review, asked for again only when price went its way afterwards", async () => {
    const kv = new MemoryKv(), j = new AgentJournal(kv, null, () => T0);
    await kv.setIfVersion(CASES_KEY, 0, { v: 1, at: null, items: [made("A", -1, { real: [{ tradeId: "t1", accountId: "x", opened: null, closed: null, entry: 1, exit: 1, r: -1, pctOfAccount: null }] }), made("B", -1, { done: false })] });
    expect(reviewDue(await readCases(kv).then((d) => d.items[0]!))).toBe(true);
    const a = await reviewCase(kv, j, "A", "the crowd was early, not wrong", { now: T0, by: "agent:routine" });
    expect(reviewDue(a)).toBe(false);
    expect(reviewDue({ ...a, after: { r: 3, untilAt: "" } })).toBe(true);
    await reviewCase(kv, j, "A", "right idea, stop inside the noise", { now: T0, by: "agent:routine" });
    const es = await j.all();
    expect(es).toHaveLength(1);
    expect(es[0]).toMatchObject({ kind: "trade_review", status: "draft", linked_trades: ["A", "t1"], raw: "right idea, stop inside the noise" });
    await expect(reviewCase(kv, j, "B", "too early to say", { now: T0, by: "x" })).rejects.toThrow("not over");
    await expect(reviewCase(kv, j, "Z", "nothing here", { now: T0, by: "x" })).rejects.toThrow("no case");
  });
});

describe("the routes", () => {
  const KEY = "k".repeat(40);
  test("the routine's key lists what needs a reason and writes it; the page reads the counts", async () => {
    const kv = new MemoryKv();
    await kv.setIfVersion(CASES_KEY, 0, { v: 1, at: null, items: [made("A", -1), made("B", 2, { taken: "passed", source: "rules" })] });
    const app = createApp({ env: { THESIS_AGENT_KEY: KEY }, journal: new Journal(kv) });
    const call = (path: string, body?: object, key = KEY) => app(new Request(`http://localhost${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
    const due = await (await call("/api/v1/cases?review_due=1")).json();
    expect(due.items.map((c: Case) => c.id)).toEqual(["A"]);
    expect((await call("/api/v1/cases/A/review", { why: "the level gave way at once" })).status).toBe(200);
    expect((await (await call("/api/v1/cases?review_due=1")).json()).items).toEqual([]);
    expect((await call("/api/v1/cases/A/review", { why: "" })).status).toBe(400);
    expect((await call("/api/v1/cases/Q/review", { why: "nothing by that id" })).status).toBe(404);
    expect((await call("/api/v1/cases", undefined, "nope")).status).toBe(401);
    const page = await (await app(new Request("http://localhost/api/cases?taken=passed"))).json();
    expect(page).toMatchObject({ total: 1, counts: { real: { ideas: 1, lost: 1, stopped_out: 1 }, passed: { made_money: 1 } }, items: [{ id: "B", line: "+2R, closed by hand or on request (real trade)" }] });
    expect(listCases(await readCases(kv), { limit: 1 }).items).toHaveLength(1);
  });
});
