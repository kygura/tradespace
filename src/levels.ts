// Liquidity levels and sweeps. Stops and liquidations cluster at obvious levels (prior highs and lows, equal highs,
// round numbers); a bar that wicks through one, clears what rested there and closes back inside has swept it. Pure:
// 4h and 1d bars are built from the 1h history the scan already holds, nothing is fetched here.
import { zigzag } from "./regime.ts";
import { atr } from "./stats.ts";
import type { Bar, LiqSummary } from "./types.ts";

const H = 3_600_000;
const D = 24 * H;
const W = 7 * D;

export type LiqLevel = {
  px: number;
  side: "high" | "low";
  source: "range20" | "pdh" | "pdl" | "pwh" | "pwl" | "range12w" | "equal" | "round";
  /** Swing points that formed the level (equal highs/lows); 1 for the others, summed when levels merge. */
  touches: number;
  /** Short label for the signal text: PDL, PWH, 4h range high, equal lows… */
  key: string;
};

export type Sweep = { level: LiqLevel; tf: "4h" | "1d"; side: "high" | "low"; depthAtr: number; reclaimed: boolean; wickShare: number };

/** The nearest liquidation cluster on the swept side, from hypertrade's /liqmap/board (it publishes no buckets). */
export type BoardCluster = { priceLo: number; priceHi: number; distancePct: number; notionalUsd: number };

/** A sweep on the last closed 4h or 1d bar, with what the scan could confirm it with. */
export type SweepRead = Sweep & {
  /** Sweep bar open time and its span. */
  t: number;
  spanMs: number;
  /** The wick extreme (high for a high sweep, low for a low sweep). */
  extreme: number;
  /** ATR of the sweep's timeframe, the unit of depthAtr. */
  atr: number;
  /** OKX liquidations on the swept side inside the sweep bar (low sweep: longs). Null without the feed. The feed only
   * reaches back as far as its last few hundred events, so an older bar can read short. */
  liqUsd: number | null;
  /** The feed's page ends after the bar opened, so `liqUsd` is a floor, not the bar's total; minutes the feed reaches back. */
  liqPartialMin?: number;
  /** hypertrade's nearest liquidation cluster on the swept side, when HYPERTRADE_URL answers. */
  hypertrade?: BoardCluster | null;
};

/** What sweepRead counts: at least this deep (in the timeframe's ATR), with at least this share of the bar's range
 * beyond the level, and closed against the sweep (reclaimed). On a random walk that leaves about 5% of 4h bars and 7%
 * of daily bars; a plain 0.1 ATR poke through any level happens on a third to a half of them. */
export const MIN_SWEEP_ATR = 0.25;
export const MIN_WICK_SHARE = 0.25;

const PRIORITY: Record<LiqLevel["source"], number> = { equal: 5, pwh: 4, pwl: 4, pdh: 3, pdl: 3, range20: 2, range12w: 2, round: 1 };

/** Closed `spanMs` bars from 1h bars, aligned to UTC (the day at 00:00, 4h at 00/04/08…). A bucket that ends after
 * `now` or has under half its hours is dropped. */
export function resample(bars1h: Bar[], spanMs: number, now: number): Bar[] {
  const out: Bar[] = [];
  let cur: Bar | null = null;
  let n = 0;
  const flush = () => {
    if (cur && cur.t + spanMs <= now && n >= spanMs / H / 2) out.push(cur);
  };
  for (const b of bars1h) {
    const t = Math.floor(b.t / spanMs) * spanMs;
    if (!cur || cur.t !== t) {
      flush();
      cur = { t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v };
      n = 1;
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v += b.v;
      n++;
    }
  }
  flush();
  return out;
}

/** Monday 00:00 UTC of the week holding `t` (1970-01-05 was a Monday). */
const weekStart = (t: number) => Math.floor((t - 4 * D) / W) * W + 4 * D;

const clean = (x: number) => Number(x.toPrecision(12));

/** Nearest round level above and below `mark`: step 10^(floor(log10 mark) − 1) × {5, 2.5, 1}, the coarsest step whose
 * level lies within 1 ATR(1d), one per side. */
export function roundLevels(mark: number, atr1d: number): LiqLevel[] {
  if (!(mark > 0) || !(atr1d > 0)) return [];
  const base = 10 ** (Math.floor(Math.log10(mark)) - 1);
  const out: LiqLevel[] = [];
  for (const side of ["high", "low"] as const) {
    for (const m of [5, 2.5, 1]) {
      const step = base * m;
      const px = clean(side === "high" ? (Math.floor(mark / step + 1e-9) + 1) * step : (Math.ceil(mark / step - 1e-9) - 1) * step);
      if (Math.abs(px - mark) <= atr1d) {
        out.push({ px, side, source: "round", touches: 1, key: "round" });
        break;
      }
    }
  }
  return out;
}

/** Equal highs/lows: two or more zigzag pivots on the 4h bars of the last 30 days within max(0.1 ATR(1d), 15 bp) of each
 * other, with no 4h close beyond them since the first. The level sits at the outermost pivot; touches = pivots. */
export function equalLevels(c4h: Bar[], atr1d: number, now: number): LiqLevel[] {
  const bars = c4h.filter((b) => b.t >= now - 30 * D);
  const last = bars.at(-1);
  if (bars.length < 6 || !last || !(atr1d > 0)) return [];
  const { pivots } = zigzag(bars, Math.max(0.005, (0.5 * atr1d) / last.c));
  const out: LiqLevel[] = [];
  for (const kind of ["high", "low"] as const) {
    const ps = pivots.filter((p) => p.kind === kind).sort((a, b) => a.px - b.px);
    let i = 0;
    while (i < ps.length) {
      const tol = Math.max(0.1 * atr1d, 0.0015 * ps[i]!.px);
      let j = i;
      while (j + 1 < ps.length && ps[j + 1]!.px - ps[i]!.px <= tol) j++;
      const group = ps.slice(i, j + 1);
      i = j + 1;
      if (group.length < 2) continue;
      const px = kind === "high" ? group.at(-1)!.px : group[0]!.px;
      const first = Math.min(...group.map((p) => p.i));
      const broken = bars.slice(first + 1).some((b) => (kind === "high" ? b.c > px : b.c < px));
      if (!broken) out.push({ px, side: kind, source: "equal", touches: group.length, key: kind === "high" ? "equal highs" : "equal lows" });
    }
  }
  return out;
}

/**
 * The obvious levels around `mark` from closed 4h and 1d bars before `now`: the 20-bar 4h range, previous day and week
 * high/low, the extremes of the available daily history (up to 12 weeks; skipped under 4), equal highs/lows and the
 * nearest round numbers. Highs above mark and lows below it only. Levels within 0.1 ATR(1d) of each other merge into
 * the higher-priority one (equal > week > day > range > round), touches summed.
 */
export function liquidityLevels(o: { mark: number; c4h: Bar[]; c1d: Bar[]; atr1d: number; now: number }): LiqLevel[] {
  const { mark, atr1d, now } = o;
  const c4h = o.c4h.filter((b) => b.t + 4 * H <= now);
  const c1d = o.c1d.filter((b) => b.t + D <= now);
  const raw: LiqLevel[] = [];
  const hl = (bars: Bar[], hi: LiqLevel["source"], lo: LiqLevel["source"], hiKey: string, loKey: string) => {
    if (!bars.length) return;
    raw.push({ px: Math.max(...bars.map((b) => b.h)), side: "high", source: hi, touches: 1, key: hiKey });
    raw.push({ px: Math.min(...bars.map((b) => b.l)), side: "low", source: lo, touches: 1, key: loKey });
  };
  if (c4h.length >= 20) hl(c4h.slice(-20), "range20", "range20", "4h range high", "4h range low");
  const pd = c1d.at(-1);
  if (pd && pd.t + 2 * D > now) hl([pd], "pdh", "pdl", "PDH", "PDL");
  const pw = c1d.filter((b) => weekStart(b.t) === weekStart(now) - W);
  if (pw.length >= 5) hl(pw, "pwh", "pwl", "PWH", "PWL");
  const hist = c1d.filter((b) => b.t >= now - 84 * D);
  if (hist.length >= 28) hl(hist, "range12w", "range12w", `${hist.length}d high`, `${hist.length}d low`);
  raw.push(...equalLevels(c4h, atr1d, now), ...roundLevels(mark, atr1d));

  const kept: LiqLevel[] = [];
  const tol = 0.1 * atr1d;
  for (const l of raw.filter((x) => (x.side === "high" ? x.px > mark : x.px < mark)).sort((a, b) => PRIORITY[b.source] - PRIORITY[a.source])) {
    const k = kept.find((x) => x.side === l.side && Math.abs(x.px - l.px) <= tol);
    if (k) k.touches += l.touches;
    else kept.push({ ...l });
  }
  return kept.sort((a, b) => a.px - b.px);
}

/** The level a bar swept: wick beyond it, close back inside. When it swept several, the farthest one its wick reached;
 * when it swept both sides, the deeper. `reclaimed` = the bar also closed against the sweep (green after a low sweep). */
export function sweepOf(bar: Bar, levels: LiqLevel[], atrv: number, tf: Sweep["tf"] = "4h"): Sweep | null {
  if (!(atrv > 0)) return null;
  const range = bar.h - bar.l;
  const highs = levels.filter((l) => l.side === "high" && bar.h > l.px && bar.c <= l.px).sort((a, b) => b.px - a.px);
  const lows = levels.filter((l) => l.side === "low" && bar.l < l.px && bar.c >= l.px).sort((a, b) => a.px - b.px);
  const cands: Sweep[] = [];
  const hi = highs[0];
  const lo = lows[0];
  if (hi) cands.push({ level: hi, tf, side: "high", depthAtr: (bar.h - hi.px) / atrv, reclaimed: bar.c <= bar.o, wickShare: range > 0 ? (bar.h - hi.px) / range : 0 });
  if (lo) cands.push({ level: lo, tf, side: "low", depthAtr: (lo.px - bar.l) / atrv, reclaimed: bar.c >= bar.o, wickShare: range > 0 ? (lo.px - bar.l) / range : 0 });
  return cands.sort((a, b) => b.depthAtr - a.depthAtr)[0] ?? null;
}

/** OKX liquidations on one side inside [t, t + span). Null when the feed carried no event list. */
export function liqInWindow(liq: LiqSummary | null, side: "long" | "short", t: number, span: number): number | null {
  if (!liq?.events) return null;
  return liq.events.filter((e) => e.side === side && e.t >= t && e.t < t + span).reduce((a, e) => a + e.usd, 0);
}

/** True when the feed was a full page whose oldest fill is after `t`: fills before that exist but were not returned. */
export function liqFeedShort(liq: LiqSummary | null, t: number): boolean {
  return !!liq?.full && liq.oldest != null && liq.oldest > t;
}

/** Checks the last closed 1d bar, then the last closed 4h bar, against the levels standing before it. The daily sweep
 * wins when both swept. Shallow, small-wick or unreclaimed sweeps are ignored (MIN_SWEEP_ATR, MIN_WICK_SHARE). */
export function sweepRead(bars1h: Bar[], now: number, liq: LiqSummary | null = null): SweepRead | null {
  const c4h = resample(bars1h, 4 * H, now);
  const c1d = resample(bars1h, D, now);
  for (const [tf, bars, span] of [["1d", c1d, D], ["4h", c4h, 4 * H]] as const) {
    const bar = bars.at(-1);
    if (!bar || bars.length < 16) continue;
    const prior = bars.slice(0, -1);
    const d1 = c1d.filter((b) => b.t + D <= bar.t);
    const atr1d = atr(d1, 14);
    const atrTf = atr(prior, 14);
    const mark = prior.at(-1)!.c;
    if (!atr1d || !atrTf) continue;
    const levels = liquidityLevels({ mark, c4h: c4h.filter((b) => b.t < bar.t), c1d: d1, atr1d, now: bar.t });
    const s = sweepOf(bar, levels, atrTf, tf);
    if (!s || s.depthAtr < MIN_SWEEP_ATR || s.wickShare < MIN_WICK_SHARE || !s.reclaimed) continue;
    const short = liqFeedShort(liq, bar.t);
    return {
      ...s,
      t: bar.t,
      spanMs: span,
      extreme: s.side === "high" ? bar.h : bar.l,
      atr: atrTf,
      liqUsd: liqInWindow(liq, s.side === "low" ? "long" : "short", bar.t, span),
      ...(short ? { liqPartialMin: Math.max(0, Math.round((now - liq!.oldest!) / 60_000)) } : {}),
    };
  }
  return null;
}
