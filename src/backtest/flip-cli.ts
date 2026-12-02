// bun run backtest:flip — the 2025 short-then-long backtest on BTC, ETH, SOL and HYPE perps.
// Reads backtest/data/daily_2025.csv (Hyperliquid daily bars and funding, OKX closes as a cross-check), runs every
// timing x leverage x margin-mode variant, and writes the tables, charts and Tradespace branch configs to
// backtest/2025-short-long/. Every assumption the numbers depend on is in ASSUMPTIONS below.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { calendarOrders, holdCurve, idealOrders, ladderLongs, runFlip, type Bar, type FlipConfig, type FlipResult, type MarginMode, type Order, type Series } from "./flip.ts";
import { lineChart } from "./svg.ts";
import { parseBranchConfig, type BranchConfig } from "../branches/config.ts";
import { simulate, type DailyClose } from "../branches/sim.ts";

const ROOT = new URL("../../", import.meta.url).pathname;
const DATA = join(ROOT, "backtest/data/daily_2025.csv");
const OUT = join(ROOT, "backtest/2025-short-long");

export const ASSUMPTIONS = {
  capitalUsd: 2_500_000,
  start: "2025-01-01",
  end: "2025-09-30",
  weights: { BTC: 0.4, ETH: 0.25, SOL: 0.2, HYPE: 0.15 } as Record<string, number>,
  /** Hyperliquid base taker fee. */
  takerBps: 4.5,
  /** Per side, for tranches of $0.3M to $1.9M notional on Hyperliquid's books. */
  slippageBps: { BTC: 2, ETH: 3, SOL: 5, HYPE: 10 } as Record<string, number>,
  /** Half the initial margin at Hyperliquid's max leverage (BTC 40x, ETH 25x, SOL 20x, HYPE 10x). */
  mmr: { BTC: 0.0125, ETH: 0.02, SOL: 0.025, HYPE: 0.05 } as Record<string, number>,
  calendar: {
    shortOpen: ["2025-01-02", "2025-01-09", "2025-01-16"],
    shortClose: ["2025-03-31"],
    longOpen: ["2025-04-01", "2025-04-08", "2025-04-15"],
    longClose: ["2025-07-31", "2025-08-31", "2025-09-30"],
  },
  ladder: { ref: "2025-03-31", from: "2025-04-01", until: "2025-04-30", discounts: [0.1, 0.2, 0.3] },
  ideal: { top: ["2025-01-01", "2025-01-31"], bottom: ["2025-03-01", "2025-04-30"], exit: ["2025-07-01", "2025-09-30"] } as {
    top: [string, string];
    bottom: [string, string];
    exit: [string, string];
  },
  shortLevs: [1, 2, 3],
  longLevs: [2, 3, 5],
  base: { short: 2, long: 3 },
};

type Timing = "calendar" | "ladder" | "ideal";

function load(): { series: Series; okx: Record<string, Map<string, number>> } {
  const series: Series = {};
  const okx: Record<string, Map<string, number>> = {};
  const lines = readFileSync(DATA, "utf8").trim().split("\n").slice(1);
  for (const line of lines) {
    const [date, coin, o, h, l, c, fund, okxClose] = line.split(",");
    const b: Bar = { date: date!, o: +o!, h: +h!, l: +l!, c: +c!, fund: +fund! };
    (series[coin!] ??= []).push(b);
    if (okxClose) (okx[coin!] ??= new Map()).set(date!, +okxClose);
  }
  for (const c of Object.keys(series)) series[c]!.sort((a, b) => a.date.localeCompare(b.date));
  return { series, okx };
}

function orders(timing: Timing, series: Series, coins: string[]): Order[] {
  const A = ASSUMPTIONS;
  if (timing === "ideal") return idealOrders(series, coins, A.ideal);
  const cal = calendarOrders(coins, A.calendar);
  if (timing === "calendar") return cal;
  return [
    ...cal.filter((o) => !(o.phase === "long" && o.action === "open")),
    ...ladderLongs(series, coins, A.ladder.ref, A.ladder.from, A.ladder.until, A.ladder.discounts),
  ];
}

function config(timing: Timing, margin: MarginMode, shortLev: number, longLev: number, series: Series, cap: Partial<FlipConfig> = {}): FlipConfig {
  const A = ASSUMPTIONS;
  const coins = Object.keys(A.weights);
  return {
    capitalUsd: A.capitalUsd,
    weights: A.weights,
    leverage: { short: shortLev, long: longLev },
    margin,
    takerBps: A.takerBps,
    slippageBps: A.slippageBps,
    mmr: A.mmr,
    orders: orders(timing, series, coins),
    start: A.start,
    end: A.end,
    ...cap,
  };
}

const usd = (v: number) => `${v < 0 ? "-" : ""}$${Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
const usdM = (v: number) => `${v < 0 ? "-" : ""}$${(Math.abs(v) / 1e6).toFixed(2)}M`;
const pct = (v: number | null, d = 1) => (v === null || !Number.isFinite(v) ? "n/a" : `${v.toFixed(d)}%`);

function phasePnl(r: FlipResult, phase: "short" | "long") {
  return r.legs.filter((l) => l.phase === phase).reduce((s, l) => s + l.netPnl, 0);
}

function variantRow(name: string, timing: Timing, margin: MarginMode, s: number, l: number, r: FlipResult) {
  return {
    name, timing, margin, shortLev: s, longLev: l,
    finalEquity: Math.round(r.finalEquity), pnlUsd: Math.round(r.pnlUsd), returnPct: +r.returnPct.toFixed(2),
    shortLegPnl: Math.round(phasePnl(r, "short")), longLegPnl: Math.round(phasePnl(r, "long")),
    maxDdClosePct: +r.maxDrawdownPct.toFixed(2), maxDdIntrabarPct: +r.maxDrawdownIntrabarPct.toFixed(2), maxDdUsd: Math.round(r.maxDrawdownUsd),
    ddPeak: r.maxDdPeakDate, ddTrough: r.maxDdTroughDate,
    worstMarginDate: r.worstMargin.date, distToLiqPct: r.worstMargin.distToLiqPct === null ? null : +r.worstMargin.distToLiqPct.toFixed(2),
    peakMarginUsePct: +r.peakMarginUse.marginUsePct.toFixed(1),
    feesUsd: Math.round(r.feesUsd), slippageUsd: Math.round(r.slippageUsd), fundingUsd: Math.round(r.fundingUsd),
    liquidations: r.liquidations.map((x) => `${x.date} ${x.coin} ${usd(x.lossUsd)}`).join("; "),
  };
}

function toCsv(rows: Record<string, unknown>[]): string {
  const cols = Object.keys(rows[0]!);
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}

function branchConfigs(series: Series): { calendar: BranchConfig; hindsight: BranchConfig; fundingAprPct: number } {
  const A = ASSUMPTIONS;
  // The branch sim charges one flat funding APR; use the year's average across the four perps, weighted.
  let apr = 0;
  for (const [c, w] of Object.entries(A.weights)) {
    const rows = series[c]!.filter((b) => b.date >= A.start && b.date <= A.end);
    apr += w * (rows.reduce((s, b) => s + b.fund, 0) / rows.length) * 365 * 100;
  }
  const fundingAprPct = +apr.toFixed(2);
  const avgSlip = Object.entries(A.weights).reduce((s, [c, w]) => s + w * A.slippageBps[c]!, 0);
  const costs = { feeBps: +(A.takerBps + avgSlip).toFixed(2), fundingAprPct };
  const legs = (side: "short" | "long", leverage: number, scale = 1) =>
    Object.entries(A.weights).map(([coin, w]) => ({ coin, weightPct: +(w * 100 * scale).toFixed(4), side, leverage }));
  const withCash = (scale: number) => [...legs("long", A.base.long, scale), { coin: "USDC", weightPct: +((1 - scale) * 100).toFixed(4) }];
  const calendar: BranchConfig = {
    description:
      "2025 flip, calendar timing: short BTC/ETH/SOL/HYPE 2x from Jan 2, flip long 3x on Apr 1, take a third off on Jul 31 and Aug 31, flat Sep 30. Thin branch model (single entries, flat funding); the full model is src/backtest/flip.ts.",
    startDate: "2025-01-02",
    endDate: A.end,
    initialCapitalUsd: A.capitalUsd,
    allocations: legs("short", A.base.short),
    rebalance: "none",
    costs,
    schedule: [
      { date: "2025-04-01", allocations: legs("long", A.base.long), note: "cover shorts, flip long" },
      { date: "2025-07-31", allocations: withCash(2 / 3), note: "take a third off" },
      { date: "2025-08-31", allocations: withCash(1 / 3), note: "take another third off" },
      { date: "2025-09-30", allocations: [{ coin: "USDC", weightPct: 100 }], note: "flat" },
    ],
    rollingWindowDays: 0,
  };
  const hindsight: BranchConfig = {
    description:
      "2025 flip, hindsight timing (upper bound, not tradable): short 2x at BTC's highest January close, flip long 3x at BTC's lowest close Mar-Apr, sell at BTC's highest close Jul-Sep.",
    startDate: "2025-01-01",
    endDate: A.end,
    initialCapitalUsd: A.capitalUsd,
    allocations: [{ coin: "USDC", weightPct: 100 }],
    rebalance: "none",
    costs,
    schedule: [
      { date: A.ideal.top[0], until: A.ideal.top[1], at: "high", ref: "BTC", allocations: legs("short", A.base.short), note: "short the January top" },
      { date: A.ideal.bottom[0], until: A.ideal.bottom[1], at: "low", ref: "BTC", allocations: legs("long", A.base.long), note: "flip long at the bottom" },
      { date: A.ideal.exit[0], until: A.ideal.exit[1], at: "high", ref: "BTC", allocations: [{ coin: "USDC", weightPct: 100 }], note: "sell the summer high" },
    ],
    rollingWindowDays: 0,
  };
  return { calendar, hindsight, fundingAprPct };
}

/**
 * The 50% cap scenarios as Tradespace branches (calendar timing; the Branches model has no ladder). A leg's weight
 * there is the margin it posts, so legs at shortScale/longScale of the book with the rest in USDC post that share.
 */
function capBranch(description: string, shortScale: number, longScale: number, costs: BranchConfig["costs"]): BranchConfig {
  const A = ASSUMPTIONS;
  const legs = (side: "short" | "long", leverage: number, scale: number) => [
    ...Object.entries(A.weights).map(([coin, w]) => ({ coin, weightPct: +(w * 100 * scale).toFixed(4), side, leverage })),
    { coin: "USDC", weightPct: +((1 - scale) * 100).toFixed(4) },
  ];
  return {
    description,
    startDate: "2025-01-02",
    endDate: A.end,
    initialCapitalUsd: A.capitalUsd,
    allocations: legs("short", A.base.short, shortScale),
    rebalance: "none",
    costs,
    schedule: [
      { date: "2025-04-01", allocations: legs("long", A.base.long, longScale), note: "cover shorts, flip long" },
      { date: "2025-07-31", allocations: legs("long", A.base.long, (longScale * 2) / 3), note: "take a third off" },
      { date: "2025-08-31", allocations: legs("long", A.base.long, longScale / 3), note: "take another third off" },
      { date: "2025-09-30", allocations: [{ coin: "USDC", weightPct: 100 }], note: "flat" },
    ],
    rollingWindowDays: 0,
  } as BranchConfig;
}

function main() {
  const { series, okx } = load();
  const A = ASSUMPTIONS;
  const coins = Object.keys(A.weights);
  mkdirSync(join(OUT, "charts"), { recursive: true });

  // Data checks: coverage and the gap to a second venue.
  const dataNotes: string[] = [];
  for (const c of coins) {
    const rows = series[c]!.filter((b) => b.date >= A.start && b.date <= A.end);
    const diffs = rows.filter((b) => okx[c]?.has(b.date)).map((b) => Math.abs(b.c / okx[c]!.get(b.date)! - 1) * 1e4).sort((a, b) => a - b);
    const med = diffs.length ? diffs[Math.floor(diffs.length / 2)]! : NaN;
    dataNotes.push(
      `${c}: ${rows.length} days ${rows[0]?.date} to ${rows.at(-1)?.date}` +
        (diffs.length ? `; close vs OKX spot: median ${med.toFixed(1)} bp, max ${diffs.at(-1)!.toFixed(0)} bp` : "; no OKX series (checked against CoinGecko on sample dates)"),
    );
  }

  // Every variant.
  const timings: Timing[] = ["calendar", "ladder", "ideal"];
  const modes: MarginMode[] = ["isolated", "cross"];
  const rows: ReturnType<typeof variantRow>[] = [];
  const results = new Map<string, FlipResult>();
  for (const t of timings)
    for (const m of modes)
      for (const s of A.shortLevs)
        for (const l of A.longLevs) {
          const name = `${t}-${m}-s${s}x-l${l}x`;
          const r = runFlip(config(t, m, s, l, series), series);
          results.set(name, r);
          rows.push(variantRow(name, t, m, s, l, r));
        }
  writeFileSync(join(OUT, "variants.csv"), toCsv(rows));

  const base = (t: Timing, m: MarginMode) => results.get(`${t}-${m}-s${A.base.short}x-l${A.base.long}x`)!;
  const baseIso = base("calendar", "isolated");
  const baseCross = base("calendar", "cross");

  // Per-leg tables for the base cases.
  const legRows = (r: FlipResult, label: string) =>
    r.legs.map((l) => ({
      variant: label, coin: l.coin, phase: l.phase, avgEntry: +l.avgEntry.toPrecision(6), avgExit: +l.avgExit.toPrecision(6),
      peakNotional: Math.round(l.peakNotional), postedMargin: Math.round(l.postedMargin), liquidationProofMargin: Math.round(l.liquidationProofMargin),
      pricePnl: Math.round(l.pricePnl), feesUsd: Math.round(l.feesUsd), slippageUsd: Math.round(l.slippageUsd), fundingUsd: Math.round(l.fundingUsd),
      liquidationUsd: Math.round(l.liquidationUsd), netPnl: Math.round(l.netPnl), maeUsd: Math.round(l.maeUsd), maeDate: l.maeDate,
      minDistToLiqPct: Number.isFinite(l.minDistToLiqPct) ? +l.minDistToLiqPct.toFixed(2) : null, minDistDate: l.minDistDate, liquidated: l.liquidated ?? "",
    }));
  const legTable = [
    ...legRows(baseIso, "calendar-isolated-s2x-l3x"),
    ...legRows(baseCross, "calendar-cross-s2x-l3x"),
    ...legRows(base("ladder", "isolated"), "ladder-isolated-s2x-l3x"),
    ...legRows(base("ideal", "isolated"), "ideal-isolated-s2x-l3x"),
  ];
  writeFileSync(join(OUT, "legs.csv"), toCsv(legTable));
  for (const [r, label] of [[baseIso, "calendar-isolated-s2x-l3x"], [baseCross, "calendar-cross-s2x-l3x"]] as const) {
    writeFileSync(
      join(OUT, `daily-${label}.csv`),
      toCsv(
        r.days.map((d) => ({
          date: d.date, equity: Math.round(d.equity), equityWorst: Math.round(d.equityWorst), grossNotional: Math.round(d.grossNotional),
          marginUsePct: +d.marginUsePct.toFixed(2), maintPct: Number.isFinite(d.maintPct) ? +d.maintPct.toFixed(2) : "inf",
          distToLiqPct: d.distToLiqPct === null ? "" : +d.distToLiqPct.toFixed(2),
          ...Object.fromEntries(coins.map((c) => [`dist_${c}`, d.perCoinDistPct[c] === undefined ? "" : +d.perCoinDistPct[c]!.toFixed(2)])),
        })),
      ),
    );
  }

  // Tradespace branches: the same plan in the Branches page's thin model, replayed here on the same bars.
  const { calendar, hindsight, fundingAprPct } = branchConfigs(series);
  const daily: Record<string, DailyClose[]> = {};
  for (const c of coins) daily[c] = series[c]!.map((b) => ({ ts: Date.parse(b.date), c: b.c, l: b.l, h: b.h }));
  const branchOut: Record<string, unknown> = {};
  for (const [name, cfg] of [["calendar", calendar], ["hindsight", hindsight]] as const) {
    const parsed = parseBranchConfig(JSON.parse(JSON.stringify(cfg)));
    if (!parsed.ok) throw new Error(`branch ${name}: ${parsed.error}`);
    writeFileSync(join(OUT, `branch-${name}.json`), JSON.stringify(parsed.config, null, 2) + "\n");
    const r = simulate(parsed.config, daily);
    branchOut[name] = { finalValue: Math.round(r.stats.finalValue), maxDrawdownPct: +r.stats.maxDrawdownPct.toFixed(2), moves: r.moves, feesUsd: Math.round(r.stats.feesUsd), fundingUsd: Math.round(r.stats.fundingUsd) };
  }

  // Benchmarks.
  const hold = holdCurve(series, A.weights, A.capitalUsd, A.start, A.end, A.takerBps);
  const holdFinal = hold.at(-1)!.equity;
  let hp = 0, hdd = 0;
  for (const h of hold) {
    hp = Math.max(hp, h.equity);
    hdd = Math.max(hdd, 1 - h.equity / hp);
  }

  const summary = {
    generatedFrom: "backtest/data/daily_2025.csv",
    assumptions: A,
    dataNotes,
    holdSpot: { finalEquity: Math.round(holdFinal), returnPct: +((holdFinal / A.capitalUsd - 1) * 100).toFixed(2), maxDdPct: +(hdd * 100).toFixed(2) },
    tradespaceBranches: { fundingAprPct, ...branchOut },
    variants: rows,
  };
  writeFileSync(join(OUT, "results.json"), JSON.stringify(summary, null, 2) + "\n");

  // Charts.
  const dates = baseIso.days.map((d) => d.date);
  const bands = [
    { from: A.calendar.shortOpen[0]!, to: A.calendar.shortClose.at(-1)!, color: "#cf222e", label: "shorts" },
    { from: A.calendar.longOpen[0]!, to: A.calendar.longClose.at(-1)!, color: "#1a7f37", label: "longs" },
  ];
  const eq = (r: FlipResult) => r.days.map((d) => d.equity / 1e6);
  const m$ = (v: number) => `$${v.toFixed(1)}M`;
  writeFileSync(
    join(OUT, "charts/equity.svg"),
    lineChart({
      title: "Equity, $2.5M start (calendar timing unless named)",
      dates,
      bands,
      yFormat: m$,
      series: [
        { name: "Base 2x/3x isolated", color: "#0969da", values: eq(baseIso), width: 2.4 },
        { name: "Base 2x/3x cross", color: "#8250df", values: eq(baseCross), dash: "6 4" },
        { name: "Ladder longs 2x/3x", color: "#bf8700", values: eq(base("ladder", "isolated")) },
        { name: "3x/5x isolated", color: "#cf222e", values: eq(results.get("calendar-isolated-s3x-l5x")!) },
        { name: "Hindsight 2x/3x", color: "#6e7781", values: eq(base("ideal", "isolated")), dash: "2 3" },
        { name: "Spot hold", color: "#1a7f37", values: hold.map((h) => h.equity / 1e6), dash: "4 3" },
      ],
    }),
  );
  const ddSeries = (r: FlipResult, worst: boolean) => {
    let p = 0;
    return r.days.map((d) => {
      p = Math.max(p, d.equity);
      return -((p - (worst ? d.equityWorst : d.equity)) / p) * 100;
    });
  };
  writeFileSync(
    join(OUT, "charts/drawdown.svg"),
    lineChart({
      title: "Drawdown from the running high, % (intrabar = every leg at its worst wick that day)",
      dates,
      bands,
      yFormat: (v) => `${v.toFixed(0)}%`,
      series: [
        { name: "Base isolated, close", color: "#0969da", values: ddSeries(baseIso, false), width: 2.2 },
        { name: "Base isolated, intrabar", color: "#0969da", values: ddSeries(baseIso, true), dash: "3 3" },
        { name: "3x/5x isolated, intrabar", color: "#cf222e", values: ddSeries(results.get("calendar-isolated-s3x-l5x")!, true), dash: "3 3" },
      ],
    }),
  );
  writeFileSync(
    join(OUT, "charts/margin.svg"),
    lineChart({
      title: "Margin pressure, base 2x/3x: initial margin in use and maintenance over worst-wick equity, % of equity",
      dates,
      bands,
      yFormat: (v) => `${v.toFixed(0)}%`,
      hlines: [{ y: 100, color: "#cf222e", label: "100% of equity: red line here = liquidation; purple above it = no free collateral" }],
      series: [
        { name: "Margin in use, cross", color: "#8250df", values: baseCross.days.map((d) => (d.grossNotional ? d.marginUsePct : null)), width: 2.2 },
        { name: "Maintenance / worst equity, cross", color: "#cf222e", values: baseCross.days.map((d) => (d.grossNotional && Number.isFinite(d.maintPct) ? d.maintPct : null)) },
        { name: "Margin in use, 3x/5x cross", color: "#bf8700", values: results.get("calendar-cross-s3x-l5x")!.days.map((d) => (d.grossNotional ? d.marginUsePct : null)), dash: "5 3" },
      ],
    }),
  );
  const colors: Record<string, string> = { BTC: "#bf8700", ETH: "#0969da", SOL: "#8250df", HYPE: "#1a7f37" };
  writeFileSync(
    join(OUT, "charts/liq-distance.svg"),
    lineChart({
      title: "Distance to liquidation at the close, isolated base 2x/3x, % of price",
      dates,
      bands,
      yMin: 0,
      yFormat: (v) => `${v.toFixed(0)}%`,
      series: coins.map((c) => ({ name: c, color: colors[c]!, values: baseIso.days.map((d) => d.perCoinDistPct[c] ?? null) })),
    }),
  );
  writeFileSync(
    join(OUT, "charts/prices.svg"),
    lineChart({
      title: "Prices rebased to 100 on Jan 1, 2025 (Hyperliquid perps)",
      dates,
      bands,
      yFormat: (v) => v.toFixed(0),
      series: coins.map((c) => {
        const rows = series[c]!.filter((b) => b.date >= A.start && b.date <= A.end);
        return { name: c, color: colors[c]!, values: rows.map((b) => (b.c / rows[0]!.c) * 100) };
      }),
    }),
  );

  // RESULTS.md: every variant in one table, regenerated on each run.
  const md: string[] = [
    "# 2025 flip: every variant",
    "",
    "Generated by `bun run backtest:flip` from `backtest/data/daily_2025.csv`. Leverage is short x / long x. DD = drawdown from the running high; intrabar marks every leg at its worst wick of the day. Liq distance = how far prices could still move against the book at the worst moment (cross: all legs together; isolated: the nearest leg).",
    "",
    "| Variant | Final | P&L | Short legs | Long legs | Max DD close | Max DD intrabar | Worst liq distance | Peak margin use | Funding paid | Liquidations |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
    ...rows.map(
      (v) =>
        `| ${v.timing} ${v.margin} ${v.shortLev}x/${v.longLev}x | ${usdM(v.finalEquity)} | ${usdM(v.pnlUsd)} (${pct(v.returnPct, 0)}) | ${usdM(v.shortLegPnl)} | ${usdM(v.longLegPnl)} | ${pct(v.maxDdClosePct)} | ${pct(v.maxDdIntrabarPct)} | ${pct(v.distToLiqPct)} (${v.worstMarginDate}) | ${pct(v.peakMarginUsePct, 0)} | ${usd(v.fundingUsd)} | ${v.liquidations || "none"} |`,
    ),
    "",
    `Spot hold at the same weights: ${usdM(holdFinal)} (${pct((holdFinal / A.capitalUsd - 1) * 100)}), max drawdown ${pct(hdd * 100)}. USDC: $2.50M.`,
    "",
  ];
  writeFileSync(join(OUT, "RESULTS.md"), md.join("\n"));

  // Margin capped at 50% (the user's ask, Dec 1): each phase posts at most half the collateral. Two readings:
  // "fixed" = $1.25M of margin per phase, half the starting $2.5M, never compounded; "pct" = half the equity
  // at each phase's first entry, so the long phase grows with the short phase's profit.
  const caps: { id: string; label: string; cap: Partial<FlipConfig> }[] = [
    { id: "full", label: "No cap (base)", cap: {} },
    { id: "fixed50", label: "Cap: $1.25M margin per phase", cap: { marginBudgetUsd: A.capitalUsd * 0.5 } },
    { id: "pct50", label: "Cap: 50% of equity at each phase start", cap: { marginBudgetPct: 0.5 } },
    { id: "hard50", label: "Cap: $1.25M per phase, trimmed to stay under $1.25M at marks", cap: { marginBudgetUsd: A.capitalUsd * 0.5, marginCeilingUsd: A.capitalUsd * 0.5 } },
  ];
  const capRows: Record<string, unknown>[] = [];
  const capResults = new Map<string, FlipResult>();
  for (const t of ["calendar", "ladder"] as Timing[])
    for (const m of modes)
      for (const c of caps) {
        const name = `${t}-${m}-s${A.base.short}x-l${A.base.long}x-${c.id}`;
        const r = runFlip(config(t, m, A.base.short, A.base.long, series, c.cap), series);
        capResults.set(name, r);
        // Initial margin at the day's marks as a share of the starting $2.5M, and of current equity.
        const imUsd = r.days.map((d) => (d.marginUsePct / 100) * d.equity);
        const peakIm = Math.max(...imUsd);
        const peakImDay = r.days[imUsd.indexOf(peakIm)]!.date;
        capRows.push({
          ...variantRow(name, t, m, A.base.short, A.base.long, r),
          cap: c.label,
          peakImUsd: Math.round(peakIm),
          peakImOfStartPct: +((peakIm / A.capitalUsd) * 100).toFixed(1),
          peakImDate: peakImDay,
          trimmedNotionalUsd: Math.round(r.trimmedNotionalUsd),
        });
      }
  writeFileSync(join(OUT, "variants-margin-cap.csv"), toCsv(capRows));
  const recCap = capResults.get(`ladder-cross-s${A.base.short}x-l${A.base.long}x-fixed50`)!;
  writeFileSync(join(OUT, "legs-margin-cap.csv"), toCsv([
    ...legRows(recCap, "ladder-cross-s2x-l3x-fixed50"),
    ...legRows(capResults.get(`ladder-cross-s${A.base.short}x-l${A.base.long}x-pct50`)!, "ladder-cross-s2x-l3x-pct50"),
    ...legRows(capResults.get(`ladder-cross-s${A.base.short}x-l${A.base.long}x-hard50`)!, "ladder-cross-s2x-l3x-hard50"),
    ...legRows(capResults.get(`ladder-isolated-s${A.base.short}x-l${A.base.long}x-fixed50`)!, "ladder-isolated-s2x-l3x-fixed50"),
  ]));
  const capMd = [
    "# 2025 flip: margin capped at 50%",
    "",
    "Shorts 2x, longs 3x. `fixed` posts $1.25M of margin per phase (half the starting $2.5M). `pct` posts half the equity at each phase's first entry. `trimmed` posts $1.25M and sells or covers every leg pro rata at the close whenever initial margin at marks goes above $1.25M. Peak IM = initial margin at the day's marks, as a share of the starting $2.5M.",
    "",
    "| Variant | Final | P&L | Short legs | Long legs | Max DD close | Max DD intrabar | Worst liq distance | Peak IM ($, % of $2.5M) | Funding paid | Liquidations |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
    ...capRows.map((v: any) =>
      `| ${v.timing} ${v.margin}, ${v.cap} | ${usdM(v.finalEquity)} | ${usdM(v.pnlUsd)} (${pct(v.returnPct, 0)}) | ${usdM(v.shortLegPnl)} | ${usdM(v.longLegPnl)} | ${pct(v.maxDdClosePct)} | ${pct(v.maxDdIntrabarPct)} | ${pct(v.distToLiqPct)} (${v.worstMarginDate}) | ${usdM(v.peakImUsd)}, ${pct(v.peakImOfStartPct, 0)} (${v.peakImDate}) | ${usd(v.fundingUsd)} | ${v.liquidations || "none"} |`),
    "",
  ];
  writeFileSync(join(OUT, "RESULTS-margin-cap.md"), capMd.join("\n"));
  const capDates = recCap.days.map((d) => d.date);
  const ddOf = (r: FlipResult) => {
    let pk = 0;
    return r.days.map((d) => {
      pk = Math.max(pk, d.equity);
      return -((pk - d.equityWorst) / pk) * 100;
    });
  };
  writeFileSync(join(OUT, "charts/margin-cap-equity.svg"), lineChart({
    title: "Equity: 50% margin cap vs full collateral (cross, 2x shorts, laddered 3x longs)",
    dates: capDates, bands, yFormat: m$,
    series: [
      { name: "Full collateral", color: "#6e7781", values: eq(capResults.get("ladder-cross-s2x-l3x-full")!), dash: "4 3" },
      { name: "Cap $1.25M per phase", color: "#0969da", values: eq(recCap), width: 2.4 },
      { name: "Cap 50% of phase equity", color: "#8250df", values: eq(capResults.get("ladder-cross-s2x-l3x-pct50")!) },
      { name: "Cap $1.25M, trimmed", color: "#bf8700", values: eq(capResults.get("ladder-cross-s2x-l3x-hard50")!), dash: "6 3" },
      { name: "Spot hold", color: "#1a7f37", values: hold.map((h) => h.equity / 1e6), dash: "2 3" },
    ],
  }));
  writeFileSync(join(OUT, "charts/margin-cap-risk.svg"), lineChart({
    title: "Cap $1.25M per phase: intrabar drawdown and initial margin at marks as % of the starting $2.5M",
    dates: capDates, bands, yFormat: (v) => `${v.toFixed(0)}%`,
    hlines: [{ y: 50, color: "#bf8700", label: "50% of starting collateral" }],
    series: [
      { name: "Initial margin at marks, % of $2.5M", color: "#bf8700", values: recCap.days.map((d) => (d.grossNotional ? (d.marginUsePct * d.equity) / A.capitalUsd : null)), width: 2.2 },
      { name: "Intrabar drawdown, capped", color: "#0969da", values: ddOf(recCap) },
      { name: "Intrabar drawdown, full collateral", color: "#6e7781", values: ddOf(capResults.get("ladder-cross-s2x-l3x-full")!), dash: "4 3" },
    ],
  }));
  for (const v of capRows as any[]) console.log(`${(v.name as string).padEnd(40)} final ${usdM(v.finalEquity)} ddC ${pct(v.maxDdClosePct)} ddI ${pct(v.maxDdIntrabarPct)} liq ${pct(v.distToLiqPct)} ${v.worstMarginDate} peakIM ${usdM(v.peakImUsd)} (${pct(v.peakImOfStartPct,0)}) ${v.peakImDate} short ${usdM(v.shortLegPnl)} long ${usdM(v.longLegPnl)} fund ${usd(v.fundingUsd)} liqs ${v.liquidations || "none"} trimmed ${usdM(v.trimmedNotionalUsd)}`);

  // The two scenarios the user called most likely (Dec 1): fixed $1.25M per phase, and half of equity per phase.
  const capBranches: Record<string, unknown> = {};
  {
    const fixedRun = capResults.get(`calendar-cross-s${A.base.short}x-l${A.base.long}x-fixed50`)!;
    const eqMar31 = fixedRun.days.find((d) => d.date === A.calendar.shortClose[0])!.equity;
    const fixedLongScale = (A.capitalUsd * 0.5) / eqMar31;
    const cfgs: [string, BranchConfig][] = [
      ["cap-fixed", capBranch(
        `2025 flip with half the starting $2.5M as margin: shorts 2x on $1.25M from Jan 2, longs 3x on $1.25M from Apr 1 (${(fixedLongScale * 100).toFixed(1)}% of the book, the full model's Mar 31 equity), thirds off Jul 31 and Aug 31, flat Sep 30. The rest sits in USDC.`,
        0.5, fixedLongScale, calendar.costs)],
      ["cap-half-equity", capBranch(
        "2025 flip with half the equity as margin at each phase start: shorts 2x on 50% from Jan 2, longs 3x on 50% from Apr 1, thirds off Jul 31 and Aug 31, flat Sep 30. The rest sits in USDC.",
        0.5, 0.5, calendar.costs)],
    ];
    for (const [name, cfg] of cfgs) {
      const parsed = parseBranchConfig(JSON.parse(JSON.stringify(cfg)));
      if (!parsed.ok) throw new Error(`branch ${name}: ${parsed.error}`);
      writeFileSync(join(OUT, `branch-${name}.json`), JSON.stringify(parsed.config, null, 2) + "\n");
      const r = simulate(parsed.config, daily);
      capBranches[name] = { finalValue: Math.round(r.stats.finalValue), maxDrawdownPct: +r.stats.maxDrawdownPct.toFixed(2), longScale: name === "cap-fixed" ? +fixedLongScale.toFixed(4) : 0.5, feesUsd: Math.round(r.stats.feesUsd), fundingUsd: Math.round(r.stats.fundingUsd) };
    }
    writeFileSync(join(OUT, "results-cap-branches.json"), JSON.stringify(capBranches, null, 2) + "\n");
    console.log("cap branches:", JSON.stringify(capBranches));
  }

  // Console digest.
  const p = (r: FlipResult, label: string) =>
    console.log(
      `${label.padEnd(34)} final ${usdM(r.finalEquity)}  pnl ${usdM(r.pnlUsd)} (${pct(r.returnPct)})  ddClose ${pct(r.maxDrawdownPct)}  ddIntrabar ${pct(r.maxDrawdownIntrabarPct)}  ` +
        `worst liq dist ${pct(r.worstMargin.distToLiqPct)} on ${r.worstMargin.date}  peak IM ${pct(r.peakMarginUse.marginUsePct)}  liqs ${r.liquidations.length}`,
    );
  for (const t of timings) for (const m of modes) p(base(t, m), `${t} ${m} 2x/3x`);
  for (const s of A.shortLevs) for (const l of A.longLevs) p(results.get(`calendar-isolated-s${s}x-l${l}x`)!, `calendar isolated ${s}x/${l}x`);
  console.log(`spot hold: ${usdM(holdFinal)} (${pct((holdFinal / A.capitalUsd - 1) * 100)}), max dd ${pct(hdd * 100)}`);
  console.log("branches:", JSON.stringify(branchOut));
  console.log(dataNotes.join("\n"));
}

if (import.meta.main) main();
