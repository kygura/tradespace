// The entry gate against the BTC sweep of 20–21 Nov 2026, shaped from public prints: a long at 57,851 sat 0.2 daily
// ATRs above an unswept low (57,400 here); the flush took price to ~55,500, OI fell (5.7% on one aggregator, 0.7% on
// Binance alone), funding went negative, and price closed back above the swept level. The candles are synthetic (the
// sandbox can't reach Hyperliquid); the levels and readings follow those prints.
import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { crossCheck, entryGate, RESET_OI_DROP, unsweptPockets } from "../src/entry-gate.ts";
import { DEFAULT_EXEC, execConfigFromEnv } from "../src/exec/config.ts";
import { accountReasons, longShotReasons, planOrder } from "../src/exec/guards.ts";
import type { AccountSnapshot } from "../src/exec/types.ts";
import { computeFeatures } from "../src/features.ts";
import { applyRegime, capForMarket, type MarketRegime } from "../src/regime.ts";
import { regimeFit } from "../src/journal/regime.ts";
import { gateBlock } from "../src/scan.ts";
import { buildIdeas } from "../src/setups.ts";
import { detectSignals } from "../src/signals.ts";
import type { Bar, CoinData, Features, Idea, Signal } from "../src/types.ts";

const H = 3_600_000;
const D0 = Date.UTC(2026, 10, 21);
type Ohlc = [number, number, number, number];

/** 43 days ranging 63–66K, a selloff day to a 57,400 low that closes 58,300, then `today` hour by hour. */
function btcBars(today: Ohlc[]): Bar[] {
  const out: Bar[] = [];
  const start = D0 - 44 * 24 * H;
  let c = 64500;
  for (let i = 0; i < 43 * 24; i++) {
    const o = c;
    c = 64500 + 900 * Math.sin(i / 9) + 350 * Math.sin(i / 2.7);
    out.push({ t: start + i * H, o, h: Math.max(o, c) + 180, l: Math.min(o, c) - 180, c, v: 1 });
  }
  for (let i = 0; i < 24; i++) {
    const o = c;
    c = i < 20 ? 64000 - (6200 * (i + 1)) / 20 : 58000 + (300 * (i - 19)) / 5;
    out.push({ t: D0 - 24 * H + i * H, o, h: Math.max(o, c) + 120, l: i === 19 ? 57400 : Math.min(o, c) - 120, c, v: 1 });
  }
  for (const [i, [o, h, l, cc]] of today.entries()) out.push({ t: D0 + i * H, o, h, l, c: cc, v: 1 });
  return out;
}

/** OI history in coins: flat, then `drop` over the last 4 hours. */
const oiHist = (now: number, drop: number) => Array.from({ length: 168 }, (_, i) => ({ t: now - (167 - i) * H, oi: i >= 164 ? 100_000 * (1 + (drop * (i - 163)) / 4) : 100_000 }));
const hourly = (apr: number) => apr / (24 * 365 * 100);

function coin(bars: Bar[], now: number, o: { oiDrop: number; fundingApr: number }): CoinData {
  const mark = bars.at(-1)!.c;
  return {
    coin: "BTC",
    ctx: { coin: "BTC", mark, oracle: mark, funding: hourly(o.fundingApr), oi: 100_000, dayNtlVlm: 3e9, prevDayPx: 64000, maxLeverage: 40 },
    bars1h: bars,
    fundingHist: Array.from({ length: 168 }, () => hourly(11)),
    oiHist: { venue: "okx", points: oiHist(now, o.oiDrop) },
    funding: [],
    liq: null,
  };
}

// Before the sweep: drifting down to his entry, lows still above 57,700.
const BEFORE: Ohlc[] = [[58300, 58450, 57900, 58100], [58100, 58200, 57750, 57851]];
const T_BEFORE = D0 + 2 * H + 10 * 60_000;
// The flush: 00–04 UTC down to 56,300, 04–08 UTC wick to 55,500 and close 57,950 (back above), 08–09 UTC closes 58,000.
const FLUSH: Ohlc[] = [
  [58300, 58377, 58000, 58200], [58200, 58250, 57000, 57100], [57100, 57200, 56300, 56400], [56400, 56500, 56350, 56450],
  [56450, 56500, 55500, 55800], [55800, 56900, 55700, 56800], [56800, 57600, 56700, 57500], [57500, 58050, 57400, 57950],
];
const T_AFTER = D0 + 9 * H + 5 * 60_000;

const devSignal: Signal = { kind: "price_deviation", source: "price", z: -3.4, text: "Extreme move" };

describe("entry gate: the 21 Nov BTC sweep", () => {
  test("at 57,851 a long sits on an unswept long pocket (single source, modelled) and never becomes an idea", () => {
    const f = computeFeatures(coin(btcBars(BEFORE), T_BEFORE, { oiDrop: -0.007, fundingApr: -5 }), T_BEFORE);
    expect(f.mark).toBe(57851);
    expect(f.pockets?.below).toMatchObject({ px: 57400, key: "PDL", confirmed: false, sources: ["price levels (modelled)"] });
    expect(f.pockets!.below!.distAtr1d).toBeLessThan(0.5);
    // What the radar built before the gate: a fade_extension long at market, stop under the 24h low.
    const ideas = buildIdeas("BTC", f, [devSignal], DEFAULT_CONFIG);
    const long = ideas.find((i) => i.side === "long")!;
    expect(long).toMatchObject({ setup: "fade_extension", entry: 57851 });
    expect(long.stop).toBeGreaterThan(55500); // the stop sits inside the sweep that came
    const g = entryGate("long", f);
    expect(g).toMatchObject({ inPocket: true, flush: false, ok: false });
    expect(gateBlock({ ...long, gate: g })).toContain("inside an unswept long pocket at 57,400 (PDL");
    expect(gateBlock({ ...long, gate: g })).toContain("single source");
    // And the executor refuses it even if it reached the list.
    expect(longShotReasons({ ...long, gate: g }, f, DEFAULT_EXEC).join(" ")).toContain("entry gate");
  });

  test("after the flush, an OI reset of 5.7% with negative funding and a 1h close back above: sweep_reclaim passes", () => {
    const f = computeFeatures(coin(btcBars([...FLUSH, [57950, 58150, 57850, 58000]]), T_AFTER, { oiDrop: -0.057, fundingApr: -4 }), T_AFTER);
    expect(f.sweep).toMatchObject({ tf: "4h", side: "low", extreme: 55500 });
    expect(f.sweep!.level.px).toBe(56300);
    expect(f.close1h).toBe(58000);
    expect(f.pockets?.below).toBeNull(); // the PDL and the 4h low were both traded through
    const g = entryGate("long", f);
    expect(g).toMatchObject({ inPocket: false, flush: true, reset: true, reclaim: true, ok: true, missing: [] });
    const sigs = detectSignals(f, DEFAULT_CONFIG, null);
    const sr = buildIdeas("BTC", f, sigs, DEFAULT_CONFIG).find((i) => i.setup === "sweep_reclaim")!;
    expect(sr.side).toBe("long");
    expect(gateBlock({ ...sr, gate: g })).toBeNull();
  });

  test("the same flush with Binance's OI reading (−0.7%) is no reset: sweep_reclaim stays on the watchlist", () => {
    const f = computeFeatures(coin(btcBars([...FLUSH, [57950, 58150, 57850, 58000]]), T_AFTER, { oiDrop: -0.007, fundingApr: -4 }), T_AFTER);
    const g = entryGate("long", f);
    expect(g).toMatchObject({ flush: true, reset: false, reclaim: true, ok: false });
    expect(g.missing.join(" ")).toContain(`needs −${RESET_OI_DROP * 100}%`);
    const sr = buildIdeas("BTC", f, detectSignals(f, DEFAULT_CONFIG, null), DEFAULT_CONFIG).find((i) => i.setup === "sweep_reclaim")!;
    expect(gateBlock({ ...sr, gate: g })).toContain("no reset");
  });

  test("funding still paid by longs is no reset, and a 1h close back under the level is no reclaim", () => {
    const hot = computeFeatures(coin(btcBars([...FLUSH, [57950, 58150, 57850, 58000]]), T_AFTER, { oiDrop: -0.057, fundingApr: 25 }), T_AFTER);
    expect(entryGate("long", hot)).toMatchObject({ reset: false, ok: false });
    const lost = computeFeatures(coin(btcBars([...FLUSH, [57950, 57990, 56000, 56200]]), T_AFTER, { oiDrop: -0.057, fundingApr: -4 }), T_AFTER);
    const g = entryGate("long", lost);
    expect(g.reclaim).toBe(false);
    expect(g.missing.join(" ")).toContain("back above 56,300");
  });

  test("shorts mirror it: a short under an unswept short pocket is held back", () => {
    const f = { mark: 100, pockets: { below: null, above: { px: 101, side: "above" as const, key: "PDH", touches: 1, distAtr1d: 0.3, sources: ["price levels (modelled)"], confirmed: false }, atr1d: 3 }, sweep: null, fundingApr: 5, oiChg4h: -0.05, oiChg24h: null, close1h: 100 } as unknown as Features;
    const g = entryGate("short", f);
    expect(g.inPocket).toBe(true);
    expect(gateBlock({ coin: "X", side: "short", setup: "fade_extension", gate: g } as Idea)).toContain("short pocket at 101");
  });

  test("a second source agreeing confirms a pocket; disagreeing leaves it single-source", () => {
    const P = unsweptPockets(btcBars(BEFORE), T_BEFORE, 57851);
    const yes = crossCheck(P.below, { priceLo: 57200, priceHi: 57450 }, 57851, P.atr1d, "below", "hypertrade map (modelled)")!;
    expect(yes).toMatchObject({ confirmed: true, sources: ["price levels (modelled)", "hypertrade map (modelled)"] });
    const no = crossCheck(P.below, { priceLo: 50000, priceHi: 50500 }, 57851, P.atr1d, "below", "hypertrade map (modelled)")!;
    expect(no.confirmed).toBe(false);
  });
});

describe("regime: a market capitulation halves every trade", () => {
  const cr = { score: 30, band: "low", lean: "none", drivers: [] } as unknown as MarketRegime["changeRisk"];
  const m = {
    asOf: "2026-11-21",
    lead: ["BTC", "ETH"],
    label: "capitulation",
    zone: null,
    changeRisk: cr,
    stance: {} as MarketRegime["stance"],
    headline: "",
    prop: "",
    assets: { HYPE: { label: "range", range: { zone: "low" }, changeRisk: cr } },
    cycle: null,
  } as unknown as MarketRegime;

  test("an alt reading range-low still gets half risk and 2x when BTC and ETH capitulate", () => {
    const i = applyRegime({ coin: "HYPE", side: "long", setup: "fade_extension", score: 4, signals: [] } as unknown as Idea, m);
    expect(i.regime!.riskScale).toBe(0.5);
    expect(i.regime!.maxLeverage).toBe(2);
    expect(i.regime!.note).toContain("market capitulating");
    expect(regimeFit(m, "HYPE", "long")).toMatchObject({ riskScale: 0.5, maxLeverage: 2 });
  });

  test("outside capitulation nothing changes", () => {
    expect(capForMarket({ ...m, label: "range" }, 1, 10)).toEqual({ riskScale: 1, maxLeverage: 10, capped: false });
  });
});

describe("executor defaults agree with the desk gate", () => {
  const acct = (over: Partial<AccountSnapshot> = {}): AccountSnapshot => ({ source: "simulated", accountId: null, startingBalance: 10_000, balance: 10_000, equity: 10_000, dayStartBalance: 10_000, positions: [], entriesToday: 0, pendingRisk: 0, working: [], firmLeverage: { defaultMax: 5, overrides: {} }, ...over });

  test("0.2% risk, 3R floor, own day stop 0.4%, two entries a day", () => {
    expect(DEFAULT_EXEC.risk).toMatchObject({ riskPct: 0.2, dayStopPct: 0.4, maxEntriesPerDay: 2 });
    expect(DEFAULT_EXEC.filter.minRR).toBe(3);
    expect(DEFAULT_CONFIG.minRR).toBe(3);
    expect(execConfigFromEnv({ PROPR_DAY_STOP_PCT: "9" }).risk.dayStopPct).toBe(3);
  });

  test("no new entry once 0.4% of the day is lost; a trade whose stop would cross it is refused", () => {
    expect(accountReasons(acct({ equity: 9_960 }), DEFAULT_EXEC).join(" ")).toContain("day stop");
    expect(accountReasons(acct({ equity: 9_970 }), DEFAULT_EXEC).join(" ")).not.toContain("day stop");
    const f = { mark: 100, atr1h: 0.5 } as Features;
    const idea = { coin: "BTC", side: "long", setup: "sweep_reclaim", entry: 100, stop: 98, target: 107, rr: 3.5, signals: [{ kind: "liquidity_sweep", source: "flow", z: -4, text: "" }], score: 4, thesis: "", invalidation: "" } as Idea;
    const ok = planOrder({ idea, features: f, livePx: 100, szDecimals: 3, account: acct(), cfg: { ...DEFAULT_EXEC, ladder: { ...DEFAULT_EXEC.ladder, rungs: 1 } } });
    expect(ok.plan!.riskUsd).toBeCloseTo(20, 0); // $20 on 10K: the 0.2%
    const late = planOrder({ idea, features: f, livePx: 100, szDecimals: 3, account: acct({ equity: 9_975 }), cfg: { ...DEFAULT_EXEC, ladder: { ...DEFAULT_EXEC.ladder, rungs: 1 } } });
    expect(late.reasons.join(" ")).toContain("day stop");
  });
});
