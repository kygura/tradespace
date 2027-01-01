// A conjecture (src/desk/conjecture.ts): the strict schema, every reason code refuses one, and the desk's pass over it
// (conjecture-run.ts): resting at the zone, moving, cancelling, the trailed stop, pings, requests. No network.
import { KeyStore } from "../src/core/auth.ts";
import { beforeEach, describe, expect, test } from "bun:test";
import { lookbackOf, readSeries, type ChainHistory, type DayPoint, type FactSeries } from "../src/chain/history.ts";
import type { ChainDoc } from "../src/chain/index.ts";
import { buildCatalog, ConjectureSchema, findLevel, judge, restingUpkeep, trailedStop, weekBars, type Catalog } from "../src/desk/conjecture.ts";
import { checkQuote, quoteHosts } from "../src/desk/conjecture-quote.ts";
import { CASES_KEY, inputsOfSetup, readCases, runCases, type Case } from "../src/desk/cases.ts";
import { inputsOf, requestOn, sayDifferent, submitConjecture } from "../src/desk/conjecture-store.ts";
import { planKey } from "../src/desk/plan.ts";
import { writeCheck } from "../src/desk/plan-store.ts";
import { paperR, runConjectures, positionOps, type ConjectureDeps } from "../src/desk/conjecture-run.ts";
import { armSetup, changeSetup, readInbox, submitSetup, newSetup, updateSetup, cancelSetup, readSetupWrite, setMode } from "../src/desk/inbox.ts";
import { runInbox, inboxCfg } from "../src/desk/inbox-run.ts";
import { rulesDecider, rulesCfg } from "../src/desk/decider.ts";
import { timingPass, type TimingView } from "../src/desk/timing.ts";
import type { LedgerState } from "../src/desk/ledger.ts";
import { parseAccount } from "../src/desk/rules.ts";
import { DEFAULT_GUARDS, type DeskCtx } from "../src/desk/tools.ts";
import type { AccountOutcome } from "../src/engine/run.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { src } from "../src/provenance.ts";
import { ThesisStore } from "../src/thesis/store.ts";
import type { Bar } from "../src/types.ts";
import { flowAt } from "./fixtures/flow.ts";
import { testEngine } from "./fixtures/desk-engine.ts";

const H = 3_600_000, D = 24 * H;
const NOW = Date.UTC(2026, 6, 14, 1);
const iso = (t: number) => new Date(t).toISOString();
/** 120 days of hourly bars around 63,000, each day about 1,500 wide. */
const wave = (now: number): Bar[] => Array.from({ length: 24 * 120 }, (_, i) => {
  const t = now - (24 * 120 - i) * H, c = 63_000 + 750 * Math.sin((i / 24) * 2 * Math.PI);
  return { t, o: c, h: c + 20, l: c - 20, c, v: 1 };
});
const rd = (value: number, t: number, id: string) => ({ value, asOf: iso(t), src: src(id, "bitview", t, value) });
const chain = (now: number, o: { realized?: number; sth?: number } = {}): ChainDoc => ({
  v: 1, at: iso(now), by: "test", price: rd(63_000, now, "price"), signals: [], errors: [], flows: {},
  levels: [
    { id: "realized", primary: rd(o.realized ?? 60_000, now - D, "realized_price"), second: null, diffPct: null },
    { id: "sth", primary: rd(o.sth ?? 68_000, now - D, "sth"), second: null, diffPct: null },
    { id: "lth", primary: rd(47_000, now - D, "lth"), second: rd(50_000, now - D, "bg"), diffPct: -6 },
  ],
});
/** 400 days that swing between -1,000 and 1,000, with the last three days at `net`. */
const series = (id: string, now: number, last: number, kind: FactSeries["kind"] = "flow"): FactSeries => {
  const end = Math.floor(now / D) - 1;
  return { id, label: id, kind, unit: "BTC", source: `t/${id}`, venue: "coinmetrics", points: Array.from({ length: 400 }, (_, i): DayPoint => [end - 399 + i, i > 396 ? last : Math.round(1000 * Math.sin(i / 3))]) };
};
const history = (now: number, net = -5000): ChainHistory => ({ v: 1, at: iso(now), errors: [], coins: { BTC: { facts: [series("exchange_net", now, net), series("price_vs_lth", now, -50, "gap")], levels: [] } } });
const cat = (o: { now?: number; mark?: number; crowd?: "long" | "short" | "none"; chain?: ChainDoc | null; mapAt?: number; net?: number; history?: ChainHistory | null } = {}): Catalog => {
  const now = o.now ?? NOW;
  return buildCatalog({ coin: "BTC", now, mark: o.mark ?? 63_000, bars1h: wave(now), chain: o.chain === undefined ? chain(now) : o.chain, history: o.history === undefined ? history(now, o.net) : o.history, forced: flowAt("BTC", o.mapAt ?? now, { crowd: o.crowd ?? "short" }), events: [{ id: "fomc-2026-07-29", name: "FOMC decision", kind: "fomc", t: Date.UTC(2026, 6, 29, 18), impact: "high", source: "macro" }] });
};
const LONG = {
  thesis_id: "th_btc", coin: "BTC", side: "long", timeframe: "1d", horizon_h: 336, entry: "at_level",
  crowd: { stance: "against", why: "shorts pay to stay short at a level that has held" },
  not_priced_in: { fact: "exchange_net", window_d: 3, reading: "low", why: "coins leave exchanges while shorts pay to stay short" },
  zone: { level: "chain:realized" },
  confirm: { level: { kind: "price_held", at: "round:63000", op: ">", window_h: 1 }, flow: { kind: "oi_change", window_h: 4, op: "<=", pct: -1, price_dir: "up" } },
  kill: { at: "round:57000" },
};
const SHORT = {
  ...LONG, side: "short", not_priced_in: { fact: "exchange_net", window_d: 3, reading: "high", why: "coins move to exchanges while longs pay up" },
  zone: { level: "chain:sth" }, kill: { at: "round:71000" },
  confirm: { level: { kind: "price_held", at: "round:62000", op: "<", window_h: 1 }, flow: { kind: "oi_change", window_h: 4, op: "<=", pct: -1, price_dir: "down" } },
};
const J = (x: object, c: Catalog, quote?: Parameters<typeof judge>[2]) => judge(ConjectureSchema.parse(x), c, quote);
const why = (x: object, c: Catalog, q?: Parameters<typeof judge>[2]) => { const j = J(x, c, q); return j.ok ? "" : j.refusals.join(" | "); };

describe("the schema", () => {
  test("a size, a probability, a confidence, a typed price or a missing part is refused", () => {
    expect(ConjectureSchema.safeParse(LONG).success).toBe(true);
    for (const x of [{ p_target: 0.6 }, { confidence: 0.8 }, { size_mult: 1 }, { risk_pct: 1 }, { entry: 60_000 }, { priced_in: "shorts" }, { horizon_h: undefined }, { entry: undefined }]) expect(ConjectureSchema.safeParse({ ...LONG, ...x }).success).toBe(false);
    expect(ConjectureSchema.safeParse({ ...LONG, kill: { at: 57_000 } }).success).toBe(false);
    for (const k of ["crowd", "not_priced_in", "horizon_h", "entry", "timeframe", "zone", "confirm", "kill", "thesis_id"]) { const { [k]: _, ...rest } = LONG as Record<string, unknown>; expect(ConjectureSchema.safeParse(rest).success).toBe(false); }
    expect(ConjectureSchema.safeParse({ ...LONG, confirm: { level: LONG.confirm.level } }).success).toBe(false);
    expect(ConjectureSchema.safeParse({ ...LONG, not_priced_in: { why: "everyone feels it is the bottom" } }).success).toBe(false);
    expect(ConjectureSchema.safeParse({ ...LONG, coin: "SOL" }).success).toBe(false);
  });
});

describe("the judge", () => {
  test("a complete long and a complete short pass, with every value stamped from code", () => {
    const l = J(LONG, cat());
    expect(l.ok && [l.entry, l.stop, l.targets, l.conjecture.exit.kind, l.conjecture.pricedIn.crowd, l.conjecture.rest]).toEqual([60_000, 57_000, [], "owner", "short", true]);
    expect(l.ok && l.conjecture.fact).toMatchObject({ kind: "series", value: -15_000, windowD: 3, src: { venue: "coinmetrics" } });
    const s = J(SHORT, cat({ crowd: "long", net: 5000 }));
    expect(s.ok && [s.entry, s.stop, s.conjecture.pricedIn.crowd]).toEqual([68_000, 71_000, "long"]);
  });
  test("priced in: no crowd, the same side, or an old map", () => {
    expect(why(LONG, cat({ crowd: "none" }))).toContain("code reads no crowded side");
    expect(why(LONG, cat({ crowd: "long" }))).toContain("so a long is with it");
    expect(why(LONG, cat({ mapAt: NOW - 5 * H }))).toContain("300m old");
  });
  test("not priced in: unknown, ordinary for itself, too long a window, stale, or no past to compare with", () => {
    const f = (x: object) => ({ ...LONG, not_priced_in: { why: LONG.not_priced_in.why, ...x } });
    const x = { fact: "exchange_net", window_d: 3, reading: "low" };
    expect(why(f({ ...x, fact: "etf_flow" }), cat())).toContain("not a fact code can read");
    expect(why(f({ ...x, reading: "high" }), cat())).toContain("not unusually high");
    expect(why(f(x), cat({ net: 0 }))).toContain("not unusually low");
    expect(why(f({ ...x, window_d: 20 }), cat())).toContain("longer than the 336h horizon");
    expect(why(f(x), cat({ history: history(NOW - 4 * D) }))).toContain("older than 72h");
    const short = history(NOW);
    short.coins.BTC!.facts[0]!.points = short.coins.BTC!.facts[0]!.points.slice(-20);
    expect(why(f(x), cat({ history: short }))).toContain("needs 10");
    expect(why(f({ ...x, fact: "price_vs_lth" }), cat())).toContain("not a fact"); // its level has two sources that disagree
    expect(why(LONG, cat({ chain: null }))).toContain("not a level code lists");
    expect(why(f({ event: "fomc-2026-09-17" }), cat())).toContain("no event");
    expect(why(f({ event: "fomc-2026-07-29" }), cat())).toContain("after the horizon");
    expect(why({ ...f({ event: "fomc-2026-07-29" }), horizon_h: 480 }, cat())).toBe("");
    const q = f({ url: "https://www.coindesk.com/x", quote: "a sentence that is long enough" });
    expect(why(q, cat())).toContain("not checked");
    expect(why(q, cat(), { quote: { ok: true, publishedAt: iso(NOW - 15 * D) } })).toContain("outside the last 14 days");
    expect(why(q, cat(), { quote: { ok: true, publishedAt: iso(NOW - D) } })).toBe("");
  });
  test("levels: two sources that disagree are no level, an odd round number is no level", () => {
    expect("error" in findLevel(cat(), "chain:lth")).toBe(true);
    expect("error" in findLevel(cat(), "round:63250")).toBe(true);
    expect(findLevel(cat(), "round:58000")).toMatchObject({ px: 58_000 });
  });
  test("a range is read from closed bars of the chart and length asked for, on either side", () => {
    expect(findLevel(cat(), "range:1d:20:high")).toMatchObject({ px: 63_770, src: { venue: "hyperliquid" } });
    expect(findLevel(cat(), "range:4h:30:low")).toMatchObject({ px: 62_230 });
    expect(findLevel(cat(), "range:1d:500:high")).toMatchObject({ error: expect.stringContaining("closed 1d bars here") });
    expect("error" in findLevel(cat(), "range:1d:2:high")).toBe(true);
    const top = J({ ...SHORT, zone: { level: "range:1d:20:high" }, kill: { at: "round:66000" } }, cat({ crowd: "long", net: 5000 }));
    expect(top.ok && [top.entry, top.stop]).toEqual([63_770, 66_000]);
    const low = J({ ...LONG, zone: { level: "range:1d:20:low" }, kill: { at: "round:60000" } }, cat());
    expect(low.ok && [low.entry, low.stop]).toEqual([62_230, 60_000]);
  });
  test("the stance is an input: with, against or none, for a long and a short, each only when code reads the same", () => {
    const sideOf = { long: LONG, short: SHORT } as const;
    for (const side of ["long", "short"] as const) for (const crowd of ["long", "short", "none"] as const) {
      const c = cat({ crowd, net: side === "long" ? -5000 : 5000 });
      const is = crowd === "none" ? "none" : crowd === side ? "with" : "against";
      for (const stance of ["with", "against", "none"] as const) {
        const j = J({ ...sideOf[side], crowd: { stance, why: "one line that says why it pays" } }, c);
        expect([side, crowd, stance, j.ok]).toEqual([side, crowd, stance, stance === is]);
        if (j.ok) expect(j.conjecture.pricedIn).toMatchObject({ crowd, stance });
        else expect(j.refusals.join("\n")).toContain("priced in: the idea says");
      }
    }
    const bare = cat({ crowd: "none" });
    expect(J({ ...LONG, crowd: { stance: "none", why: "nobody is leaning on either side" } }, { ...bare, forced: { ...bare.forced!, crowdingSrc: [] } })).toMatchObject({ ok: false, refusals: [expect.stringContaining("carries no source")] });
  });
  test("the crowd that ends an order depends on what the idea said", () => {
    const written = (stance: "with" | "against" | "none", crowd: "long" | "short" | "none") => {
      const j = J({ ...LONG, crowd: { stance, why: "one line that says why it pays" } }, cat({ crowd }));
      if (!j.ok) throw new Error(j.refusals.join("; "));
      return (now: "long" | "short" | "none") => restingUpkeep(j.conjecture, "long", 60_000, cat({ crowd: now })).act;
    };
    expect((["long", "short", "none"] as const).map(written("with", "long"))).toEqual(["keep", "cancel", "keep"]);
    expect((["long", "short", "none"] as const).map(written("against", "short"))).toEqual(["cancel", "keep", "keep"]);
    expect((["long", "short", "none"] as const).map(written("none", "none"))).toEqual(["cancel", "cancel", "keep"]);
  });
  test("no side is built in: the same reading can be argued for either side, against the crowd", () => {
    const fact = { ...LONG.not_priced_in };
    expect(J({ ...LONG, not_priced_in: fact }, cat()).ok).toBe(true);
    expect(J({ ...SHORT, not_priced_in: fact }, cat({ crowd: "long" })).ok).toBe(true);
  });
  test("horizon and chart set the distances", () => {
    expect(why({ ...LONG, horizon_h: 48 }, cat())).toContain("72 to 480 on 1d");
    expect(why({ ...LONG, horizon_h: 72, zone: { level: "round:60000" } }, cat())).toContain("more than 1d bars usually cover in 72h");
    expect(lookbackOf(80)).toBe(90);
    expect(lookbackOf(336)).toBe(280);
    expect(lookbackOf(3360)).toBe(365);
  });
  test("the kill, the confirmation and the target must sit where they belong", () => {
    expect(why({ ...LONG, kill: { at: "round:61000" } }, cat())).toContain("not on the losing side");
    expect(why({ ...LONG, kill: { at: "round:59000" } }, cat())).toContain("under 1 1d ATR");
    expect(why({ ...LONG, kill: { at: "round:52000" } }, cat())).toContain("usually cover");
    expect(why({ ...LONG, confirm: { ...LONG.confirm, level: { ...LONG.confirm.level, op: "<" } } }, cat())).toContain("confirmed above");
    expect(why({ ...LONG, confirm: { ...LONG.confirm, flow: { ...LONG.confirm.flow, price_dir: "down" } } }, cat())).toContain("price going up");
    expect(why({ ...LONG, target: { at: "round:59000" } }, cat())).toContain("not beyond the entry");
    expect(why({ ...LONG, timeframe: "4h", horizon_h: 80 }, cat())).toContain("waits for its confirmation");
    expect(why(LONG, cat({ mark: 59_500 }))).toContain("already through");
    expect(why({ ...LONG, entry: "on_confirmation" }, cat({ mark: 56_900 }))).toContain("already past round:57000");
    expect(why({ ...LONG, entry: "on_confirmation", kill: { at: "chain:realized" } }, cat())).toContain("not beyond the zone");
  });
  test("every failure is listed, not only the first", () => {
    const j = J({ ...LONG, kill: { at: "round:61000" }, target: { at: "nowhere" } }, cat({ crowd: "none" }));
    expect(j.ok ? 0 : j.refusals.length).toBeGreaterThanOrEqual(3);
  });
});

describe("a reading against its own past", () => {
  const P = (n: number, f: (i: number) => number, step = 1): DayPoint[] => { const end = Math.floor(NOW / D) - 1; return Array.from({ length: n }, (_, i): DayPoint => [end - (n - 1 - i) * step, f(i)]); };
  const S = (kind: FactSeries["kind"], points: DayPoint[]): FactSeries => ({ id: "x", label: "", kind, unit: "", source: "", venue: "t", points });
  test("flows add up, a balance reads as its change, a gap as its average", () => {
    expect(readSeries(S("flow", P(200, () => 2)), 7, 336, NOW)).toMatchObject({ value: 14, rank: 0.5 });
    expect(readSeries(S("stock", P(200, (i) => 100 + i)), 1, 336, NOW)).toMatchObject({ value: Number((100 / 298).toPrecision(6)), rank: 0 });
    expect(readSeries(S("gap", P(200, (i) => i)), 3, 336, NOW)).toMatchObject({ value: 198, rank: 1 });
  });
  test("the size of a number does not matter, only how it compares: a thousand times larger ranks the same", () => {
    const f = (k: number) => readSeries(S("flow", P(300, (i) => k * Math.sin(i))), 3, 336, NOW) as { rank: number };
    expect(f(1).rank).toBeCloseTo(f(1000).rank, 10);
  });
  test("how old it may be follows the pauses the series takes", () => {
    const age = (s: DayPoint[]) => (readSeries(S("flow", s), 1, 336, NOW) as { maxAgeH: number }).maxAgeH;
    expect(age(P(200, (i) => i))).toBe(72);
    expect(age(P(200, (i) => i).filter(([t]) => t % 7 < 5))).toBe(120);
  });
});

describe("a narrative's sentence", () => {
  const page = (body: string, date = '<meta property="article:published_time" content="2026-07-13T12:00:00Z">') => (async () => new Response(`<html><head>${date}</head><body>${body}</body></html>`)) as unknown as typeof fetch;
  const Q = "Spot funds took in $1.2 billion last week, the most since May";
  const U = "https://www.coindesk.com/markets/a";
  test("found word for word on a known publisher's dated page, else refused", async () => {
    const hosts = quoteHosts({});
    expect(await checkQuote(U, Q, hosts, page(`<p>Spot funds took in <b>$1.2 billion</b> last week,&nbsp;the most since May.</p>`))).toEqual({ ok: true, publishedAt: "2026-07-13T12:00:00.000Z" });
    expect(await checkQuote(U, Q, hosts, page("<p>Spot funds lost money.</p>"))).toMatchObject({ ok: false, why: "the sentence is not on the page" });
    expect(await checkQuote(U, Q, hosts, page(`<p>${Q}</p>`, ""))).toMatchObject({ ok: false, why: "the page carries no publication date" });
    let called = 0;
    const spy = (async () => (called++, new Response(""))) as unknown as typeof fetch;
    for (const u of ["https://evil.example/a", "http://coindesk.com/a", "https://coindesk.com.evil.io/a", "https://127.0.0.1/a", "https://coindesk.com:8443/a"]) expect((await checkQuote(u, Q, hosts, spy)).ok).toBe(false);
    expect(called).toBe(0);
    expect((await checkQuote(U, Q, hosts, (async () => new Response(null, { status: 302, headers: { location: "https://evil.example" } })) as unknown as typeof fetch)).ok).toBe(false);
  });
});

describe("resting upkeep", () => {
  const c = () => { const j = J(LONG, cat()); if (!j.ok) throw new Error(j.refusals.join()); return j.conjecture; };
  test("keeps, moves with the zone, cancels on a flip or a lost fact", () => {
    expect(restingUpkeep(c(), "long", 60_000, cat())).toEqual({ act: "keep" });
    expect(restingUpkeep(c(), "long", 60_000, cat({ crowd: "none" }))).toEqual({ act: "keep" });
    expect(restingUpkeep(c(), "long", 60_000, cat({ crowd: "long" }))).toMatchObject({ act: "cancel", why: expect.stringContaining("the crowd is long now; the idea was written against crowded shorts") });
    expect(restingUpkeep(c(), "long", 60_000, cat({ chain: chain(NOW, { realized: 60_900 }) }))).toMatchObject({ act: "move", entry: 60_900 });
    expect(restingUpkeep(c(), "long", 60_000, cat({ chain: chain(NOW, { realized: 57_500 }) }))).toMatchObject({ act: "cancel", why: expect.stringContaining("too close to the kill") });
    expect(restingUpkeep(c(), "long", 60_000, cat({ net: 900 }))).toMatchObject({ act: "cancel", why: expect.stringContaining("fact") });
    // Less unusual than when it was written, still in the same half of its past: kept.
    expect(restingUpkeep(c(), "long", 60_000, cat({ net: -300 }))).toEqual({ act: "keep" });
    const chart = { ...c(), zone: { ...c().zone, id: "range:1d:20:low" } };
    expect(restingUpkeep(chart, "long", 60_000, cat())).toEqual({ act: "keep" });
    expect(restingUpkeep(c(), "long", 60_000, cat({ mark: 67_000 }))).toEqual({ act: "keep" });
    expect(restingUpkeep(c(), "long", 60_000, cat({ mark: 70_000 }))).toMatchObject({ act: "cancel", why: expect.stringContaining("away") });
  });
  test("a read that fails for an hour changes nothing; one that fails for three days cancels", () => {
    expect(restingUpkeep(c(), "long", 60_000, cat({ chain: null, history: null }))).toEqual({ act: "keep" });
    expect(restingUpkeep(c(), "long", 60_000, cat({ now: NOW + 4 * D, chain: null, history: null }))).toMatchObject({ act: "cancel" });
  });
});

describe("the trailed stop", () => {
  const day = (i: number, l: number, h: number): Bar => ({ t: NOW + i * D, o: (l + h) / 2, h, l, c: (l + h) / 2, v: 1 });
  const up = [day(0, 100, 104), day(1, 102, 106), day(2, 101, 105), day(3, 99, 104), day(4, 103, 108), day(5, 105, 110), day(6, 107, 112)];
  test("goes behind the last swing after the entry, never away from price", () => {
    const to = trailedStop("long", 90, NOW, up, 110)!;
    expect(to).toBeLessThan(99);
    expect(to).toBeGreaterThan(98);
    expect(trailedStop("long", 98.9, NOW, up, 110)).toBeNull();
    expect(trailedStop("long", 90, NOW + 4 * D, up, 110)).toBeNull();
    const down = up.map((b) => ({ ...b, l: 200 - b.h, h: 200 - b.l, o: 200 - b.o, c: 200 - b.c }));
    const s = trailedStop("short", 110, NOW, down, 90)!;
    expect(s).toBeGreaterThan(101);
    expect(s).toBeLessThan(102);
  });
  test("weekly bars run Monday to Sunday and only closed weeks count", () => {
    const mon = Date.UTC(2026, 6, 6);
    const w = weekBars(Array.from({ length: 9 }, (_, i) => ({ t: mon + i * D, o: 1, h: 10 + i, l: 5 - (i === 3 ? 1 : 0), c: i, v: 1 })), mon + 9 * D);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ t: mon, h: 16, l: 4, c: 6 });
  });
});

// ------------------------------------------------------------------------------------------------- the desk's pass

const policy = { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 };
async function desk(o: { live?: boolean } = {}) {
  let now = NOW, mark = 63_000, crowd: "long" | "short" | "none" = "short", doc = chain(NOW), net = -5000, rng: { hi: number; lo: number } | null = null;
  let tfBars: Bar[] = wave(NOW).filter((_, i) => i % 24 === 0).map((b) => ({ ...b, h: b.c + 750, l: b.c - 750 }));
  const acct = { ...parseAccount({ id: "acc", label: "acc", platform: "propr", broker: "manual", plan: "pro", size: 10_000, stage: "eval", enabled: true, policy }), ...(o.live ? { proprAccountId: "urn:prp-account:x" } : {}) };
  const st = { accountId: "acc", balance: 10_000, equity: 10_000, dayStartBalance: 10_000, highWater: 10_000, positions: [], pending: [], updatedAt: "", dayStartMs: 0, ...(o.live ? { firm: { openRiskUsd: 0, pendingRiskUsd: 0, marginUsd: 0, positions: [], orders: [] } } : {}) } as unknown as LedgerState;
  const kv = new MemoryKv();
  const real = testEngine({ accounts: [acct], states: [st], kv, mode: null, now: () => now });
  const intents: Parameters<DeskCtx["engine"]>[0][] = [];
  const cancelled: string[][] = [];
  let cancelOk = true;
  const ctx: DeskCtx = {
    accounts: [acct],
    // Live: the engine's own sizing on a hand-listed twin, answered as if Propr had taken the order.
    engine: async (i, opt) => {
      intents.push(i);
      if (!o.live) return real.engine(i, opt);
      const twin = testEngine({ accounts: [{ ...acct, proprAccountId: undefined }], states: [st], now: () => now });
      const res = await twin.engine(i, opt);
      return res.map((r): AccountOutcome => (r.decision?.accepted ? { ...r, result: { ...r.result!, status: "placed", orderIds: [`e${intents.length}`, `s${intents.length}`] } } : r));
    },
    book: { states: () => [st], has: () => false, record: () => {} },
    broker: () => ({ kind: "propr", send: async () => ({ status: "sent", detail: "" }), cancelOrders: async (_a, _c, ids) => (cancelled.push(ids), { ok: cancelOk, note: "x" }) }),
    market: { mids: async () => ({ BTC: mark }), candles: async (_c, tf) => (tf === "1h" ? wave(now).slice(-48) : tfBars), radar: async () => ({ at: now, universe: [], ideas: [], features: {}, signals: [] }) },
    guards: DEFAULT_GUARDS, journal: () => {}, thesisFile: "/tmp/none", now: () => now,
  };
  const pings: string[] = [], wakes: string[] = [];
  const moved: number[] = [], reduced: number[] = [];
  let pos: { entry: number; stop: number } | null = null;
  const d: ConjectureDeps = {
    kv, ctx, maxFires: 2, windowMin: 360, readMaxAgeMin: 270, maxRiskPct: null, forcedMaxAgeMin: 120,
    catalog: async (_c, m) => cat({ now, mark: m, crowd, chain: doc, net }), range: async () => rng,
    positions: o.live ? {
      read: async () => (pos ? { pos: { key: "p", coin: "BTC", side: "long", qty: 0.01, entry: pos.entry, mark, stop: pos.stop, target: null, opened: null }, stops: [] } : null),
      tighten: async (_i, _p, _s, to) => (moved.push(to), (pos!.stop = to), "moved"), reduce: async (_i, _p, f) => (reduced.push(f), "ok"),
    } : null,
    wake: async (w) => (wakes.push(w.text), true), ping: async (_k, t, b) => void pings.push(`${t} ${b}`),
  };
  await new ThesisStore(kv).mutate({ kind: "asset", key: "BTC" }, (dd) => {
    const at = iso(NOW);
    return { doc: { ...dd, theses: [{ thesis: { id: "th_btc", subject: { kind: "asset", key: "BTC" }, status: "open", stance: "long", headRev: 1, createdAt: at, updatedAt: at }, revisions: [], claims: [], evidence: [] } as never] }, value: null } as never;
  });
  // Each accepted one gets the checker's keep, as a run brings it; test/plans.test.ts holds what happens without it.
  const submit = async (x: object = LONG, call: "keep" | "drop" | null = "keep") => {
    const r = await send(x);
    if (!r.accepted || !call) return r;
    const answer = { id: r.setup.id, key: planKey(r.setup), call, objection: "the same low broke in June", why: "it has not been tested since", past: "fired once", data_at: iso(now) };
    return { ...r, setup: await changeSetup(kv, r.setup.id, now, (s) => writeCheck(s, answer, { now, by: "routine" })) };
  };
  const send = (x: object) => submitConjecture(kv, x, { now, by: "routine", catalog: async () => cat({ now, mark, crowd, chain: doc, net }), quote: async () => ({ ok: false, why: "" }) });
  const timing = (id: string, state: TimingView["state"], status: "supported" | "contradicted" | "unknown" = "contradicted", over: Partial<TimingView> = {}) =>
    changeSetup(kv, id, now, (s) => ({ ...s, needsPreview: false, timingState: { state, at: iso(now), since: iso(now), reason: `is ${state}`, thesis: { id: "th_btc", status: "open", stance: "long", invalidationTriggered: false }, checks: (s.timing?.checks ?? []).map((check) => ({ check, status, value: 1, away: null })), forced: null, ...over } }));
  const get = async (id: string) => (await readInbox(kv)).items.find((s) => s.id === id)!;
  return {
    kv, d, ctx, st, intents, cancelled, pings, wakes, moved, reduced, submit, timing, get, real,
    run: () => runConjectures(d, { BTC: mark }),
    at: (x: { now?: number; mark?: number; crowd?: typeof crowd; chain?: ChainDoc; net?: number; range?: typeof rng; bars?: Bar[]; pos?: typeof pos; cancelOk?: boolean }) => { if (x.now) now = x.now; if (x.mark) mark = x.mark; if (x.crowd) crowd = x.crowd; if (x.chain) doc = x.chain; if (x.net !== undefined) net = x.net; if (x.range !== undefined) rng = x.range; if (x.bars) tfBars = x.bars; if (x.pos !== undefined) pos = x.pos; if (x.cancelOk !== undefined) cancelOk = x.cancelOk; },
  };
}
type Desk = Awaited<ReturnType<typeof desk>>;
async function rested(o: { live?: boolean } = {}): Promise<{ k: Desk; id: string }> {
  const k = await desk(o);
  if (o.live) await setMode(k.kv, NOW, "acc", "auto");
  const r = await k.submit();
  if (!r.accepted) throw new Error(r.refusals.join());
  await k.timing(r.setup.id, "armed");
  await k.run();
  return { k, id: r.setup.id };
}

describe("the checker's answer", () => {
  test("none, or a drop, places nothing and still notes the confirmation; the owner's yes lets it go on", async () => {
    for (const call of [null, "drop"] as const) {
      const k = await desk();
      const r = await k.submit(LONG, call);
      if (!r.accepted) throw new Error(r.refusals.join());
      await k.timing(r.setup.id, "armed");
      await k.run();
      expect([(await k.get(r.setup.id)).conjecture!.live ?? null, k.intents.length]).toEqual([null, 0]);
      if (!call) continue;
      await changeSetup(k.kv, r.setup.id, NOW, (s) => armSetup(s, { now: NOW, by: "you", key: "owner" }));
      await k.run();
      expect((await k.get(r.setup.id)).conjecture!.live).toBeTruthy();
    }
  });
});

describe("submitting", () => {
  let k: Desk;
  beforeEach(async () => void (k = await desk()));
  test("accepted: armed in the inbox with its thesis and checks; refused: nothing stored", async () => {
    const r = await k.submit();
    expect(r.accepted && r.setup).toMatchObject({ state: "armed", entries: [60_000], stop: 57_000, targets: [], timeframe: "1d", thesisId: "th_btc", tags: ["conjecture"] });
    expect(r.accepted && r.setup.timing?.checks).toHaveLength(2);
    k.at({ crowd: "none" });
    expect((await k.submit()).accepted).toBe(false);
    expect((await readInbox(k.kv)).items).toHaveLength(1);
  });
  test("a thesis that is missing or on the other side is refused", async () => {
    expect(await k.submit({ ...LONG, thesis_id: "th_none" })).toMatchObject({ accepted: false, refusals: [expect.stringContaining("not in the ledger")] });
    k.at({ crowd: "long", net: 5000 });
    expect(await k.submit(SHORT)).toMatchObject({ accepted: false, refusals: [expect.stringContaining("the conjecture is short")] });
  });
  test("it never replaces the owner's own setup, and its levels cannot be edited", async () => {
    const own = await submitSetup(k.kv, NOW - 1000, "you", (taken) => newSetup({ coin: "BTC", side: "long", entries: [61_000], stop: 59_000, targets: [66_000], rationale: "mine" }, { now: NOW - 1000, by: "you", taken }));
    const r = await k.submit();
    expect((await k.get(own.id)).state).toBe("armed");
    expect(() => updateSetup(r.accepted ? r.setup : own, { id: "x", stop: 50_000 }, { now: NOW, by: "routine" })).toThrow("submit a new one");
  });
});

// Past trades inform the model and do nothing else (src/desk/cases.ts).
describe("the past informs, it never decides", () => {
  const lost = (i: number): Case => ({
    id: `X${i}`, at: iso(NOW - (i + 1) * 10 * D), source: "conjecture", coin: "BTC", inputs: { side: "long", timeframe: "1d", setup: "chain:realized", evidence: "exchange_net low", crowd: "against" }, horizonH: 336, entry: 60_000, stop: 57_000, target: null, idea: "the same idea",
    taken: "real", passedWhy: null, ideas: [`X${i}`], written: null, real: [], paper: null, result: { outcome: "lost", basis: "real", r: -1.1, how: "stop", note: "" }, parts: null, after: null, past: null, review: null, done: true, settled: true,
  });
  const fill = (kv: MemoryKv, items: Case[]) => kv.setIfVersion(CASES_KEY, 0, { v: 1, at: iso(NOW), items });
  const place = async (k: Desk, x: object = LONG) => {
    const r = await k.submit(x);
    if (!r.accepted) throw new Error(r.refusals.join());
    await k.timing(r.setup.id, "armed");
    await k.run();
    const { events: _e, past: _p, ...c } = { events: 0, ...(await k.get(r.setup.id)).conjecture! };
    return { r, c, intent: { ...k.intents[0]!, setup: "", reason: "" } };
  };
  test("twenty straight losses on the same idea: the same verdict, the same order, the same size", async () => {
    const clean = await desk(), full = await desk();
    await fill(full.kv, Array.from({ length: 20 }, (_, i) => lost(i)));
    const a = await place(clean), b = await place(full);
    expect(b.c).toEqual(a.c);
    expect(b.intent).toEqual(a.intent);
    expect(a.r.accepted && a.r.past).toMatchObject({ alike: 0, cases: [] });
    expect(b.r.accepted && b.r.past).toMatchObject({ alike: 20, made_money: 0, lost: 20 });
    expect(b.r.accepted && b.r.past!.cases).toHaveLength(3);
  });
  test("a record that cannot be read leaves the trade as it was", async () => {
    const k = await desk(), get = k.kv.getVersioned.bind(k.kv);
    k.kv.getVersioned = async (key) => { if (key === CASES_KEY) throw new Error("down"); return get(key); };
    const r = await k.submit();
    expect(r).toMatchObject({ accepted: true, past: null, setup: { conjecture: { past: null } } });
  });
  test("what is different is asked for, kept, and never required", async () => {
    const k = await desk();
    await fill(k.kv, [lost(1)]);
    const r = await k.submit();
    expect(r).toMatchObject({ accepted: true, ask: expect.stringContaining("accepted either way"), setup: { state: "armed", conjecture: { past: { ids: ["X1"], different: null } } } });
    const id = r.accepted ? r.setup.id : "";
    await changeSetup(k.kv, id, NOW, (s) => sayDifferent(s, "coins leave exchanges twice as fast", { now: NOW, by: "routine" }));
    expect(await k.get(id)).toMatchObject({ state: "armed", conjecture: { past: { ids: ["X1"], different: "coins leave exchanges twice as fast" } } });
    const k2 = await desk();
    await fill(k2.kv, [lost(1)]);
    const said = await k2.submit({ ...LONG, different: "y".repeat(5000) });
    expect(said).toMatchObject({ accepted: true, setup: { conjecture: { past: { different: "y".repeat(600) } } } });
    expect("ask" in said).toBe(false);
  });
  test("a refused one is kept to be graded, once a day; one on levels that do not exist is not", async () => {
    const k = await desk();
    k.at({ crowd: "none" });
    expect((await k.submit()).accepted).toBe(false);
    expect((await k.submit()).accepted).toBe(false);
    await k.submit({ ...LONG, zone: { level: "nowhere" } });
    const { items } = await readCases(k.kv);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ taken: "passed", entry: 60_000, stop: 57_000, horizonH: 336, passedWhy: expect.stringContaining("code reads no crowded side"), ideas: [expect.any(String), expect.any(String)], done: false });
    expect((await readInbox(k.kv)).items).toHaveLength(0);
  });
  test("a planned idea and the same one accepted compare as equal", async () => {
    const r = await (await desk()).submit();
    expect(r.accepted && inputsOfSetup(r.setup)).toEqual(inputsOf(ConjectureSchema.parse(LONG)));
    expect(inputsOf(ConjectureSchema.parse(LONG))).toEqual({ side: "long", timeframe: "1d", setup: "chain:realized", evidence: "exchange_net low", crowd: "against" });
  });
  test("a paper trade stopped on its kill, end to end: the crowd turned first, and price then went its way", async () => {
    const { k, id } = await rested();
    k.at({ range: { hi: 63_000, lo: 59_990 } });
    await k.run();
    k.at({ crowd: "long" });
    await k.run();
    k.at({ now: NOW + 2 * D, chain: chain(NOW + 2 * D), range: { hi: 60_500, lo: 56_900 }, mark: 57_500 });
    await k.run();
    expect((await k.get(id)).conjecture!.ended).toMatchObject({ part: "kill" });
    const bar = (h: number, lo: number, hi: number): Bar => ({ t: NOW + h * H, o: 61_000, h: hi, l: lo, c: 61_000, v: 1 });
    const bars = Array.from({ length: 24 * 20 }, (_, i) => (i === 5 ? bar(i, 59_900, 61_000) : i === 40 ? bar(i, 56_900, 60_500) : i === 100 ? bar(i, 61_000, 69_000) : bar(i, 60_500, 61_500)));
    const pass = (now: number) => runCases({ kv: k.kv, now, candles: async () => [bar(-2, 62_000, 63_000), bar(-1, 62_000, 63_000), ...bars], accounts: [] });
    expect((await pass(NOW + 3 * D)).closed.map((c) => c.id)).toEqual([id]);
    const mid = (await readCases(k.kv)).items[0]!;
    expect(mid).toMatchObject({ taken: "paper", result: { outcome: "lost", basis: "paper", r: -1.04, how: "stop" }, parts: { pricedIn: { state: "broke" }, notPricedIn: { state: "held" }, confirmation: { state: "never came" }, kill: { state: "broke" } }, done: true, settled: false });
    await pass(NOW + 16 * D);
    expect((await readCases(k.kv)).items[0]).toMatchObject({ after: { r: 3 }, settled: true });
  });
});

describe("resting at the zone", () => {
  test("a send cut off by a restart: what the engine logged is followed again; what it did not is withdrawn, never sent twice", async () => {
    for (const logged of [true, false]) {
      const { k, id } = await rested({ live: true });
      const sends = k.intents.length;
      const s = await k.get(id);
      const at = iso(NOW - 6 * 60_000);
      await changeSetup(k.kv, id, NOW, (x) => ({ ...x, fired: { at, lines: ["routing"] }, conjecture: { ...x.conjecture!, live: { ...x.conjecture!.live!, accounts: [] } } }));
      const rec = { accountId: "acc", proprId: "urn:prp-account:x", coin: "BTC", side: "long", at: NOW - 6 * 60_000, until: NOW + 14 * D, ids: ["i1"] };
      await k.kv.setIfVersion("engine:resting", 0, [rec]);
      if (logged) await k.kv.setIfVersion("engine:log", await k.kv.version("engine:log"), [{ at: iso(NOW - 5.5 * 60_000), accountId: "acc", coin: "BTC", side: "long", status: "placed", riskUsd: 30, orderIds: ["e1", "s1"], reasons: [] }]);
      await k.run();
      const now = await k.get(id);
      const until = ((await k.kv.getVersioned("engine:resting")).value as Array<{ until: number }>)[0]!.until;
      expect(k.intents.length).toBe(sends);
      expect(s.state).toBe("fired");
      if (logged) expect([now.conjecture!.live!.accounts.map((x) => [x.status, x.orderIds, x.qty]), until]).toEqual([[["resting", ["e1", "s1"], 0.01]], NOW + 14 * D]);
      else expect([now.state, until, k.pings.join().includes("send interrupted")]).toEqual(["cancelled", NOW, true]);
    }
  });
  test("rests before the confirmation, sized from the stop alone, with no take-profit; dry sends nothing", async () => {
    const { k, id } = await rested();
    const s = await k.get(id);
    expect(s).toMatchObject({ state: "fired", conjecture: { live: { phase: "resting", entry: 60_000, stop: 57_000, accounts: [{ accountId: "acc", status: "paper" }] } } });
    expect(k.intents[0]).toMatchObject({ entry: 60_000, stop: 57_000, targets: [], exit: "owner", timeframe: "1d", orderType: "limit" });
    expect(s.conjecture!.live!.accounts[0]!.riskUsd).toBeLessThanOrEqual(50.01);
    expect(k.real.sent).toHaveLength(0);
    await k.run();
    expect(k.intents).toHaveLength(1);
  });
  test("waits while a check cannot be read or the watch is silent; cancels when its thesis broke or a read says skip", async () => {
    const k = await desk();
    const r = await k.submit();
    const id = r.accepted ? r.setup.id : "";
    await changeSetup(k.kv, id, NOW, (s) => ({ ...s, needsPreview: false }));
    expect((await k.run()).join()).toContain("has not read its checks");
    await k.timing(id, "armed", "unknown");
    expect((await k.run()).join()).toContain("not checkable now");
    expect(k.intents).toHaveLength(0);
    await k.timing(id, "stale", "contradicted");
    await k.run();
    expect((await k.get(id)).state).toBe("cancelled");
    const k2 = await desk(), r2 = await k2.submit(), i2 = r2.accepted ? r2.setup.id : "";
    await k2.timing(i2, "armed");
    await changeSetup(k2.kv, i2, NOW, (s) => readSetupWrite(s, { id: i2, verdict: "skip", bias: "neutral", thesis: "changed my mind" }, { now: NOW, by: "routine" }));
    await k2.run();
    expect((await k2.get(i2)).state).toBe("cancelled");
  });
  test("the decider pass leaves it alone, and the watch keeps reading its checks after it rests", async () => {
    const { k, id } = await rested();
    const n = k.intents.length;
    await runInbox({ kv: k.kv, ctx: k.ctx, cfg: inboxCfg({}), decider: rulesDecider(rulesCfg({})), wake: async () => true, forced: async () => null }, { BTC: 59_900 });
    expect(k.intents).toHaveLength(n);
    await timingPass(k.kv, { now: NOW + H, coins: {} }, NOW + H);
    expect((await k.get(id)).timingState!.at).toBe(iso(NOW + H));
  });
  test("a 4h one waits for the confirmation, and one already true when written never fires", async () => {
    const X = { ...LONG, timeframe: "4h", horizon_h: 80, entry: "on_confirmation", zone: { level: "round:62000" }, target: { at: "chain:sth" }, kill: { at: "round:60000" }, confirm: { ...LONG.confirm, level: { ...LONG.confirm.level, at: "round:62000" } } };
    const k = await desk(), r = await k.submit(X), id = r.accepted ? r.setup.id : "";
    expect(r).toMatchObject({ accepted: true });
    await k.timing(id, "armed");
    await k.run();
    expect(k.intents).toHaveLength(0);
    await k.timing(id, "triggered", "supported");
    await k.run();
    expect(k.intents[0]).toMatchObject({ entry: 62_000, stop: 60_000, targets: [68_000] });
    const k2 = await desk(), r2 = await k2.submit(X), i2 = r2.accepted ? r2.setup.id : "";
    await k2.timing(i2, "triggered", "supported");
    await k2.run();
    expect(k2.intents).toHaveLength(0);
    expect((await k2.get(i2)).state).toBe("cancelled");
  });
});

describe("upkeep of a live resting order", () => {
  test("moves with the zone: cancel first, same stop, no more coins, then rests again", async () => {
    const { k, id } = await rested({ live: true });
    const q0 = (await k.get(id)).conjecture!.live!.accounts[0]!.qty;
    expect((await k.get(id)).conjecture!.live!.accounts[0]).toMatchObject({ status: "resting", orderIds: ["e1", "s1"] });
    // The zone fell towards the kill: a full-risk order there would carry more coins.
    k.at({ chain: chain(NOW, { realized: 59_000 }) });
    await k.run();
    const live = (await k.get(id)).conjecture!.live!;
    expect(k.cancelled).toEqual([["e1", "s1"]]);
    expect(live).toMatchObject({ entry: 59_000, stop: 57_000, moves: 1, accounts: [{ status: "resting", orderIds: ["e2", "s2"] }] });
    expect(live.accounts[0]!.qty).toBeLessThanOrEqual(q0);
    expect(k.intents[1]!.stop).toBe(57_000);
  });
  test("its key is over: one with no order is cancelled, one that rests stays where it is and doesn't follow the zone", async () => {
    const { record } = await new KeyStore((await desk()).kv).create("claude", ["journal:write"]);
    const hand = async (k: Desk, id: string) => (await k.kv.set("agent:keys", [{ ...record, hash: "x", revoked_at: iso(NOW) }]), changeSetup(k.kv, id, NOW, (s) => ({ ...s, submitKey: record.id, armKey: record.id })));
    const k = await desk(), r = await k.submit(), id = r.accepted ? r.setup.id : "";
    await k.timing(id, "armed");
    await hand(k, id);
    await k.run();
    expect([await k.get(id), k.intents.length]).toMatchObject([{ state: "cancelled", conjecture: { ended: { why: "its agent key claude was revoked" } } }, 0]);
    const q = await rested({ live: true });
    await hand(q.k, q.id);
    q.k.at({ chain: chain(NOW, { realized: 59_000 }) });
    await q.k.run();
    expect((await q.k.get(q.id)).conjecture!.live).toMatchObject({ phase: "resting", entry: 60_000, moves: 0 });
    expect([q.k.cancelled, q.k.intents.length]).toEqual([[], 1]);
  });
  test("why its stop stays at a cluster goes with the order, and with the one that replaces it", async () => {
    const k = await desk({ live: true });
    await setMode(k.kv, NOW, "acc", "auto");
    const c = { priceLo: 56_900, priceHi: 57_100, distancePct: 8, notionalUsd: 50e6 };
    await k.kv.set("stops:latest", { coins: [], liq: [{ coin: "BTC", at: new Date(NOW).toISOString(), coverage: 0.5, positions: 9, trackedUsd: 1, long: c, biggestLong: c, short: null, biggestShort: null }] });
    const bare = await k.submit();
    expect(bare.accepted && bare.market).toContain("an account on auto refuses this entry");
    const claim = { at: 57_000, why: "past this pocket the idea is wrong" };
    const r = await k.submit({ ...LONG, stop_at_cluster: claim });
    if (!r.accepted) throw new Error(r.refusals.join());
    expect(r.market).toContain(claim.why);
    expect(r.market).not.toContain("refuses");
    await k.timing(r.setup.id, "armed");
    await k.run();
    k.at({ chain: chain(NOW, { realized: 59_000 }) });
    await k.run();
    expect(k.intents.map((x) => x.stopAtCluster)).toEqual([claim, claim]);
  });
  test("an order that cannot be withdrawn is left with its stop, and nothing new goes out", async () => {
    const { k, id } = await rested({ live: true });
    k.at({ chain: chain(NOW, { realized: 59_000 }), cancelOk: false });
    await k.run();
    expect(k.intents).toHaveLength(1);
    expect((await k.get(id)).conjecture!.live!).toMatchObject({ entry: 60_000, stop: 57_000, accounts: [{ status: "resting" }] });
  });
  test("cancelled on a crowd flip, on expiry and when asked", async () => {
    const a = await rested({ live: true });
    a.k.at({ crowd: "long" });
    await a.k.run();
    expect(a.k.cancelled).toHaveLength(1);
    expect(await a.k.get(a.id)).toMatchObject({ state: "cancelled", conjecture: { live: { phase: "done" } } });
    const b = await rested({ live: true });
    b.k.st.firm!.orders = [{ coin: "BTC", side: "long", kind: "entry", qty: 0.01, price: 60_000, of: "new" }];
    b.k.at({ now: NOW + 15 * D, chain: chain(NOW + 15 * D) });
    await b.k.run();
    expect((await b.k.get(b.id)).state).toBe("expired");
    const c = await rested({ live: true });
    await changeSetup(c.k.kv, c.id, NOW, (s) => cancelSetup(s, { now: NOW, by: "you", reason: "no" }));
    await c.k.run();
    expect(c.k.cancelled).toHaveLength(1);
    expect((await c.k.get(c.id)).state).toBe("cancelled");
  });
  test("a second conjecture on the coin is refused while one rests", async () => {
    const { k } = await rested();
    await expect(k.submit()).rejects.toThrow("an order resting");
  });
});

describe("an open trade", () => {
  async function opened(live = true) {
    const { k, id } = await rested({ live });
    if (live) { (k.st.firm!.positions as unknown[]).push({ coin: "BTC", side: "long", qty: 0.01, entry: 60_000 }); k.at({ pos: { entry: 60_000, stop: 57_000 } }); } else k.at({ range: { hi: 63_000, lo: 59_990 } });
    await k.run();
    return { k, id };
  }
  test("the owner's own position on the coin is not taken for its fill", async () => {
    const { k, id } = await rested({ live: true });
    (k.st.firm!.positions as unknown[]).push({ coin: "BTC", side: "long", qty: 1, entry: 62_900 });
    k.st.firm!.orders = [{ coin: "BTC", side: "long", kind: "entry", qty: 0.01, price: 60_000, of: "new" }];
    await k.run();
    expect((await k.get(id)).conjecture!.live!.phase).toBe("resting");
  });
  test("filled: a ping, no target, then pings on the crowd and a likely top, once each, and nothing sold", async () => {
    const { k, id } = await opened();
    expect((await k.get(id)).state).toBe("open");
    expect(k.pings[0]).toContain("when to sell is your call");
    k.at({ mark: 67_800, crowd: "long" });
    await k.run();
    await k.run();
    expect(k.pings.filter((x) => x.includes("the crowd is long"))).toHaveLength(1);
    expect(k.pings.filter((x) => x.includes("chain:sth"))).toHaveLength(1);
    expect(k.reduced).toEqual([]);
    expect((await k.get(id)).state).toBe("open");
  });
  test("the stop follows daily swings up only, at the exchange when the account is auto", async () => {
    const { k, id } = await opened();
    const day = (i: number, l: number): Bar => ({ t: NOW + i * D, o: l + 500, h: l + 1500, l, c: l + 1000, v: 1 });
    k.at({ now: NOW + 8 * D, chain: chain(NOW + 8 * D), mark: 65_000, bars: [day(0, 61_000), day(1, 60_800), day(2, 60_500), day(3, 61_500), day(4, 62_000), day(5, 63_000), day(6, 63_500)] });
    await k.run();
    expect(k.moved).toHaveLength(1);
    expect(k.moved[0]!).toBeGreaterThan(60_000);
    expect(k.moved[0]!).toBeLessThan(60_500);
    await k.run();
    expect(k.moved).toHaveLength(1);
    expect((await k.get(id)).conjecture!.live!.stop).toBe(k.moved[0]!);
  });
  test("a swing at a liquidation cluster: the stop goes past it, or stays until past it is tighter", async () => {
    const day = (i: number, l: number): Bar => ({ t: NOW + i * D, o: l + 500, h: l + 1500, l, c: l + 1000, v: 1 });
    const now = NOW + 8 * D;
    const run = async (lo: number) => {
      const { k, id } = await opened();
      const c = { priceLo: lo, priceHi: 60_600, distancePct: 1, notionalUsd: 50e6 };
      await k.kv.set("stops:latest", { coins: [], liq: [{ coin: "BTC", at: iso(now), coverage: 0.5, positions: 9, trackedUsd: 1, long: c, biggestLong: c, short: null, biggestShort: null }] });
      k.at({ now, chain: chain(now), mark: 65_000, bars: [day(0, 61_000), day(1, 60_800), day(2, 60_500), day(3, 61_500), day(4, 62_000), day(5, 63_000), day(6, 63_500)] });
      const out = [...(await k.run()), ...(await k.run())];
      return { k, s: await k.get(id), out };
    };
    const kept = await run(57_050);
    expect(kept.k.moved).toEqual([]);
    expect(kept.s.conjecture!.live!.stop).toBe(57_000);
    expect(kept.out.filter((x) => x.includes("stop stays at 57000"))).toHaveLength(1);
    const past = await run(59_000);
    expect(past.k.moved).toHaveLength(1);
    expect(past.k.moved[0]!).toBeLessThan(59_000);
    expect(past.k.moved[0]!).toBeGreaterThan(57_000);
    expect(past.s.events!.some((e) => JSON.stringify(e).includes("past long liquidations 59000-60600"))).toBe(true);
  });
  test("on an account that is not auto it asks the owner instead of sending", async () => {
    const { k, id } = await opened();
    await setMode(k.kv, NOW, "acc", "approve");
    await changeSetup(k.kv, id, NOW, (s) => requestOn(s, "reduce", "crowd turned", { now: NOW, by: "routine" }));
    await k.run();
    expect(k.reduced).toEqual([]);
    expect(k.pings.at(-1)).toContain("by hand");
  });
  test("reduce and close are carried out once; adding or loosening is not something it can ask for", async () => {
    const { k, id } = await opened();
    await changeSetup(k.kv, id, NOW, (s) => requestOn(s, "reduce", "crowd turned", { now: NOW, by: "routine" }));
    await k.run();
    await k.run();
    expect(k.reduced).toEqual([0.5]);
    await changeSetup(k.kv, id, NOW, (s) => requestOn(s, "close", "fact gone", { now: NOW, by: "routine" }));
    await k.run();
    expect(k.reduced).toEqual([0.5, 1]);
    k.at({ pos: null });
    await k.run();
    expect((await k.get(id)).state).toBe("closed");
  });
  test("on paper: filled when price trades the limit, closed on the kill at -1R and its costs", async () => {
    const { k, id } = await opened(false);
    expect((await k.get(id)).fill).toMatchObject({ price: 60_000, note: "paper: no order was sent" });
    k.at({ range: { hi: 60_500, lo: 56_900 }, mark: 57_500 });
    await k.run();
    expect(await k.get(id)).toMatchObject({ state: "closed", close: { price: 57_000 }, conjecture: { live: { resultR: -1.04 } } });
    expect(k.pings).toEqual([]);
  });
  test("on paper: a touch of the limit is not a fill, a trade through it is", async () => {
    const { k, id } = await rested();
    k.at({ range: { hi: 63_000, lo: 60_000 } });
    await k.run();
    expect((await k.get(id)).conjecture!.live!.phase).toBe("resting");
    k.at({ range: { hi: 63_000, lo: 59_999 } });
    await k.run();
    expect((await k.get(id)).conjecture!.live!.phase).toBe("open");
  });
  test("on paper: price through the entry and the stop between two passes is a loss, not an open trade", async () => {
    const { k, id } = await rested();
    const from: number[] = [];
    k.d.range = async (_c, t) => (from.push(t), { hi: 63_000, lo: 56_000 });
    const since = Date.parse((await k.get(id)).conjecture!.live!.since);
    k.at({ now: NOW + 5 * 60_000 });
    await k.run();
    await k.run();
    expect(from.at(-1)).toBe(since);
    expect(await k.get(id)).toMatchObject({ state: "closed", close: { price: 57_000 } });
  });
  test("on paper: half taken off counts in the result", async () => {
    const { k, id } = await opened(false);
    k.at({ mark: 66_000, range: { hi: 66_000, lo: 60_500 } });
    await changeSetup(k.kv, id, NOW, (s) => requestOn(s, "reduce", "crowd turned", { now: NOW, by: "routine" }));
    await k.run();
    expect((await k.get(id)).conjecture!.live!.cuts).toMatchObject([{ px: 66_000, frac: 0.5 }]);
    k.at({ mark: 57_500, range: { hi: 66_000, lo: 56_900 } });
    await k.run();
    // Half at +2R, half at -1R: +0.5R, less fees and slippage.
    const s = await k.get(id);
    expect(s.conjecture!.live!.resultR!).toBeCloseTo(0.46, 2);
    expect(s.close!.note).toContain("50% taken off before");
  });
  test("a paper result after costs", () => {
    const c = { feeBpsPerSide: 9, slippageBps: 2 };
    expect(paperR("long", 100, 95, [{ px: 110, frac: 1, market: false }], c)).toBeCloseTo((10 - 0.0009 * 210) / 5, 9);
    expect(paperR("short", 100, 105, [{ px: 105, frac: 1, market: true }], c)).toBeCloseTo((-5 - 0.0009 * 205 - 0.0002 * 105) / 5, 9);
  });
  test("a confirmation that comes after the fill is noted", async () => {
    const { k, id } = await opened();
    await k.timing(id, "triggered", "supported");
    await k.run();
    expect((await k.get(id)).conjecture!.live!.confirmedAt).toBeTruthy();
  });
});

describe("the exchange side", () => {
  const P = { key: "p1", coin: "BTC", side: "long" as const, qty: 0.02, entry: 60_000, mark: 64_000, stop: 57_000, target: null, opened: null };
  test("a stop only tightens: the new one goes out before the old is cancelled, a looser one is refused", async () => {
    const log: string[] = [];
    const client = { createOrders: async (_a: string, r: { orders: Array<{ type: string; triggerPrice?: string; reduceOnly: boolean; quantity: string }> }) => (log.push(`new ${r.orders[0]!.type} ${r.orders[0]!.triggerPrice ?? r.orders[0]!.quantity} ${r.orders[0]!.reduceOnly}`), r.orders.map((x) => ({ ...x, orderId: "n1", status: x.type === "market" ? "filled" : "open" }))), cancelOrder: async (_a: string, id: string) => (log.push(`cancel ${id}`), true), orders: async () => [], positions: async () => [] } as never;
    const ops = positionOps(client, { kv: new MemoryKv(), now: () => NOW });
    const stops = [{ orderId: "old", px: 57_000, qty: 0.02 }];
    await ops.tighten("a", P, stops, 60_000);
    expect(log).toEqual(["new stop_market 60000 true", "cancel old"]);
    await expect(ops.tighten("a", P, stops, 56_000)).rejects.toThrow("looser");
    await ops.reduce("a", P, 0.5);
    expect(log.at(-1)).toBe("new market 0.01 true");
  });

  /** An account holding 0.02 BTC, with the engine's entry still resting for more. */
  const partly = (o: { status?: string; grows?: string; cancelFails?: boolean } = {}) => {
    const log: string[] = [];
    let qty = "0.02";
    const entry = { orderId: "e1", intentId: "0123456789ENG0000000000000", base: "BTC", side: "buy", positionSide: "long", type: "limit", reduceOnly: false, status: "open" };
    const hand = { ...entry, orderId: "h1", intentId: "by-hand" };
    const client = {
      positions: async () => [{ positionId: "p1", base: "BTC", positionSide: "long", quantity: qty, entryPrice: "60000", markPrice: "64000" }],
      orders: async () => [entry, hand],
      cancelOrder: async (_a: string, id: string) => {
        if (o.cancelFails) throw new Error("upstream down");
        log.push(`cancel ${id}`);
        entry.status = "cancelled";
        qty = o.grows ?? qty;
        return true;
      },
      createOrders: async (_a: string, r: { orders: Array<Record<string, unknown>> }) => (log.push(`${r.orders[0]!.type} ${r.orders[0]!.quantity}`), r.orders.map((x) => ({ ...x, orderId: "c1", status: o.status ?? "filled" }))),
    } as never;
    return { log, ops: positionOps(client, { kv: new MemoryKv(), now: () => NOW }) };
  };
  test("a close withdraws the engine's resting entry first, leaves the owner's, and closes what is held after it", async () => {
    const v = partly({ grows: "0.03" });
    expect(await v.ops.reduce("a", P, 1)).toBe("closed at market");
    expect(v.log).toEqual(["cancel e1", "market 0.03"]);
  });
  test("a close says what Propr answered: refused is an error, unfilled is not confirmed, an entry left resting is named", async () => {
    for (const status of ["rejected", "cancelled", "expired"]) await expect(partly({ status }).ops.reduce("a", P, 1)).rejects.toThrow(status);
    expect(await partly({ status: "pending" }).ops.reduce("a", P, 1)).toContain("not confirmed");
    expect(await partly({ cancelFails: true }).ops.reduce("a", P, 1)).toContain("e1 could NOT be withdrawn");
  });
});
