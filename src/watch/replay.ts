// Watch-trigger replay (docs/radar-watch.md "Replay and fire rates"). Replays the watch's own tick over Hyperliquid
// candles and funding history: every step builds the same CoinRaw the live collect builds (closed bars, funding
// history, the mark at the bar's close) and calls the real `tick` (measure.ts, triggers.ts: the same thresholds, z
// baselines, residual gate and per-key cooldowns), so a change to a trigger shows up here with no second copy to keep
// in step. test/watch-replay.test.ts holds the parity. Pure: the data comes in, the events and the report go out; the
// fetching is replay-cli.ts.
//
// What it cannot replay: anything reading OI (oi_drop, crowded_asymmetry: HL has no OI history), CEX funding
// (funding_spread), liquidations (liq_burst) and the zone-bound kinds (edge, sweeps, line_close: zones.json is the
// owner's current view, not history). Move, funding_extreme and level_sweep events are all that fire, and the report
// says so rather than showing a zero.
import { clusterStats, dayBucket, type ClusterStats } from "../stats.ts";
import type { Bar } from "../types.ts";
import { defaultConfig, type RadarConfig } from "./config.ts";
import { tick } from "./run.ts";
import { emptyWatchState, type CoinRaw, type RadarEvent, type Severity } from "./types.ts";

const M = 60_000;
const H = 60 * M;
const D = 24 * H;
const WEEK = 7 * D;
/** The watch ticks this long after each 5-minute boundary (src/watch-cli.ts OFFSET_MS), so the bar that just closed is in. */
const OFFSET_MS = 20_000;
/** What the live collect hands a tick: 72h of 15m bars, 45 days of 1h bars, 7 days of hourly funding. */
const WINDOW = { m15: 72 * H, h1: 45 * D, funding: 7 * D } as const;
export const HORIZONS_H = [4, 24, 72] as const;
/** Kinds the replay cannot evaluate, with why: shown in the report so a missing row is never read as a quiet kind. */
export const NOT_REPLAYED: Array<{ kinds: string; why: string }> = [
  { kinds: "oi_drop, crowded_asymmetry", why: "HL has no OI history" },
  { kinds: "funding_spread, liq_burst", why: "need CEX funding and OKX liquidations, which have no history here" },
  { kinds: "edge, sweep_a/b/c/abc, line_close", why: "zones and lines in radar/zones.json are today's view, not history" },
  { kinds: "narrative_crowded", why: "needs narratives, long/short and funding agreement as of then" },
];

export type CoinSeries = { coin: string; bars1h: Bar[]; bars15m: Bar[]; /** Hourly HL funding rows, oldest first. */ funding: Array<{ t: number; r: number }> };
export type ReplayEvent = RadarEvent & { /** Tick time, ms. */ at: number; mark: number };
export type ReplayOptions = {
  config?: RadarConfig;
  /** Each coin's market (assets.ts marketsOf); a coin left out is read against BTC. */
  factors?: Record<string, string | null>;
  /** Coins read by US session (assets.ts sessionCoins). */
  session?: string[];
  from: number;
  to: number;
  stepMs?: number;
};
export type ReplayRun = { events: ReplayEvent[]; ticks: number; from: number; to: number };

/** Index of the first element with key > x (keys ascending). */
function upper<T>(xs: T[], key: (x: T) => number, x: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(xs[mid]!) <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The coin's raw at `now`, as the live collect would hand it a tick at that moment: only bars closed by `now`, in the
 * live windows, the mark at the last close and the funding rate in force. Null before the coin has a bar. */
export function rawAt(s: CoinSeries, now: number): CoinRaw | null {
  const c15 = upper(s.bars15m, (b) => b.t + 15 * M, now);
  const c1h = upper(s.bars1h, (b) => b.t + H, now);
  const bars15m = s.bars15m.slice(Math.max(0, upper(s.bars15m, (b) => b.t, now - WINDOW.m15 - 15 * M)), c15);
  const bars1h = s.bars1h.slice(Math.max(0, upper(s.bars1h, (b) => b.t, now - WINDOW.h1 - H)), c1h);
  const l15 = bars15m.at(-1);
  const l1h = bars1h.at(-1);
  if (!l15 && !l1h) return null;
  const mark = l15 && (!l1h || l15.t + 15 * M >= l1h.t + H) ? l15.c : l1h!.c;
  const f1 = upper(s.funding, (f) => f.t, now);
  const hist = s.funding.slice(Math.max(0, upper(s.funding, (f) => f.t, now - WINDOW.funding)), f1).map((f) => f.r);
  return {
    coin: s.coin,
    mark,
    hlOi: 0,
    hlFundingHourly: s.funding[f1 - 1]?.r ?? 0,
    bars15m,
    bars1h,
    funding: { binance: null, bybit: null, okx: null },
    cexOi: null,
    cexOi1h: null,
    fundingHist: hist,
    longShort: { binanceAccounts: null, binanceTop: null, bybitAccounts: null },
    taker: null,
    liq: null,
  };
}

/** Tick times: every 15 minutes where 15m bars exist (nothing the triggers read changes between bar closes), hourly
 * before that, each OFFSET_MS after the bar's close. */
export function tickTimes(from: number, to: number, first15: number | null, stepMs?: number): number[] {
  const out: number[] = [];
  for (let b = Math.ceil(from / H) * H; b + OFFSET_MS <= to; b += stepMs ?? (first15 != null && b >= first15 ? 15 * M : H)) out.push(b + OFFSET_MS);
  return out;
}

/** Replay the watch tick over the series. Zones, lines and narratives are empty; the rest is the live tick. */
export function replayWatch(series: CoinSeries[], opts: ReplayOptions): ReplayRun {
  const cfg = opts.config ?? defaultConfig();
  const first15 = series.reduce<number | null>((m, s) => (s.bars15m.length && (m == null || s.bars15m[0]!.t < m) ? s.bars15m[0]!.t : m), null);
  const times = tickTimes(opts.from, opts.to, first15, opts.stepMs);
  let state = emptyWatchState();
  const events: ReplayEvent[] = [];
  for (const now of times) {
    const raws = series.flatMap((s) => rawAt(s, now) ?? []);
    const t = tick(raws, { zones: [], lines: [] }, state, now, { config: cfg, ...(opts.factors ? { factors: opts.factors } : {}), ...(opts.session ? { session: opts.session } : {}) });
    state = t.state;
    for (const e of t.events) events.push({ ...e, at: now, mark: t.coins[e.coin]!.mark });
  }
  return { events, ticks: times.length, from: opts.from, to: opts.to };
}

// ---------- forward returns ----------

/** The event's own direction: +1 up, -1 down, 0 when it has none. A move goes the way the bar went; a funding extreme
 * the way the crowd paying it is positioned (side = who pays); a level sweep the way the reclaim points. */
export function eventDirection(e: RadarEvent): 1 | -1 | 0 {
  if (e.kind === "move_2sigma") {
    const z = Number((e.facts as { z?: unknown }).z);
    return z > 0 ? 1 : z < 0 ? -1 : 0;
  }
  return e.side === "long" ? 1 : e.side === "short" ? -1 : 0;
}

/** Close of the last bar (15m where there are any, else 1h) that closed by `at`; null when it is more than an hour
 * stale (a gap) or `at` is past the data. */
export function priceAt(s: CoinSeries, at: number): number | null {
  for (const [bars, span] of [[s.bars15m, 15 * M], [s.bars1h, H]] as const) {
    const i = upper(bars, (b) => b.t + span, at) - 1;
    const b = bars[i];
    if (b && at - (b.t + span) < H) return b.c;
  }
  return null;
}

export type Forward = { e: ReplayEvent; /** Gross % return riding the event, per horizon; null when the data ends first. */ ride: Array<number | null> };

/** Gross returns of riding each event at the horizons. No fees, no funding paid. */
export function forwards(events: ReplayEvent[], series: CoinSeries[]): Forward[] {
  const by = new Map(series.map((s) => [s.coin, s]));
  return events.map((e) => {
    const s = by.get(e.coin);
    const dir = eventDirection(e);
    return { e, ride: HORIZONS_H.map((h) => {
      if (!s || dir === 0 || !(e.mark > 0)) return null;
      const end = Math.max(s.bars1h.at(-1) ? s.bars1h.at(-1)!.t + H : 0, s.bars15m.at(-1) ? s.bars15m.at(-1)!.t + 15 * M : 0);
      if (e.at + h * H > end) return null;
      const px = priceAt(s, e.at + h * H);
      return px == null ? null : dir * (px / e.mark - 1) * 100;
    }) };
  });
}

// ---------- summary ----------

export type Group = { kind: string; severity: Severity | "all"; n: number; perWeek: number; ride: Array<ClusterStats>; fade: Array<ClusterStats> };
export type ReplaySummary = {
  from: number;
  to: number;
  days: number;
  ticks: number;
  coins: string[];
  groups: Group[];
  busiest: Array<{ kind: string; coins: Array<{ coin: string; n: number }> }>;
  total: { n: number; perWeek: number };
};

const SEV: Severity[] = ["high", "medium", "low"];

function groupOf(fs: Forward[], kind: string, severity: Severity | "all", weeks: number): Group {
  const stats = (sign: 1 | -1) => HORIZONS_H.map((_, i) => clusterStats(fs.flatMap((f) => (f.ride[i] == null ? [] : [{ x: sign * f.ride[i]!, bucket: dayBucket(f.e.at) }]))));
  return { kind, severity, n: fs.length, perWeek: fs.length / weeks, ride: stats(1), fade: stats(-1) };
}

export function summarize(run: ReplayRun, series: CoinSeries[]): ReplaySummary {
  const days = (run.to - run.from) / D;
  const weeks = Math.max(days / 7, 1e-9);
  const fs = forwards(run.events, series);
  const kinds = [...new Set(run.events.map((e) => e.kind))].sort();
  const groups: Group[] = [];
  for (const kind of kinds) {
    const ks = fs.filter((f) => f.e.kind === kind);
    groups.push(groupOf(ks, kind, "all", weeks));
    for (const sev of SEV) {
      const g = ks.filter((f) => f.e.severity === sev);
      if (g.length) groups.push(groupOf(g, kind, sev, weeks));
    }
  }
  const busiest: ReplaySummary["busiest"] = kinds.map((kind) => {
    const n = new Map<string, number>();
    for (const e of run.events) if (e.kind === kind) n.set(e.coin, (n.get(e.coin) ?? 0) + 1);
    return { kind, coins: [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([coin, c]) => ({ coin, n: c })) };
  });
  const all = new Map<string, number>();
  for (const e of run.events) all.set(e.coin, (all.get(e.coin) ?? 0) + 1);
  busiest.unshift({ kind: "all", coins: [...all.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([coin, n]) => ({ coin, n })) });
  return { from: run.from, to: run.to, days, ticks: run.ticks, coins: series.map((s) => s.coin), groups, busiest, total: { n: run.events.length, perWeek: run.events.length / weeks } };
}

const f1 = (x: number) => (Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(2));
const cell = (s: ClusterStats) => (s.n === 0 ? "-" : `${s.mean! >= 0 ? "+" : ""}${f1(s.mean!)}% ${s.ci95 ? `[${f1(s.ci95[0])}, ${f1(s.ci95[1])}]` : "[n/a]"} n${s.n}/${s.clusters}d`);

/** The report as plain text (the Actions step summary wraps it in a code fence). Facts only: no verdict. */
export function renderReplay(s: ReplaySummary, note = ""): string {
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  const L: string[] = [];
  L.push(`watch replay ${day(s.from)}..${day(s.to)} (${s.days.toFixed(1)} days, ${s.ticks} ticks, ${s.coins.length} coins: ${s.coins.join(" ")})`);
  if (note) L.push(note);
  L.push(`Not replayed: ${NOT_REPLAYED.map((n) => `${n.kinds} (${n.why})`).join("; ")}.`);
  L.push("");
  L.push(`Events per week: ${s.total.perWeek.toFixed(1)} (${s.total.n} in the span)`);
  L.push(`${"kind".padEnd(18)}${"severity".padEnd(10)}${"events".padStart(7)}${"per week".padStart(10)}`);
  for (const g of s.groups) L.push(`${g.kind.padEnd(18)}${g.severity.padEnd(10)}${String(g.n).padStart(7)}${g.perWeek.toFixed(2).padStart(10)}`);
  L.push("");
  L.push("Busiest coins (events in the span):");
  for (const b of s.busiest) L.push(`  ${b.kind.padEnd(18)}${b.coins.map((c) => `${c.coin} ${c.n}`).join(", ") || "-"}`);
  L.push("");
  L.push("Forward returns, gross % from the mark at the event (no fees or funding). ride = the event's own direction, fade = against it.");
  L.push("Mean of day-cluster means [95% CI over days, n/a under 5 days] n events / days. Overlapping 72h windows are not independent across adjacent days.");
  L.push(`${"kind".padEnd(18)}${"severity".padEnd(10)}${"side".padEnd(6)}${HORIZONS_H.map((h) => `${h}h`.padEnd(34)).join("")}`);
  for (const g of s.groups) {
    for (const [name, stats] of [["ride", g.ride], ["fade", g.fade]] as const) L.push(`${name === "ride" ? g.kind.padEnd(18) : "".padEnd(18)}${name === "ride" ? g.severity.padEnd(10) : "".padEnd(10)}${name.padEnd(6)}${stats.map((c) => cell(c).padEnd(34)).join("")}`);
  }
  L.push("");
  L.push("Thresholds change only by a commit to radar/config.json; this report applies nothing.");
  return L.join("\n");
}
