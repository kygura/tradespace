// The breadth sweep (src/watch/breadth.ts), the trap score (src/watch/trap.ts) and how both reach the routine: breadth
// items are queued low and never wake on their own (wake.ts), their state rides on the queue's own write (queue.ts),
// and the trap score sits on the snapshot and on move and crowded events' facts without changing what fires.
import { describe, expect, test } from "bun:test";
import { MemoryKv } from "../src/journal/store.ts";
import type { Bar, HlCtx } from "../src/types.ts";
import { BREADTH, breadthDue, breadthSweep, type BreadthState } from "../src/watch/breadth.ts";
import { WatchDesk } from "../src/watch/desk.ts";
import { readQueue, toQueued, type SignalPayload } from "../src/watch/queue.ts";
import { coinCandidates, dedupe } from "../src/watch/triggers.ts";
import { trapBrief, trapOf } from "../src/watch/trap.ts";
import { emptyWatchState, type CoinSnapshot, type RadarEvent } from "../src/watch/types.ts";
import { queueWake, wakeConfig } from "../src/watch/wake.ts";

const M = 60_000;
const H = 60 * M;
const D = 24 * H;
const NOW = Date.UTC(2026, 10, 29, 12, 0, 20); // 12:00 Canary: outside quiet hours

// ---------- trap score ----------

/** 48 closed 1h bars and the open one: a quiet prior day, then a 24h rally. `trap`: thinning volume, the down bars
 * carrying more of it, funding and premium hot against their week, OI building. `real`: rising volume, funding and
 * premium at their usual level, OI flat. */
function rally(kind: "trap" | "real") {
  const bars: Bar[] = [];
  let px = 100;
  const t0 = Math.floor(NOW / H) * H - 48 * H;
  for (let i = 0; i <= 48; i++) {
    const up = i >= 24;
    const step = up ? (i % 3 === 0 ? -0.004 : 0.012) : i % 2 ? 0.003 : -0.003;
    const o = px;
    const c = px * (1 + step);
    px = c;
    const v = kind === "trap" ? (up ? 800 + (i % 4) * 50 : 1500) : up ? 3000 + (i % 4) * 100 : 1500;
    bars.push({ t: t0 + i * H, o, h: Math.max(o, c) * 1.002, l: Math.min(o, c) * 0.998, c, v: up && step < 0 && kind === "trap" ? v * 2 : v });
  }
  const fundingHist = Array.from({ length: 168 }, (_, i) => (i >= 144 ? (kind === "trap" ? 0.00006 + (i % 5) * 0.000004 : 0.0000125 + (i % 3) * 0.000001) : 0.0000125 + (i % 7) * 0.000002));
  const premiumHist = Array.from({ length: 168 }, (_, i) => (i >= 144 ? (kind === "trap" ? 0.0009 + (i % 4) * 0.0001 : 0.0001) : 0.0001 + (i % 5) * 0.00005));
  return { bars1h: bars, mark: px, now: NOW, oiChangePct: kind === "trap" ? 6 : -1, fundingHist, premiumHist };
}

describe("trap score (hypertrade's flow_diagnostics)", () => {
  test("parity: the same numbers as hypertrade's rallyDiagnostics on the same inputs (24h window)", () => {
    // Pinned from /home/user/hypertrade src/server/desk/analytics.ts rallyDiagnostics with windowHours 24, the funding
    // and premium as hourly settlements and OI as two USD points 6% (trap) and -1% (real) apart.
    const trap = trapOf(rally("trap"))!;
    expect([trap.score, trap.regime, trap.label]).toEqual([77, "crowded_long_build", "elevated trap risk"]);
    expect(trap.components.map((c) => c.points)).toEqual([25, 15, 15, 4.6, 7.5, 10]);
    expect([trap.fundingZ, trap.premiumZ, trap.volumeRatio]).toEqual([12.38, 12.07, 0.85]);
    const real = trapOf(rally("real"))!;
    expect([real.score, real.regime, real.label]).toEqual([10, "spot_led_rally", "low trap risk"]);
    expect(real.components.map((c) => c.points)).toEqual([0, 0, 0, 0, 0, 10]);
    expect([real.fundingZ, real.premiumZ, real.volumeRatio]).toEqual([-1.23, -1.41, 2.2]);
  });

  test("a flat window scores nothing; thin history leaves the legs it needs out, not wrong", () => {
    const flat = rally("real");
    const bars = flat.bars1h.map((b) => ({ ...b, o: 100, c: 100.2, h: 100.5, l: 99.8 }));
    expect(trapOf({ ...flat, bars1h: bars, mark: 100.3 })).toMatchObject({ direction: "flat", score: 0, label: "no move", components: [] });
    const thin = trapOf({ ...rally("trap"), fundingHist: null, premiumHist: [Number.NaN, Number.NaN], oiChangePct: null })!;
    expect([thin.fundingZ, thin.premiumZ, thin.regime]).toEqual([null, null, "spot_led_rally"]);
    expect(thin.components.find((c) => c.name === "perp premium")).toMatchObject({ points: 0, note: "premium history thin" });
    expect(trapOf({ ...rally("trap"), bars1h: [] })).toBeNull();
  });

  test("informational only: it rides on move and crowded facts and changes no severity", () => {
    const t = trapOf(rally("trap"))!;
    const base: CoinSnapshot = {
      coin: "ETH", t: new Date(NOW).toISOString(), mark: 3000, chg: { m15: 2, h1: 3, h4: 5, h24: 9 }, atrPct: { h1: 1, d1: 4 }, z: { m15: 3.5, h1: 1 },
      funding: { hl: 10, binance: null, bybit: null, okx: null, spread: null },
      oi: { hlCoins: 1, hlUsd: 1, hl: { h1: null, h4: null, h24: null }, cex: null, h1: null, h4: null, h24: null },
      longShort: { binanceAccounts: null, binanceTop: null, bybitAccounts: null }, takerBuyPct: { h1: null, h4: null }, liq: null,
      clusters: { tracked: null, estimated: null }, zones: [], sweeps: [], levelSweep: null,
    };
    const fire = (s: CoinSnapshot) => dedupe(coinCandidates(s, {}, emptyWatchState()), emptyWatchState(), NOW);
    const without = fire(base);
    const withTrap = fire({ ...base, trap: t });
    expect(withTrap.map((e) => [e.kind, e.severity])).toEqual(without.map((e) => [e.kind, e.severity]));
    expect(withTrap[0]!.facts.trap).toEqual(trapBrief(t));
    expect(trapBrief(t)!.reasons[0]).toStartWith("funding heat 25/25: window funding z 12.38");
  });
});

// ---------- breadth sweep ----------

const ctx = (coin: string, o: Partial<HlCtx> = {}): HlCtx => ({ coin, mark: 10, oracle: 10, funding: 0.0000125, oi: 500_000, dayNtlVlm: 5e6, prevDayPx: 10, maxLeverage: 5, ...o });
/** 20 main perps drifting -1%..+1%, BTC and ETH (tracked), and three xyz equities. */
const book = (over: Record<string, Partial<HlCtx>> = {}): HlCtx[] => {
  const names = ["BTC", "ETH", ...Array.from({ length: 20 }, (_, i) => `ALT${i}`), "xyz:NVDA", "xyz:TSLA", "xyz:AAPL"];
  return names.map((n, i) => ctx(n, { prevDayPx: 10 / (1 + ((i % 5) - 2) / 200), dayNtlVlm: (100 - i) * 1e6, ...over[n] }));
};
const sweep = (markets: HlCtx[], state: BreadthState | null, now: number, fired: Record<string, number> = {}, atCap: string[] = []) =>
  breadthSweep({ markets, dexes: ["", "xyz"], atCap: new Set(atCap), exclude: new Set(["BTC", "ETH", "xyz:NVDA"]), state, fired, now });

describe("breadth sweep", () => {
  test("cold start learns the book and flags only what needs no history: movers and OI caps", () => {
    const r = sweep(book({ ALT3: { mark: 13 }, BTC: { mark: 15 }, ALT5: { oi: 300_000 } }), null, NOW, {}, ["ALT4", "ALT5"]);
    // ALT3 +30% is far outside the main dex's spread; BTC moved too but is tracked; ALT4 sits at its cap with $5M OI,
    // ALT5 with $3M; no listing or rank flags without a previous day.
    expect(r.events.map((e) => [e.coin, (e.facts as { flags: string[] }).flags])).toEqual([["ALT3", ["mover"]], ["ALT4", ["oi_cap"]], ["ALT5", ["oi_cap"]]]);
    expect(r.events.every((e) => e.kind === "breadth" && e.severity === "low")).toBe(true);
    expect(r.events[0]!.text).toMatch(/^ALT3 \[main\] 24h \+28\.7% \(28\.7σ vs main\) · mark 13, vol \$95\.0M, OI \$6\.5M/);
    expect(r.state.known).toContain("xyz:TSLA");
    expect(r.state.dexes).toEqual(["", "xyz"]);
    expect(breadthDue(r.state, NOW + 30 * M)).toBe(false);
    expect(breadthDue(r.state, NOW + H)).toBe(true);
  });

  test("dedupe: each flag once per coin per UTC day; a new flag on the same coin still goes, alone", () => {
    const fired: Record<string, number> = {};
    const a = sweep(book({ ALT3: { mark: 13 } }), null, NOW, fired);
    const b = sweep(book({ ALT3: { mark: 13.5 } }), a.state, NOW + H, fired, ["ALT3"]);
    expect(b.events.map((e) => [e.coin, (e.facts as { flags: string[] }).flags, (e.facts as { also: string[] }).also])).toEqual([["ALT3", ["oi_cap"], ["mover"]]]);
    expect(sweep(book({ ALT3: { mark: 13.5 } }), b.state, NOW + 2 * H, fired, ["ALT3"]).events).toEqual([]);
    // The next UTC day it may go again.
    expect(sweep(book({ ALT3: { mark: 13.5 } }), b.state, NOW + D, fired).events.map((e) => e.coin)).toEqual(["ALT3"]);
  });

  test("new listings on a known dex, a dex reached for the first time learnt silently, a failed dex neither", () => {
    const day1 = sweep(book(), null, NOW).state;
    const listed = [...book(), ctx("NEWCOIN", { dayNtlVlm: 2e6 }), ctx("xyz:PLTR")];
    const r = sweep(listed, day1, NOW + H);
    expect(r.events.map((e) => [e.coin, (e.facts as { flags: string[] }).flags])).toEqual([["NEWCOIN", ["listing"]], ["xyz:PLTR", ["listing"]]]);
    // A third dex the watch starts reading (an asset added on it): its whole book is not news.
    const r2 = breadthSweep({ markets: [...listed, ctx("km:GOLD"), ctx("km:OIL")], dexes: ["", "xyz", "km"], atCap: null, exclude: new Set(), state: r.state, fired: {}, now: NOW + 2 * H });
    expect(r2.events.filter((e) => e.coin.startsWith("km:"))).toEqual([]);
    // xyz failed this tick: its markets are not read, so nothing there is flagged or forgotten.
    const r3 = breadthSweep({ markets: [...book(), ctx("xyz:NEWER")], dexes: [""], atCap: null, exclude: new Set(), state: r2.state, fired: {}, now: NOW + 3 * H });
    expect(r3.events.map((e) => e.coin)).not.toContain("xyz:NEWER");
    expect(r3.state.known).toContain("xyz:PLTR");
  });

  test("volume against its own past days (3x the median of at least 2) and entrants into the top 30", () => {
    let st: BreadthState | null = null;
    for (let d = 3; d >= 1; d--) st = sweep(book(), st, NOW - d * D).state;
    expect(st!.days.length).toBe(3);
    // ALT19 trades 4x its usual $79M. 25 markets fill no top 30: ten smaller ones make the ranks mean something, and the
    // smallest of them jumps into it.
    const more = Array.from({ length: 10 }, (_, i) => ctx(`MID${i}`, { dayNtlVlm: (20 - i) * 1e6 }));
    st = sweep([...book(), ...more], st, NOW - D + H).state;
    const today = sweep([...book({ ALT19: { dayNtlVlm: 79e6 * 4 } }), ...more.map((m, i) => (i === 9 ? { ...m, dayNtlVlm: 200e6 } : m))], st, NOW);
    const flags = Object.fromEntries(today.events.map((e) => [e.coin, (e.facts as { flags: string[] }).flags]));
    expect(flags.ALT19).toEqual(["volume"]);
    expect(flags.MID9).toEqual(["rank"]); // one past day only: too little for a volume read
    expect(today.events.find((e) => e.coin === "ALT19")!.text).toContain("4x its 3d median");
  });

  test("a market-wide move is no mover: z is against the dex's own cross-section", () => {
    const all = Object.fromEntries(book().map((m) => [m.coin, { mark: m.mark * 1.12 }]));
    expect(sweep(book(all), null, NOW).events).toEqual([]);
  });

  test("the volume table keeps 8 day slots and drops markets gone that long", () => {
    let st: BreadthState | null = null;
    for (let d = 10; d >= 0; d--) st = sweep(d > 9 ? [...book(), ctx("GONE")] : book(), st, NOW - d * D).state;
    expect(st!.days.length).toBe(BREADTH.volDays + 1);
    expect(st!.vol.GONE).toBeUndefined();
    expect(st!.known).toContain("GONE"); // still known: it is no listing if it comes back
  });
});

// ---------- reaching the routine ----------

describe("low signals queue but never wake", () => {
  const cfg = wakeConfig({});
  const pay = (severity: RadarEvent["severity"], t: number, kind: RadarEvent["kind"] = "breadth", coin = "ALT3"): SignalPayload => ({
    event: { id: "e", t: new Date(t).toISOString(), coin, kind, severity, text: `${coin} ${kind}`, facts: {} },
    asset: null, snapshot: null, narratives: [], generatedAt: "",
  });
  const item = (severity: RadarEvent["severity"], t: number, coin = "ALT3") => toQueued(pay(severity, t, severity === "low" ? "breadth" : "move_2sigma", coin));

  test("old lows, past the drain age, after quiet hours and past the idle age: no wake", () => {
    expect(queueWake([item("low", NOW - 3 * H)], NOW, NOW - 2 * H, cfg)).toMatchObject({ wake: false, reason: "only low signals: they ride with the next wake" });
    const night = Date.UTC(2026, 10, 29, 2, 0);
    expect(queueWake([item("low", night)], NOW, NOW - 8 * H, cfg).wake).toBe(false);
    expect(queueWake([item("low", NOW - H)], NOW, NOW - 2 * H, cfg, true).wake).toBe(false); // open thesis, idle not reached
  });

  test("they ride with the next wake, after what woke it", () => {
    const r = queueWake([item("low", NOW, "NEW1"), item("medium", NOW - 61 * M, "SOL"), item("low", NOW - 30 * M, "NEW2")], NOW, NOW - 2 * H, cfg);
    expect([r.wake, r.batch.map((x) => `${x.severity} ${x.coin}`)]).toEqual([true, ["medium SOL", "low NEW1", "low NEW2"]]);
    expect(queueWake([item("low", NOW)], NOW, NOW - 6 * H, cfg, true)).toMatchObject({ wake: true, idle: true }); // the thesis idle wake carries them
  });

  test("the breadth state rides on the tick's one queue write, and a fresh process reads it back", async () => {
    const kv = new MemoryKv();
    const desk = new WatchDesk(kv, { env: { CLAUDE_ROUTINE_TOKEN: "tok" }, fetch: (() => Promise.resolve(new Response("{}"))) as unknown as typeof fetch, log: () => {} });
    const fired: Record<string, number> = {};
    const b = sweep(book({ ALT3: { mark: 13 } }), null, NOW, fired);
    const r = await desk.tick({ now: NOW, generatedAt: new Date(NOW).toISOString(), payloads: b.events.map((e) => ({ event: e, asset: null, snapshot: null, narratives: [], generatedAt: "" })), cfg, regime: null, profiles: null, fired, breadth: b.state });
    expect([r.queued, r.call?.wake]).toEqual([1, false]);
    expect(await kv.version("signals:queue")).toBe(1);
    const { queue } = await readQueue(kv);
    expect(queue.items.map((x) => [x.severity, x.kind, x.coin])).toEqual([["low", "breadth", "ALT3"]]);
    expect(queue.breadth).toEqual(b.state);
    expect(Object.keys(queue.fired!)).toEqual(["ALT3|breadth|mover|2026-11-29"]);
  });
});
