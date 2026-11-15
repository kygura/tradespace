import { describe, expect, test } from "bun:test";
import { ACCOUNT_DEFAULT } from "../src/journal/firms.ts";
import { computeRows, computeStats, gateCheck, type Draft, type Trade } from "../src/journal/engine.ts";
import { GATE_DOC_DEFAULT, LIMITS_DEFAULT, limitsNow, saveLimits } from "../src/journal/limits.ts";
import { mergePositions } from "../src/journal/propr-sync.ts";
import { parseLine, parseNum } from "../src/journal/util.ts";
import { cleanFields, readScreenshot } from "../src/journal/vision.ts";

const NOW = Date.UTC(2026, 10, 16, 12, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const G = LIMITS_DEFAULT;

function trade(over: Partial<Trade>): Trade {
  return {
    id: Math.random().toString(36).slice(2),
    account: "propr",
    pair: "ETH",
    side: "long",
    order: null,
    entry: 1850,
    stop: 1810,
    target: 1940,
    risk_pct: 0.5,
    leverage: null,
    status: "open",
    exit: null,
    result_pct: null,
    opened: iso(NOW - 3_600_000),
    closed: null,
    source: "manual",
    propr_key: null,
    line: "",
    note: "",
    gate: null,
    ...over,
  };
}

function check(trades: Trade[], d: Partial<Draft>, now = NOW) {
  const j = { accounts: structuredClone(ACCOUNT_DEFAULT), trades, payouts: [] };
  const rows = computeRows(j, G);
  const stats = computeStats(j, rows, G, now);
  const draft: Draft = { account: "propr", pair: "ETH", side: "long", entry: 1850, stop: 1810, target: 1940, risk_pct: null, leverage: null, ...d };
  return gateCheck(draft, { rows, stats, G, now, regime: null, propr: null });
}

describe("gate", () => {
  test("a clean ETH long is GO on both accounts, sized at the cap", () => {
    const g = check([], {});
    expect(g.per.propr.go).toBe(true);
    expect(g.per.breakout.go).toBe(true);
    expect(g.per.propr.risk).toBe(0.75);
    expect(g.per.breakout.riskUsd).toBe(50); // Breakout $10K Pro at 0.5%
    expect(Math.round(g.per.propr.notional!)).toBe(3469);
    expect(g.per.propr.setLev).toBe(1);
  });
  test("no stop or a thin R:R blocks", () => {
    expect(check([], { stop: null }).per.propr.blocks[0]).toContain("No stop");
    expect(check([], { target: 1870 }).per.propr.go).toBe(false);
    expect(check([], { target: 1928.4 }).per.propr.go).toBe(true); // R:R 1.96, inside the 0.05 slack
  });
  test("risk over the cap blocks", () => {
    expect(check([], { risk_pct: 1 }).per.propr.blocks.join(" ")).toContain("over your 0.75% cap");
  });
  test("a tight stop that needs more than Breakout's 5x on ETH blocks there", () => {
    const g = check([], { stop: 1849, target: 1853 });
    expect(g.per.breakout.blocks.join(" ")).toContain("over Breakout's 5x");
  });
  test("two losses stop the day, and a fresh loss starts the cooldown", () => {
    const loss = (min: number) => trade({ status: "closed", exit: 1810, closed: iso(NOW - min * 60_000), opened: iso(NOW - (min + 30) * 60_000) });
    const g = check([loss(120), loss(10)], {});
    const r = g.per.propr.blocks.join(" ");
    expect(r).toContain("Cooling off");
    expect(r).toContain("Day stopped");
  });
  test("one alt at a time, and no offsetting position across firms", () => {
    const alt = check([trade({ pair: "HYPE", entry: 40, stop: 38, target: 45, risk_pct: 0.2 })], { pair: "ZEC", entry: 500, stop: 480, target: 560 });
    expect(alt.per.breakout.blocks.join(" ")).toContain("One alt at a time");
    const g = check([trade({ account: "breakout", side: "short", entry: 1860, stop: 1890, target: 1790, risk_pct: 0.25 })], {});
    expect(g.per.propr.blocks.join(" ")).toContain("offsets your open ETH short");
  });
  test("Propr leverage under what the size needs blocks", () => {
    const g = check([], { stop: 1840, target: 1880, leverage: 1 });
    expect(g.per.propr.blocks.join(" ")).toContain("needs");
  });
  test("the regime lowers the cap and caps Propr leverage", () => {
    const j = { accounts: structuredClone(ACCOUNT_DEFAULT), trades: [], payouts: [] };
    const rows = computeRows(j, G);
    const stats = computeStats(j, rows, G, NOW);
    const g = gateCheck({ account: "propr", pair: "ETH", side: "long", entry: 1850, stop: 1848, target: 1870, risk_pct: null, leverage: null }, { rows, stats, G, now: NOW, regime: { riskScale: 0.5, maxLeverage: 2, fit: "against", note: "" }, propr: null });
    expect(g.per.propr.cap).toBe(0.375);
    expect(g.per.propr.blocks.join(" ")).toContain("regime's 2x");
  });
});

describe("limits", () => {
  test("tightening applies now, loosening waits 24h", () => {
    const tight = saveLimits(GATE_DOC_DEFAULT, { ...LIMITS_DEFAULT, riskPropr: 0.5 }, NOW);
    expect(tight.applied).toBe("now");
    expect(limitsNow(tight.doc, NOW).riskPropr).toBe(0.5);
    const loose = saveLimits(GATE_DOC_DEFAULT, { ...LIMITS_DEFAULT, riskPropr: 1.5, minRR: 2.5 }, NOW);
    expect(loose.applied).toBe("in 24h");
    expect(limitsNow(loose.doc, NOW).riskPropr).toBe(0.75);
    expect(limitsNow(loose.doc, NOW).minRR).toBe(2.5);
    expect(limitsNow(loose.doc, NOW + 25 * 3_600_000).riskPropr).toBe(1.5);
  });
});

describe("parsing", () => {
  test("Spanish numbers and one-line trades", () => {
    expect(parseNum("91.200")).toBe(91200);
    expect(parseNum("1,5")).toBe(1.5);
    expect(parseLine("breakout btc long 91.200 sl 90.400 tp 93.000")).toMatchObject({ account: "breakout", pair: "BTC", side: "long", entry: 91200, stop: 90400, tp: 93000 });
    expect(parseLine("propr eth short 1850 1890 1770 5x 0,5%")).toMatchObject({ account: "propr", pair: "ETH", side: "short", entry: 1850, stop: 1890, tp: 1770, lev: 5, riskPct: 0.5 });
  });
});

describe("propr sync", () => {
  const pos = { key: "p1", coin: "ETH", side: "long" as const, qty: 2, entry: 1850, mark: 1860, stop: 1810, target: 1940, opened: iso(NOW - 60_000) };
  const stamp = () => ({ verdict: "go" as const, reasons: [], override: false, by: "propr-sync" as const, checked_at: iso(NOW), regime: null });
  test("adds a position it hasn't seen, with risk from its stop", () => {
    const trades: Trade[] = [];
    const r = mergePositions(trades, [pos], [], 10_000, NOW, stamp);
    expect(r.added).toEqual(["ETH"]);
    expect(trades[0]!.risk_pct).toBe(0.8);
    expect(trades[0]!.source).toBe("propr");
  });
  test("links a row he logged himself instead of adding a second", () => {
    const trades = [trade({ status: "planned" })];
    const r = mergePositions(trades, [pos], [], 10_000, NOW, stamp);
    expect(r.added).toEqual([]);
    expect(trades).toHaveLength(1);
    expect(trades[0]!.status).toBe("open");
    expect(trades[0]!.propr_key).toBe("p1");
  });
  test("closes a row whose position is gone, from the closing fills", () => {
    const trades = [trade({ propr_key: "p1", source: "propr" })];
    const fills = [{ base: "ETH", price: "1940", quantity: "2", realizedPnl: "180", fee: "3", executedAt: iso(NOW - 1000) }];
    const r = mergePositions(trades, [], fills, 10_000, NOW, stamp);
    expect(r.closed).toEqual(["ETH"]);
    expect(trades[0]!.exit).toBe(1940);
    expect(trades[0]!.result_pct).toBe(1.77);
  });
});

describe("screenshot", () => {
  test("cleans the model's fields", () => {
    expect(cleanFields({ firm: "breakout", pair: "btc-usdt", side: "long", entry: 91200, stop: "x", target: null, notes: 3 })).toMatchObject({ firm: "breakout", pair: "BTC", side: "long", entry: 91200, stop: null, target: null, notes: "" });
  });
  test("sends one forced tool call and returns its fields", async () => {
    let sent: any = null;
    const f = (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ content: [{ type: "tool_use", name: "record_position", input: { firm: "breakout", pair: "ETH", side: "short", entry: 1850, stop: 1890, target: 1770 } }] }));
    }) as unknown as typeof fetch;
    const out = await readScreenshot(new Uint8Array([1, 2, 3]), "image/png", { ANTHROPIC_API_KEY: "k" }, f);
    expect(sent.tool_choice).toEqual({ type: "tool", name: "record_position" });
    expect(out).toMatchObject({ pair: "ETH", side: "short", stop: 1890 });
    await expect(readScreenshot(new Uint8Array([1]), "image/png", {}, f)).rejects.toThrow("ANTHROPIC_API_KEY");
  });
});
