// The trapped-side map (docs/timing-spec.md section 1): per coin, per watch tick, who is positioned on the crowded side,
// what would force them out (liquidation clusters, stop pools, funding they pay, OI built at an extreme, expiries and
// unlocks), and whether that has started (`breaking`). Pure: everything comes from what the tick already holds, so tests
// need no network. A source that did not answer yields no pressure item and no breaking path, never a guess.
//
// It informs and never fires or gates anything by itself. A setup's `forced: true` trigger (src/desk/timing.ts) reads
// `breaking`; the routine and the decider read the whole map.
import { fundingLean, liqLarge, RESTING_FUNDING_APR } from "./units.ts";
import type { CalEvent } from "../intel/events.ts";
import { liquidityLevels, resample, type LiqLevel } from "../levels.ts";
import { aprFromHourly, atr, median, round } from "../stats.ts";
import { parseTimeframe } from "../timeframe.ts";
import type { Bar, LiqSummary, OiPoint } from "../types.ts";
import { pctChange } from "./measure.ts";
import { src, type Proof, type Src } from "../provenance.ts";
import type { FlowRegime } from "./trap.ts";
import type { Cluster, CoinSnapshot, MeasuredLiq, Side } from "./types.ts";

export type PressureKind = "liq_cluster" | "stop_pool" | "funding_cost" | "oi_build_at_level" | "expiry" | "unlock";
export type Pressure = {
  kind: PressureKind;
  /** The side that gets forced out. */
  side: Side;
  /** Price where it triggers, when there is one. */
  level?: number;
  /** From the mark, in 1h ATR. */
  distanceAtr?: number;
  /** Fuel estimate when the source gives one. */
  sizeUsd?: number;
  note: string;
  /** The readings the item was built from: venue, time and raw value (src/provenance.ts). */
  src: Src[];
};

export type ForcedFlow = {
  coin: string;
  trappedSide: Side | "none";
  /** 0-1, how one-sided positioning is. */
  crowding: number;
  pressure: Pressure[];
  /** The trigger evidence below has started, on the trapped side, inside the trigger window. */
  breaking: boolean;
  /** One line per fact behind `breaking`. */
  evidence: string[];
  /** The trigger window it was read over (a timeframe from radar/config.json). */
  window: string;
  /** The watch tick the map was read on. */
  at: string;
  /** The readings behind `crowding` and `trappedSide`, one per part that answered. */
  crowdingSrc: Src[];
  /** `evidence` with the readings each line was written from. */
  proof: Proof[];
};

/**
 * radar/config.json `forced`. Windows are timeframes (15m, 1h, 4h, 1d), never minutes in code.
 * - window: the trigger window `breaking` looks back over.
 * - volumeTf: the bars the level-lost check reads (15m, 1h or 4h).
 * - oiBuildWindow: the window an OI build is measured over (the watch's OI ring holds about 25h).
 * - eventHorizon: how far ahead an expiry or unlock counts as pressure.
 * - crowdedAt: |signed crowding| at which a side counts as trapped.
 * - fundingCrowdLean: funding away from resting (units.ts fundingLean) from which holding the crowded side costs enough to list.
 * - fundingExtremeLean: the same unit, over or under resting, that reads as fully crowded, and the peak a funding reset is measured from.
 * - fundingResetFrac: funding back to this share of its peak (or below) is a reset.
 * - oiBuildZ: OI growth over oiBuildWindow (1h, 4h or 1d) in robust sigmas of the coin's own that counts as a build.
 * - oiBuildNearAtr: the build counts only while the mark is within this many 1h ATR of the window's extreme.
 * - flushOiShare, flushOneSided: a liquidation flush is at least this share of the coin's OI on the trapped side, at least this share of both.
 * - poolsPerSide: stop pools listed per side, nearest first.
 * - liqMeasuredMinCoverage: the measured liquidation map (crawled positions, src/stops/liqmap.ts) replaces the estimate
 *   only at or above this coverage of both sides of OI (hypertrade's floor for reading its liqmap, 0.25).
 * - liqMeasuredMaxAge: and only while it is at most this old (the stops loop maps every 15m).
 */
export type ForcedConfig = {
  window: string;
  volumeTf: string;
  oiBuildWindow: string;
  eventHorizon: string;
  crowdedAt: number;
  fundingCrowdLean: number;
  fundingExtremeLean: number;
  fundingResetFrac: number;
  oiBuildZ: number;
  oiBuildNearAtr: number;
  flushOiShare: number;
  flushOneSided: number;
  poolsPerSide: number;
  liqMeasuredMinCoverage: number;
  liqMeasuredMaxAge: string;
};

export const DEFAULT_FORCED: ForcedConfig = {
  window: "4h",
  volumeTf: "1h",
  oiBuildWindow: "1d",
  eventHorizon: "7d",
  crowdedAt: 0.25,
  fundingCrowdLean: 0.015,
  fundingExtremeLean: 0.045,
  fundingResetFrac: 0.5,
  oiBuildZ: 1,
  oiBuildNearAtr: 3,
  flushOiShare: 0.001,
  flushOneSided: 0.8,
  poolsPerSide: 2,
  liqMeasuredMinCoverage: 0.25,
  liqMeasuredMaxAge: "1h",
};

/** Bounds for radar/config.json (src/watch/config.ts): a typo can't make every coin read as trapped. */
export const FORCED_RANGE: Record<Exclude<keyof ForcedConfig, "window" | "volumeTf" | "oiBuildWindow" | "eventHorizon" | "liqMeasuredMaxAge">, [number, number]> = {
  crowdedAt: [0.05, 0.95],
  fundingCrowdLean: [0.001, 5],
  fundingExtremeLean: [0.001, 10],
  fundingResetFrac: [0, 0.95],
  oiBuildZ: [0.25, 20],
  oiBuildNearAtr: [0.25, 50],
  flushOiShare: [0.00001, 0.5],
  flushOneSided: [0.5, 1],
  poolsPerSide: [0, 6],
  liqMeasuredMinCoverage: [0, 1],
};
/** Allowed timeframes per window key, in minutes. */
export const FORCED_TF_RANGE: Record<"window" | "volumeTf" | "oiBuildWindow" | "eventHorizon" | "liqMeasuredMaxAge", [number, number]> = {
  window: [15, 1440],
  volumeTf: [15, 240],
  oiBuildWindow: [60, 1440],
  eventHorizon: [60, 30 * 1440],
  liqMeasuredMaxAge: [15, 1440],
};

const M = 60_000;
const H = 60 * M;
const D = 24 * H;
const msOf = (tf: string, fallback: string) => (parseTimeframe(tf) ?? parseTimeframe(fallback)!) * M;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const other = (s: Side): Side => (s === "long" ? "short" : "long");
const usd = (x: number) => (x >= 1e9 ? `$${round(x / 1e9, 2)}B` : x >= 1e6 ? `$${round(x / 1e6, 1)}M` : `$${Math.round(x / 1e3)}K`);
const px = (x: number) => String(Number(x.toPrecision(6)));
const pct = (x: number) => `${x > 0 ? "+" : ""}${round(x, 1)}%`;

/** How each flow regime leans: + longs crowded, − shorts crowded. A regime that is an exit already (covering, long
 * liquidation), spot-led or perp-led without an OI build leans nowhere. */
const REGIME_LEAN: Record<FlowRegime, number> = {
  crowded_long_build: 1,
  new_longs: 0.5,
  short_covering: 0,
  spot_led_rally: 0,
  perp_led_rally: 0,
  crowded_short_build: -1,
  new_shorts: -0.5,
  long_liquidation: 0,
  spot_led_selloff: 0,
  perp_led_selloff: 0,
  range: 0,
};

export type ForcedInput = {
  /** This tick's snapshot of the coin (sweeps included; `forced` itself is ignored). */
  snap: Omit<CoinSnapshot, "forced">;
  /** 1h bars, oldest first (the bar still open may be last). */
  bars1h: Bar[];
  /** 15m bars, oldest first: only read when volumeTf is 15m. */
  bars15m?: Bar[];
  /** Hyperliquid OI in coins over ~25h (the watch's ring). */
  ring: OiPoint[];
  /** OKX liquidation fills; null when OKX did not answer. */
  liq: LiqSummary | null;
  /** Hyperliquid hourly funding rates (fractions), oldest first; null when the history did not answer. */
  fundingHist?: number[] | null;
  /** The event calendar (macro releases and radar/events.json). Expiries and unlocks are the ones that count here. */
  events?: CalEvent[];
  now: number;
};

/** Signed crowding in [−1, 1] (+ longs crowded) from the parts that answered, and the lines behind it. */
export function crowdingOf(i: ForcedInput, cfg: ForcedConfig = DEFAULT_FORCED): { signed: number; parts: string[]; src: Src[] } {
  const s = i.snap;
  const at = tickAt(i);
  const parts: Array<{ v: number; w: number; why: string; src: Src }> = [];
  const apr = s.funding.hl;
  // Measured from the rate Hyperliquid charges when nobody leans (10.95% APR is a quiet market, not a long crowd), in the
  // coin's own daily range.
  const lean = fundingLean(apr, s.atrPct.d1);
  if (lean != null) parts.push({ v: clamp(lean / cfg.fundingExtremeLean, -1, 1), w: 1, why: `HL funding ${pct(apr)} APR (resting ${pct(RESTING_FUNDING_APR)})`, src: src("funding APR % (metaAndAssetCtxs)", "hyperliquid", at, apr) });
  if (s.crowd) parts.push({ v: clamp((s.crowd.fundingPctile - 0.5) * 2, -1, 1), w: 1, why: `funding at the ${Math.round(s.crowd.fundingPctile * 100)}th pctile of 7d`, src: src(`funding percentile over ${s.crowd.hours.funding}h of hourly settlements (measure.ts crowdOf)`, "hyperliquid", at, s.crowd.fundingPctile) });
  if (s.trap) parts.push({ v: REGIME_LEAN[s.trap.regime], w: 1, why: `flow ${s.trap.regime.replace(/_/g, " ")}`, src: src("flow regime from price, OI, funding, premium and volume over 24h (trap.ts)", "hyperliquid", at, s.trap.regime) });
  // The accounts ratio the watch picked (OKX first, then Binance, then Bybit; collect.ts), Binance's on older snapshots.
  const lsVenue = s.longShort.accounts != null ? (s.longShort.accountsVenue ?? "binance") : "binance";
  const ls = s.longShort.accounts ?? s.longShort.binanceAccounts;
  const lsName = { okx: "OKX", binance: "Binance", bybit: "Bybit" }[lsVenue];
  const lsEndpoint = { okx: "rubik long-short-account-ratio 5m", binance: "globalLongShortAccountRatio 5m", bybit: "account-ratio 5min" }[lsVenue];
  const lsAt = s.sources?.longShort?.at ?? at;
  const lsSrcVenue = s.sources?.longShort?.venue ?? lsVenue;
  // Accounts lean long on most coins most of the time, by a different amount on each: only the distance from the coin's own
  // week counts, at half weight. Nothing until two days of samples are in.
  if (ls != null && s.longShortZ != null) parts.push({ v: clamp(s.longShortZ / 3, -1, 1), w: 0.5, why: `${lsName} accounts L/S ${round(ls, 2)} (${round(s.longShortZ, 1)} sigma of its week)`, src: src(lsEndpoint, lsSrcVenue, lsAt, ls) });
  const build = oiBuild(i, cfg);
  if (build?.oiZ != null) parts.push({ v: clamp((build.dir === "up" ? 1 : -1) * (build.oiZ / 3), -1, 1), w: 1, why: `OI ${pct(build.oiPct)} (${round(build.oiZ, 1)} sigma) in coins over ${cfg.oiBuildWindow} with price ${build.dir}`, src: build.src });
  const w = parts.reduce((a, p) => a + p.w, 0);
  if (!w) return { signed: 0, parts: [], src: [] };
  return { signed: parts.reduce((a, p) => a + p.v * p.w, 0) / w, parts: parts.map((p) => p.why), src: parts.map((p) => p.src) };
}

/** The tick the readings were taken on: the snapshot's own time, else the pass's clock. */
const tickAt = (i: Pick<ForcedInput, "snap" | "now">) => (i.snap.t && Number.isFinite(Date.parse(i.snap.t)) ? i.snap.t : new Date(i.now).toISOString());

/** OI growth in coins over oiBuildWindow and which way price went over it, with the window's extremes; null without
 * an OI reading. The ring first; the snapshot's own 1h/4h/24h change when the window is one of those. */
function oiBuild(i: ForcedInput, cfg: ForcedConfig): { oiPct: number; oiZ: number | null; dir: "up" | "down"; hi: number; lo: number; priceChg: number; src: Src } | null {
  const ms = msOf(cfg.oiBuildWindow, DEFAULT_FORCED.oiBuildWindow);
  const fromSnap = ms === H ? i.snap.oi.h1 : ms === 4 * H ? i.snap.oi.h4 : ms === D ? i.snap.oi.h24 : null;
  const fromRing = pctChange(i.ring, ms, Math.max(10 * M, ms / 32));
  const oiPct = fromRing ?? fromSnap;
  const oiZ = (ms === H ? i.snap.oiZ?.h1 : ms === 4 * H ? i.snap.oiZ?.h4 : ms === D ? i.snap.oiZ?.h24 : null) ?? null;
  const bars = i.bars1h.filter((b) => b.t >= i.now - ms);
  if (oiPct == null || !bars.length) return null;
  const first = bars[0]!;
  const priceChg = first.o > 0 ? (i.snap.mark / first.o - 1) * 100 : 0;
  if (priceChg === 0) return null;
  const venue = fromRing != null || i.snap.oi.hl[ms === H ? "h1" : ms === 4 * H ? "h4" : "h24"] != null ? "hyperliquid" : (i.snap.oi.cex?.venue ?? "hyperliquid");
  const s = src(`OI % in coins over ${cfg.oiBuildWindow} (${fromRing != null ? "the watch's OI ring" : "snapshot OI change"}), price from 1h candles`, venue, tickAt(i), round(oiPct, 3));
  return { oiPct, oiZ, dir: priceChg > 0 ? "up" : "down", hi: Math.max(...bars.map((b) => b.h), i.snap.mark), lo: Math.min(...bars.map((b) => b.l), i.snap.mark), priceChg, src: s };
}

/**
 * Which liquidation clusters the snapshot carries and the map reads. The measured map (crawled positions) wins when it
 * is at most liqMeasuredMaxAge old and its coverage is at least liqMeasuredMinCoverage; otherwise the estimate stays.
 * Measured distances are re-read at this tick's mark, and a cluster price has since traded through is dropped.
 */
export function pickClusters(estimated: CoinSnapshot["clusters"]["estimated"], measured: MeasuredLiq | null | undefined, mark: number, now: number, cfg: ForcedConfig = DEFAULT_FORCED): CoinSnapshot["clusters"] {
  const est = { estimated, use: estimated ? ("estimated" as const) : null, source: estimated ? "estimated" : null };
  if (!measured) return { ...est, measured: null, note: null };
  const at = Date.parse(measured.at);
  const re = (c: Cluster | null, side: Side): Cluster | null => {
    if (!c || !(mark > 0)) return null;
    const edge = side === "long" ? c.priceHi : c.priceLo;
    if (side === "long" ? edge > mark : edge < mark) return null;
    return { ...c, distancePct: round((Math.abs(mark - edge) / mark) * 100, 2) };
  };
  const m = {
    long: re(measured.long, "long"),
    short: re(measured.short, "short"),
    biggestLong: re(measured.biggestLong, "long"),
    biggestShort: re(measured.biggestShort, "short"),
    at: measured.at,
    coverage: measured.coverage,
    positions: measured.positions,
    trackedUsd: measured.trackedUsd,
  };
  const maxAge = msOf(cfg.liqMeasuredMaxAge, DEFAULT_FORCED.liqMeasuredMaxAge);
  const covPct = (x: number) => `${round(x * 100, 1)}%`;
  const note = !Number.isFinite(at)
    ? "measured map has no time"
    : now - at > maxAge
      ? `measured map ${Math.round((now - at) / M)}m old, over ${cfg.liqMeasuredMaxAge}`
      : m.coverage == null
        ? "measured map coverage unknown"
        : m.coverage < cfg.liqMeasuredMinCoverage
          ? `measured coverage ${covPct(m.coverage)}, under ${covPct(cfg.liqMeasuredMinCoverage)}`
          : null;
  if (note) return { ...est, measured: m, note };
  return { estimated, measured: m, use: "measured", source: `measured: crawled positions, coverage ${covPct(m.coverage!)}`, note: null };
}

/** The forced-flow map for one coin. */
export function forcedOf(i: ForcedInput, cfg: ForcedConfig = DEFAULT_FORCED): ForcedFlow {
  const { snap: s, now } = i;
  const mark = s.mark;
  const atr1h = s.atrPct.h1 != null && s.atrPct.h1 > 0 ? (s.atrPct.h1 / 100) * mark : null;
  const dist = (level: number) => (atr1h ? round(Math.abs(level - mark) / atr1h, 2) : undefined);
  const { signed, src: crowdingSrc } = crowdingOf(i, cfg);
  const at = tickAt(i);
  const trappedSide: ForcedFlow["trappedSide"] = Math.abs(signed) >= cfg.crowdedAt ? (signed > 0 ? "long" : "short") : "none";
  const pressure: Pressure[] = [];
  const add = (p: Pressure) => pressure.push(Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)) as Pressure);

  // Liquidation clusters (longs' liquidations below the mark, shorts' above): the measured map when the snapshot chose
  // it (pickClusters), else the estimate. Each item says which.
  const meas = s.clusters.use === "measured" ? (s.clusters.measured ?? null) : null;
  const cl = meas ?? s.clusters.estimated;
  if (cl) {
    const seen = new Set<number>();
    const cov = meas?.coverage != null ? `${round(meas.coverage * 100, 1)}%` : "unknown";
    for (const [c, side, which] of [[cl.long, "long", "nearest"], [cl.biggestLong, "long", "biggest"], [cl.short, "short", "nearest"], [cl.biggestShort, "short", "biggest"]] as const) {
      if (!c || seen.has(c.priceLo)) continue;
      seen.add(c.priceLo);
      const level = (c.priceLo + c.priceHi) / 2;
      const note = meas
        ? `${which} measured ${side} liquidations ${px(c.priceLo)}-${px(c.priceHi)}, ${usd(c.notionalUsd)} (crawled positions, coverage ${cov})`
        : `${which} estimated ${side} liquidations ${px(c.priceLo)}-${px(c.priceHi)}, ~${usd(c.notionalUsd)}`;
      const proof = meas
        ? src(`measured liquidation cluster ${c.priceLo}-${c.priceHi} USD notional, summed from ${meas.positions} crawled positions' liquidation prices, coverage ${cov} of both sides of OI (src/stops/liqmap.ts)`, "hyperliquid", meas.at, Math.round(c.notionalUsd))
        : src(`estimated liquidation cluster ${c.priceLo}-${c.priceHi} USD notional, modelled from OI added at price (clusters.ts)`, "hyperliquid", at, Math.round(c.notionalUsd));
      add({ kind: "liq_cluster", side, level: Number(px(level)), distanceAtr: dist(level), sizeUsd: Math.round(c.notionalUsd), note, src: [proof] });
    }
  }

  // Stop pools: the obvious levels (equal highs/lows, prior day/week, range edges, round numbers). Longs' stops below,
  // shorts' above. Needs the daily ATR, so enough 1h history.
  const c1d = resample(i.bars1h, D, now);
  const c4h = resample(i.bars1h, 4 * H, now);
  const atr1d = atr(c1d, 14);
  if (atr1d && cfg.poolsPerSide > 0) {
    const levels = liquidityLevels({ mark, c4h, c1d, atr1d, now });
    for (const side of ["high", "low"] as const) {
      const near = levels.filter((l) => l.side === side).sort((a, b) => Math.abs(a.px - mark) - Math.abs(b.px - mark)).slice(0, cfg.poolsPerSide);
      for (const l of near) add({ kind: "stop_pool", side: side === "high" ? "short" : "long", level: l.px, distanceAtr: dist(l.px), note: `${side === "high" ? "shorts'" : "longs'"} stops at ${l.key} ${px(l.px)}${l.touches > 1 ? ` (${l.touches} touches)` : ""}`, src: [src(`${l.key} from 1h candles resampled to 4h and 1d (levels.ts)`, "hyperliquid", at, l.px)] });
    }
  }

  // Funding cost: the side paying to hold. Listed past fundingCrowdLean or a 2-sigma funding reading.
  const apr = s.funding.hl;
  const fz = s.crowd?.fundingZ ?? s.trap?.fundingZ ?? null;
  if (Number.isFinite(apr) && apr !== 0 && (Math.sign(apr) * (fundingLean(apr, s.atrPct.d1) ?? 0) >= cfg.fundingCrowdLean || (fz != null && Math.abs(fz) >= 2 && Math.sign(fz) === Math.sign(apr)))) {
    const side: Side = apr > 0 ? "long" : "short";
    add({ kind: "funding_cost", side, note: `${side}s pay ${pct(apr)} APR on Hyperliquid${fz != null ? ` (funding z ${round(fz, 1)})` : ""}`, src: [src("funding APR % (metaAndAssetCtxs)", "hyperliquid", at, apr), ...(fz != null ? [src("funding z over 7d of hourly settlements", "hyperliquid", at, round(fz, 3))] : [])] });
  }

  // OI built at an extreme: OI up in coins with price moving one way, and the mark still near where it was built.
  const b = oiBuild(i, cfg);
  if (b?.oiZ != null && b.oiZ >= cfg.oiBuildZ) {
    const side: Side = b.dir === "up" ? "long" : "short";
    const level = side === "long" ? b.hi : b.lo;
    const d = dist(level);
    if (d == null || d <= cfg.oiBuildNearAtr) add({ kind: "oi_build_at_level", side, level, distanceAtr: d, note: `OI ${pct(b.oiPct)} (${round(b.oiZ, 1)} sigma) in coins over ${cfg.oiBuildWindow} as price went ${b.dir} ${pct(b.priceChg)}: ${side}s built near ${px(level)}`, src: [b.src, src(`window ${side === "long" ? "high" : "low"} from 1h candles`, "hyperliquid", at, level)] });
  }

  // Expiries and unlocks from the calendar: an unlock lands supply on holders (longs); an expiry presses the crowded side.
  const horizon = msOf(cfg.eventHorizon, DEFAULT_FORCED.eventHorizon);
  for (const e of i.events ?? []) {
    if ((e.kind !== "unlock" && e.kind !== "expiry") || e.t < now || e.t > now + horizon) continue;
    if (e.coin ? e.coin !== s.coin : e.kind === "unlock") continue;
    const side: Side | null = e.kind === "unlock" ? "long" : trappedSide === "none" ? null : trappedSide;
    if (!side) continue;
    const hours = Math.round((e.t - now) / H);
    add({ kind: e.kind, side, note: `${e.name} in ${hours >= 48 ? `${Math.round(hours / 24)}d` : `${hours}h`} (${new Date(e.t).toISOString().slice(0, 16)}Z)`, src: [src(`${e.kind} ${e.id} (${e.source === "macro" ? "macro calendar" : "radar/events.json"})`, "calendar", at, new Date(e.t).toISOString())] });
  }

  pressure.sort((a, b) => (a.distanceAtr ?? Infinity) - (b.distanceAtr ?? Infinity));
  const proof = trappedSide === "none" ? [] : breakingProof(i, trappedSide, cfg);
  return { coin: s.coin, trappedSide, crowding: round(Math.abs(signed), 2), pressure, breaking: proof.length > 0, evidence: proof.map((p) => p.line), window: cfg.window, at, crowdingSrc, proof };
}

/** Closed bars of `tfMs` from the tick's bars (15m as fetched, 1h as fetched, 4h resampled). */
function closedBars(i: ForcedInput, tfMs: number): Bar[] {
  const src = tfMs === 15 * M ? (i.bars15m ?? []) : tfMs === H ? i.bars1h : resample(i.bars1h, tfMs, i.now);
  return src.filter((b) => b.t + tfMs <= i.now);
}

/** The four breaking paths on the trapped side, inside the trigger window. One line per fact; empty when none holds. */
export function breakingEvidence(i: ForcedInput, trapped: Side, cfg: ForcedConfig = DEFAULT_FORCED): string[] {
  return breakingProof(i, trapped, cfg).map((p) => p.line);
}

/** breakingEvidence with the readings behind each line. */
export function breakingProof(i: ForcedInput, trapped: Side, cfg: ForcedConfig = DEFAULT_FORCED): Proof[] {
  const { snap: s, now } = i;
  const W = msOf(cfg.window, DEFAULT_FORCED.window);
  const at = tickAt(i);
  const out: Proof[] = [];
  const barAt = (b: Bar, tfMs: number) => new Date(b.t + tfMs).toISOString();
  const winBars = closedBars(i, W <= H ? Math.min(W, H) : H).filter((b) => b.t >= now - W);

  // 1. A one-sided liquidation flush of the trapped side, OI falling since, and price no longer extending the flush.
  const ev = i.liq?.events;
  if (ev) {
    const inW = ev.filter((e) => e.t >= now - W);
    const covered = i.liq!.windowMin * M >= W;
    const mine = inW.filter((e) => e.side === trapped).reduce((a, e) => a + e.usd, 0);
    const theirs = inW.filter((e) => e.side !== trapped).reduce((a, e) => a + e.usd, 0);
    if (liqLarge(mine, s.oi.hlUsd, cfg.flushOiShare) && mine / (mine + theirs) >= cfg.flushOneSided) {
      const oi = pctChange(i.ring, W, Math.max(10 * M, W / 16)) ?? (W === H ? s.oi.h1 : W === 4 * H ? s.oi.h4 : null);
      const last = winBars.at(-1);
      const prior = winBars.slice(0, -1);
      // Longs flushed: the low was set before the last closed bar and the mark is above it (shorts: mirrored).
      const stopped = last && prior.length
        ? trapped === "long"
          ? Math.min(...prior.map((b) => b.l)) <= last.l && s.mark > Math.min(...winBars.map((b) => b.l))
          : Math.max(...prior.map((b) => b.h)) >= last.h && s.mark < Math.max(...winBars.map((b) => b.h))
        : false;
      if (oi != null && oi < 0 && stopped) {
        const ext = trapped === "long" ? Math.min(...winBars.map((b) => b.l)) : Math.max(...winBars.map((b) => b.h));
        const lastFill = Math.max(...inW.filter((e) => e.side === trapped).map((e) => e.t));
        out.push({
          line: `${trapped} liquidation flush ${usd(mine)} (${Math.round((mine / (mine + theirs)) * 100)}% one-sided) in the last ${cfg.window}${covered ? "" : ` (the feed covers only its last ${i.liq!.windowMin}m)`}, OI ${pct(oi)} since, price holding ${trapped === "long" ? "above" : "below"} the ${px(ext)} ${trapped === "long" ? "low" : "high"}`,
          src: [
            src(`${trapped} liquidation fills summed over ${cfg.window} (USD)`, i.liq?.venue ?? "okx", lastFill, Math.round(mine)),
            src(`opposite liquidation fills over ${cfg.window} (USD)`, i.liq?.venue ?? "okx", lastFill, Math.round(theirs)),
            src(`OI % over ${cfg.window}`, "hyperliquid", at, round(oi, 3)),
            src(`window ${trapped === "long" ? "low" : "high"} from 1h candles`, "hyperliquid", at, ext),
          ],
        });
      }
    }
  }

  // 2. Funding flipped sign, or reset from an extreme, against the trapped side.
  const hist = i.fundingHist;
  if (hist?.length) {
    const wh = Math.max(1, Math.round(W / H));
    const before = hist.slice(Math.max(0, hist.length - wh - 24), Math.max(0, hist.length - wh)).map(aprFromHourly);
    if (before.length) {
      const dir = trapped === "long" ? 1 : -1;
      const peak = Math.max(...before.map((x) => x * dir)); // in the trapped side's direction
      const nowApr = s.funding.hl * dir;
      const fsrc = [src(`peak funding APR % in the 24h before the ${cfg.window} window (fundingHistory)`, "hyperliquid", now - W, round(peak * dir, 3)), src("funding APR % (metaAndAssetCtxs)", "hyperliquid", at, s.funding.hl)];
      if (peak > 0 && nowApr < 0) out.push({ line: `funding flipped: ${pct(peak * dir)} APR before the window, ${pct(s.funding.hl)} now`, src: fsrc });
      else if (peak > 0 && dir * (fundingLean(peak * dir, s.atrPct.d1) ?? 0) >= cfg.fundingExtremeLean && nowApr <= peak * cfg.fundingResetFrac) out.push({ line: `funding reset from ${pct(peak * dir)} APR to ${pct(s.funding.hl)} (under ${Math.round(cfg.fundingResetFrac * 100)}% of the peak)`, src: fsrc });
    }
  }

  // 3. A stop pool swept and closed back inside: a radar zone's sweep at state c, or a reclaimed sweep of an obvious
  // level on a bar that closed inside the window. A high sweep closing back traps longs; a low sweep, shorts.
  for (const f of s.sweeps) if (f.c && (f.side === "short" ? "long" : "short") === trapped) out.push({ line: `zone ${f.zoneId} swept${f.extreme != null ? ` to ${px(f.extreme)}` : ""} and closed back inside (sweep state c)`, src: [src(`radar zone ${f.zoneId} sweep state c on 15m/1h candles (sweep.ts)`, "hyperliquid", at, f.extreme ?? "c")] });
  const ls = s.levelSweep;
  if (ls && (ls.side === "high" ? "long" : "short") === trapped && now - (ls.t + ls.spanMs) <= W) {
    out.push({
      line: `${ls.tf} bar swept ${ls.level.key} ${px(ls.level.px)} to ${px(ls.extreme)} and closed back inside${ls.liqUsd ? ` (${usd(ls.liqUsd)} liquidated)` : ""}`,
      src: [src(`${ls.tf} candle extreme through ${ls.level.key} ${ls.level.px}`, "hyperliquid", ls.t + ls.spanMs, ls.extreme), ...(ls.liqUsd ? [src(`liquidations in the ${ls.tf} bar (USD)`, i.liq?.venue ?? "okx", ls.t + ls.spanMs, ls.liqUsd)] : [])],
    });
  }

  // 4. A level lost (trapped longs: a close under a low) or reclaimed (trapped shorts: a close over a high) on
  // above-median volume. Levels as they stood at the window's start.
  const tf = msOf(cfg.volumeTf, DEFAULT_FORCED.volumeTf);
  const vb = closedBars(i, tf);
  const start = now - W;
  const before = vb.filter((b) => b.t + tf <= start);
  const inside = vb.filter((b) => b.t + tf > start);
  const c1d = resample(i.bars1h.filter((b) => b.t < start), D, start);
  const atr1d = atr(c1d, 14);
  const m0 = before.at(-1)?.c;
  if (inside.length && before.length >= 10 && atr1d && m0) {
    const levels: LiqLevel[] = liquidityLevels({ mark: m0, c4h: resample(i.bars1h.filter((b) => b.t < start), 4 * H, start), c1d, atr1d, now: start });
    const medVol = median(before.slice(-24).map((b) => b.v));
    let prev = m0;
    for (const b of inside) {
      const hit = levels.find((l) => (trapped === "long" ? l.side === "low" && prev >= l.px && b.c < l.px : l.side === "high" && prev <= l.px && b.c > l.px));
      if (hit && medVol > 0 && b.v > medVol) {
        out.push({
          line: `${cfg.volumeTf} close ${px(b.c)} ${trapped === "long" ? "lost" : "reclaimed"} ${hit.key} ${px(hit.px)} on ${round(b.v / medVol, 1)}x median volume`,
          src: [src(`${cfg.volumeTf} candle close`, "hyperliquid", barAt(b, tf), b.c), src(`${cfg.volumeTf} candle volume`, "hyperliquid", barAt(b, tf), b.v), src(`${hit.key} as of the window start (levels.ts)`, "hyperliquid", start, hit.px)],
        });
        break;
      }
      prev = b.c;
    }
  }
  return out;
}

/** The side a trade's trigger wants broken: a short is the trade against trapped longs, a long against trapped shorts. */
export const trappedFor = (tradeSide: Side): Side => other(tradeSide);

/** The map without the parts a reader skims past: the top `n` pressure items. */
export function forcedBrief(f: ForcedFlow | null | undefined, n = 3) {
  if (!f) return null;
  return { trappedSide: f.trappedSide, crowding: f.crowding, breaking: f.breaking, evidence: f.evidence, pressure: f.pressure.slice(0, n), window: f.window, at: f.at ?? null, crowdingSrc: f.crowdingSrc ?? [], proof: f.proof ?? [] };
}
