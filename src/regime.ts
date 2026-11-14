// Market regime: where each major sits in its higher-timeframe structure (range, trend, capitulation, bottoming) and how
// close that structure is to changing. Pure functions over daily bars, plus an optional cycle overlay read from
// hl-cycles (its Vector regime, Wall-of-Cost phase and HTF phase), so the scanner, the Trading Desk and the prop plan
// all read one state.
//
// The idea is the swing structure a trader draws by hand: zigzag pivots on the daily chart, a range that starts at the
// first pivot after the last trend leg, the legs inside it (size, duration), and where today's price sits between its
// bounds. Nothing here is fitted to past returns.
import type { Bar, Idea } from "./types.ts";

const DAY = 86_400_000;

export type RegimeLabel = "range" | "trend_up" | "trend_down" | "capitulation" | "bottoming" | "unclear";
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
  /** Days in the last 120 when the low came within 5% of the range low (or the high within 5% of the range high). */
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
  summary: string;
};

/** hl-cycles' read of the cycle, as published in its static api/*.json. */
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

export type Stance = {
  /** Score multipliers for ideas on each side (the radar ranks by score). */
  long: number;
  short: number;
  /** Risk multiplier for the executor, never above 1: the regime can only make a trade smaller. */
  riskScale: number;
  /** Ceiling on Propr's per-coin leverage for trades with the regime (against it: 3x at most). The firm's own cap still
   * applies (10x BTC/ETH/SOL, lower elsewhere). Breakout's leverage is fixed, so there the regime acts through size. */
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

function sma(c: number[], k: number, i: number): number | null {
  if (i + 1 < k) return null;
  let s = 0;
  for (let j = i - k + 1; j <= i; j++) s += c[j]!;
  return s / k;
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
      else if (b.l <= ext.px * (1 - thr)) {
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
const BREAK = 0.03; // a close 3% beyond a bound counts as outside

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
    if (bars[i]!.l <= lo * 1.05) testsLow++;
    if (bars[i]!.h >= hi * 0.95) testsHigh++;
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
  if (close < lo * (1 - BREAK)) return "below";
  if (close > hi * (1 + BREAK)) return "above";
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
  daysSinceLow365: number | null;
  lowFromLow365: number | null;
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
  const slope30 = sma200 != null && sma200Prev != null ? sma200 / sma200Prev - 1 : null;
  const w0 = Math.max(0, i - 364);
  let hi365 = -Infinity;
  let lo365 = Infinity;
  let loI = i;
  for (let j = w0; j <= i; j++) {
    hi365 = Math.max(hi365, bars[j]!.h);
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
  const lowFromLow365 = i >= 120 ? close / lo365 - 1 : null;

  const p: Point = { label: "unclear", range, sma50, sma200, slope30, dd365, roc30, rv30, rv30Pct, daysSinceLow365, lowFromLow365 };
  p.label = classify(p, close);
  return p;
}

/** The label, in order of precedence: a fresh breakdown with forced selling is capitulation; the base after one is
 * bottoming; a live range is a range; otherwise the 200-day trend decides. */
export function classify(p: Omit<Point, "label">, close: number): RegimeLabel {
  const stressed = (p.roc30 != null && p.roc30 <= -0.2) || (p.rv30Pct != null && p.rv30Pct >= 0.8) || (p.dd365 != null && p.dd365 <= -0.5);
  const freshLow = p.daysSinceLow365 != null && p.daysSinceLow365 <= 10;
  const brokeDown = p.range ? p.range.zone === "below" : freshLow;
  if (brokeDown && freshLow && stressed) return "capitulation";
  if (
    p.daysSinceLow365 != null &&
    p.daysSinceLow365 > 10 &&
    p.daysSinceLow365 <= 150 &&
    p.lowFromLow365 != null &&
    p.lowFromLow365 >= 0.12 &&
    p.dd365 != null &&
    p.dd365 <= -0.4 &&
    (!p.range || p.range.ageDays < 120 || p.range.zone === "low") &&
    ((p.sma50 != null && close > p.sma50) || (p.rv30Pct != null && p.rv30Pct < 0.5))
  )
    return p.range && p.range.ageDays >= 120 ? "range" : "bottoming";
  if (p.range) {
    if (p.range.zone === "above" && p.slope30 != null && p.slope30 > 0) return "trend_up";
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
    if (leg?.maturity != null) {
      const towardBound = (leg.dir === "down") === nearLow;
      add(0.15, towardBound ? (leg.maturity - 0.8) / 0.6 : 0, `the ${leg.dir} leg is ${Math.round(leg.maturity * 100)}% of a typical swing`, leg.dir === "down" ? "down" : "up");
    }
    if (p.rv30Pct != null) add(0.1, (0.3 - p.rv30Pct) / 0.3, `volatility compressed (rv30 in its ${Math.round(p.rv30Pct * 100)}th percentile)`, null);
  } else if (p.label === "capitulation" || p.label === "bottoming") {
    add(0.6, p.label === "bottoming" ? 0.6 : 0.3, p.label === "bottoming" ? "base forming after the low" : null, p.label === "bottoming" ? "up" : "down");
  } else {
    add(0.3, p.slope30 != null ? 1 - Math.abs(p.slope30) / 0.06 : 0, "200-day trend flattening", null);
  }
  if (cycle) {
    const s = cycle.vectorState === "strong_risk_off" ? 1 : cycle.vectorState === "mild_risk_off" ? 0.5 : 0;
    add(0.1, s, `hl-cycles Vector reads ${cycle.vectorState?.replace(/_/g, " ")}`, "down");
    const on = cycle.vectorState === "strong_risk_on" ? 1 : cycle.vectorState === "mild_risk_on" ? 0.5 : 0;
    add(0.05, on, `hl-cycles Vector reads ${cycle.vectorState?.replace(/_/g, " ")}`, "up");
  }
  const s = Math.round(Math.min(100, score * 100));
  return {
    score: s,
    band: s >= 60 ? "high" : s >= 35 ? "elevated" : "low",
    lean: down > up * 1.2 && down > 0.05 ? "breakdown" : up > down * 1.2 && up > 0.05 ? "breakout" : "none",
    drivers: drivers.slice(0, 4),
  };
}

const LABEL_WORD: Record<RegimeLabel, string> = {
  range: "range",
  trend_up: "uptrend",
  trend_down: "downtrend",
  capitulation: "capitulation",
  bottoming: "bottoming",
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
  for (let j = 1; j < recent.length; j++) legs.push({ pct: Math.abs(recent[j]!.px / recent[j - 1]!.px - 1), days: (recent[j]!.t - recent[j - 1]!.t) / DAY });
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
      maturity: medianLegPct ? Math.abs(pct) / medianLegPct : null,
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
    summary: `${coin} ${fmt(last.c)}: ${LABEL_WORD[now.label]}${r && now.label !== "range" ? ` (${where})` : r ? `, ${where}` : ""}${legTxt}. Change risk ${cr.score} (${cr.band}${cr.lean !== "none" ? `, lean ${cr.lean}` : ""}).`,
  };
}

// ---------- the market and the stance ----------

/** What the regime asks of ideas and of the prop evaluations. */
export function stanceFor(label: RegimeLabel, zone: Zone | null, risk: ChangeRisk): Stance {
  const fragile = risk.band === "high" && risk.lean === "breakdown";
  switch (label) {
    case "range":
      if (zone === "low")
        return fragile
          ? { long: 1.15, short: 0.85, riskScale: 0.75, maxLeverage: 5, text: "Range low: longs and mean reversion toward the middle, but the low is under pressure, so smaller size and stops under the range low." }
          : { long: 1.25, short: 0.75, riskScale: 1, maxLeverage: 10, text: "Range low: favour longs and mean reversion toward the middle and top; shorts only as quick fades." };
      if (zone === "high") return { long: 0.8, short: 1.2, riskScale: 1, maxLeverage: 5, text: "Range high: favour shorts and taking profit on longs; longs only on fresh flushes." };
      return { long: 1, short: 1, riskScale: 0.9, maxLeverage: 5, text: "Middle of the range: no edge from location; trade only clean extremes." };
    case "capitulation":
      return { long: 0.9, short: 1, riskScale: 0.5, maxLeverage: 2, text: "Capitulation: protect the evaluation, half risk and 2x at most on everything; this is where higher-timeframe exposure gets built, not where the daily loss limit gets tested." };
    case "bottoming":
      return { long: 1.2, short: 0.8, riskScale: 0.75, maxLeverage: 2, text: "Bottoming: favour longs on higher lows at low leverage (2x at most), so the position survives the retests while the base holds." };
    case "trend_up":
      return { long: 1.2, short: 0.7, riskScale: 1, maxLeverage: 5, text: "Uptrend: buy pullbacks, fade only extremes." };
    case "trend_down":
      return { long: 0.7, short: 1.2, riskScale: 0.75, maxLeverage: 3, text: "Downtrend: sell rallies; longs only on flushes, smaller." };
    default:
      return { long: 1, short: 1, riskScale: 0.75, maxLeverage: 3, text: "No clear structure: smaller size, only the cleanest extremes." };
  }
}

function propLine(label: RegimeLabel, zone: Zone | null, risk: ChangeRisk): string {
  if (label === "range")
    return risk.band === "high"
      ? "Range still holds but the structure is getting old: push to pass the evaluations now, at steady risk, before a break raises the daily loss risk. Propr leverage up to 10x only on high-conviction range-low longs; 3-5x otherwise."
      : "Range regime is the window to pass the evaluations: mean reversion from the bounds, normal risk. Propr leverage up to 10x only on high-conviction range-low entries; 3-5x otherwise.";
  if (label === "capitulation") return "Capitulation: stop pushing the evaluations (half risk or flat, Propr 1-2x) and use funded accounts and capital to build higher-timeframe exposure in steps, at low leverage so a deeper wick can't liquidate it.";
  if (label === "bottoming") return "Bottoming: hold the higher-timeframe exposure built in capitulation at 1-2x; evaluations resume at moderate risk on higher lows.";
  if (label === "trend_up") return "Uptrend: hold exposure, trade evaluations with the trend.";
  if (label === "trend_down") return "Downtrend: evaluations at reduced risk, shorts on rallies; wait for capitulation to build exposure.";
  return `No clear structure${zone ? ` (${ZONE_WORD[zone]})` : ""}: evaluations at reduced risk until the structure is readable.`;
}

/** The market regime: BTC and ETH weighted together, BTC first. When they disagree the lower-risk reading wins. */
export function marketRegime(assets: Record<string, AssetRegime>, cycle: CycleOverlay | null, lead = ["BTC", "ETH"]): MarketRegime | null {
  const leads = lead.map((c) => assets[c]).filter((a): a is AssetRegime => !!a);
  if (!leads.length) return null;
  const primary = leads[0]!;
  const order: RegimeLabel[] = ["capitulation", "trend_down", "unclear", "bottoming", "range", "trend_up"];
  const label = leads.map((a) => a.label).sort((a, b) => order.indexOf(a) - order.indexOf(b))[0]!;
  const withLabel = leads.find((a) => a.label === label) ?? primary;
  const zone = withLabel.range?.zone ?? null;
  const score = Math.round(leads.reduce((s, a) => s + a.changeRisk.score, 0) / leads.length);
  const leans = leads.map((a) => a.changeRisk.lean);
  const changeRisk: ChangeRisk = {
    score,
    band: score >= 60 ? "high" : score >= 35 ? "elevated" : "low",
    lean: leans.every((l) => l === leans[0]) ? leans[0]! : leans.includes("breakdown") ? "breakdown" : "none",
    drivers: [...new Set(leads.flatMap((a) => a.changeRisk.drivers.map((d) => `${a.coin}: ${d}`)))].slice(0, 5),
  };
  const stance = stanceFor(label, zone, changeRisk);
  const cyc = cycle?.vectorState ? ` hl-cycles Vector ${cycle.vectorState.replace(/_/g, " ")}${cycle.wocPhase ? `, WoC ${cycle.wocPhase}` : ""}.` : "";
  const headline = `${LABEL_WORD[label][0]!.toUpperCase()}${LABEL_WORD[label].slice(1)}${zone && label === "range" ? `, ${ZONE_WORD[zone]}` : ""}. ${leads.map((a) => a.summary).join(" ")}${cyc}`;
  return { asOf: primary.asOf, lead: leads.map((a) => a.coin), label, zone, changeRisk, stance, headline, prop: propLine(label, zone, changeRisk), assets, cycle };
}

/** The regime an idea is judged against: its own coin's when known, the market's otherwise. */
export function regimeFor(coin: string, m: MarketRegime): { label: RegimeLabel; zone: Zone | null; risk: ChangeRisk; own: boolean } {
  const a = m.assets[coin];
  if (a && a.label !== "unclear") return { label: a.label, zone: a.range?.zone ?? null, risk: a.changeRisk, own: true };
  return { label: m.label, zone: m.zone, risk: m.changeRisk, own: false };
}

export type IdeaRegime = { label: RegimeLabel; zone: Zone | null; fit: "with" | "neutral" | "against"; weight: number; riskScale: number; maxLeverage: number; note: string };

/** Weights an idea's score by the regime and attaches the regime read. Never raises risk. */
export function applyRegime(idea: Idea, m: MarketRegime): Idea {
  const r = regimeFor(idea.coin, m);
  const s = stanceFor(r.label, r.zone, r.risk);
  let weight = idea.side === "long" ? s.long : s.short;
  // Mean reversion is the native trade of a range; a flush long at the range low is the cleanest of all.
  if (r.label === "range" && (idea.setup === "fade_extension" || idea.setup === "flush_reversion")) weight *= 1.1;
  if (r.label === "capitulation" && idea.setup === "flush_reversion") weight *= 1.1;
  weight = Math.round(weight * 100) / 100;
  const fit: IdeaRegime["fit"] = weight >= 1.1 ? "with" : weight <= 0.9 ? "against" : "neutral";
  const riskScale = Math.min(1, fit === "against" ? s.riskScale * 0.75 : s.riskScale);
  // Full leverage only for trades with the regime; neutral trades get half the ceiling, trades against it 3x at most.
  const maxLeverage = fit === "with" ? s.maxLeverage : fit === "neutral" ? Math.max(2, Math.floor(s.maxLeverage / 2)) : Math.min(3, s.maxLeverage);
  const where = r.zone && r.label === "range" ? `range ${ZONE_WORD[r.zone]}` : LABEL_WORD[r.label];
  const note = `${r.own ? idea.coin : "market"} ${where}: ${fit === "with" ? "with the regime" : fit === "against" ? "against the regime" : "neutral"}${riskScale < 1 ? `, risk ×${riskScale.toFixed(2)}` : ""}, Propr leverage ≤${maxLeverage}x`;
  return { ...idea, score: idea.score * weight, regime: { label: r.label, zone: r.zone, fit, weight, riskScale: Math.round(riskScale * 100) / 100, maxLeverage, note } };
}

// ---------- hl-cycles overlay ----------

/** hl-cycles publishes vector.json and overview.json as static files. Any failure returns null, never throws. */
export async function fetchCycle(base: string, f: typeof fetch): Promise<CycleOverlay | null> {
  const root = base.replace(/\/+$/, "");
  const get = async (p: string) => {
    const r = await f(`${root}/api/${p}`, { signal: AbortSignal.timeout(10_000), redirect: "follow" });
    if (!r.ok) throw new Error(`${p} ${r.status}`);
    return (await r.json()) as any;
  };
  const [v, o] = await Promise.all([get("vector.json"), get("overview.json").catch(() => null)]);
  const states = ["strong_risk_on", "mild_risk_on", "mild_risk_off", "strong_risk_off"];
  const state = states.includes(v?.regime?.state) ? v.regime.state : null;
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  const head = Array.isArray(v?.compass?.headline) ? v.compass.headline : null;
  return {
    vectorState: state,
    vectorSince: num(v?.regime?.since) != null ? iso(v.regime.since) : null,
    riskOff: num(v?.regime?.riskOff),
    wocPhase: typeof v?.wocPhase === "string" ? v.wocPhase : null,
    htfPhase: typeof o?.htf?.phase === "string" ? o.htf.phase : null,
    compass: num(v?.compass?.score) ?? (head ? num(head[head.length - 1]) : null),
    asOf: num(v?.asOf) != null ? iso(v.asOf) : null,
    source: root,
  };
}

export const DEFAULT_HL_CYCLES_URL = "https://kygura.github.io/hl-cycles";
