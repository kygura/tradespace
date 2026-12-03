// Measuring the session and event windows before anything weighs them (docs/sessions.md). Pure: 1h bars and the
// calendar in, tables out. Each bar's range ((h - l) / o) and USD volume are taken relative to the coin's own median
// over the 168 bars before it, so a calm month and a crash month weigh alike; the 1h return's robust z is read against
// the 720 returns before it (move_2sigma's 1h reading in src/watch/measure.ts, without the residual net of BTC).
// Means carry a 95% interval over UTC-day clusters (stats.ts clusterStats): one day moves every coin at once.
import type { Bar } from "../types.ts";
import { clusterStats, median, zRobust, type ClusterStats } from "../stats.ts";
import type { CalEvent } from "./events.ts";
import { REGION_LABEL, sessionEdges, VENUES, WINDOW, type SessionEdge, type WindowCfg } from "./sessions.ts";

const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Bars of history a bar's relative range and volume are read against, and the 1h z. */
export const BASE_BARS = 168;
export const Z_BARS = 720;
/** |z| at which a 1h bar counts as an outlier: move_2sigma's medium cut (triggers.ts moveZ). */
export const OUTLIER_Z = 3;

export type BarTag = {
  coin: string;
  t: number;
  dow: number;
  hour: number;
  /** Saturday or Sunday, UTC. */
  weekend: boolean;
  /** Edges whose window (WINDOW) overlaps the bar. */
  windows: string[];
  /** Edges whose instant falls inside the bar ([t, t+1h)). */
  edgeIn: string[];
  /** Edges whose instant fell inside the previous bar. */
  edgePrev: string[];
  /** Scheduled releases inside the bar, and inside the previous one. */
  release: string[];
  releasePrev: string[];
  relRange: number;
  relVol: number;
  z: number | null;
};

/** Each bar with its tags; bars without BASE_BARS of history are left out. */
export function tagBars(coin: string, bars: Bar[], events: CalEvent[], w: WindowCfg = WINDOW): BarTag[] {
  if (bars.length <= BASE_BARS) return [];
  const edges = sessionEdges(bars[0]!.t - DAY, bars.at(-1)!.t + 2 * DAY);
  const ranges = bars.map((b) => (b.o > 0 ? (b.h - b.l) / b.o : 0));
  const vols = bars.map((b) => b.v * ((b.h + b.l + b.c) / 3));
  const rets = bars.map((b, i) => (i && bars[i - 1]!.c > 0 ? Math.log(b.c / bars[i - 1]!.c) : 0));
  const inBar = (t: number, x: number) => x >= t && x < t + H;
  const edgeIds = (t: number) => edges.filter((e) => inBar(t, e.t)).map((e) => e.id);
  const relIds = (t: number) => events.filter((e) => inBar(t, e.t)).map((e) => e.kind);
  const out: BarTag[] = [];
  for (let i = BASE_BARS; i < bars.length; i++) {
    const b = bars[i]!;
    const rb = median(ranges.slice(i - BASE_BARS, i));
    const vb = median(vols.slice(i - BASE_BARS, i));
    if (!(rb > 0) || !(vb > 0)) continue;
    const d = new Date(b.t);
    out.push({
      coin,
      t: b.t,
      dow: d.getUTCDay(),
      hour: d.getUTCHours(),
      weekend: d.getUTCDay() === 0 || d.getUTCDay() === 6,
      windows: windowsOverlapping(b.t, edges, w),
      edgeIn: edgeIds(b.t),
      edgePrev: edgeIds(b.t - H),
      release: relIds(b.t),
      releasePrev: relIds(b.t - H),
      relRange: ranges[i]! / rb,
      relVol: vols[i]! / vb,
      z: i >= 31 ? zRobust(rets[i]!, rets.slice(Math.max(1, i - Z_BARS), i), 1e-5, 30) : null,
    });
  }
  return out;
}

function windowsOverlapping(t: number, edges: SessionEdge[], w: WindowCfg): string[] {
  return edges.filter((e) => e.t - w.beforeMin * MIN < t + H && e.t + w.afterMin * MIN > t).map((e) => e.id);
}

export type Cell = { n: number; range: ClusterStats; vol: ClusterStats; outlierPct: number | null };

export function cell(tags: BarTag[]): Cell {
  const cs = (f: (x: BarTag) => number) => clusterStats(tags.map((x) => ({ x: f(x), bucket: Math.floor(x.t / DAY) })));
  const zs = tags.filter((x) => x.z != null);
  return { n: tags.length, range: cs((x) => x.relRange), vol: cs((x) => x.relVol), outlierPct: zs.length ? (100 * zs.filter((x) => Math.abs(x.z!) >= OUTLIER_Z).length) / zs.length : null };
}

/** US daylight time at `t` (America/New_York is behind UTC by 4 hours). */
const usSummer = (t: number) => new Date(t).toLocaleString("en-US", { timeZone: "America/New_York", timeZoneName: "short" }).endsWith("EDT");

export type EdgeRow = { id: string; label: string; utcHours: string; bar: Cell; next: Cell; weekendSameHour: Cell };
export type EventRow = { kind: string; bar: Cell; next: Cell; control: Cell };
export type DstRow = { id: string; label: string; hour: number; summer: { wd: Cell; we: Cell }; winter: { wd: Cell; we: Cell }; did: number | null };
export type SessionsReport = {
  coins: string[];
  from: number;
  to: number;
  window: WindowCfg;
  overview: Array<{ label: string; cell: Cell }>;
  byCoin: Array<{ coin: string; inWindow: Cell; offWindow: Cell; weekend: Cell }>;
  edges: EdgeRow[];
  events: EventRow[];
  dst: DstRow[];
};

const ratio = (a: ClusterStats, b: ClusterStats) => (a.mean != null && b.mean != null && b.mean > 0 ? a.mean / b.mean : null);
export { ratio as cellRatio };

const EDGE_LABEL: Record<string, string> = Object.fromEntries(VENUES.flatMap((v) => (["open", "close"] as const).map((e) => [`${v.id}-${e}`, `${REGION_LABEL[v.region]} ${v.edgeLabel?.[e] ?? e} (${v.name})`])));

/** The tables of docs/sessions.md from the tagged bars of every coin. */
export function sessionsReport(tags: BarTag[], w: WindowCfg = WINDOW): SessionsReport {
  const wd = tags.filter((x) => !x.weekend);
  const quiet = (x: BarTag) => !x.release.length && !x.releasePrev.length;
  const inW = wd.filter((x) => x.windows.length && quiet(x));
  const offW = wd.filter((x) => !x.windows.length && quiet(x));
  const we = tags.filter((x) => x.weekend && !x.windows.length);
  const rel = tags.filter((x) => x.release.length);
  const overview = [
    { label: "weekday, in a session window", cell: cell(inW) },
    { label: "weekday, off every window", cell: cell(offW) },
    { label: "weekend (Sat-Sun UTC, off every window)", cell: cell(we) },
    { label: "release bar (FOMC/CPI/NFP/events.json)", cell: cell(rel) },
    { label: "bar after a release", cell: cell(tags.filter((x) => x.releasePrev.length)) },
  ];
  const coins = [...new Set(tags.map((x) => x.coin))];
  const byCoin = coins.map((coin) => ({ coin, inWindow: cell(inW.filter((x) => x.coin === coin)), offWindow: cell(offW.filter((x) => x.coin === coin)), weekend: cell(we.filter((x) => x.coin === coin)) }));

  const ids = [...new Set(tags.flatMap((x) => x.edgeIn))].sort((a, b) => Object.keys(EDGE_LABEL).indexOf(a) - Object.keys(EDGE_LABEL).indexOf(b));
  const edges = ids.map((id): EdgeRow => {
    const bar = tags.filter((x) => x.edgeIn.includes(id) && quiet(x));
    const hours = [...new Set(bar.map((x) => x.hour))].sort((a, b) => a - b);
    const weekendSame = tags.filter((x) => x.weekend && hours.includes(x.hour) && !x.edgeIn.length);
    return { id, label: EDGE_LABEL[id] ?? id, utcHours: hours.map((h) => `${String(h).padStart(2, "0")}h`).join("/"), bar: cell(bar), next: cell(tags.filter((x) => x.edgePrev.includes(id) && quiet(x))), weekendSameHour: cell(weekendSame) };
  });

  const kinds = [...new Set(rel.flatMap((x) => x.release))].sort();
  const events = kinds.map((kind): EventRow => {
    const bar = tags.filter((x) => x.release.includes(kind));
    const hours = new Set(bar.map((x) => x.hour));
    return { kind, bar: cell(bar), next: cell(tags.filter((x) => x.releasePrev.includes(kind))), control: cell(wd.filter((x) => hours.has(x.hour) && quiet(x))) };
  });

  // The DST natural experiment: the UTC hour that holds a US or European edge in summer and not in winter. The ratio
  // weekday/weekend at that hour in summer over the same ratio in winter isolates the edge from hour-of-day and regime.
  const dstSpecs: Array<{ id: string; hour: number }> = [
    { id: "nyse-open", hour: 13 },
    { id: "nyse-close", hour: 20 },
    { id: "london-open", hour: 7 },
  ];
  const dst = dstSpecs.map(({ id, hour }): DstRow => {
    const at = tags.filter((x) => x.hour === hour && quiet(x));
    const part = (summer: boolean) => ({ wd: cell(at.filter((x) => !x.weekend && usSummer(x.t) === summer)), we: cell(at.filter((x) => x.weekend && usSummer(x.t) === summer)) });
    const summer = part(true);
    const winter = part(false);
    const rs = ratio(summer.wd.range, summer.we.range);
    const rw = ratio(winter.wd.range, winter.we.range);
    return { id, label: EDGE_LABEL[id] ?? id, hour, summer, winter, did: rs != null && rw != null && rw > 0 ? rs / rw : null };
  });
  return { coins, from: tags.reduce((m, x) => Math.min(m, x.t), Infinity), to: tags.reduce((m, x) => Math.max(m, x.t), -Infinity), window: w, overview, byCoin, edges, events, dst };
}

export type ReplayCount = { label: string; events: number; hours: number; per100h: number | null };

/** Watch replay signals (src/watch/replay.ts) per 100 hours in each class of time. `at` is the tick that fired the
 * signal: the move is in the bar that closed just before it. */
export function replayRates(signals: Array<{ at: number; kind: string; severity: string }>, from: number, to: number, events: CalEvent[], w: WindowCfg = WINDOW): ReplayCount[] {
  const edges = sessionEdges(from - DAY, to + DAY);
  const classOf = (t: number): string => {
    const wk = [0, 6].includes(new Date(t).getUTCDay());
    if (events.some((e) => t >= e.t - 30 * MIN && t < e.t + 2 * H)) return "event";
    const win = edges.some((e) => t >= e.t - w.beforeMin * MIN && t < e.t + w.afterMin * MIN);
    return win ? (wk ? "weekend window" : "session") : wk ? "weekend" : "off";
  };
  const hours: Record<string, number> = {};
  for (let t = from; t < to; t += 15 * MIN) hours[classOf(t)] = (hours[classOf(t)] ?? 0) + 0.25;
  const count: Record<string, number> = {};
  for (const s of signals) {
    const c = classOf(s.at - MIN);
    count[c] = (count[c] ?? 0) + 1;
  }
  const LABEL: Record<string, string> = { session: "weekday, in a session window", off: "weekday, off every window", weekend: "weekend, off every window", "weekend window": "weekend, in a window (CME weekly open)", event: "release T-30m..T+2h" };
  return Object.keys(LABEL)
    .filter((k) => hours[k])
    .map((k) => ({ label: LABEL[k]!, events: count[k] ?? 0, hours: hours[k]!, per100h: hours[k]! ? (100 * (count[k] ?? 0)) / hours[k]! : null }));
}

// ---------- rendering ----------

const f2 = (x: number | null) => (x == null ? "n/a" : x.toFixed(2));
const ci = (s: ClusterStats) => (s.ci95 ? ` [${s.ci95[0].toFixed(2)}, ${s.ci95[1].toFixed(2)}]` : "");
const pct = (x: number | null) => (x == null ? "n/a" : `${x.toFixed(1)}%`);

export function renderSessions(r: SessionsReport, replay: Array<{ kind: string; rows: ReplayCount[] }> = []): string {
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  const base = r.overview[1]!.cell;
  const out: string[] = [];
  out.push(`Coins ${r.coins.join(", ")}; Hyperliquid 1h bars ${day(r.from)} to ${day(r.to)}; window ${r.window.beforeMin}m before to ${r.window.afterMin}m after each edge.`);
  out.push("Range and volume are relative to the coin's median of the previous 168 bars (1.00 = a typical hour); 95% intervals over UTC-day clusters. Outliers: |z| of the 1h return >= 3 against the previous 720 returns. Release bars and the bar after them are left out of the session rows.", "");
  out.push("| Bars | n | Range | vs off-window | Volume | vs off-window | Outliers |", "| --- | --: | --: | --: | --: | --: | --: |");
  for (const { label, cell: c } of r.overview) out.push(`| ${label} | ${c.n} | ${f2(c.range.mean)}${ci(c.range)} | ${f2(ratio(c.range, base.range))}x | ${f2(c.vol.mean)}${ci(c.vol)} | ${f2(ratio(c.vol, base.vol))}x | ${pct(c.outlierPct)} |`);
  out.push("", "By coin (range, then volume; in a window / off / weekend):", "", "| Coin | In window | Off window | Weekend | In/off range | In/off volume |", "| --- | --: | --: | --: | --: | --: |");
  for (const c of r.byCoin) out.push(`| ${c.coin} | ${f2(c.inWindow.range.mean)} / ${f2(c.inWindow.vol.mean)} | ${f2(c.offWindow.range.mean)} / ${f2(c.offWindow.vol.mean)} | ${f2(c.weekend.range.mean)} / ${f2(c.weekend.vol.mean)} | ${f2(ratio(c.inWindow.range, c.offWindow.range))}x | ${f2(ratio(c.inWindow.vol, c.offWindow.vol))}x |`);
  out.push("", "Per edge: the bar holding the edge and the bar after it, against weekday bars off every window and against the same UTC hours on weekends.", "", "| Edge | UTC bar | n | Range | Next bar | vs off-window | vs weekend same hour | Volume | vs off-window | Outliers |", "| --- | --- | --: | --: | --: | --: | --: | --: | --: | --: |");
  for (const e of r.edges) out.push(`| ${e.label} | ${e.utcHours} | ${e.bar.n} | ${f2(e.bar.range.mean)}${ci(e.bar.range)} | ${f2(e.next.range.mean)} | ${f2(ratio(e.bar.range, base.range))}x | ${f2(ratio(e.bar.range, e.weekendSameHour.range))}x | ${f2(e.bar.vol.mean)} | ${f2(ratio(e.bar.vol, base.vol))}x | ${pct(e.bar.outlierPct)} |`);
  out.push("", "Scheduled releases: the bar holding the release and the one after, against weekday bars at the same UTC hours with no release.", "", "| Release | n | Range | Next bar | vs control | Volume | vs control | Outliers | Control outliers |", "| --- | --: | --: | --: | --: | --: | --: | --: | --: |");
  for (const e of r.events) out.push(`| ${e.kind.toUpperCase()} | ${e.bar.n} | ${f2(e.bar.range.mean)}${ci(e.bar.range)} | ${f2(e.next.range.mean)} | ${f2(ratio(e.bar.range, e.control.range))}x | ${f2(e.bar.vol.mean)} | ${f2(ratio(e.bar.vol, e.control.vol))}x | ${pct(e.bar.outlierPct)} | ${pct(e.control.outlierPct)} |`);
  out.push("", "Daylight-saving test: the UTC hour that holds the edge under US/UK summer time and not in winter. Weekday/weekend range at that hour in summer over the same ratio in winter (1.00 = the edge adds nothing).", "", "| Edge | UTC hour | Summer wd/we (n) | Winter wd/we (n) | Effect |", "| --- | --: | --: | --: | --: |");
  for (const d of r.dst) out.push(`| ${d.label} | ${String(d.hour).padStart(2, "0")}h | ${f2(ratio(d.summer.wd.range, d.summer.we.range))} (${d.summer.wd.n}/${d.summer.we.n}) | ${f2(ratio(d.winter.wd.range, d.winter.we.range))} (${d.winter.wd.n}/${d.winter.we.n}) | ${f2(d.did)}x |`);
  for (const { kind, rows } of replay) {
    out.push("", `Watch replay, ${kind} signals at or above medium per 100 hours:`, "", "| Time | Hours | Signals | Per 100h |", "| --- | --: | --: | --: |");
    for (const x of rows) out.push(`| ${x.label} | ${Math.round(x.hours)} | ${x.events} | ${f2(x.per100h)} |`);
  }
  return out.join("\n");
}
