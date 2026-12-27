// Walk-forward replay: what the scanner's own ideas did next, on 1h candles.
//
// At each scan hour t every coin is seen as the live scan would have seen it (the bars closed before t plus a
// zero-length forming bar at t's open, which is the mark), run through the same computeFeatures, detectSignals,
// coinIdeas (every chart that is on), bestPerChart and selectIdeas, and each fresh idea is then graded on the bars from t on. Pure: candles come in
// as data, nothing is fetched here (src/replay-cli.ts does that).
//
// It reports counts, rates and an interval. It does not say whether a setup has an edge.
import { DEFAULT_CONFIG, type Config } from "./config.ts";
import { computeFeatures } from "./features.ts";
import { chartOf } from "./charts/settings.ts";
import { bestPerChart, coinIdeas, selectIdeas, type State } from "./scan.ts";
import { detectSignals } from "./signals.ts";
import { mean } from "./stats.ts";
import { DAY_VOL } from "./volatility-day.ts";
import { TF_HOURS, type Timeframe } from "./timeframe.ts";
import type { Bar, CoinData, Idea } from "./types.ts";

const H = 3_600_000;
const D = 24 * H;
/** Hyperliquid's funding baseline (0.00125 %/h): funding is held flat here, so no funding signal fires. */
const FLAT_FUNDING = 0.0000125;

export type ReplayParams = {
  /** UTC hours the scan runs at (vercel.json: 13 minutes past 9, 13, 17 and 21; the replay uses the hour's open). */
  scanHoursUtc: number[];
  /** Hourly history each scan sees, as scan.ts HISTORY_DAYS. */
  historyDays: number;
  /** A 1h idea that touched neither stop nor target is closed at the last 1h close inside this many hours; an idea of
   * a slower chart is held that chart's hold_bars (radar/timeframes.json). */
  horizonH: number;
  /** Round-trip fee, percent of notional (Propr: 0.075% a side). */
  feePct: number;
  /** Below this many UTC-day clusters a row is marked insufficient. */
  minClusters: number;
  /** Bootstrap resamples and seed for the interval. */
  bootstrap: number;
  seed: number;
};

export const DEFAULT_REPLAY: ReplayParams = { scanHoursUtc: [9, 13, 17, 21], historyDays: 45, horizonH: 72, feePct: 0.15, minClusters: 30, bootstrap: 2000, seed: 7 };

export type Outcome = { outcome: "target" | "stop" | "time"; hours: number; grossR: number; netR: number };
export type Graded = Outcome & { t: number; idea: Idea };
export type ReplayRun = { t: number; ideas: Idea[] };

export type StatRow = {
  /** The chart (absent in a summary written before ideas were kept by chart: 1h). */
  tf?: Timeframe;
  setup: Idea["setup"];
  side: "all" | Idea["side"];
  n: number;
  /** UTC days with at least one idea: the unit the interval resamples. */
  clusters: number;
  /** Share that touched the target before the stop, inside the horizon. */
  hitRate: number;
  meanRR: number;
  /** 1 / (1 + mean quoted R:R): the hit rate at which the quoted R:R breaks even before fees. */
  breakevenHitRate: number;
  meanNetR: number;
  /** 95% interval of the mean net R, bootstrap over UTC days. */
  ci: [number, number];
  insufficient: boolean;
};

export type ReplaySummary = {
  /** Null: the replay has not been run (src/replay-summary.json as shipped before the first run). */
  generatedAt: string | null;
  window: { from: string; to: string } | null;
  coins: string[];
  scans: number;
  params: (ReplayParams & { minRR: number }) | null;
  rows: StatRow[];
  limits: string[];
};

export const REPLAY_LIMITS = [
  "price-only: funding is held flat and there is no OI or liquidation history, so only price_deviation -> fade_extension (through its 'already off the extreme' branch) and liquidity_sweep -> sweep_reclaim fire; flush_reversion, squeeze_exhaustion and the squeeze-loading setups have no evidence here",
  "no regime weighting and no cycle overlay: every idea keeps weight 1",
  "a fixed coin list, not the day's emerging picks",
  "one window, one sample; 72h outcomes overlap, so UTC-day clusters are not fully independent",
  "entry at the scan hour's open, 1h bars (the stop is taken first when stop and target fall inside one bar), no slippage and no funding paid",
];

/** Closed days a live scan holds (src/volatility-day.ts DAY_VOL.historyDays). */
const LIVE_DAYS = DAY_VOL.historyDays;

/** First index whose bar opens at or after `t`. Bars are sorted by open time. */
function lowerBound(bars: Bar[], t: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (bars[m]!.t < t) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** The coin as a scan at `t` would have read it: bars closed before t within the history window, then a zero-length
 * forming bar at the open of t's bar. Null when there is no bar at t or the history is short. Nothing at or after t is
 * read except that open. */
export function coinDataAt(coin: string, bars: Bar[], t: number, historyDays = DEFAULT_REPLAY.historyDays): CoinData | null {
  const i = lowerBound(bars, t);
  const cur = bars[i];
  if (!cur || cur.t !== t) return null;
  const from = lowerBound(bars, t - historyDays * D);
  // A coin listed mid-window would be scanned on a shorter history; leave it out until the window is full.
  if (i - from < historyDays * 24 * 0.95) return null;
  const mark = cur.o;
  return {
    coin,
    ctx: { coin, mark, oracle: mark, funding: FLAT_FUNDING, oi: 0, dayNtlVlm: 0, prevDayPx: mark, maxLeverage: 0 },
    bars1h: [...bars.slice(from, i), { t, o: mark, h: mark, l: mark, c: mark, v: 0 }],
    fundingHist: Array.from({ length: 168 }, () => FLAT_FUNDING),
    oiHist: null,
    funding: [],
    liq: null,
  };
}

/** One scan at `t` over the coins that have data: the idea list the live scan would report, and the next `sent`. */
export function ideasAt(all: Record<string, Bar[]>, t: number, sent: State["sent"], cfg: Config = DEFAULT_CONFIG, historyDays = DEFAULT_REPLAY.historyDays, days: Record<string, Bar[]> = {}): { ideas: Idea[]; sent: State["sent"]; coins: number } {
  const candidates: Idea[] = [];
  const atrs: Record<string, number> = {};
  const atrKey = (coin: string, tf: Timeframe) => `${coin}:${tf}`;
  let coins = 0;
  for (const [coin, bars] of Object.entries(all)) {
    const d = coinDataAt(coin, bars, t, historyDays);
    if (!d) continue;
    coins++;
    const feats = computeFeatures(d, t);
    atrs[atrKey(coin, "1h")] = feats.atr1h ?? 0;
    const own = (days[coin] ?? []).filter((b) => b.t + D <= t);
    const { ideas, reads } = coinIdeas(coin, feats, detectSignals(feats, cfg, null), { bars1h: d.bars1h, days: own.slice(-LIVE_DAYS) }, t, cfg);
    for (const r of reads) atrs[atrKey(coin, r.tf)] = r.atr;
    candidates.push(...bestPerChart(ideas, cfg));
  }
  const picked = selectIdeas(candidates, (c, tf) => atrs[atrKey(c, tf)] ?? atrs[atrKey(c, "1h")] ?? 0, sent, t, cfg);
  return { ideas: picked.ideas, sent: picked.sent, coins };
}

/** What an idea entered at `t` did on the bars from t on: first touch of stop or target (the stop when one bar holds
 * both), else the close of the last bar inside the horizon. R is in units of the idea's own risk; the fee is a round
 * trip in percent of notional. Null when there is no bar at t. */
export function grade(bars: Bar[], t: number, idea: Pick<Idea, "side" | "entry" | "stop" | "target">, horizonH = DEFAULT_REPLAY.horizonH, feePct = DEFAULT_REPLAY.feePct): Outcome | null {
  const i0 = lowerBound(bars, t);
  if (bars[i0]?.t !== t) return null;
  const long = idea.side === "long";
  const risk = Math.abs(idea.entry - idea.stop);
  if (!(risk > 0)) return null;
  const feeR = ((feePct / 100) * idea.entry) / risk;
  const done = (outcome: Outcome["outcome"], hours: number, grossR: number): Outcome => ({ outcome, hours, grossR, netR: grossR - feeR });
  let last = bars[i0]!;
  for (let k = i0; k < bars.length && bars[k]!.t < t + horizonH * H; k++) {
    const b = bars[k]!;
    last = b;
    const hours = (b.t - t) / H + 1;
    if (long ? b.l <= idea.stop : b.h >= idea.stop) return done("stop", hours, -1);
    if (long ? b.h >= idea.target : b.l <= idea.target) return done("target", hours, Math.abs(idea.target - idea.entry) / risk);
  }
  return done("time", horizonH, ((long ? 1 : -1) * (last.c - idea.entry)) / risk);
}

/** Every scan hour the candles cover, oldest first: each run's idea list, and the fresh ideas graded. A scan hour needs
 * the full horizon after it in every coin it grades, so the last `horizonH` hours of the data are not scanned. */
export function replay(all: Record<string, Bar[]>, opts: { config?: Config; params?: Partial<ReplayParams>; days?: Record<string, Bar[]> } = {}): { runs: ReplayRun[]; graded: Graded[] } {
  const cfg = opts.config ?? DEFAULT_CONFIG;
  const p = { ...DEFAULT_REPLAY, ...opts.params };
  const lists = Object.values(all).filter((b) => b.length);
  const runs: ReplayRun[] = [];
  const graded: Graded[] = [];
  if (!lists.length) return { runs, graded };
  const start = Math.min(...lists.map((b) => b[0]!.t));
  const end = Math.max(...lists.map((b) => b.at(-1)!.t)) - p.horizonH * H;
  let sent: State["sent"] = {};
  for (let t = Math.ceil(start / H) * H; t <= end; t += H) {
    if (!p.scanHoursUtc.includes(new Date(t).getUTCHours())) continue;
    // Coins whose data stops inside the horizon cannot be graded, so they sit this scan out.
    const live = Object.fromEntries(Object.entries(all).filter(([, b]) => b.length && b.at(-1)!.t >= t + (p.horizonH - 1) * H));
    const run = ideasAt(live, t, sent, cfg, p.historyDays, opts.days);
    sent = run.sent;
    if (!run.coins) continue;
    runs.push({ t, ideas: run.ideas });
    for (const idea of run.ideas) {
      if (idea.repeat) continue;
      const tf = chartOf(idea);
      const hold = tf === "1h" ? p.horizonH : (cfg.charts[tf]?.holdBars ?? 0) * TF_HOURS[tf];
      const bars = all[idea.coin]!;
      // Only an idea whose whole hold is in the data: grading the ones that ended early would count the quick ones only.
      if (bars.at(-1)!.t < t + (hold - 1) * H) continue;
      const g = grade(bars, t, idea, hold, p.feePct);
      if (g) graded.push({ t, idea, ...g });
    }
  }
  return { runs, graded };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 95% interval of the mean of `x`, resampling whole UTC days: a market-wide move that fires on eight coins at once is
 * one observation, not eight. */
export function clusterInterval(rows: Array<{ t: number; x: number }>, resamples = DEFAULT_REPLAY.bootstrap, seed = DEFAULT_REPLAY.seed): { clusters: number; lo: number; hi: number } {
  const by = new Map<number, number[]>();
  for (const r of rows) {
    const k = Math.floor(r.t / D);
    by.set(k, [...(by.get(k) ?? []), r.x]);
  }
  const days = [...by.values()];
  if (!days.length) return { clusters: 0, lo: NaN, hi: NaN };
  const rnd = mulberry32(seed);
  const means: number[] = [];
  for (let b = 0; b < resamples; b++) {
    let s = 0;
    let n = 0;
    for (let j = 0; j < days.length; j++) {
      const d = days[Math.floor(rnd() * days.length)]!;
      for (const x of d) s += x;
      n += d.length;
    }
    means.push(s / n);
  }
  means.sort((a, b) => a - b);
  return { clusters: days.length, lo: means[Math.floor(0.025 * resamples)]!, hi: means[Math.min(resamples - 1, Math.ceil(0.975 * resamples) - 1)]! };
}

/** One row per setup and per setup and side, for the graded (fresh) ideas. */
export function summarize(graded: Graded[], params: Partial<ReplayParams> = {}): StatRow[] {
  const p = { ...DEFAULT_REPLAY, ...params };
  const rows: StatRow[] = [];
  const by = [...new Set(graded.map((g) => `${chartOf(g.idea)} ${g.idea.setup}`))].map((k) => k.split(" ") as [Timeframe, Idea["setup"]]);
  for (const [tf, setup] of by.sort((a, b) => TF_HOURS[a[0]] - TF_HOURS[b[0]] || a[1].localeCompare(b[1]))) {
    for (const side of ["all", "long", "short"] as const) {
      const gs = graded.filter((g) => chartOf(g.idea) === tf && g.idea.setup === setup && (side === "all" || g.idea.side === side));
      if (!gs.length) continue;
      const ci = clusterInterval(gs.map((g) => ({ t: g.t, x: g.netR })), p.bootstrap, p.seed);
      const meanRR = mean(gs.map((g) => g.idea.rr));
      rows.push({
        tf,
        setup,
        side,
        n: gs.length,
        clusters: ci.clusters,
        hitRate: gs.filter((g) => g.outcome === "target").length / gs.length,
        meanRR,
        breakevenHitRate: 1 / (1 + meanRR),
        meanNetR: mean(gs.map((g) => g.netR)),
        ci: [ci.lo, ci.hi],
        insufficient: ci.clusters < p.minClusters,
      });
    }
  }
  return rows;
}

const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** Replay the candles and reduce them to the summary that is printed and checked in. */
export function replaySummary(all: Record<string, Bar[]>, opts: { config?: Config; params?: Partial<ReplayParams>; now?: number; days?: Record<string, Bar[]> } = {}): ReplaySummary {
  const cfg = opts.config ?? DEFAULT_CONFIG;
  const params = { ...DEFAULT_REPLAY, ...opts.params };
  const { runs, graded } = replay(all, { config: cfg, params, days: opts.days });
  return {
    generatedAt: new Date(opts.now ?? Date.now()).toISOString(),
    window: runs.length ? { from: day(runs[0]!.t), to: day(runs.at(-1)!.t) } : null,
    coins: Object.keys(all),
    scans: runs.length,
    params: { ...params, minRR: cfg.minRR },
    rows: summarize(graded, params).map((r) => ({ ...r, hitRate: r3(r.hitRate), meanRR: r3(r.meanRR), breakevenHitRate: r3(r.breakevenHitRate), meanNetR: r3(r.meanNetR), ci: [r3(r.ci[0]), r3(r.ci[1])] })),
    limits: REPLAY_LIMITS,
  };
}

const pc = (x: number) => `${Math.round(x * 100)}%`;

export function renderReplay(s: ReplaySummary): string {
  if (!s.generatedAt || !s.params) return "replay: not run";
  const p = s.params;
  const out = [
    `replay · ${s.window ? `${s.window.from} .. ${s.window.to}` : "no scan hour covered"} · ${s.scans} scans · ${s.coins.length} coins (${s.coins.join(", ")})`,
    `scan hours ${p.scanHoursUtc.join("/")} UTC · rank = score × R:R weight (full from ${p.minRR}) · every idea with a reward after its stop · fresh ideas only · exit at stop, target or the end of the hold (1h: ${p.horizonH}h) · fee ${p.feePct}% round trip`,
    "",
    "chart setup            side     n  days   hit  breakeven  mean R:R   net R  95% interval",
  ];
  for (const r of s.rows) {
    out.push(
      [
        (r.tf ?? "1h").padEnd(5),
        r.setup.padEnd(16),
        r.side.padEnd(5),
        String(r.n).padStart(4),
        String(r.clusters).padStart(5),
        pc(r.hitRate).padStart(5),
        pc(r.breakevenHitRate).padStart(10),
        r.meanRR.toFixed(2).padStart(9),
        r.meanNetR.toFixed(2).padStart(7),
        ` [${r.ci[0].toFixed(2)}, ${r.ci[1].toFixed(2)}]${r.insufficient ? `  insufficient: ${r.clusters} day clusters, under ${p.minClusters}` : ""}`,
      ].join(" "),
    );
  }
  if (!s.rows.length) out.push("no idea fired");
  out.push("", "hit = touched the target first. breakeven = 1 / (1 + mean quoted R:R), before fees. The interval resamples UTC days.", "Limits:");
  for (const l of s.limits) out.push(`  - ${l}`);
  return out.join("\n");
}

/** The one-line read for an idea's setup, from a summary: counts and rates, no verdict. */
export function replayLine(setup: Idea["setup"], s: ReplaySummary | null, tf: Timeframe = "1h"): string {
  if (!s?.generatedAt || !s.params) return "replay: not run";
  const r = s.rows.find((x) => x.setup === setup && x.side === "all" && (x.tf ?? "1h") === tf);
  if (!r) return "replay: no evidence (price-only replay, this setup did not fire in it)";
  const clusters = r.insufficient ? `${r.clusters} day clusters (under ${s.params.minClusters})` : `${r.clusters} day clusters`;
  return `replay: n=${r.n}, hit ${pc(r.hitRate)} vs ${pc(r.breakevenHitRate)} breakeven, net ${r.meanNetR.toFixed(2)}R [${r.ci[0].toFixed(2)}, ${r.ci[1].toFixed(2)}], ${clusters}, price-only${s.window ? `, ${s.window.from}..${s.window.to}` : ""}`;
}

/** Fetch each coin's candles through `fetchBars` (injected, so a test needs no network) and replay them. A coin whose
 * fetch fails is left out and named in `failed`. */
export async function runReplay(coins: string[], fetchBars: (coin: string) => Promise<Bar[]>, opts: { config?: Config; params?: Partial<ReplayParams>; now?: number; fetchDays?: (coin: string) => Promise<Bar[]> } = {}): Promise<{ summary: ReplaySummary; failed: Record<string, string> }> {
  const all: Record<string, Bar[]> = {};
  const failed: Record<string, string> = {};
  const days: Record<string, Bar[]> = {};
  for (const coin of coins) {
    try {
      const bars = await fetchBars(coin);
      if (bars.length) all[coin] = bars;
      else failed[coin] = "no candles";
      // Without its days a coin still replays on the 1h and 4h charts.
      if (bars.length && opts.fetchDays) days[coin] = await opts.fetchDays(coin).catch(() => []);
    } catch (e) {
      failed[coin] = e instanceof Error ? e.message : String(e);
    }
  }
  return { summary: replaySummary(all, { ...opts, days }), failed };
}
