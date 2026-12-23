// "Bull trap or real flow?": hypertrade's flow_diagnostics trap score (src/server/desk/analytics.ts rallyDiagnostics)
// on what one watch tick already holds. Pure. Informational only: it rides on the snapshot and on move and crowded
// events' facts for the routine to read, and never fires or gates anything.
//
// The four public reads behind it: price vs open interest (who is acting), funding (what longs pay to stay in),
// premium (perp leading spot) and volume on bars with vs against the move (a CVD proxy). Differences from hypertrade:
// OI is in coins (the watch's own ring, else CEX), not USD, so a price move alone does not read as an OI build; the
// funding and premium bases are the 7 days of hourly settlements the watch holds, not 30.
//
// "Spot-led" from price vs OI alone is a proxy (price moved, OI did not). Where the measured spot-vs-perp volume flow
// (src/watch/spot-perp.ts, OKX spot and swap 1h volume) has a lead in the same direction, it replaces the proxy label:
// spot_led_* stays and is marked measured, a perp lead becomes perp_led_*. Without it the proxy stays, marked a proxy.
import { atr, mean, round } from "../stats.ts";
import type { Bar } from "../types.ts";
import type { SpotPerpFlow } from "./spot-perp.ts";
import { fundingLean } from "./units.ts";

export type FlowRegime =
  | "crowded_long_build"
  | "new_longs"
  | "short_covering"
  | "spot_led_rally"
  | "perp_led_rally"
  | "crowded_short_build"
  | "new_shorts"
  | "long_liquidation"
  | "spot_led_selloff"
  | "perp_led_selloff"
  | "range";

/** What the regime rests on: price vs OI ("oi"), the no-OI-build proxy for a spot-led move ("proxy"), or the measured
 * spot-vs-perp volume flow ("measured", spot-perp.ts). */
export type RegimeBasis = "oi" | "proxy" | "measured";

export type TrapComponent = { name: string; points: number; max: number; note: string };

/** `score` 0-100: how much of the window's move leans on positioning that can unwind. Every input is in the move's own
 * direction; `components` say where the points came from. */
export type Trap = {
  windowH: number;
  direction: "up" | "down" | "flat";
  priceChangePct: number;
  oiChangePct: number | null;
  fundingAprWindow: number | null;
  fundingZ: number | null;
  premiumBpsWindow: number | null;
  premiumZ: number | null;
  volumeRatio: number | null;
  withMoveVolumeShare: number | null;
  realizedVolAnn: number | null;
  offExtremePct: number;
  regime: FlowRegime;
  regimeBasis: RegimeBasis;
  score: number;
  label: "low trap risk" | "mixed" | "elevated trap risk" | "no move";
  components: TrapComponent[];
};

const H = 3_600_000;
const APR = 24 * 365;
/** A move under this share of the coin's daily ATR is flat: no score. */
const FLAT_ATR = 0.5;
/** OI counts as moving at this many robust sigmas of the coin's own changes over the window. */
const OI_MOVE_Z = 1;
/** Funding counts as hot for the side paying it at this z on its week, or this far from resting (units.ts fundingLean). */
const HOT_Z = 1.5;
const HOT_LEAN = 0.03;
/** Fewest base settlements a funding or premium z needs (hypertrade's zScore). */
const MIN_BASE = 24;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const fmt = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? "n/a" : String(round(x, 2)));

/** Population z of `x` against `base`; null when the base is thin or flat. */
function zPop(x: number, base: number[]): number | null {
  if (base.length < MIN_BASE) return null;
  const m = mean(base);
  const sd = Math.sqrt(base.reduce((a, v) => a + (v - m) ** 2, 0) / base.length);
  return Number.isFinite(sd) && sd > 0 ? (x - m) / sd : null;
}

/** hypertrade's classifyRegime, every cut in the coin's own units and the same for longs and shorts. `oiZ` null: OI is
 * unread. Without the coin's daily range a move cannot be sized, so it reads as none. */
export function classifyRegime(priceChangePct: number, oiZ: number | null, fundingZ: number | null, lean: number | null, atrPctD1: number | null): FlowRegime {
  if (!atrPctD1 || Math.abs(priceChangePct) < FLAT_ATR * atrPctD1) return "range";
  const up = priceChangePct > 0;
  const hotLong = (fundingZ ?? 0) >= HOT_Z || (lean ?? 0) >= HOT_LEAN;
  const hotShort = (fundingZ ?? 0) <= -HOT_Z || (lean ?? 0) <= -HOT_LEAN;
  if (oiZ == null) return up ? (hotLong ? "crowded_long_build" : "spot_led_rally") : hotShort ? "crowded_short_build" : "spot_led_selloff";
  if (up) {
    if (oiZ >= OI_MOVE_Z) return hotLong ? "crowded_long_build" : "new_longs";
    if (oiZ <= -OI_MOVE_Z) return "short_covering";
    return "spot_led_rally";
  }
  if (oiZ >= OI_MOVE_Z) return hotShort ? "crowded_short_build" : "new_shorts";
  if (oiZ <= -OI_MOVE_Z) return "long_liquidation";
  return "spot_led_selloff";
}

const REGIME_NOTE: Record<FlowRegime, string> = {
  crowded_long_build: "price up on rising OI with hot funding: longs paying up to chase",
  new_longs: "price up on rising OI with moderate funding: fresh positioning, not yet crowded",
  short_covering: "price up while OI falls: shorts closing, not new demand",
  spot_led_rally: "price up without an OI build: spot or position-neutral buying",
  perp_led_rally: "price up without an OI build, perp volume leading spot: perp churn, not spot demand",
  crowded_short_build: "price down on rising OI with negative funding: shorts pressing",
  new_shorts: "price down on rising OI: fresh shorts",
  long_liquidation: "price down while OI falls: longs being flushed",
  spot_led_selloff: "price down without an OI change: spot supply",
  perp_led_selloff: "price down without an OI build, perp volume leading spot: perp selling, not spot supply",
  range: "no directional move in the window",
};

export type TrapInput = {
  /** 1h bars, oldest first, covering at least twice the window (the bar still open counts, as in hypertrade). */
  bars1h: Bar[];
  mark: number;
  now: number;
  /** OI change over the window, % (coins). */
  oiChangePct: number | null;
  /** That change against the coin's own (units.ts oiChangeZ); null or absent leaves OI unread. */
  oiZ?: number | null;
  /** Daily ATR, % of the mark; from the 1h bars when absent. */
  atrPctD1?: number | null;
  /** Hourly funding rates and premiums (fundingHistory), oldest first; the last `windowH` are the window. */
  fundingHist?: number[] | null;
  premiumHist?: number[] | null;
  windowH?: number;
  /** The measured spot-vs-perp volume flow (spot-perp.ts); replaces the spot-led proxy label when it has a lead. */
  spotPerp?: SpotPerpFlow | null;
};

const PROXY = new Set<FlowRegime>(["spot_led_rally", "spot_led_selloff"]);

/** The regime with the spot-led proxy replaced by the measured flow when it has a lead (not degraded) in the move's
 * direction. Pure. */
export function measuredRegime(regime: FlowRegime, direction: Trap["direction"], m: SpotPerpFlow | null | undefined): { regime: FlowRegime; basis: RegimeBasis } {
  if (!PROXY.has(regime)) return { regime, basis: "oi" };
  if (!m?.flow || m.degraded || m.direction !== direction) return { regime, basis: "proxy" };
  const up = direction === "up";
  return { regime: m.flow === "spot_led" ? (up ? "spot_led_rally" : "spot_led_selloff") : up ? "perp_led_rally" : "perp_led_selloff", basis: "measured" };
}

/** The trap score over the last `windowH` hours (24 by default). Null with under two bars in the window. */
export function trapOf(input: TrapInput): Trap | null {
  const windowH = input.windowH ?? 24;
  const { now, mark } = input;
  const start = now - windowH * H;
  const bars = input.bars1h.filter((b) => b.t < now);
  const win = bars.filter((b) => b.t >= start);
  const prev = bars.filter((b) => b.t >= start - windowH * H && b.t < start);
  if (win.length < 2 || !(win[0]!.o > 0) || !(mark > 0)) return null;

  const priceChangePct = (mark / win[0]!.o - 1) * 100;
  const atr1h = atr(bars, 14);
  const atrPctD1 = input.atrPctD1 ?? (atr1h == null ? null : (atr1h / mark) * 100 * Math.sqrt(24));
  const direction: Trap["direction"] = !atrPctD1 || Math.abs(priceChangePct) < FLAT_ATR * atrPctD1 ? "flat" : priceChangePct > 0 ? "up" : "down";
  const dir = direction === "down" ? -1 : 1;
  const oiChangePct = input.oiChangePct;

  const split = (xs: number[] | null | undefined) => {
    const all = (xs ?? []).filter(Number.isFinite);
    return { win: all.slice(-windowH), base: all.slice(0, Math.max(0, all.length - windowH)) };
  };
  const f = split(input.fundingHist);
  const p = split(input.premiumHist);
  const fMean = f.win.length ? mean(f.win) : null;
  const fundingAprWindow = fMean == null ? null : fMean * APR * 100;
  const fundingZ = fMean == null ? null : zPop(fMean, f.base);
  const pMean = p.win.length ? mean(p.win) : null;
  const lean = fundingLean(fundingAprWindow, atrPctD1);
  const premiumBpsWindow = pMean == null ? null : pMean * 1e4;
  const premiumZ = pMean == null ? null : zPop(pMean, p.base);

  const notional = (bs: Bar[]) => bs.reduce((a, b) => a + b.v * b.c, 0);
  const winVol = notional(win);
  const prevVol = notional(prev);
  const volumeRatio = prev.length >= windowH * 0.8 && prevVol > 0 ? winVol / prevVol : null;
  const withMove = notional(win.filter((b) => (dir > 0 ? b.c >= b.o : b.c <= b.o)));
  const withMoveVolumeShare = winVol > 0 ? withMove / winVol : null;
  const rets = win.slice(1).map((b, i) => Math.log(b.c / win[i]!.c));
  const realizedVolAnn = rets.length >= 6 ? Math.sqrt(rets.reduce((a, r) => a + (r - mean(rets)) ** 2, 0) / rets.length) * Math.sqrt(APR) * 100 : null;
  const hi = Math.max(...win.map((b) => b.h));
  const lo = Math.min(...win.map((b) => b.l));
  const offExtremePct = dir > 0 ? ((hi - mark) / hi) * 100 : ((mark - lo) / lo) * 100;
  const { regime, basis: regimeBasis } = measuredRegime(classifyRegime(priceChangePct, input.oiZ ?? null, fundingZ, lean, atrPctD1), direction, input.spotPerp);

  const components: TrapComponent[] = [];
  const add = (name: string, points: number, max: number, note: string) => components.push({ name, points: round(clamp(points, 0, max), 1), max, note });
  if (direction !== "flat") {
    add(
      "funding heat",
      fundingZ == null ? (dir * (lean ?? 0) >= HOT_LEAN ? 15 : 0) : ((dir * fundingZ) / 3) * 25,
      25,
      fundingZ == null ? `window funding ${fmt(fundingAprWindow)}% APR (no 7d base)` : `window funding z ${fmt(fundingZ)} vs 7d, ${fmt(fundingAprWindow)}% APR`,
    );
    add(
      "perp premium",
      premiumZ == null ? 0 : ((dir * premiumZ) / 3) * 15,
      15,
      premiumZ == null ? "premium history thin" : `perp premium ${fmt(premiumBpsWindow)} bps, z ${fmt(premiumZ)}: ${dir * premiumZ > 1 ? "perps leading spot" : "spot keeping pace"}`,
    );
    const oiPts = regime === "short_covering" || regime === "long_liquidation" ? 20 : regime === "crowded_long_build" || regime === "crowded_short_build" ? 15 : regime === "new_longs" || regime === "new_shorts" ? 7 : 0;
    const basisNote = regimeBasis === "proxy" ? " (proxy: no spot volume read)" : regimeBasis === "measured" ? ` (measured: ${input.spotPerp!.source}, gap ${fmt(input.spotPerp!.gap)})` : "";
    add("OI vs price", oiPts, 20, oiChangePct == null ? `no OI history for the window${regimeBasis === "measured" ? `: ${REGIME_NOTE[regime]}` : ""}${basisNote}` : `OI ${fmt(oiChangePct)}% vs price ${fmt(priceChangePct)}%: ${REGIME_NOTE[regime]}${basisNote}`);
    add(
      "volume trend",
      volumeRatio == null ? 0 : volumeRatio < 1 ? ((1 - volumeRatio) / 0.5) * 15 : 0,
      15,
      volumeRatio == null ? "no prior window to compare volume" : `volume ${fmt(volumeRatio)}x the prior window${volumeRatio < 0.8 ? ": the move is thinning" : ""}`,
    );
    add(
      "bar participation",
      withMoveVolumeShare == null ? 0 : ((0.6 - withMoveVolumeShare) / 0.2) * 15,
      15,
      withMoveVolumeShare == null ? "no volume" : `${fmt(withMoveVolumeShare * 100)}% of volume on bars closing with the move`,
    );
    const sigmaMove = realizedVolAnn ? Math.abs(priceChangePct) / (realizedVolAnn / Math.sqrt(APR / windowH)) : null;
    add("extension", sigmaMove == null ? 0 : ((sigmaMove - 1.5) / 1.5) * 10, 10, sigmaMove == null ? "no volatility read" : `move is ${fmt(sigmaMove)}σ of its own realized vol over the window`);
  }
  const score = Math.round(components.reduce((a, c) => a + c.points, 0));
  const r = (x: number | null, d = 2) => (x == null ? null : round(x, d));
  return {
    windowH,
    direction,
    priceChangePct: round(priceChangePct, 2),
    oiChangePct: r(oiChangePct),
    fundingAprWindow: r(fundingAprWindow),
    fundingZ: r(fundingZ),
    premiumBpsWindow: r(premiumBpsWindow),
    premiumZ: r(premiumZ),
    volumeRatio: r(volumeRatio),
    withMoveVolumeShare: r(withMoveVolumeShare, 3),
    realizedVolAnn: r(realizedVolAnn, 1),
    offExtremePct: round(offExtremePct, 2),
    regime,
    regimeBasis,
    score,
    label: direction === "flat" ? "no move" : score >= 55 ? "elevated trap risk" : score >= 30 ? "mixed" : "low trap risk",
    components,
  };
}

/** What an event's facts carry: the score, its label and regime, and the components that scored, as reasons. */
export function trapBrief(t: Trap | null | undefined): { score: number; label: Trap["label"]; regime: FlowRegime; regimeBasis: RegimeBasis; windowH: number; reasons: string[] } | null {
  if (!t) return null;
  return { score: t.score, label: t.label, regime: t.regime, regimeBasis: t.regimeBasis ?? "oi", windowH: t.windowH, reasons: t.components.filter((c) => c.points > 0).map((c) => `${c.name} ${c.points}/${c.max}: ${c.note}`) };
}

/** Hyperliquid's funding when the premium is zero: the interest leg, 0.01% per 8h, annualized (%). */
export const HL_BASE_APR = 0.0001 / 8 * 24 * 365 * 100;

/** One side paying funding and still adding while price refuses to go its way: hypertrade's negative_funding_oi_build
 * (src/server/intel/flows.ts), shorts paying and adding, the precondition for a squeeze; and its mirror, which
 * hypertrade lacks: longs paying above the interest leg and adding, the precondition for a flush. `crowd` is the side
 * paying and adding. `degraded` when a condition could not be read (OI or price history too short): the outcome is
 * unknown, never a false negative, as hypertrade's flags. Informational only: never fires or gates anything. */
export type FundingOiBuild = {
  label: "negative_funding_oi_build" | "positive_funding_oi_build";
  crowd: "long" | "short";
  fundingApr: number;
  oiPct24h: number | null;
  oiZ24h: number | null;
  pricePct24h: number | null;
  priceZ24h: number | null;
  degraded: boolean;
  note: string;
};

/** OI 24h robust z from hypertrade's flow detectors: an OI build is z ≥ 1. */
export const OI_BUILD_Z = 1;
/** The price leg: the 24h move in the crowd's favour no more than this many robust sigmas (hypertrade: z ≥ −0.5 for
 * shorts; the mirror ≤ +0.5 for longs). */
export const BUILD_MAX_FOLLOW_Z = 0.5;

/** Pure. Shorts: funding below zero (below the interest leg by more than the leg itself). Longs, symmetric around HL's
 * interest leg: funding above twice it. Null when a condition is false. */
export function fundingOiBuild(i: { fundingApr: number; oiPct24h: number | null; oiZ24h: number | null; pricePct24h: number | null; priceZ24h: number | null }): FundingOiBuild | null {
  const crowd = i.fundingApr < 0 ? "short" : i.fundingApr > 2 * HL_BASE_APR ? "long" : null;
  if (!crowd || !Number.isFinite(i.fundingApr)) return null;
  const dir = crowd === "long" ? 1 : -1;
  const conds = [i.oiZ24h == null ? null : i.oiZ24h >= OI_BUILD_Z, i.priceZ24h == null ? null : dir * i.priceZ24h <= BUILD_MAX_FOLLOW_Z];
  if (conds.includes(false)) return null;
  const pays = crowd === "short" ? "shorts paying" : "longs paying above the interest leg";
  const fuel = crowd === "short" ? "short-squeeze fuel" : "long-flush fuel";
  const r = (x: number | null, d = 2) => (x == null ? null : round(x, d));
  return {
    label: crowd === "short" ? "negative_funding_oi_build" : "positive_funding_oi_build",
    crowd,
    fundingApr: round(i.fundingApr, 2),
    oiPct24h: r(i.oiPct24h),
    oiZ24h: r(i.oiZ24h),
    pricePct24h: r(i.pricePct24h),
    priceZ24h: r(i.priceZ24h),
    degraded: conds.includes(null),
    note: `funding ${fmt(i.fundingApr)}% APR (${pays}), OI 24h ${fmt(i.oiPct24h)}% (z ${fmt(i.oiZ24h)}), price 24h ${fmt(i.pricePct24h)}% (z ${fmt(i.priceZ24h)}): ${fuel}${conds.includes(null) ? " (a leg unread)" : ""}`,
  };
}
