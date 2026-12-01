// The 2025 flip (short Jan to Mar, long the April bottom, out Jul to Sep) replayed inside prop-firm rules.
//
// PR 66 (`bun run backtest:flip`) runs the flip on a free $2.5M account at 2x/3x and tolerates a 26-35% drawdown.
// A prop account dies at 3-8%. This asks what the same calendar earns when every position is sized so the open
// loss at its stop stays inside the firm's daily and max-loss limits, with and without adding from open profit.
//
// Rules modelled (read 1 Dec 2026, see docs/five-year-plan.md):
//   propr-2step   daily 5% of the 00:00 UTC realized balance, checked on equity; max loss 8% trailing the equity high,
//                 capped at the start balance. Hyperliquid funding on the position (longs pay, shorts receive).
//   propr-classic daily 3% of the 00:00 UTC realized balance; static 6% floor.
//   kraken-starter (Breakout Classic) daily 3% of the 00:30 UTC balance, open positions excluded; static 6% floor;
//                 swap 0.033% a day on notional, both sides.
//
// Data: Binance BTC/ETH/SOL USDT perp 4h candles (backtest/prop-2025/candles_4h_2025.csv). HYPE is left out: no 4h
// history here, Propr caps it at 2x and $150K, and Breakout fixes it at 3x.
//
// Run: bun run src/plan/prop-flip.ts            (prints the table, writes backtest/prop-2025/results.json)

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const DATA = join(ROOT, "backtest/prop-2025/candles_4h_2025.csv");
const OUT = join(ROOT, "backtest/prop-2025");

type Coin = "BTC" | "ETH" | "SOL";
const COINS: Coin[] = ["BTC", "ETH", "SOL"];
// PR 66 weights 40/25/20/15 with HYPE's 15 spread pro rata.
const WEIGHTS: Record<Coin, number> = { BTC: 0.47, ETH: 0.29, SOL: 0.24 };

type Bar = { t: number; o: Record<Coin, number>; h: Record<Coin, number>; l: Record<Coin, number>; c: Record<Coin, number> };

export type Rules = {
  name: string;
  dailyPct: number; // of the day's opening realized balance
  maxLossPct: number;
  maxLossType: "static" | "trailing";
  feePerSide: number;
  carryLongPerDay: number; // fraction of notional, + = cost
  carryShortPerDay: number;
};

export const RULES: Rules[] = [
  { name: "propr-2step", dailyPct: 0.05, maxLossPct: 0.08, maxLossType: "trailing", feePerSide: 0.00045,
    carryLongPerDay: 0.12 / 365, carryShortPerDay: -0.12 / 365 },
  { name: "propr-classic", dailyPct: 0.03, maxLossPct: 0.06, maxLossType: "static", feePerSide: 0.00045,
    carryLongPerDay: 0.12 / 365, carryShortPerDay: -0.12 / 365 },
  { name: "kraken-starter", dailyPct: 0.03, maxLossPct: 0.06, maxLossType: "static", feePerSide: 0.0004,
    carryLongPerDay: 0.00033, carryShortPerDay: 0.00033 },
];

export type Params = {
  stopPct: number;
  pyramid: boolean; // raise stops on Mondays and add from open profit
  riskFrac: number; // share of the tighter limit the stops may use
  longEntry?: "calendar" | "ladder"; // ladder: bids 10/20/30% under the Mar 31 close through April, rest at Apr 30
  reentry?: boolean; // a stopped coin may come back at the next add
};

type Leg = { coin: Coin; side: 1 | -1; notional: number; avg: number; stop: number };

const day = (iso: string) => Date.parse(iso + "T00:00:00Z");
// Fills at the 00:00 UTC open, i.e. the previous day's close (PR 66 fills at the daily close).
const SHORT_ADDS = ["2025-01-03", "2025-01-10", "2025-01-17"].map(day);
const SHORT_COVER = day("2025-04-01");
const LONG_ADDS = ["2025-04-02", "2025-04-09", "2025-04-16"].map(day);
const LADDER_START = day("2025-04-01");
const LADDER_END = day("2025-05-01");
const RUNGS = [0.9, 0.8, 0.7];
const LONG_EXITS: [number, number][] = [[day("2025-08-01"), 1 / 3], [day("2025-09-01"), 1 / 2], [day("2025-10-01"), 1]];
const START = 100_000;

export function loadBars(path = DATA): Bar[] {
  const lines = readFileSync(path, "utf8").trim().split("\n").slice(1);
  return lines.map((ln) => {
    const v = ln.split(",").map(Number);
    const bar: Bar = { t: v[0]!, o: {} as any, h: {} as any, l: {} as any, c: {} as any };
    COINS.forEach((c, i) => {
      bar.o[c] = v[1 + i * 4]!; bar.h[c] = v[2 + i * 4]!; bar.l[c] = v[3 + i * 4]!; bar.c[c] = v[4 + i * 4]!;
    });
    return bar;
  });
}

export type Result = {
  rules: string; stopPct: number; pyramid: boolean; longEntry: string; reentry: boolean;
  finalPct: number; shortPnlPct: number; longPnlPct: number;
  maxDdPct: number; breached: string | null; minDailyHeadroomPct: number;
  peakExposure: number; maxDaySwingPct: number; stopsHit: string[];
};

export function run(bars: Bar[], r: Rules, p: Params): Result {
  let balance = START;
  let legs: Leg[] = [];
  let dayBalance = START;
  let hwm = START;
  let peakWorst = START;
  let maxDd = 0;
  let breached: string | null = null;
  let minHeadroom = Infinity;
  let peakExposure = 0;
  let maxDaySwing = 0;
  let dayHigh = START, dayLow = START;
  let shortPnl = 0, longPnl = 0;
  const stopsHit: string[] = [];
  let phase: "flat" | "short" | "long" = "flat";
  let tranches = 0;
  const ladderRef: Partial<Record<Coin, number>> = {};
  const rungsFilled: Record<Coin, number> = { BTC: 0, ETH: 0, SOL: 0 };
  const ladder = p.longEntry === "ladder";

  // One coin, one lot sized so the whole book's loss at stops grows by at most `addLoss`.
  const addCoin = (c: Coin, addLoss: number, px: number, stop: number) => {
    let g = legs.find((x) => x.coin === c);
    const s = g ? g.stop : stop;
    const dist = (px - s) / px;
    if (dist <= 0 || addLoss <= 0) return;
    const n = addLoss / dist;
    if (!g) { g = { coin: c, side: 1, notional: 0, avg: px, stop: s }; legs.push(g); }
    g.avg = (g.avg * g.notional + px * n) / (g.notional + n);
    g.notional += n;
    balance -= n * r.feePerSide;
  };

  const floor = () => r.maxLossType === "static"
    ? START * (1 - r.maxLossPct)
    : Math.min(hwm - START * r.maxLossPct, START);
  const unreal = (px: Record<Coin, number>) => legs.reduce((s, g) => s + g.side * g.notional * (px[g.coin] / g.avg - 1), 0);
  // Loss if every stop fills (negative when stops sit in profit).
  const lossAtStops = () => legs.reduce((s, g) => s - g.side * g.notional * (g.stop / g.avg - 1), 0);
  const budget = () => p.riskFrac * Math.min(r.dailyPct * balance, balance - floor());

  const realize = (g: Leg, frac: number, px: number) => {
    const n = g.notional * frac;
    const pnl = g.side * n * (px / g.avg - 1) - n * r.feePerSide;
    balance += pnl;
    if (g.side === -1) shortPnl += pnl; else longPnl += pnl;
    g.notional -= n;
  };

  const addUpTo = (targetLoss: number, side: 1 | -1, px: Record<Coin, number>) => {
    const head = targetLoss - lossAtStops();
    if (head <= 0) return;
    // Loss per $1 of new notional, weighted across coins at each coin's stop.
    let perDollar = 0;
    const stopFor: Record<Coin, number> = {} as any;
    for (const c of COINS) {
      const g = legs.find((x) => x.coin === c);
      stopFor[c] = g ? g.stop : px[c] * (1 - side * p.stopPct);
      perDollar += WEIGHTS[c] * Math.max(0, side * (px[c] - stopFor[c]) / px[c]);
    }
    if (perDollar <= 0) return;
    const total = head / perDollar;
    for (const c of COINS) {
      const n = total * WEIGHTS[c];
      if (n <= 0) continue;
      // Without re-entry, a coin that hit its stop stays out for the phase.
      if (!p.reentry && stopsHit.includes(`${phase}:${c}`)) continue;
      let g = legs.find((x) => x.coin === c);
      if (!g) { g = { coin: c, side, notional: 0, avg: px[c], stop: stopFor[c] }; legs.push(g); }
      g.avg = (g.avg * g.notional + px[c] * n) / (g.notional + n);
      g.notional += n;
      balance -= n * r.feePerSide;
    }
  };

  for (const bar of bars) {
    if (breached) break;
    const isMidnight = new Date(bar.t).getUTCHours() === 0;
    if (isMidnight) {
      // Carry on yesterday's book, then the day's snapshot.
      for (const g of legs) {
        const rate = g.side === 1 ? r.carryLongPerDay : r.carryShortPerDay;
        const cost = g.notional * rate;
        balance -= cost;
        if (g.side === -1) shortPnl -= cost; else longPnl -= cost;
      }
      maxDaySwing = Math.max(maxDaySwing, (dayHigh - dayLow) / dayBalance);
      dayBalance = balance;
      dayHigh = dayLow = balance + unreal(bar.o);

      // Calendar actions at the open.
      const k = SHORT_ADDS.indexOf(bar.t);
      if (k >= 0) { phase = "short"; tranches = k + 1; addUpTo(budget() * tranches / 3, -1, bar.o); }
      if (bar.t === SHORT_COVER) { for (const g of legs) realize(g, 1, bar.o[g.coin]); legs = []; phase = "flat"; }
      const j = ladder ? -1 : LONG_ADDS.indexOf(bar.t);
      if (j >= 0) { phase = "long"; tranches = j + 1; addUpTo(budget() * tranches / 3, 1, bar.o); }
      if (ladder && bar.t === LADDER_START) { phase = "long"; for (const c of COINS) ladderRef[c] = bar.o[c]; }
      if (ladder && bar.t === LADDER_END) {
        // Whatever didn't fill is bought at the Apr 30 close.
        for (const c of COINS) {
          const left = 3 - rungsFilled[c];
          if (left > 0) addCoin(c, budget() * WEIGHTS[c] * left / 3, bar.o[c], bar.o[c] * (1 - p.stopPct));
          rungsFilled[c] = 3;
        }
        tranches = 3;
      }
      for (const [t, frac] of LONG_EXITS) {
        if (bar.t === t) { for (const g of legs) realize(g, frac, bar.o[g.coin]); legs = legs.filter((g) => g.notional > 1); }
      }
      // Pyramid: Mondays, once all three tranches are in and before the first exit.
      const monday = new Date(bar.t).getUTCDay() === 1;
      const beforeExit = phase === "long" ? bar.t < LONG_EXITS[0]![0] : bar.t < SHORT_COVER;
      if (p.pyramid && monday && tranches === 3 && phase !== "flat" && beforeExit && legs.length) {
        const side = phase === "long" ? 1 : -1;
        for (const g of legs) {
          const trail = bar.o[g.coin] * (1 - side * p.stopPct);
          g.stop = side === 1 ? Math.max(g.stop, trail) : Math.min(g.stop, trail);
        }
        addUpTo(budget(), side as 1 | -1, bar.o);
      }
    }

    // Ladder bids fill on the bar's low.
    if (ladder && phase === "long" && bar.t >= LADDER_START && bar.t < LADDER_END) {
      for (const c of COINS) {
        const ref = ladderRef[c]!;
        while (rungsFilled[c] < 3 && bar.l[c] <= ref * RUNGS[rungsFilled[c]]!) {
          const px = Math.min(bar.o[c], ref * RUNGS[rungsFilled[c]]!);
          addCoin(c, budget() * WEIGHTS[c] / 3, px, ref * RUNGS[2]! * (1 - p.stopPct));
          rungsFilled[c]++;
        }
      }
    }

    // Intrabar: stops first, then the worst equity for the breach test.
    let worst = balance;
    for (const g of [...legs]) {
      const adverse = g.side === 1 ? bar.l[g.coin] : bar.h[g.coin];
      const hit = g.side === 1 ? adverse <= g.stop : adverse >= g.stop;
      if (hit) {
        const fill = g.side === 1 ? Math.min(bar.o[g.coin], g.stop) : Math.max(bar.o[g.coin], g.stop);
        realize(g, 1, fill);
        stopsHit.push(`${phase}:${g.coin}`);
        legs = legs.filter((x) => x !== g);
      }
    }
    worst = balance + legs.reduce((s, g) => {
      const adverse = g.side === 1 ? bar.l[g.coin] : bar.h[g.coin];
      return s + g.side * g.notional * (adverse / g.avg - 1);
    }, 0);
    const closeEq = balance + unreal(bar.c);
    const bestEq = balance + legs.reduce((s, g) => {
      const fav = g.side === 1 ? bar.h[g.coin] : bar.l[g.coin];
      return s + g.side * g.notional * (fav / g.avg - 1);
    }, 0);
    dayHigh = Math.max(dayHigh, bestEq);
    dayLow = Math.min(dayLow, worst);

    const exposure = legs.reduce((s, g) => s + g.notional, 0) / Math.max(balance, 1);
    peakExposure = Math.max(peakExposure, exposure);
    const dailyFloor = dayBalance * (1 - r.dailyPct);
    minHeadroom = Math.min(minHeadroom, (worst - dailyFloor) / dayBalance);
    if (worst < dailyFloor) breached = `daily limit ${new Date(bar.t).toISOString().slice(0, 13)}h`;
    else if (worst < floor()) breached = `max loss ${new Date(bar.t).toISOString().slice(0, 13)}h`;
    peakWorst = Math.max(peakWorst, closeEq);
    maxDd = Math.max(maxDd, (peakWorst - worst) / peakWorst);
    hwm = Math.max(hwm, closeEq);
  }

  const final = breached ? 0 : balance;
  return {
    rules: r.name, stopPct: p.stopPct, pyramid: p.pyramid, longEntry: p.longEntry ?? "calendar", reentry: !!p.reentry,
    finalPct: +((final / START - 1) * 100).toFixed(1),
    shortPnlPct: +(shortPnl / START * 100).toFixed(1),
    longPnlPct: +(longPnl / START * 100).toFixed(1),
    maxDdPct: +(maxDd * 100).toFixed(1),
    breached,
    minDailyHeadroomPct: +(minHeadroom * 100).toFixed(2),
    peakExposure: +peakExposure.toFixed(2),
    maxDaySwingPct: +(maxDaySwing * 100).toFixed(1),
    stopsHit,
  };
}

if (import.meta.main) {
  const bars = loadBars();
  const results: Result[] = [];
  for (const r of RULES) for (const longEntry of ["calendar", "ladder"] as const) for (const reentry of [false, true])
    for (const stopPct of [0.08, 0.12, 0.16, 0.2]) for (const pyramid of [false, true]) {
      results.push(run(bars, r, { stopPct, pyramid, riskFrac: 0.8, longEntry, reentry }));
    }
  console.log("rules           entry    re  stop  pyr  final%  short%  long%  maxDD%  exposure  daySwing%  headroom%  breach / stops");
  for (const x of results) {
    console.log(
      `${x.rules.padEnd(15)} ${x.longEntry.padEnd(8)} ${x.reentry ? "y" : "n"}  ${String(x.stopPct * 100).padStart(3)}%  ${x.pyramid ? "yes" : " no"}  ${String(x.finalPct).padStart(6)}  ` +
      `${String(x.shortPnlPct).padStart(6)}  ${String(x.longPnlPct).padStart(5)}  ${String(x.maxDdPct).padStart(6)}  ` +
      `${String(x.peakExposure).padStart(8)}  ${String(x.maxDaySwingPct).padStart(9)}  ${String(x.minDailyHeadroomPct).padStart(9)}  ` +
      `${x.breached ?? "-"} ${x.stopsHit.join(" ")}`,
    );
  }
  writeFileSync(join(OUT, "results.json"), JSON.stringify({ generatedFrom: "backtest/prop-2025/candles_4h_2025.csv", start: START, results }, null, 2));
}
