// Threshold triggers: which measurements are worth a look, as events with a severity. Pure. Each event has a dedupe
// key; a key that fired inside its cooldown is dropped, so a reading that stays extreme fires once, not every tick.
import type { Bar } from "../types.ts";
import { FACTOR_COIN } from "./measure.ts";
import { spotPerpBrief } from "./spot-perp.ts";
import { trapBrief } from "./trap.ts";
import { fundingLean, liqLarge } from "./units.ts";
import type { CoinSnapshot, Line, RadarEvent, Severity, Side, WatchState } from "./types.ts";

const M = 60_000;
const H = 60 * M;

/** Starting values only. Every one can be changed without a deploy in radar/config.json on the control branch
 * (src/watch/config.ts); moves are already measured against recent volatility (z), and the edge distance can be too. */
export type Triggers = {
  edgePct: number;
  edgeRearmPct: number;
  /** When set, the edge distance is this many 1h ATRs instead of edgePct (and the re-arm twice that). */
  edgeAtr: number | null;
  oiDropZ: number;
  oiDropHighZ: number;
  fundingLean: number;
  fundingHighLean: number;
  fundingSpreadLean: number;
  moveZ: number;
  moveHighZ: number;
  moveResidZ: number;
  moveResidHighZ: number;
  crowdFundingZ: number;
  crowdFundingPctile: number;
  crowdMinLean: number;
  crowdOiPctile: number;
  crowdMaxFollowZ: number;
  liqOiShare: number;
  liqOneSided: number;
  cooldownMs: Record<RadarEvent["kind"], number>;
};

export const DEFAULT_TRIGGERS: Triggers = {
  /** Edge alert when price is within this many of the coin's 1h ATRs of a zone, re-armed at twice that. The % pair is
   * used only for a coin whose ATR is not known yet. */
  edgeAtr: 2,
  edgePct: 1,
  edgeRearmPct: 2,
  /** OI drop in coins over 1h or 4h, in robust sigmas of the coin's own changes of that length: medium, high. */
  oiDropZ: 3,
  oiDropHighZ: 5,
  /** A day of funding away from resting as a share of the coin's daily ATR (units.ts fundingLean), either way: medium,
   * high; and the same unit for the spread across venues. */
  fundingLean: 0.03,
  fundingHighLean: 0.09,
  fundingSpreadLean: 0.025,
  /** |z| of the last closed 15m or 1h return: medium, high. Robust z of 15m and 1h returns runs fat-tailed: on a 30-day
   * replay over 7 crypto and 7 equity perps (docs/radar-watch.md "Replay and fire rates") 2/3 fired ~430 high a week,
   * 5/4 (with the residual cuts below) ~45; equities read by US session (measure.ts sessionBarZ). */
  moveZ: 3,
  moveHighZ: 5,
  /** |z| of the same bar's residual net of its market (BTC for crypto, the Nasdaq-100 perp for equities), same sign
   * as the move, for every coin but the markets themselves: a move is medium only past moveResidZ and high only past
   * moveResidHighZ, so a market-wide move is one BTC event, not one per coin. Below moveResidZ (or the other sign) it
   * is low: the market carried it. Without a residual (no market bars, under 40 4h pairs for the beta) it is medium
   * at most. hypertrade's residual cuts sit at ~0.8 of its own-move cuts (9/11, 6/7.5, 5/6), and so do these. */
  moveResidZ: 2.4,
  moveResidHighZ: 4,
  /** crowded_asymmetry, hypertrade's DEFAULT_EXTREME_THRESHOLDS.crowded: HL funding at the `crowdFundingPctile` of its
   * history and `crowdFundingZ` robust sigmas, at least `crowdMinLean` away from resting either way; CEX OI (coins) at the
   * `crowdOiPctile` of its history; the 24h move in the crowd's direction at most `crowdMaxFollowZ` sigmas (flat or
   * against). History is the 7 days the watch has (hypertrade read 30). */
  crowdFundingZ: 5,
  crowdFundingPctile: 0.99,
  crowdMinLean: 0.06,
  crowdOiPctile: 0.95,
  crowdMaxFollowZ: 0.5,
  /** One-sided OKX liquidations in the last hour, as a share of the coin's Hyperliquid OI. */
  liqOiShare: 0.001,
  liqOneSided: 0.8,
  cooldownMs: {
    edge: 30 * M, // edgeSpent is the real gate: once per approach, re-armed when price leaves
    sweep_a: 0,
    sweep_b: 0,
    sweep_c: 0,
    sweep_abc: 0, // keyed on the sweep's own start, so once per sweep
    oi_drop: 2 * H,
    funding_extreme: 4 * H,
    funding_spread: 8 * H,
    move_2sigma: H,
    liq_burst: 2 * H,
    line_close: 0, // keyed on the bar
    level_sweep: 0, // keyed on the bar
    narrative_crowded: 6 * H,
    crowded_asymmetry: 24 * H,
    breadth: 0, // keyed on the UTC day (src/watch/breadth.ts)
    novelty: 0, // once per daily bar (src/watch/novelty.ts keeps its own cooldown)
    range_break: 0, // keyed on the bar
  },
};
/** The defaults, under the name the tests and docs use. */
export const TRIGGERS = DEFAULT_TRIGGERS;

/** The edge distance and re-arm distance for a coin, in %: ATR-relative when edgeAtr is set and ATR is known. */
export function edgeBand(s: CoinSnapshot, cfg: Triggers): { near: number; rearm: number } {
  if (cfg.edgeAtr != null && s.atrPct.h1 != null) return { near: cfg.edgeAtr * s.atrPct.h1, rearm: 2 * cfg.edgeAtr * s.atrPct.h1 };
  return { near: cfg.edgePct, rearm: cfg.edgeRearmPct };
}

type Candidate = Omit<RadarEvent, "id" | "t"> & { key: string };

/** A price move under this many 1h ATRs (scaled by the square root of the window's hours) reads as flat beside an OI
 * drop: no side was flushed. hypertrade's oi_flush asked for a 1.5σ price move before it named a side. */
export const FLUSH_MIN_ATR = 0.5;

/** Which side an OI drop flushed, from the price move over the same window: down = longs, up = shorts, under the flat
 * band (FLUSH_MIN_ATR × ATR1h × √hours, or any non-zero move when ATR is unknown) or unknown = null. Symmetric. Pure. */
export function oiFlushSide(pricePct: number | null, atrPctH1: number | null, hours: number): { side: Side | null; pricePct: number | null; flatBelowPct: number | null } {
  const flatBelowPct = atrPctH1 == null ? null : ratio(FLUSH_MIN_ATR * atrPctH1 * Math.sqrt(hours));
  if (pricePct == null || pricePct === 0 || Math.abs(pricePct) < (flatBelowPct ?? 0)) return { side: null, pricePct, flatBelowPct };
  return { side: pricePct < 0 ? "long" : "short", pricePct, flatBelowPct };
}

const RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
const LEVEL = ["high", "medium", "low"] as const;
/** The quieter of two severities. */
const weaker = (a: Severity, b: Severity): Severity => LEVEL[Math.max(RANK[a], RANK[b])]!;
const ratio = (x: number) => Math.round(x * 100) / 100;

const fmt = (x: number) => (x >= 1000 ? Math.round(x).toLocaleString("en-US") : String(+x.toPrecision(5)));
const pct = (x: number) => `${x > 0 ? "+" : ""}${x.toFixed(1)}%`;
const usd = (x: number) => (x >= 1e6 ? `$${(x / 1e6).toFixed(1)}M` : `$${Math.round(x / 1e3)}k`);

/** Candidate events for one coin. `sweepDone` holds this tick's sweep transitions per zone id. */
export function coinCandidates(s: CoinSnapshot, sweepDone: Record<string, Array<"a" | "b" | "c" | "abc">>, state: WatchState, cfg: Triggers = DEFAULT_TRIGGERS): Candidate[] {
  const out: Candidate[] = [];
  const c = s.coin;
  const band = edgeBand(s, cfg);

  for (const z of s.zones) {
    const k = `${c}|edge|${z.id}`;
    if (state.edgeSpent[k] && z.distPct >= band.rearm) delete state.edgeSpent[k];
    if (!state.edgeSpent[k] && z.distPct <= band.near) {
      state.edgeSpent[k] = true;
      out.push({
        key: k,
        coin: c,
        kind: "edge",
        severity: "medium",
        side: z.side,
        zoneId: z.id,
        text: `${c} ${fmt(s.mark)} ${z.inside ? "inside" : `${z.distPct.toFixed(2)}% from`} ${z.label} (${fmt(z.lo)}–${fmt(z.hi)}), ${z.side} zone`,
        facts: { mark: s.mark, zone: z },
      });
    }
  }

  for (const f of s.sweeps) {
    const z = s.zones.find((x) => x.id === f.zoneId);
    for (const step of sweepDone[f.zoneId] ?? []) {
      const kind = `sweep_${step}` as const;
      const severity: Severity = step === "abc" ? "high" : step === "c" && f.b ? "high" : step === "a" ? "medium" : "medium";
      const what = {
        a: `swept ${z?.label ?? f.zoneId} (extreme ${fmt(f.extreme ?? s.mark)}, ${f.overshootPct?.toFixed(2) ?? "?"}% past the far edge)`,
        b: `OI reset ${f.oiResetPct?.toFixed(1)}% from the pre-sweep peak with funding flat (${s.funding.hl.toFixed(1)}% APR)`,
        c: `closed back across ${z?.label ?? f.zoneId}'s near edge`,
        abc: `sweep pattern complete at ${z?.label ?? f.zoneId}: swept, OI reset ${f.oiResetPct?.toFixed(1)}%, closed back`,
      }[step];
      out.push({ key: `${c}|${kind}|${f.zoneId}|${f.armedAt}`, coin: c, kind, severity, side: f.side, zoneId: f.zoneId, text: `${c} ${f.side}: ${what}`, facts: { mark: s.mark, flags: f, zone: z ?? null } });
    }
  }

  for (const [w, v, z] of [["1h", s.oi.h1, s.oiZ?.h1], ["4h", s.oi.h4, s.oiZ?.h4]] as const) {
    if (v != null && z != null && z <= -cfg.oiDropZ) {
      const high = z <= -cfg.oiDropHighZ;
      // hypertrade's oi_flush side: OI collapsing while price falls flushed longs, while it rises flushed shorts.
      const flush = oiFlushSide(w === "1h" ? s.chg.h1 : s.chg.h4, s.atrPct.h1, w === "1h" ? 1 : 4);
      const move = flush.pricePct == null ? "price n/a" : `price ${pct(flush.pricePct)}${flush.side ? `: ${flush.side}s flushed` : ", flat"}`;
      out.push({ key: `${c}|oi_drop|${w}|${high ? "high" : "med"}`, coin: c, kind: "oi_drop", severity: high ? "high" : "medium", pastCut: ratio(-z / (high ? cfg.oiDropHighZ : cfg.oiDropZ)), text: `${c} OI ${pct(v)} in ${w}, ${z.toFixed(1)}σ of its own (${move})`, facts: { window: w, oiPct: v, oiZ: z, pricePct: flush.pricePct, flushed: flush.side, flatBelowPct: flush.flatBelowPct, chg: s.chg, funding: s.funding.hl } });
    }
  }

  const lean = fundingLean(s.funding.hl, s.atrPct.d1);
  const fa = lean != null && Math.sign(lean) === Math.sign(s.funding.hl) ? Math.abs(lean) : 0;
  if (fa >= cfg.fundingLean) {
    const side: Side = s.funding.hl > 0 ? "long" : "short";
    const high = fa >= cfg.fundingHighLean;
    out.push({ key: `${c}|funding_extreme|${side}|${high ? "high" : "med"}`, coin: c, kind: "funding_extreme", severity: high ? "high" : "medium", pastCut: ratio(fa / (high ? cfg.fundingHighLean : cfg.fundingLean)), side, text: `${c} Hyperliquid funding ${s.funding.hl.toFixed(0)}% APR (${side}s paying ${(fa * 100).toFixed(1)}% of its daily ATR a day)`, facts: { funding: s.funding, lean } });
  }
  const spreadLean = s.funding.spread != null && s.atrPct.d1 ? s.funding.spread / 365 / s.atrPct.d1 : null;
  if (s.funding.spread != null && spreadLean != null && spreadLean >= cfg.fundingSpreadLean) {
    out.push({ key: `${c}|funding_spread`, coin: c, kind: "funding_spread", severity: "low", pastCut: ratio(spreadLean / cfg.fundingSpreadLean), text: `${c} funding spread ${s.funding.spread.toFixed(0)}% APR across venues`, facts: { funding: s.funding } });
  }

  // A move is judged on its own z and, for every coin but a market itself (BTC, the equity index), on the same bar's
  // residual net of its market: the quieter of the two.
  const factor = s.moves ? s.moves.vs == null : c === FACTOR_COIN;
  const beta = s.moves?.beta ?? null;
  for (const [w, z, chg, zr, gap] of [["15m", s.z.m15, s.chg.m15, s.moves?.barResidualZ.m15 ?? null, s.gapPct?.m15 ?? null], ["1h", s.z.h1, s.chg.h1, s.moves?.barResidualZ.h1 ?? null, s.gapPct?.h1 ?? null]] as const) {
    if (z == null || Math.abs(z) < cfg.moveZ) continue;
    const own: Severity = Math.abs(z) >= cfg.moveHighZ ? "high" : "medium";
    const withMove = zr != null && Math.sign(zr) === Math.sign(z);
    const resid: Severity = factor ? "high" : zr == null ? "medium" : !withMove ? "low" : Math.abs(zr) >= cfg.moveResidHighZ ? "high" : Math.abs(zr) >= cfg.moveResidZ ? "medium" : "low";
    const severity = weaker(own, resid);
    const ownCut = severity === "high" ? cfg.moveHighZ : cfg.moveZ;
    const residCut = severity === "high" ? cfg.moveResidHighZ : cfg.moveResidZ;
    const pastCut = ratio(factor || zr == null || severity === "low" ? Math.abs(z) / ownCut : Math.min(Math.abs(z) / ownCut, Math.abs(zr) / residCut));
    const mkt = s.moves?.vs ?? FACTOR_COIN;
    const vs = factor ? "" : zr == null ? `, vs ${mkt} n/a` : `, ${zr.toFixed(1)}σ vs ${mkt} (beta ${beta?.toFixed(2)})`;
    out.push({
      // A low (market-carried) move keeps its own key, so it never holds back a later move of the coin's own.
      key: `${c}|move_2sigma|${w}|${z > 0 ? "up" : "down"}${severity === "low" ? "|low" : ""}`,
      coin: c,
      kind: "move_2sigma",
      severity,
      pastCut,
      // An equity's opening bar is read by its gap from the prior session close (measure.ts sessionBarZ).
      text: gap != null ? `${c} opening ${w} bar ${pct(gap)} from the prior close, ${z.toFixed(1)}σ of opening gaps${vs}` : `${c} last ${w} bar ${z.toFixed(1)}σ (${chg == null ? "n/a" : pct(chg)} over ${w})${vs}`,
      facts: { window: w, z, zResid: zr, beta, chg: s.chg, ...(gap != null ? { gapPct: gap } : {}), trap: trapBrief(s.trap), ...(spotPerpBrief(s.spotPerp) ? { flow: spotPerpBrief(s.spotPerp) } : {}) },
    });
  }

  // crowded_asymmetry: funding at an extreme of its own history, OI near its high, price flat or against the crowd.
  const cr = s.crowd;
  if (cr && s.funding.hl !== 0) {
    const d = Math.sign(s.funding.hl);
    const extreme = d > 0 ? cr.fundingPctile >= cfg.crowdFundingPctile && cr.fundingZ != null && cr.fundingZ >= cfg.crowdFundingZ : cr.fundingPctile <= 1 - cfg.crowdFundingPctile && cr.fundingZ != null && cr.fundingZ <= -cfg.crowdFundingZ;
    if (extreme && lean != null && d * lean >= cfg.crowdMinLean && cr.oiPctile >= cfg.crowdOiPctile && cr.z24h != null && d * cr.z24h <= cfg.crowdMaxFollowZ) {
      const side: Side = d > 0 ? "short" : "long";
      const ord = (q: number, hours: number) => `${Math.min(100, Math.round(q * 100))}th pctile ${Math.round(hours / 24)}d`;
      out.push({
        key: `${c}|crowded_asymmetry|${side}`,
        coin: c,
        kind: "crowded_asymmetry",
        severity: "medium",
        side,
        // hypertrade's pastCut for crowded: the smaller of the funding z and the APR bar ratios (the z runs high on flat weeks).
        pastCut: ratio(Math.min(Math.abs(cr.fundingZ!) / cfg.crowdFundingZ, (d * lean) / cfg.crowdMinLean)),
        text: `${c} funding ${s.funding.hl.toFixed(0)}% APR (${ord(cr.fundingPctile, cr.hours.funding)}, ${cr.fundingZ!.toFixed(1)}σ), OI ${ord(cr.oiPctile, cr.hours.oi)}, 24h ${s.chg.h24 == null ? "n/a" : pct(s.chg.h24)} (${cr.z24h.toFixed(1)}σ)`,
        facts: { funding: s.funding, crowd: cr, chg: s.chg, trap: trapBrief(s.trap) },
      });
    }
  }

  if (s.liq) {
    const tot = s.liq.long1h + s.liq.short1h;
    const longShare = tot > 0 ? s.liq.long1h / tot : 0;
    if (liqLarge(tot, s.oi.hlUsd, cfg.liqOiShare) && Math.max(longShare, 1 - longShare) >= cfg.liqOneSided) {
      const side: Side = longShare >= 0.5 ? "long" : "short";
      out.push({ key: `${c}|liq_burst|${side}`, coin: c, kind: "liq_burst", severity: "medium", pastCut: ratio(tot / (cfg.liqOiShare * s.oi.hlUsd)), side, text: `${c} ${usd(tot)} ${s.liq.venue} liquidations in ${s.liq.windowMin < 60 ? `the last ${s.liq.windowMin}m the feed covers` : "1h"}, ${Math.round(Math.max(longShare, 1 - longShare) * 100)}% ${side}s`, facts: { liq: s.liq } });
    }
  }

  if (s.levelSweep) {
    const l = s.levelSweep;
    out.push({ key: `${c}|level_sweep|${l.tf}|${l.t}`, coin: c, kind: "level_sweep", severity: "medium", side: l.side === "low" ? "long" : "short", text: `${c} ${l.tf} bar swept the ${l.level.key} at ${fmt(l.level.px)} by ${l.depthAtr.toFixed(2)} ATR and closed back inside`, facts: { sweep: l } });
  }
  return out;
}

/** Bar lengths the lines are checked on. */
const TF_MS = { "1h": H, "4h": 4 * H, "1d": 24 * H } as const;

/** A line fires once per bar of its timeframe that closes beyond it, from the first one to close after it was set. */
export function lineCandidates(lines: Line[], coin: string, closed: Record<Line["tf"], Bar | null>): Candidate[] {
  return lines
    .filter((l) => l.coin === coin)
    .flatMap((l) => {
      const b = closed[l.tf];
      if (!b || b.t + TF_MS[l.tf] <= Date.parse(l.setAt)) return [];
      const hit = l.when === "close_above" ? b.c > l.px : b.c < l.px;
      return hit ? [{ key: `${coin}|line_close|${l.id}|${b.t}`, coin, kind: "line_close" as const, severity: "high" as const, text: `${coin} ${l.tf} closed ${fmt(b.c)}, ${l.when === "close_above" ? "above" : "below"} ${l.label} (${fmt(l.px)})`, facts: { line: l, bar: b } }] : [];
    });
}

/** Closed 1h bars before the one that breaks: the range a close must leave. */
export const RANGE_BARS = 24;

/** A closed 1h bar (within `fresh` of its close) that closes outside the high or low of the RANGE_BARS closed 1h bars
 * before it. Ported from propr-desk's volatility wake (agent/src/vol.ts), the half that the watch lacked: its other
 * half, a bar's range in ATRs, is move_2sigma here. Once per bar; the side is the break's own direction, and the
 * routine decides whether it is a breakout or a trap. */
export function rangeBreakCandidates(coin: string, bars1h: Bar[], now: number, fresh = 30 * M): Candidate[] {
  const end = Math.floor(now / H) * H;
  if (now - end > fresh) return [];
  const closed = bars1h.filter((b) => b.t < end).sort((a, b) => a.t - b.t);
  const last = closed.at(-1);
  if (!last || last.t !== end - H || closed.length < RANGE_BARS + 1) return [];
  const before = closed.slice(-RANGE_BARS - 1, -1);
  const hi = Math.max(...before.map((b) => b.h)), lo = Math.min(...before.map((b) => b.l));
  const up = last.c > hi, down = last.c < lo;
  if (!up && !down) return [];
  const edge = up ? hi : lo;
  return [{
    key: `${coin}|range_break|${last.t}`,
    coin,
    kind: "range_break" as const,
    severity: "medium" as const,
    side: up ? ("long" as const) : ("short" as const),
    pastCut: Math.abs(last.c - edge) / Math.max(hi - lo, 1e-9),
    text: `${coin} 1h closed ${fmt(last.c)}, ${up ? "above" : "below"} the ${RANGE_BARS}h ${up ? "high" : "low"} ${fmt(edge)}`,
    facts: { bar: last, rangeHigh: hi, rangeLow: lo, bars: RANGE_BARS },
  }];
}

/** Drop candidates inside their cooldown, stamp the rest, record them in state. Highest severity first, then furthest
 * past its cut. */
export function dedupe(cands: Candidate[], state: WatchState, now: number, cfg: Triggers = DEFAULT_TRIGGERS): RadarEvent[] {
  const out: RadarEvent[] = [];
  for (const { key, ...e } of cands) {
    const last = state.fired[key];
    const cd = cfg.cooldownMs[e.kind];
    if (last != null && (cd === 0 || now - last < cd)) continue;
    state.fired[key] = now;
    out.push({ id: `${now.toString(36)}-${out.length}`, t: new Date(now).toISOString(), ...e });
  }
  // Keys older than two days can go; nothing cools down for longer.
  for (const [k, t] of Object.entries(state.fired)) if (now - t > 48 * H) delete state.fired[k];
  return out.sort((a, b) => RANK[a.severity] - RANK[b.severity] || (b.pastCut ?? 0) - (a.pastCut ?? 0));
}

/** The last bar of each timeframe that closed within the last `fresh` ms (so a line fires near its close, not later). */
export function lastClosed(bars1h: Bar[], now: number, fresh = 30 * M): Record<Line["tf"], Bar | null> {
  const out = { "1h": null, "4h": null, "1d": null } as Record<Line["tf"], Bar | null>;
  for (const tf of ["1h", "4h", "1d"] as const) {
    const span = TF_MS[tf];
    const end = Math.floor(now / span) * span;
    if (now - end > fresh) continue;
    const parts = bars1h.filter((b) => b.t >= end - span && b.t < end);
    if (parts.length < span / H) continue;
    out[tf] = { t: end - span, o: parts[0]!.o, h: Math.max(...parts.map((b) => b.h)), l: Math.min(...parts.map((b) => b.l)), c: parts.at(-1)!.c, v: parts.reduce((a, b) => a + b.v, 0) };
  }
  return out;
}
