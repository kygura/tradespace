// Graded setups (src/desk/grade.ts, docs/desk.md "Graded setups"): fill at the limit before expiry, first touch of the
// stop vs the first take-profit with the stop winning a bar that holds both, R net of the firm's fee and slippage, MAE/MFE
// in R, the ungraded reasons, the summary per source/side/status over distinct ideas, the SQLite cache of final grades,
// the routes, and the desk_setup calibration groups.
import { describe, expect, test } from "bun:test";
import { KeyStore } from "../src/core/auth.ts";
import { GradeStore } from "../src/desk/grade-store.ts";
import { costsOf, evidenceLine, gradeSetup, gradedSetups, horizonOf, subjectOfEntry, subjects, summarizeGrades, type GradeSubject, type SetupGrade } from "../src/desk/grade.ts";
import { INBOX_KEY, type ManualSetup } from "../src/desk/inbox.ts";
import { SETUPS_KEY, setupEntry, type SetupEntry } from "../src/desk/setups.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import type { Bar } from "../src/types.ts";
import { calibrationReport, setupCalRows } from "../src/verdicts/calibration.ts";

const H = 3_600_000, D = 24 * H;
const T0 = Date.parse("2026-12-01T10:00:00Z");
const NOW = T0 + 10 * D;
const bar = (i: number, o: number, h: number, l: number, c: number): Bar => ({ t: T0 + i * H, o, h, l, c, v: 1 });
const flat = (from: number, to: number, px: number): Bar[] => Array.from({ length: to - from }, (_, k) => bar(from + k, px, px + 0.5, px - 0.5, px));

const subject = (over: Partial<GradeSubject> = {}): GradeSubject => ({
  id: "s1", idea: "s1", source: "routine", status: "dry", accountId: "breakout-10k", platform: "breakout", coin: "BTC", side: "long", orderType: "limit",
  atMs: T0, entry: 100, stop: 95, tp1: 110, expiresAtMs: null, pTarget: null, againstConsensus: null, forced: false, type: "routine", horizonH: 72, ...over,
});

// Limit long at 100, stop 95, TP1 110: no fill in bar 0, filled in bar 1, target in bar 3.
const WIN = [bar(0, 102, 103, 101, 102), bar(1, 101, 101, 99, 100), bar(2, 100, 106, 97, 105), bar(3, 105, 111, 104, 110)];

describe("grading one setup", () => {
  test("filled at the limit, target first: R net of the firm's fee both ways, MAE/MFE in R", () => {
    const g = gradeSetup(subject(), WIN, NOW);
    expect(g).toMatchObject({ final: true, ungraded: null, fill: { at: new Date(T0 + H).toISOString(), px: 100 }, exit: { kind: "target", px: 110, ambiguous: false, at: new Date(T0 + 4 * H).toISOString() } });
    // Gross 10 / 5 = 2R. Breakout 0.08% a side: 16 bps; a limit fill and a target take no slippage.
    expect(g.grossR).toBe(2);
    expect(g.netReturn).toBeCloseTo(0.1 - 0.0016, 6);
    expect(g.netR).toBeCloseTo(((0.1 - 0.0016) * 100) / 5, 3);
    // Lowest low before the exit 97 (3 under the entry): 0.6R; best is the target itself: 2R.
    expect([g.maeR, g.mfeR]).toEqual([0.6, 2]);
    expect(g.src.map((s) => s.venue)).toEqual(["hyperliquid", "hyperliquid"]);
  });

  test("a bar that holds both the stop and the target is a stop (ambiguous), with slippage on the stop", () => {
    const bars = [...WIN.slice(0, 3), bar(3, 105, 111, 94, 96)];
    const g = gradeSetup(subject(), bars, NOW);
    expect(g.exit).toMatchObject({ kind: "stop", px: 95, ambiguous: true });
    expect(g.grossR).toBe(-1);
    // 16 bps of fees and BTC's 2 bps of slippage on the stop.
    expect(g.netReturn).toBeCloseTo(-0.05 - 0.0018, 6);
    expect(g.netR).toBeCloseTo(-1.036, 3);
  });

  test("a target inside the fill bar does not count (the order is unknown); neither touched: out at the 72h close", () => {
    const bars = [bar(0, 102, 103, 101, 102), bar(1, 101, 112, 99, 102), ...flat(2, 90, 102)];
    const g = gradeSetup(subject(), bars, NOW);
    expect(g.exit).toMatchObject({ kind: "horizon", px: 102, at: new Date(T0 + 73 * H).toISOString() });
    expect(g.grossR).toBe(0.4);
    expect(g.netReturn).toBeCloseTo(0.02 - 0.0018, 6);
  });

  test("a longer idea is given its own horizon: a stop on day five counts on a weekly, not on a 72h one", () => {
    const bars = [bar(0, 102, 103, 101, 102), bar(1, 101, 101, 99, 100), ...flat(2, 120, 102), bar(120, 100, 100, 94, 95), ...flat(121, 230, 95)];
    expect(gradeSetup(subject(), bars, NOW).exit).toMatchObject({ kind: "horizon" });
    expect(gradeSetup(subject({ horizonH: horizonOf("1w") }), bars, NOW).exit).toMatchObject({ kind: "stop", at: new Date(T0 + 121 * H).toISOString() });
    expect([horizonOf(null), horizonOf("15m"), horizonOf("1d"), horizonOf("1w"), horizonOf("1d", 336)]).toEqual([72, 72, 240, 1680, 336]);
  });

  test("the stop inside the fill bar does count", () => {
    const g = gradeSetup(subject(), [bar(0, 102, 103, 101, 102), bar(1, 101, 101, 94, 96)], NOW);
    expect(g.exit).toMatchObject({ kind: "stop", px: 95 });
  });

  test("never filled before it lapsed: not_filled, final; still waiting: not_yet_due", () => {
    const above = flat(0, 30, 103);
    expect(gradeSetup(subject({ expiresAtMs: T0 + 5 * H }), above, NOW)).toMatchObject({ final: true, ungraded: "not_filled", netR: null });
    expect(gradeSetup(subject(), above, T0 + 20 * H)).toMatchObject({ final: false, ungraded: "not_yet_due" });
    // A fill after expiry does not count.
    expect(gradeSetup(subject({ expiresAtMs: T0 + H }), WIN, NOW).ungraded).toBe("not_filled");
  });

  test("filled and running: open, with MAE/MFE so far; no candles; bad levels", () => {
    const g = gradeSetup(subject(), WIN.slice(0, 3), T0 + 3 * H);
    expect(g).toMatchObject({ final: false, ungraded: "open", netR: null, maeR: 0.6, mfeR: 1.2 });
    expect(gradeSetup(subject(), null, NOW)).toMatchObject({ final: false, ungraded: "no_candles" });
    expect(gradeSetup(subject({ stop: 101 }), WIN, NOW)).toMatchObject({ final: true, ungraded: "bad_levels" });
  });

  test("a market short fills at the next 1h open; slippage on the entry, none on the target; no account: the higher firm fee", () => {
    const s = subject({ side: "short", orderType: "market", coin: "ETH", platform: null, accountId: null, entry: 100, stop: 105, tp1: 90 });
    const g = gradeSetup(s, [bar(0, 100.5, 101, 99, 99.5), bar(1, 99.5, 100, 89, 90)], NOW);
    expect(g.fill!.px).toBe(100.5);
    expect(g.exit).toMatchObject({ kind: "target", px: 90 });
    // Propr's 0.09% a side (the higher) twice, ETH's 3 bps once: 21 bps.
    expect(g.costs).toMatchObject({ feeBpsPerSide: 9, slippageBps: 3, fundingBps: null });
    expect(g.costs.note).toContain("funding not included");
    const ret = (1 - 90 / 100.5) - 0.0021;
    expect(g.netReturn).toBeCloseTo(ret, 5);
    expect(g.netR).toBeCloseTo((ret * 100.5) / 4.5, 3);
  });

  test("the horizon is the setup's own: a weekly idea still running after three days is not closed there", () => {
    const slow = [...WIN.slice(0, 2), ...flat(2, 100, 101), bar(100, 101, 111, 101, 110)];
    expect(gradeSetup(subject(), slow, NOW).exit).toMatchObject({ kind: "horizon", px: 101 });
    expect(gradeSetup(subject({ horizonH: 168 }), slow, NOW).exit).toMatchObject({ kind: "target", px: 110 });
    expect([horizonOf(null), horizonOf("1d"), horizonOf("1d", 96)]).toEqual([72, 240, 96]);
  });

  test("type and horizon come from the record, else from the inbox setup it answers", () => {
    const at = new Date(T0).toISOString();
    const e = (over: object) => subjectOfEntry(setupEntry({ ...base, at, ...over }, { status: "dry" }), new Map([["C1", inboxItem("C1", "fired", { conjecture: { horizonH: 240 } as never, timeframe: "1d" })], ["T1", inboxItem("T1", "fired", { tags: ["Breakout"], timeframe: "4h" })]]));
    expect([e({ type: "conjecture", horizonH: 240 }), e({ setup: "inbox_C1" }), e({ setup: "inbox_T1" }), e({ setup: "inbox_GONE" }), e({ setup: "routine_liq_burst" }), e({ setup: "sweep_reclaim", timeframe: "1d" }), e({})].map((s) => [s.type, s.horizonH])).toEqual([
      ["conjecture", 240], ["conjecture", 240], ["breakout", 72], ["owner", 72], ["liq_burst", 72], ["sweep_reclaim", 240], ["routine", 72],
    ]);
  });

  test("fee per firm", () => {
    expect(costsOf({ coin: "SOL", platform: "propr" })).toMatchObject({ feeBpsPerSide: 9, slippageBps: 5 });
    expect(costsOf({ coin: "DOGE", platform: "breakout" })).toMatchObject({ feeBpsPerSide: 8, slippageBps: 10 });
  });
});

describe("summary", () => {
  test("by type and by horizon, so a kind that loses is not hidden by one that wins", () => {
    const win = gradeSetup(subject({ id: "a", idea: "a", type: "sweep_reclaim" }), WIN, NOW);
    const loss = gradeSetup(subject({ id: "b", idea: "b", type: "fade_extension", horizonH: 168, tp1: 200 }), [...WIN, bar(4, 100, 100, 90, 91)], NOW);
    const g = summarizeGrades([win, loss]);
    const of = (by: string, group: string) => g.find((x) => x.by === by && x.group === group)!;
    expect(of("type", "sweep_reclaim").r.mean!).toBeGreaterThan(1.9);
    expect(of("type", "fade_extension").r.mean!).toBeLessThan(-1);
    expect(of("horizon", "3-7d")).toMatchObject({ n: 1, stops: 1 });
    expect(of("type_horizon", "fade_extension, 3-7d").horizonH).toEqual([168, 168]);
    expect(of("source", "routine").horizonH).toEqual([72, 168]);
  });
  test("a grade from the old rules is graded again when read by id, and still counts in the history", () => {
    const store = new GradeStore(":memory:");
    const { type: _t, horizonH: _h, ...old } = gradeSetup(subject(), WIN, NOW);
    store.db.prepare("INSERT INTO grades (id, version, at_ms, grade) VALUES (?, 1, ?, ?)").run(old.id, T0, JSON.stringify(old));
    expect(store.get(old.id)).toBeNull();
    expect(store.finals(0)).toMatchObject([{ id: old.id, type: "routine", horizonH: 72 }]);
    store.close();
  });
  test("one idea on two accounts counts once; groups per source, side and status; evidence line", () => {
    const win = gradeSetup(subject({ id: "a", idea: "x" }), WIN, NOW);
    const twin = gradeSetup(subject({ id: "b", idea: "x", accountId: "propr", platform: "propr" }), WIN, NOW);
    const miss = gradeSetup(subject({ id: "c", idea: "y", status: "refused", expiresAtMs: T0 + 5 * H }), flat(0, 30, 103), NOW);
    const groups = summarizeGrades([win, twin, miss]);
    const routine = groups.find((g) => g.by === "source" && g.group === "routine")!;
    expect(routine).toMatchObject({ n: 2, graded: 1, notFilled: 1, targets: 1, stops: 0, timeouts: 0 });
    expect(routine.r).toMatchObject({ n: 1, clusters: 1, ci95: null });
    expect(groups.filter((g) => g.by === "status").map((g) => [g.group, g.n])).toEqual([["dry", 1], ["refused", 1]]);
    expect(routine.evidence).toBe("setups source routine, stop/TP1 (each to its own horizon, funding not included): n 1 · 1 clusters · +1.97R net · 0 stop / 1 target / 0 time · 1 not filled");
    expect(evidenceLine({ ...routine, r: { n: 0, clusters: 0, hitRate: null, mean: null, ci95: null }, notFilled: 0 })).not.toContain("R net");
  });
});

// ---------- the store read, the cache and the routes ----------

const base = { source: "routine" as const, coin: "BTC", side: "long" as const, orderType: "limit" as const, entry: 100, stop: 95, targets: [110], setup: null, trigger: "t", reason: "r", invalidation: "i" };
const acct = (id: string, platform: string) => ({ id, label: id, platform }) as never;
const inboxItem = (id: string, state: ManualSetup["state"], over: Partial<ManualSetup> = {}) =>
  ({ id, createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), state, coin: "ETH", side: "short", orderType: "limit", entries: [101, 103], stop: 106, targets: [92], expiresAt: null, read: { pTarget: 0.7, againstConsensus: true }, timing: null, ...over }) as unknown as ManualSetup;
const ETH = [bar(0, 99, 100, 98, 99), bar(1, 99, 101.5, 98.5, 100), bar(2, 100, 100.5, 91, 92)];

async function seed() {
  const kv = new MemoryKv(() => NOW);
  const at = new Date(T0).toISOString();
  const xs: SetupEntry[] = [
    setupEntry({ ...base, at }, { account: acct("breakout-10k", "breakout"), status: "dry" }),
    setupEntry({ ...base, at }, { account: acct("propr-eval", "propr"), status: "dry" }),
    setupEntry({ ...base, at, coin: "SOL" }, { status: "refused", refusal: "a guard" }),
    setupEntry({ ...base, at }, { account: acct("propr-eval", "propr"), status: "failed" }),
    setupEntry({ ...base, at: new Date(T0 + 60_000).toISOString(), setup: "inbox_FIRED1", source: "manual" }, { account: acct("propr-eval", "propr"), status: "dry" }),
  ];
  for (const x of xs) await kv.push(SETUPS_KEY, x, 500);
  // An expired inbox setup (graded on its own) and a fired one already in the log (not graded twice); a live one (not graded).
  await kv.set(INBOX_KEY, { items: [inboxItem("EXP1", "expired"), inboxItem("FIRED1", "fired", { coin: "BTC", side: "long", entries: [100], stop: 95, targets: [110], read: { pTarget: 0.55 } as ManualSetup["read"] }), inboxItem("LIVE1", "armed")], modes: {}, updatedAt: null });
  let calls = 0;
  const candles = async (coin: string) => {
    calls++;
    if (coin === "SOL") throw new Error("down");
    return coin === "ETH" ? ETH : WIN;
  };
  return { kv, candles, calls: () => calls };
}

describe("gradedSetups", () => {
  test("setups log and inbox: graded statuses only, inbox setups already in the log not twice, p_target carried", async () => {
    const { kv, candles } = await seed();
    const r = await gradedSetups(kv, {}, { now: NOW, candles });
    expect(r.counts).toEqual({ setups: 4, inbox: 1, cached: 0 });
    expect(new Set(r.items!.map((g) => g.id)).size).toBe(5);
    const fired = r.items!.find((g) => g.source === "manual")!;
    expect(fired).toMatchObject({ pTarget: 0.55, exit: { kind: "target" } });
    // The inbox short ladder 101/103 is graded on its nearest rung, 101; it reached 92 (TP1) before 106.
    const exp = r.items!.find((g) => g.source === "inbox")!;
    expect(exp).toMatchObject({ id: "inbox:EXP1", entry: 101, fill: { px: 101 }, exit: { kind: "target", px: 92 }, pTarget: 0.7, againstConsensus: true });
    expect(r.items!.find((g) => g.coin === "SOL")!.ungraded).toBe("no_candles");
    expect(r.failed).toEqual({ SOL: "down" });
    // The two accounts' dry records are one idea.
    expect(r.summary.find((g) => g.by === "status" && g.group === "dry")!.n).toBe(2);
    expect(subjects([], [inboxItem("X", "open")], 0)).toEqual([]);
  });

  test("final grades are written once to SQLite and read back without candles", async () => {
    const { kv, candles, calls } = await seed();
    const cache = new GradeStore(":memory:");
    await gradedSetups(kv, {}, { now: NOW, candles, cache });
    const first = calls();
    expect(cache.finals(0).length).toBe(4);
    const r = await gradedSetups(kv, { brief: "1" }, { now: NOW, candles, cache });
    expect(r.counts.cached).toBe(4);
    expect(r.items).toBeUndefined();
    // Only SOL (no candles, not final) is fetched again.
    expect(calls() - first).toBe(1);
    // A grade that can still change is never kept.
    cache.put({ ...cache.finals(0)[0]!, id: "z", final: false } as SetupGrade);
    expect(cache.get("z")).toBeNull();
    cache.close();
  });

  test("routes: /api/setups?graded=1, /api/setups/graded and the agent's /api/v1/setups?graded=1; the plain log unchanged", async () => {
    const { kv, candles } = await seed();
    const ks = new KeyStore(kv);
    const readKey = (await ks.create("reader", ["journal:read"])).key;
    const app = createApp({ env: {}, journal: new Journal(kv), readRegimeFn: async (_e, now) => ({ at: now, m: null, error: null }), agent: { editor: null, now: () => NOW }, verdictCandles: candles });
    const get = (p: string, key?: string) => app(new Request(`https://desk.example${p}`, { headers: key ? { authorization: `Bearer ${key}` } : {} }));
    for (const p of ["/api/setups?graded=1", "/api/setups/graded"]) {
      const r = await get(p);
      expect(r.status).toBe(200);
      expect((await r.json()).counts).toEqual({ setups: 4, inbox: 1, cached: 0 });
    }
    const v1 = await get("/api/v1/setups?graded=1&brief=1", readKey);
    expect(v1.status).toBe(200);
    const body = await v1.json();
    expect([body.items, body.summary.length > 0]).toEqual([undefined, true]);
    const plain = await (await get("/api/setups")).json();
    expect(plain.total).toBe(5);
  });
});

describe("calibration", () => {
  test("setups with a p_target and a stop or target exit are scored in desk_setup groups only, one row per idea", () => {
    const g = (id: string, idea: string, kind: "stop" | "target" | "horizon" | null, p: number | null = 0.6, side: "long" | "short" = "long") =>
      ({ id, idea, side, coin: "BTC", at: new Date(T0).toISOString(), pTarget: p, againstConsensus: null, forced: false, exit: kind ? { kind, at: "", px: 1, ambiguous: false } : null, src: [] }) as unknown as SetupGrade;
    const rows = setupCalRows([g("a", "x", "target"), g("b", "x", "target"), g("c", "y", "stop", 0.6, "short"), g("d", "z", "horizon"), g("e", "w", null), g("f", "v", "target", null)]);
    expect(rows.map((r) => [r.id, r.y, r.side, r.from])).toEqual([["a", 1, "long", "setup"], ["c", 0, "short", "setup"]]);
    const rep = calibrationReport(rows, { noP: 0, open: 0, none: 0, ungraded: 0 }, NOW);
    const w = rep.windows.find((x) => x.days === 30)!;
    expect(w.groups.map((x) => [x.by, x.group, x.n])).toEqual([["desk_setup", "setup:long", 1], ["desk_setup", "setup:short", 1]]);
    expect(w.n).toBe(0);
  });
});
