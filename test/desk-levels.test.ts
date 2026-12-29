// The thesis Levels the code reads, the BIAS, swings, the confidence score, rungs and the quality gate on proposeOpen
// (src/desk/levels.ts, confidence.ts, quality.ts), ported from propr-desk. Pure, plus proposeOpen on fakes.
import { describe, expect, test } from "bun:test";
import { DEFAULT_RISK_RUNGS, parseRungs, pickRung, rungScale, scoreEntry, type Confidence } from "../src/desk/confidence.ts";
import { anchorOf, htfAgrees, levelsInReach, levelTouches, namesACoin, parseBias, swingLevels, thesisLevels, thesisZones, type Level } from "../src/desk/levels.ts";
import { DEFAULT_QUALITY, assessEntry, qualityConfig } from "../src/desk/quality.ts";
import { parseAccount } from "../src/desk/rules.ts";
import { DEFAULT_GUARDS, proposeOpen, type DeskCtx, type Radar } from "../src/desk/tools.ts";
import type { LedgerState } from "../src/desk/ledger.ts";
import type { DeskAccount } from "../src/desk/types.ts";
import { testEngine } from "./fixtures/desk-engine.ts";
import type { Narrative } from "../src/watch/narratives.ts";
import type { Bar } from "../src/types.ts";

const NOW = Date.UTC(2026, 11, 8, 12);
const H = 3_600_000;
const COINS = ["BTC", "ETH", "SOL", "HYPE"];

const HTF = `## Bias
BTC: BIAS short below 92,000
ETH: BIAS long while 3,000 holds

## Levels
| Level | BTC | ETH | What happens |
|---|---|---|---|
| Resistance | 92,000 | 3,250 | range high |
| Support | 88,000-89,000 | 3,000 | sweep zone, 61.8% fib |
| Old high | 126,000 | 4,900 | too far to matter |
`;

const LTF = `## Levels
| coin | level | kind |
|---|---|---|
| SOL | 132.5 | support |
| HYPE | 41.2 | resistance |
`;

describe("thesis levels", () => {
  const mids = { BTC: 90_000, ETH: 3_100, SOL: 135, HYPE: 40 };
  test("columns named by coins: numbers within 25% of the mid, both edges of a range, no percentages", () => {
    const btc = thesisLevels(HTF, mids).filter((l) => l.coin === "BTC").map((l) => l.px).sort();
    expect(btc).toEqual([88_000, 89_000, 92_000]);
    const eth = thesisLevels(HTF, mids).filter((l) => l.coin === "ETH").map((l) => l.px).sort();
    expect(eth).toEqual([3_000, 3_250]);
  });
  test("a coin column per row", () => {
    expect(thesisLevels(LTF, mids).map((l) => `${l.coin} ${l.px}`).sort()).toEqual(["HYPE 41.2", "SOL 132.5"]);
  });
  test("zones are the cells with two prices", () => {
    expect(thesisZones(HTF, "BTC", COINS)).toEqual([{ coin: "BTC", lo: 88_000, hi: 89_000, label: "Support" }]);
  });
  test("a table that names no coin gives nothing", () => {
    expect(namesACoin("## Levels\n| level | kind |\n|---|---|\n| 90000 | support |", COINS)).toBe(false);
    expect(namesACoin(HTF, COINS)).toBe(true);
  });
  test("levels in reach, nearest first", () => {
    const line = levelsInReach(thesisLevels(HTF, mids), mids, { BTC: 500 });
    expect(line).toContain("BTC 89000");
    expect(line).not.toContain("92000");
  });
});

describe("BIAS", () => {
  test("per coin, newest first across texts; a line that names no coin is nobody's", () => {
    expect(parseBias([HTF], "BTC")).toBe("short");
    expect(parseBias([HTF], "ETH")).toBe("long");
    expect(parseBias(["- 10:00Z BIAS BTC flat after the CPI print", HTF], "BTC")).toBe("flat");
    expect(parseBias(["BIAS BTC long\nBTC: BIAS neutral"], "BTC")).toBe("flat");
    for (const t of [HTF, "BIAS long overall", "BIAS neutral", "Bias: short"]) expect(parseBias([t], "SOL")).toBeNull();
  });
  test("a sentence about what would change the bias is no bias for any market, on the page or at a market entry", async () => {
    const said = ["A daily close under 47,668 makes the bias short.", "- BTC: a daily close under 47,668 makes the bias short", "BTC BIAS short if it closes under 47,668", "| BTC | under 47,668 the bias is short |"];
    for (const coin of ["BNB", "NVDA", "SP500", "XYZ100", "BTC"]) {
      for (const t of said) expect(parseBias([t], coin)).toBeNull();
      const entry = { cfg: DEFAULT_QUALITY, source: "agent" as const, coin, side: "short" as const, orderType: "market" as const, entry: 100, stop: 105, target: 80, mids: { [coin]: 100 }, now: NOW, candles: async () => [], journal: "", events: [], narratives: [] };
      expect(await assessEntry({ ...entry, docs: said })).toMatchObject({ ok: false, why: expect.stringContaining("which is missing") });
      expect(await assessEntry({ ...entry, docs: [...said, `${coin}: BIAS short`] })).toMatchObject({ ok: true });
    }
  });
});

const bar = (t: number, h: number, l: number, c = (h + l) / 2): Bar => ({ t, o: c, h, l, c, v: 1 });

describe("candle levels", () => {
  const w = [bar(0, 100, 90), bar(1, 110, 95), bar(2, 105, 92), bar(3, 104, 88), bar(4, 108, 96)];
  test("swings are pivots plus the window's high and low", () => expect(swingLevels(w, 5).sort((a, b) => a - b)).toEqual([88, 88, 110, 110]));
  test("touches", () => expect(levelTouches(w, 5, 110, 0.5)).toBe(1));
  test("the HTF agrees when both closes sit above EMA20 for a long", () => {
    const up = Array.from({ length: 30 }, (_, i) => bar(i, 100 + i + 1, 100 + i - 1, 100 + i));
    expect(htfAgrees("long", up, up).ok).toBe(true);
    expect(htfAgrees("short", up, up).ok).toBe(false);
  });
  test("anchor", () => {
    const pool: Level[] = [{ coin: "BTC", px: 89_000, source: "4h" }, { coin: "BTC", px: 89_050, source: "thesis" }, { coin: "BTC", px: 91_000, source: "1d" }];
    expect(anchorOf(89_010, pool, 0.15)?.source).toBe("thesis");
    expect(anchorOf(85_000, pool, 0.15)).toBeNull();
  });
});

const flat = (c: number, n: number, period: number, tr = c * 0.01) => Array.from({ length: n }, (_, i) => bar(NOW - (n - i + 1) * period, c + tr / 2, c - tr / 2, c));
const narrative = (over: Partial<Narrative> = {}): Narrative => ({ slug: "fed-cut", title: "Fed cuts", status: "open", outcome: "cut", odds: 0.7, assets: [{ symbol: "BTC", ifYes: "up" }], tells: [], history: [], ...over });

describe("confidence", () => {
  const base = { coin: "BTC", side: "long" as const, now: NOW, entry: 89_000, stop: 88_000, target: 92_000, tolerancePct: 0.15, horizonH: 12, closed4h: flat(90_000, 30, 4 * H), closed1d: flat(90_000, 20, 24 * H), events: [], narratives: [] as Narrative[] };
  test("level, catalyst, narrative, rr; the HTF is flat so it does not count", () => {
    const c = scoreEntry({ ...base, level: { coin: "BTC", px: 89_000, source: "thesis" }, events: [{ id: "cpi", name: "US CPI", kind: "cpi", t: NOW + 2 * H, impact: "high", source: "macro" }], narratives: [narrative()] });
    expect(c.factors.level.ok).toBe(true);
    expect(c.factors.catalyst.ok).toBe(true);
    expect(c.factors.narrative.ok).toBe(true);
    expect(c.factors.rr.ok).toBe(true);
    expect(c.score).toBe(4);
  });
  test("a stop on the wrong side is no R:R, on either side", () => {
    expect(scoreEntry({ ...base, stop: 89_100, level: null }).factors.rr).toMatchObject({ ok: false, why: "R:R 0.00 to the first target (needs 3)" });
    expect(scoreEntry({ ...base, side: "short", stop: 88_900, target: 80_000, level: null }).factors.rr.ok).toBe(false);
    expect(scoreEntry({ ...base, side: "short", stop: 90_000, target: 86_000, level: null }).factors.rr.ok).toBe(true);
  });
  test("a narrative whose likelier outcome goes the other way does not count", () => {
    const c = scoreEntry({ ...base, level: null, narratives: [narrative({ odds: 0.3 })] });
    expect(c.factors.narrative.ok).toBe(false);
    expect(scoreEntry({ ...base, side: "short", stop: 90_000, target: 86_000, level: null, narratives: [narrative({ odds: 0.3 })] }).factors.narrative.ok).toBe(true);
  });
});

describe("rungs", () => {
  const conf = (score: number, catalyst = false, rr = false): Confidence => ({ score, factors: { level: { ok: true, why: "" }, catalyst: { ok: catalyst, why: "" }, htf: { ok: false, why: "" }, narrative: { ok: false, why: "" }, rr: { ok: rr, why: "" } } });
  test("the score alone sets the rung: nothing for a far target or a run of wins", () => {
    expect([0, 2, 3, 4, 5].map((n) => pickRung(conf(n, true, true)).rung)).toEqual([1, 1, 2, 3, 4]);
  });
  test("risk share per rung, configurable", () => {
    expect(rungScale(1)).toBe(DEFAULT_RISK_RUNGS[0]);
    expect(rungScale(5, [0.2, 0.4, 0.6, 0.8, 1])).toBe(1);
    expect(parseRungs("0.2,0.4,0.6,0.8,1")).toEqual([0.2, 0.4, 0.6, 0.8, 1]);
    expect(parseRungs("1,0.5,1,1,1")).toBeNull();
    expect(parseRungs("0.5,1.2,1,1,1")).toBeNull();
    expect(qualityConfig({ DESK_QUALITY: "off" })).toBeNull();
    expect(qualityConfig({ DESK_RISK_RUNGS: "0.3,0.5,0.7,0.9,1" })).toMatchObject({ rungs: [0.3, 0.5, 0.7, 0.9, 1] });
  });
  test("a policy's riskRungs must be five non-decreasing fractions", () => {
    const p = { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 };
    expect(parseAccount({ id: "a", label: "a", platform: "breakout", broker: "manual", plan: "pro", size: 10_000, stage: "eval", policy: { ...p, riskRungs: [0.5, 0.5, 1, 1, 1] } }).policy.riskRungs).toEqual([0.5, 0.5, 1, 1, 1]);
    expect(() => parseAccount({ id: "a", label: "a", platform: "breakout", broker: "manual", plan: "pro", size: 10_000, stage: "eval", policy: { ...p, riskRungs: [1, 0.5] } })).toThrow("riskRungs");
  });
});

describe("assessEntry", () => {
  const b4 = flat(90_000, 30, 4 * H, 2_000); // swings 91,000 / 89,000
  const candles = async (iv: "4h" | "1d") => (iv === "4h" ? b4 : flat(90_000, 20, 24 * H, 2_000));
  const base = { cfg: DEFAULT_QUALITY, coin: "BTC", side: "long" as const, orderType: "limit" as const, entry: 89_000, stop: 87_500, target: 94_000, mids: { BTC: 90_000 }, now: NOW, candles, docs: [HTF], journal: "", events: [], narratives: [] };
  test("his own setups pass untouched", async () => {
    expect(await assessEntry({ ...base, source: "manual", entry: 89_777 })).toMatchObject({ ok: true, confidence: null });
  });
  test("an entry that names no level may sit anywhere", async () => {
    for (const source of ["agent", "routine", "rules"] as const) {
      const r = await assessEntry({ ...base, source, entry: 89_500 });
      expect(r).toMatchObject({ ok: true, level: null });
    }
  });
  test("a level the decider names must be real and be where the entry is", async () => {
    expect(await assessEntry({ ...base, source: "agent", level: 89_000 })).toMatchObject({ ok: true, level: { px: 89_000 } });
    const off = await assessEntry({ ...base, source: "agent", entry: 89_500, level: 89_500 });
    if (!off.ok) expect(off.why).toContain("is not a thesis level");
    expect(off.ok).toBe(false);
    expect((await assessEntry({ ...base, source: "agent", entry: 89_500, level: 89_000 })).ok).toBe(false);
  });
  test("a rules setup's own level counts as its level", async () => {
    const r = await assessEntry({ ...base, source: "rules", entry: 89_500, level: 89_500 });
    expect(r).toMatchObject({ ok: true, level: { px: 89_500, source: "setup" } });
    if (r.ok) expect(r.confidence!.factors.level.ok).toBe(true);
  });
  test("a stop on the wrong side of the entry is refused, long and short", async () => {
    for (const x of [{ side: "short" as const, entry: 47_306, stop: 47_131.64, target: 45_617.5 }, { side: "long" as const, entry: 0.02254, stop: 0.023116, target: 0.03 }]) {
      const r = await assessEntry({ ...base, ...x, source: "rules" });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.why).toContain("wrong side");
    }
  });
  test("a market entry must go with the BIAS", async () => {
    const r = await assessEntry({ ...base, source: "agent", orderType: "market", entry: 90_000 });
    expect(r.ok).toBe(false); // the HTF says BTC short
    if (!r.ok) expect(r.why).toContain("BIAS, which is short");
    const s = await assessEntry({ ...base, source: "agent", orderType: "market", side: "short", entry: 90_000, stop: 91_500, target: 85_000 });
    expect(s.ok).toBe(true);
  });
  test("the score is shown and refuses nothing: 0 of 5 passes, long and short, at the smallest rung", async () => {
    for (const x of [{ side: "long" as const, stop: 89_000, target: 90_500 }, { side: "short" as const, stop: 90_000, target: 88_500 }]) {
      const r = await assessEntry({ ...base, ...x, cfg: { ...DEFAULT_QUALITY, catalystHorizonH: 0 }, source: "agent", entry: 89_500, candles: async () => [], docs: [] });
      expect(r).toMatchObject({ ok: true, confidence: { score: 0 }, notes: ["confidence 0/5 (none)"] });
      if (r.ok) expect(pickRung(r.confidence!).rung).toBe(1);
    }
  });
});

describe("proposeOpen with quality on", () => {
  const policy = { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 };
  const acct = (id: string, rungs?: number[]): DeskAccount => parseAccount({ id, label: id, platform: "breakout", broker: "manual", plan: "pro", size: 10_000, stage: "eval", policy: { ...policy, ...(rungs ? { riskRungs: rungs } : {}) } });
  const state = (a: DeskAccount): LedgerState => ({ accountId: a.id, balance: a.size, equity: a.size, dayStartBalance: a.size, highWater: a.size, positions: [], pending: [], updatedAt: "", dayStartMs: 0, daysTraded: [], closed: [], history: [] });
  test("the rung scales each account's risk by its own policy, and the ticket carries the score", async () => {
    const accounts = [acct("full", [1, 1, 1, 1, 1]), acct("half", [0.5, 0.5, 0.5, 0.5, 0.5])];
    const states = accounts.map(state);
    const { engine, sent } = testEngine({ accounts, states, now: () => NOW });
    const radar: Radar = { at: NOW, universe: ["BTC"], ideas: [], features: {}, signals: [] };
    const ctx: DeskCtx = {
      accounts,
      book: { states: () => states, has: () => false, record: (t) => states.find((s) => s.accountId === t.accountId)!.pending.push(t) },
      broker: () => ({ kind: "manual", send: async () => ({ status: "sent", detail: "" }) }),
      engine,
      market: { mids: async () => ({ BTC: 90_000 }), candles: async (_c, iv) => (iv === "1h" ? flat(90_000, 48, H, 600) : iv === "15m" ? [bar(NOW - 30 * 60_000, 90_100, 89_900)] : iv === "4h" ? flat(90_000, 30, 4 * H, 2_000) : flat(90_000, 20, 24 * H, 2_000)), radar: async () => radar },
      guards: DEFAULT_GUARDS,
      journal: () => {},
      thesisFile: "/tmp/none/THESIS.md",
      now: () => NOW,
      quality: DEFAULT_QUALITY,
      thesisDocs: () => [HTF],
    };
    const out = await proposeOpen(ctx, { origin: "setup", coin: "BTC", side: "long", orderType: "limit", entry: 89_000, level: 89_000, stop: 87_500, targets: [94_000], reason: "range low" });
    expect(out).not.toContain("REFUSED");
    const [full, half] = sent;
    expect(full!.confidence).toBeGreaterThanOrEqual(2);
    expect(full!.level).toBe(89_000);
    expect(half!.riskUsd!).toBeCloseTo(full!.riskUsd! / 2, 0);
    expect(full!.warnings.join()).toContain("rung R");
  });
});
