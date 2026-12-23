// Market regime: where each major sits in its higher-timeframe structure (range, trend, capitulation, bottoming) and how
// close that structure is to changing. Pure functions over daily bars, plus an optional cycle overlay (the Vector regime,
// Wall-of-Cost phase and HTF phase, computed in src/cycle/), so the scanner, the Trading Desk and the prop plan all read
// one state.
//
// The idea is the swing structure a trader draws by hand: zigzag pivots on the daily chart, a range that starts at the
// first pivot after the last trend leg, the legs inside it (size, duration), and where today's price sits between its
// bounds. Nothing here is fitted to past returns.
import type { Bar, Idea } from "./types.ts";

const DAY = 86_400_000;

/** `stress`: price just broke out of its structure to a new one-year extreme, up or down, on a move large for the coin.
 * `rebuilding`: the months after such an extreme. Both read the same whichever way price went. */
export type RegimeLabel = "range" | "trend_up" | "trend_down" | "stress" | "rebuilding" | "unclear";
export type Zone = "below" | "low" | "mid" | "high" | "above";

export type Pivot = { i: number; t: number; px: number; kind: "high" | "low" };

export type RangeInfo = {
  lo: number;
  hi: number;
  /** hi / lo − 1, in percent. */
  widthPct: number;
  /** Position of the close between the bounds on a log scale: 0 at the low, 1 at the high (can leave 0..1). */
  pos: number;
  zone: Zone;
  startT: number;
  ageDays: number;
  /** Days in the last 120 when the low came within a tenth of the range's height of its low (or the high of its high). */
  testsLow: number;
  testsHigh: number;
  /** Pivot lows inside the range, oldest first, and whether each is lower than the one before. */
  lowerLows: number;
  higherHighs: number;
};

export type Leg = { dir: "up" | "down"; fromT: number; fromPx: number; pct: number; days: number; /** |pct| / median leg size. */ maturity: number | null };

export type ChangeRisk = {
  /** 0..100: how likely the current structure is to give way soon. */
  score: number;
  band: "low" | "elevated" | "high";
  /** Which way a break would most likely go. */
  lean: "breakdown" | "breakout" | "none";
  drivers: string[];
};

export type AssetRegime = {
  coin: string;
  asOf: string;
  close: number;
  label: RegimeLabel;
  /** First day of the current label (looking back over the history). */
  since: string | null;
  range: RangeInfo | null;
  swings: { thresholdPct: number; count: number; medianLegPct: number | null; medianLegDays: number | null; leg: Leg | null };
  trend: { sma50: number | null; sma200: number | null; sma200Slope30: number | null };
  drawdown365: number | null;
  roc30: number | null;
  rv30: number | null;
  rv30Pct: number | null;
  changeRisk: ChangeRisk;
  /** Price just made a one-year extreme a long way from the opposite one, up or down. */
  stretched: boolean;
  summary: string;
};

/** The cycle read: Vector regime, Wall-of-Cost phase and HTF phase, computed by src/cycle/ (a port of the hl-cycles model). */
export type CycleOverlay = {
  vectorState: "strong_risk_on" | "mild_risk_on" | "mild_risk_off" | "strong_risk_off" | null;
  vectorSince: string | null;
  riskOff: number | null;
  wocPhase: string | null;
  htfPhase: string | null;
  compass: number | null;
  asOf: string | null;
  source: string;
};

/** What the structure asks of size, the same for a long and a short. It holds no view on which side to take. */
export type Stance = {
  /** Risk multiplier for the executor, never above 1: the regime can only make a trade smaller. */
  riskScale: number;
  /** Ceiling on Propr's per-coin leverage. The firm's own cap still applies. Breakout's leverage is fixed, so there the
   * regime acts through size. */
  maxLeverage: number;
  text: string;
};

export type MarketRegime = {
  asOf: string;
  /** The coins the market label is read from, in order of weight. */
  lead: string[];
  label: RegimeLabel;
  zone: Zone | null;
  changeRisk: ChangeRisk;
  stretched: boolean;
  stance: Stance;
  headline: string;
  /** What to do with the prop evaluations under this regime. */
  prop: string;
  assets: Record<string, AssetRegime>;
  cycle: CycleOverlay | null;
};

// ---------- small stats ----------

const median = (xs: number[]) => {
  const a = xs.filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m]! : (a[m - 1]! + a[m]!) / 2;
};
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const fmt = (x: number) => (x >= 1000 ? Math.round(x).toLocaleString("en-US") : x >= 10 ? x.toFixed(1) : x.toPrecision(3));

/** The geometric average: read in percent moves, so a rise and the same fall weigh the same. */
function sma(c: number[], k: number, i: number): number | null {
  if (i + 1 < k) return null;
  let s = 0;
  for (let j = i - k + 1; j <= i; j++) s += Math.log(c[j]!);
  return Math.exp(s / k);
}

function realizedVol(c: number[], i: number, k = 30): number | null {
  if (i < k) return null;
  const r: number[] = [];
  for (let j = i - k + 1; j <= i; j++) r.push(Math.log(c[j]! / c[j - 1]!));
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  const v = r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1);
  return Math.sqrt(v * 365);
}

// ---------- swings ----------

/** Zigzag pivots on daily highs and lows: a pivot is confirmed once price moves `thr` (fraction) away from it. The
 * last, still-open extreme is not a pivot; it is returned as `open`. */
export function zigzag(bars: Bar[], thr: number): { pivots: Pivot[]; open: Pivot | null } {
  const pivots: Pivot[] = [];
  if (bars.length < 2) return { pivots, open: null };
  let dir: "up" | "down" | null = null;
  let ext = { i: 0, px: bars[0]!.c, kind: "high" as "high" | "low" };
  let hiI = 0;
  let loI = 0;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i]!;
    if (dir === null) {
      if (b.h > bars[hiI]!.h) hiI = i;
      if (b.l < bars[loI]!.l) loI = i;
      if (bars[hiI]!.h / bars[loI]!.l - 1 >= thr) {
        if (hiI > loI) {
          pivots.push({ i: loI, t: bars[loI]!.t, px: bars[loI]!.l, kind: "low" });
          dir = "up";
          ext = { i: hiI, px: bars[hiI]!.h, kind: "high" };
        } else {
          pivots.push({ i: hiI, t: bars[hiI]!.t, px: bars[hiI]!.h, kind: "high" });
          dir = "down";
          ext = { i: loI, px: bars[loI]!.l, kind: "low" };
        }
      }
      continue;
    }
    if (dir === "up") {
      if (b.h >= ext.px) ext = { i, px: b.h, kind: "high" };
      else if (b.l <= ext.px / (1 + thr)) {
        pivots.push({ ...ext, t: bars[ext.i]!.t });
        dir = "down";
        ext = { i, px: b.l, kind: "low" };
      }
    } else {
      if (b.l <= ext.px) ext = { i, px: b.l, kind: "low" };
      else if (b.h >= ext.px * (1 + thr)) {
        pivots.push({ ...ext, t: bars[ext.i]!.t });
        dir = "up";
        ext = { i, px: b.h, kind: "high" };
      }
    }
  }
  return { pivots, open: dir ? { ...ext, t: bars[ext.i]!.t } : null };
}

/** Swing threshold from the coin's own volatility: about 1.6× its typical 30-day move, between 12% and 30%. */
export function swingThreshold(c: number[]): number {
  const moves: number[] = [];
  for (let i = 30; i < c.length; i += 5) moves.push(Math.abs(Math.log(c[i]! / c[i - 30]!)));
  const m = median(moves.slice(-73)) ?? 0.15;
  return Math.max(0.12, Math.min(0.3, 1.6 * m));
}

// ---------- the range ----------

// A range grows back from the two latest pivots for as long as each older pivot lands inside the band or close to it
// (within 20% of the band's height). A pivot further out is the trend leg that led into the range, so the range starts
// after it. No range is taller than 2.2× top to bottom.
const MAX_RANGE_LOG = Math.log(2.2);
const EDGE_SLACK = 0.2;
const MIN_RANGE_PIVOTS = 4; // two lows and two highs at least
const BREAK = 0.05; // a close beyond a bound by this share of the range's height (log) counts as outside
const NEAR = 0.1; // within this share of the height of a bound counts as a test of it

/** The current range from confirmed pivots, or null when the recent swings don't form one. Bounds come from every
 * daily high and low between the first pivot of the range and the last confirmed one; the open leg is left out so a
 * breakdown or breakout reads as one instead of stretching the range. */
export function findRange(bars: Bar[], pivots: Pivot[], _open: Pivot | null): Omit<RangeInfo, "pos" | "zone"> | null {
  if (pivots.length < MIN_RANGE_PIVOTS) return null;
  let k = pivots.length - 2;
  let lo = Math.min(pivots[k]!.px, pivots[k + 1]!.px);
  let hi = Math.max(pivots[k]!.px, pivots[k + 1]!.px);
  while (k > 0) {
    const p = pivots[k - 1]!;
    const h = Math.log(hi / lo);
    const excess = Math.max(0, Math.log(p.px / hi), Math.log(lo / p.px));
    const nlo = Math.min(lo, p.px);
    const nhi = Math.max(hi, p.px);
    if (excess > EDGE_SLACK * h || Math.log(nhi / nlo) > MAX_RANGE_LOG) break;
    lo = nlo;
    hi = nhi;
    k--;
  }
  const inRange = pivots.slice(k);
  if (inRange.length < MIN_RANGE_PIVOTS) return null;
  const start = inRange[0]!;
  const end = inRange[inRange.length - 1]!;
  lo = Infinity;
  hi = -Infinity;
  for (let i = start.i; i <= end.i; i++) {
    lo = Math.min(lo, bars[i]!.l);
    hi = Math.max(hi, bars[i]!.h);
  }
  const last = bars[bars.length - 1]!;
  const from = Math.max(start.i, bars.length - 120);
  let testsLow = 0;
  let testsHigh = 0;
  for (let i = from; i < bars.length; i++) {
    if (bars[i]!.l <= lo * (hi / lo) ** NEAR) testsLow++;
    if (bars[i]!.h >= hi / (hi / lo) ** NEAR) testsHigh++;
  }
  const lows = inRange.filter((p) => p.kind === "low");
  const highs = inRange.filter((p) => p.kind === "high");
  let lowerLows = 0;
  for (let j = 1; j < lows.length; j++) if (lows[j]!.px < lows[j - 1]!.px) lowerLows++;
  let higherHighs = 0;
  for (let j = 1; j < highs.length; j++) if (highs[j]!.px > highs[j - 1]!.px) higherHighs++;
  return { lo, hi, widthPct: (hi / lo - 1) * 100, startT: start.t, ageDays: Math.round((last.t - start.t) / DAY), testsLow, testsHigh, lowerLows, higherHighs };
}

export function zoneOf(pos: number, close: number, lo: number, hi: number): Zone {
  const slack = (hi / lo) ** BREAK;
  if (close < lo / slack) return "below";
  if (close > hi * slack) return "above";
  return pos < 0.4 ? "low" : pos > 0.6 ? "high" : "mid";
}

// ---------- one asset ----------

type Point = {
  label: RegimeLabel;
  range: RangeInfo | null;
  sma50: number | null;
  sma200: number | null;
  slope30: number | null;
  dd365: number | null;
  roc30: number | null;
  rv30: number | null;
  rv30Pct: number | null;
  /** The coin's own swing threshold (swingThreshold): the unit every move below is read in. */
  thr: number;
  /** The one-year low and high: days since each was set, and price's distance from it (log, always positive). */
  daysSinceLow365: number | null;
  fromLow365: number | null;
  daysSinceHigh365: number | null;
  fromHigh365: number | null;
};

function pointAt(bars: Bar[], c: number[], i: number, thr: number): Point {
  const upto = bars.slice(0, i + 1);
  const { pivots, open } = zigzag(upto, thr);
  const r = findRange(upto, pivots, open);
  const close = c[i]!;
  let range: RangeInfo | null = null;
  if (r) {
    const pos = Math.log(close / r.lo) / Math.log(r.hi / r.lo);
    range = { ...r, pos, zone: zoneOf(pos, close, r.lo, r.hi) };
  }
  const sma50 = sma(c, 50, i);
  const sma200 = sma(c, 200, i);
  const sma200Prev = i >= 30 ? sma(c, 200, i - 30) : null;
  const slope30 = sma200 != null && sma200Prev != null ? Math.log(sma200 / sma200Prev) : null;
  const w0 = Math.max(0, i - 364);
  let hi365 = -Infinity;
  let lo365 = Infinity;
  let loI = i;
  let hiI = i;
  for (let j = w0; j <= i; j++) {
    if (bars[j]!.h > hi365) {
      hi365 = bars[j]!.h;
      hiI = j;
    }
    if (bars[j]!.l < lo365) {
      lo365 = bars[j]!.l;
      loI = j;
    }
  }
  const dd365 = i >= 60 ? close / hi365 - 1 : null;
  const roc30 = i >= 30 ? close / c[i - 30]! - 1 : null;
  const rv30 = realizedVol(c, i);
  const hist: number[] = [];
  for (let j = Math.max(31, i - 364); j <= i; j += 3) {
    const v = realizedVol(c, j);
    if (v != null) hist.push(v);
  }
  const rv30Pct = rv30 != null && hist.length >= 30 ? hist.filter((v) => v <= rv30).length / hist.length : null;
  const daysSinceLow365 = i >= 120 ? i - loI : null;
  const fromLow365 = i >= 120 ? Math.log(close / lo365) : null;
  const daysSinceHigh365 = i >= 120 ? i - hiI : null;
  const fromHigh365 = i >= 120 ? Math.log(hi365 / close) : null;

  const p: Point = { label: "unclear", range, sma50, sma200, slope30, dd365, roc30, rv30, rv30Pct, thr, daysSinceLow365, fromLow365, daysSinceHigh365, fromHigh365 };
  p.label = classify(p, close);
  return p;
}

// Sizes of a move in the coin's own swing thresholds (12% to 30%, about 1.6 times its typical 30-day move), so a quiet and
// a wild coin are read alike. Written for one direction and applied to both.
const STRESS_MONTH = 0.74; // a 30-day move this large
const STRETCH_YEAR = 2.3; // this far from the opposite one-year extreme
const REBUILD_YEAR = 1.7; // still this far from it
const REBUILD_OFF = 0.38; // and this far off the extreme just made
const FRESH_DAYS = 10;
const REBUILD_DAYS = 150;

/** Did price just set a one-year extreme on `dir`'s side outside its range, on a move or volatility large for the coin? */
function stressed(p: Omit<Point, "label">, dir: "down" | "up"): boolean {
  const since = dir === "down" ? p.daysSinceLow365 : p.daysSinceHigh365;
  const fresh = since != null && since <= FRESH_DAYS;
  const broke = p.range ? p.range.zone === (dir === "down" ? "below" : "above") : fresh;
  const month = p.roc30 == null ? null : Math.log(1 + p.roc30) * (dir === "down" ? -1 : 1);
  const large = (month != null && month >= STRESS_MONTH * p.thr) || (p.rv30Pct != null && p.rv30Pct >= 0.8);
  return broke && fresh && large;
}

/** A fresh one-year extreme a long way from the opposite one: a mature trend. It keeps its label and gets the tight limits. */
const isStretched = (p: Point): boolean =>
  (p.daysSinceLow365 != null && p.daysSinceLow365 <= FRESH_DAYS && p.fromHigh365! >= STRETCH_YEAR * p.thr) ||
  (p.daysSinceHigh365 != null && p.daysSinceHigh365 <= FRESH_DAYS && p.fromLow365! >= STRETCH_YEAR * p.thr);

/** The months after such an extreme: off it, still far from the other side, and turning or calming down. */
function rebuilding(p: Omit<Point, "label">, close: number, dir: "down" | "up"): boolean {
  const since = dir === "down" ? p.daysSinceLow365 : p.daysSinceHigh365;
  const off = dir === "down" ? p.fromLow365 : p.fromHigh365;
  const away = dir === "down" ? p.fromHigh365 : p.fromLow365;
  if (since == null || since <= FRESH_DAYS || since > REBUILD_DAYS || off == null || off < REBUILD_OFF * p.thr || away == null || away < REBUILD_YEAR * p.thr) return false;
  const turned = p.sma50 != null && (dir === "down" ? close > p.sma50 : close < p.sma50);
  return (!p.range || p.range.ageDays < 120) && (turned || (p.rv30Pct != null && p.rv30Pct < 0.5));
}

/** The label, in order of precedence: a break to a new extreme under stress, then the months after one, then a live range,
 * then the 200-day trend. Every test is mirrored: a chart and its inverse get the same label (up and down swapped). */
export function classify(p: Omit<Point, "label">, close: number): RegimeLabel {
  if (stressed(p, "down") || stressed(p, "up")) return "stress";
  if (rebuilding(p, close, "down") || rebuilding(p, close, "up")) return "rebuilding";
  if (p.range) {
    if (p.range.zone === "above") return "trend_up";
    if (p.range.zone === "below") return "trend_down";
    return "range";
  }
  if (p.sma200 != null && p.slope30 != null) {
    if (close > p.sma200 && p.slope30 > 0.02) return "trend_up";
    if (close < p.sma200 && p.slope30 < -0.02) return "trend_down";
  }
  return "unclear";
}

/** Forward-looking: how close the current structure is to giving way, and which way. */
export function changeRisk(p: Point, close: number, leg: Leg | null, cycle: CycleOverlay | null): ChangeRisk {
  const drivers: string[] = [];
  let score = 0;
  let down = 0;
  let up = 0;
  const add = (w: number, x: number, text: string | null, dir: "down" | "up" | null) => {
    const v = clamp01(x);
    score += w * v;
    if (dir === "down") down += w * v;
    if (dir === "up") up += w * v;
    if (text && v >= 0.5) drivers.push(text);
  };
  const r = p.range;
  if (r) {
    add(0.2, (r.ageDays - 120) / 240, `range is ${r.ageDays} days old`, null);
    const nearLow = r.pos <= 0.5;
    add(0.2, nearLow ? 1 - r.pos / 0.4 : (r.pos - 0.6) / 0.4, nearLow ? `close sits ${Math.round(r.pos * 100)}% up the range, near the low` : `close sits ${Math.round(r.pos * 100)}% up the range, near the high`, nearLow ? "down" : "up");
    add(0.1, (nearLow ? r.testsLow : r.testsHigh) / 20, `${nearLow ? r.testsLow : r.testsHigh} days near the ${nearLow ? "low" : "high"} bound in 120 days`, nearLow ? "down" : "up");
    add(0.1, r.lowerLows / 2, `${r.lowerLows} lower low${r.lowerLows === 1 ? "" : "s"} inside the range`, "down");
    add(0.1, r.higherHighs / 2, `${r.higherHighs} higher high${r.higherHighs === 1 ? "" : "s"} inside the range`, "up");
    if (leg?.maturity != null) {
      const towardBound = (leg.dir === "down") === nearLow;
      add(0.15, towardBound ? (leg.maturity - 0.8) / 0.6 : 0, `the ${leg.dir} leg is ${Math.round(leg.maturity * 100)}% of a typical swing`, leg.dir === "down" ? "down" : "up");
    }
    if (p.rv30Pct != null) add(0.1, (0.3 - p.rv30Pct) / 0.3, `volatility compressed (rv30 in its ${Math.round(p.rv30Pct * 100)}th percentile)`, null);
  } else if (p.label === "stress" || p.label === "rebuilding") {
    add(0.6, 0.6, p.label === "stress" ? "price just left its structure at a one-year extreme" : "a new structure is forming after a one-year extreme", null);
  } else {
    add(0.3, p.slope30 != null ? 1 - Math.abs(p.slope30) / 0.06 : 0, "200-day trend flattening", null);
  }
  if (cycle) {
    const s = cycle.vectorState === "strong_risk_off" ? 1 : cycle.vectorState === "mild_risk_off" ? 0.5 : 0;
    add(0.1, s, `Cycle Vector reads ${cycle.vectorState?.replace(/_/g, " ")}`, "down");
    const on = cycle.vectorState === "strong_risk_on" ? 1 : cycle.vectorState === "mild_risk_on" ? 0.5 : 0;
    add(0.1, on, `Cycle Vector reads ${cycle.vectorState?.replace(/_/g, " ")}`, "up");
  }
  const s = Math.round(Math.min(100, score * 100));
  return {
    score: s,
    band: s >= 60 ? "high" : s >= 35 ? "elevated" : "low",
    lean: down > up * 1.2 && down > 0.05 ? "breakdown" : up > down * 1.2 && up > 0.05 ? "breakout" : "none",
    drivers: drivers.slice(0, 6),
  };
}

const LABEL_WORD: Record<RegimeLabel, string> = {
  range: "range",
  trend_up: "uptrend",
  trend_down: "downtrend",
  stress: "breaking to a new extreme",
  rebuilding: "rebuilding after an extreme",
  unclear: "no clear structure",
};
const ZONE_WORD: Record<Zone, string> = { below: "below the range", low: "lower part", mid: "middle", high: "upper part", above: "above the range" };

/** The regime of one coin from its daily bars (oldest first, at least ~150 days; 400 is better). */
export function assetRegime(coin: string, bars: Bar[], cycle: CycleOverlay | null = null, historyDays = 120): AssetRegime {
  const c = bars.map((b) => b.c);
  const n = bars.length;
  const last = bars[n - 1]!;
  const thr = swingThreshold(c);
  const now = pointAt(bars, c, n - 1, thr);

  // Since when: a range dates from its first pivot; other labels walk back while the label holds.
  let since: number | null = now.label === "range" && now.range ? now.range.startT : null;
  if (since == null) for (let i = n - 1; i >= Math.max(60, n - historyDays); i -= 2) {
    const p = i === n - 1 ? now : pointAt(bars, c, i, thr);
    if (p.label !== now.label) break;
    since = bars[i]!.t;
  }

  const { pivots, open } = zigzag(bars, thr);
  const recent = pivots.slice(-8);
  const legs: Array<{ pct: number; days: number }> = [];
  for (let j = 1; j < recent.length; j++) legs.push({ pct: Math.exp(Math.abs(Math.log(recent[j]!.px / recent[j - 1]!.px))) - 1, days: (recent[j]!.t - recent[j - 1]!.t) / DAY });
  const medianLegPct = median(legs.map((l) => l.pct));
  const medianLegDays = median(legs.map((l) => l.days));
  let leg: Leg | null = null;
  const from = pivots[pivots.length - 1];
  if (from) {
    const pct = last.c / from.px - 1;
    leg = {
      dir: from.kind === "high" ? "down" : "up",
      fromT: from.t,
      fromPx: from.px,
      pct: pct * 100,
      days: Math.round((last.t - from.t) / DAY),
      maturity: medianLegPct ? Math.abs(Math.log(1 + pct)) / Math.log(1 + medianLegPct) : null,
    };
  }
  void open;
  const cr = changeRisk(now, last.c, leg, cycle);
  const r = now.range;
  const where = r ? `${fmt(r.lo)}–${fmt(r.hi)} range, ${ZONE_WORD[r.zone]} (${Math.round(r.pos * 100)}%)` : LABEL_WORD[now.label];
  const legTxt = leg ? `, ${leg.dir} leg ${leg.pct >= 0 ? "+" : ""}${leg.pct.toFixed(0)}% in ${leg.days}d` : "";
  return {
    coin,
    asOf: iso(last.t),
    close: last.c,
    label: now.label,
    since: since != null ? iso(since) : null,
    range: r,
    swings: { thresholdPct: Math.round(thr * 1000) / 10, count: pivots.length, medianLegPct: medianLegPct != null ? Math.round(medianLegPct * 1000) / 10 : null, medianLegDays: medianLegDays != null ? Math.round(medianLegDays) : null, leg },
    trend: { sma50: now.sma50, sma200: now.sma200, sma200Slope30: now.slope30 },
    drawdown365: now.dd365,
    roc30: now.roc30,
    rv30: now.rv30,
    rv30Pct: now.rv30Pct,
    changeRisk: cr,
    stretched: isStretched(now),
    summary: `${coin} ${fmt(last.c)}: ${LABEL_WORD[now.label]}${r && now.label !== "range" ? ` (${where})` : r ? `, ${where}` : ""}${legTxt}. Change risk ${cr.score} (${cr.band}${cr.lean !== "none" ? `, lean ${cr.lean}` : ""}).`,
  };
}

// ---------- the market and the stance ----------

/** The limits per structure: risk multiplier and leverage ceiling. Each is the tighter of what longs and shorts used to get
 * there, so no trade is allowed more than before. */
const LIMITS: Record<RegimeLabel | "range_mid" | "range_fragile" | "trend_far", { risk: number; lev: number; why: string }> = {
  range: { risk: 0.75, lev: 3, why: "price is at an edge of its range" },
  range_mid: { risk: 0.9, lev: 2, why: "price is in the middle of its range" },
  range_fragile: { risk: 0.56, lev: 3, why: "price is at an edge of a range that may be giving way" },
  trend_up: { risk: 0.56, lev: 3, why: "price is trending outside a range" },
  trend_down: { risk: 0.56, lev: 3, why: "price is trending outside a range" },
  trend_far: { risk: 0.37, lev: 2, why: "price is at a one-year extreme a long way from the opposite one" },
  stress: { risk: 0.37, lev: 2, why: "price is breaking to a new one-year extreme" },
  rebuilding: { risk: 0.56, lev: 2, why: "a new structure is still forming after a one-year extreme" },
  unclear: { risk: 0.75, lev: 2, why: "the structure is not readable" },
};

/** What the regime asks of size: a function of the structure only, identical for a long and a short. */
export function stanceFor(label: RegimeLabel, zone: Zone | null, risk: ChangeRisk, stretched = false): Stance {
  const edge = zone !== "mid" && zone !== null;
  const l = LIMITS[label.startsWith("trend") && stretched ? "trend_far" : label !== "range" ? label : !edge ? "range_mid" : risk.band === "high" ? "range_fragile" : "range"] ?? LIMITS.stress; // a stored read with a label from before gets the tightest
  return { riskScale: l.risk, maxLeverage: l.lev, text: `Risk ×${l.risk} and up to ${l.lev}x for longs and shorts alike: ${l.why}. The side comes from the setup, not from here.` };
}

function propLine(s: Stance): string {
  return `Evaluations: up to ×${s.riskScale} of the account's own risk per trade, Propr leverage up to ${s.maxLeverage}x, either side.`;
}

/** The market regime: BTC and ETH weighted together, BTC first. When they disagree the tighter limits win. */
export function marketRegime(assets: Record<string, AssetRegime>, cycle: CycleOverlay | null, lead = ["BTC", "ETH"]): MarketRegime | null {
  const leads = lead.map((c) => assets[c]).filter((a): a is AssetRegime => !!a);
  if (!leads.length) return null;
  const primary = leads[0]!;
  const tight = (a: AssetRegime) => {
    const l = stanceFor(a.label, a.range?.zone ?? null, a.changeRisk, a.stretched);
    return l.riskScale * l.maxLeverage;
  };
  const withLabel = leads.reduce((a, b) => (tight(b) < tight(a) ? b : a), primary);
  const label = withLabel.label;
  const zone = withLabel.range?.zone ?? null;
  const score = Math.round(leads.reduce((s, a) => s + a.changeRisk.score, 0) / leads.length);
  const leans = leads.map((a) => a.changeRisk.lean);
  const changeRisk: ChangeRisk = {
    score,
    band: score >= 60 ? "high" : score >= 35 ? "elevated" : "low",
    lean: leans.every((l) => l === leans[0]) ? leans[0]! : "none",
    drivers: [...new Set(leads.flatMap((a) => a.changeRisk.drivers.map((d) => `${a.coin}: ${d}`)))].slice(0, 5),
  };
  const stance = stanceFor(label, zone, changeRisk, withLabel.stretched);
  const cyc = cycle?.vectorState ? ` Cycle Vector ${cycle.vectorState.replace(/_/g, " ")}${cycle.wocPhase ? `, WoC ${cycle.wocPhase}` : ""}.` : "";
  const headline = `${LABEL_WORD[label][0]!.toUpperCase()}${LABEL_WORD[label].slice(1)}${zone && label === "range" ? `, ${ZONE_WORD[zone]}` : ""}. ${leads.map((a) => a.summary).join(" ")}${cyc}`;
  return { asOf: primary.asOf, lead: leads.map((a) => a.coin), label, zone, changeRisk, stance, headline, stretched: withLabel.stretched, prop: propLine(stance), assets, cycle };
}

/** The regime an idea is judged against: its own coin's when known, the market's otherwise. */
export function regimeFor(coin: string, m: MarketRegime): { label: RegimeLabel; zone: Zone | null; risk: ChangeRisk; stretched: boolean; own: boolean } {
  const a = m.assets[coin];
  if (a && a.label !== "unclear") return { label: a.label, zone: a.range?.zone ?? null, risk: a.changeRisk, stretched: a.stretched, own: true };
  return { label: m.label, zone: m.zone, risk: m.changeRisk, stretched: m.stretched, own: false };
}

export type IdeaRegime = { label: RegimeLabel; zone: Zone | null; riskScale: number; maxLeverage: number; note: string };

/** The limits the regime puts on a trade in this coin, whichever side it takes. */
export function regimeLimits(coin: string, m: MarketRegime): IdeaRegime {
  const r = regimeFor(coin, m);
  const s = stanceFor(r.label, r.zone, r.risk, r.stretched);
  const where = r.zone && r.label === "range" ? `range ${ZONE_WORD[r.zone]}` : (LABEL_WORD[r.label] ?? r.label);
  return { label: r.label, zone: r.zone, riskScale: s.riskScale, maxLeverage: s.maxLeverage, note: `${r.own ? coin : "market"} ${where}: risk ×${s.riskScale.toFixed(2)}, Propr leverage ≤${s.maxLeverage}x, both sides` };
}

/** Attaches the regime read to an idea. It never touches the side or the score, and never raises risk. */
export const applyRegime = (idea: Idea, m: MarketRegime): Idea => ({ ...idea, regime: regimeLimits(idea.coin, m) });
