// Per-coin features: pure, data in → numbers out.
import { auctionRead } from "./auction.ts";
import { flowEventRead } from "./flow-events.ts";
import { sweepRead } from "./levels.ts";
import { aprFromHourly, atr, median, robustSigma, spanReturns, zRobust } from "./stats.ts";
import type { CoinData, Features, OiPoint } from "./types.ts";

const H = 3_600_000;

/** OI change over `hours` ending at the last point: nearest point at or before (last.t − hours). */
export function oiChange(points: OiPoint[], hours: number): number | null {
  const last = points.at(-1);
  if (!last) return null;
  const target = last.t - hours * H;
  let ref: OiPoint | undefined;
  for (const p of points) if (p.t <= target + 5 * 60_000) ref = p;
  if (!ref || last.t - ref.t < hours * H * 0.8) return null;
  return last.oi / ref.oi - 1;
}

/** `hours`-long OI changes before the latest one, one every `step` points, for its z. */
function oiChangeHistory(points: OiPoint[], hours: number, step = hours): number[] {
  const out: number[] = [];
  for (let end = points.length - 1 - step; end - hours >= 0; end -= step) out.push(points[end]!.oi / points[end - hours]!.oi - 1);
  return out;
}

export type HlOiPrev = { t: number; oi: number } | undefined;

export function computeFeatures(d: CoinData, now: number, hlPrev?: HlOiPrev): Features {
  const bars = d.bars1h;
  const mark = d.ctx.mark;
  const closes = bars.map((b) => b.c);
  if (closes.length) closes[closes.length - 1] = mark;

  const at = (k: number) => (closes.length > k ? closes[closes.length - 1 - k]! : null);
  const c4 = at(4);
  const c24 = at(24);
  const ret4 = c4 ? Math.log(mark / c4) : null;
  const ret24 = c24 ? Math.log(mark / c24) : null;
  const ret4hZ = ret4 == null ? null : zRobust(ret4, spanReturns(closes, 4, 4), 1e-4, 30);
  const ret24hZ = ret24 == null ? null : zRobust(ret24, spanReturns(closes, 24, 6), 1e-3, 20);

  // The 72h range before the current bar. rangeZ is the distance from that range's median (log), as a robust z
  // against the same distance measured every 6h over the coin's last three weeks: how stretched it is vs its own norm.
  const prior = bars.slice(-73, -1);
  let range72h: Features["range72h"] = null;
  let rangeZ: number | null = null;
  if (prior.length >= 48) {
    const mid = median(prior.map((b) => b.c));
    range72h = { lo: Math.min(...prior.map((b) => b.l)), hi: Math.max(...prior.map((b) => b.h)), mid };
    const distAt = (i: number) => Math.log(closes[i]! / median(closes.slice(Math.max(0, i - 72), i)));
    const hist: number[] = [];
    for (let i = closes.length - 1 - 6; i >= 48; i -= 6) hist.push(distAt(i));
    rangeZ = zRobust(Math.log(mark / mid), hist, 1e-3, 20);
  }
  const last24 = bars.slice(-24);
  const hi24h = last24.length ? Math.max(...last24.map((b) => b.h), mark) : null;
  const lo24h = last24.length ? Math.min(...last24.map((b) => b.l), mark) : null;
  const atr1h = atr(bars, 14);

  const fundingApr = aprFromHourly(d.ctx.funding);
  // HL funding sits on its 0.00125 %/h baseline most hours; the floor (≈4.4 % APR) keeps that from inflating z.
  const fundingZ = zRobust(d.ctx.funding, d.fundingHist, 5e-6, 48);
  const aprs = [fundingApr, ...d.funding.filter((f) => f.venue !== "hyperliquid").map((f) => f.apr)].filter(Number.isFinite);
  const fundingSpreadApr = aprs.length >= 2 ? Math.max(...aprs) - Math.min(...aprs) : null;

  const fundingSpreadZ = fundingSpreadApr == null || d.fundingHist.length < 48 ? null : fundingSpreadApr / aprFromHourly(robustSigma(d.fundingHist, 5e-6));

  let oiChg4h: number | null = null;
  let oiChg24h: number | null = null;
  let oiChg4hZ: number | null = null;
  let oiChg24hZ: number | null = null;
  let oiSource: Features["oiSource"] = null;
  if (d.oiHist && d.oiHist.points.length >= 6) {
    const pts = d.oiHist.points;
    oiChg4h = oiChange(pts, 4);
    oiChg24h = oiChange(pts, 24);
    oiChg4hZ = oiChg4h == null ? null : zRobust(oiChg4h, oiChangeHistory(pts, 4), 0.005, 12);
    oiChg24hZ = oiChg24h == null ? null : zRobust(oiChg24h, oiChangeHistory(pts, 24, 1), 0.01, 48);
    oiSource = d.oiHist.venue;
  } else if (hlPrev && hlPrev.oi > 0) {
    // No venue history: diff Hyperliquid's OI against the snapshot the previous run stored.
    const ageH = (now - hlPrev.t) / H;
    const chg = d.ctx.oi / hlPrev.oi - 1;
    if (ageH >= 2 && ageH <= 8) oiChg4h = chg;
    else if (ageH > 8 && ageH <= 36) oiChg24h = chg;
    if (oiChg4h != null || oiChg24h != null) oiSource = "hl-state";
  }

  let regime: Features["regime"] = null;
  if (ret24 != null && oiChg24h != null) {
    // Flat: both moves are ordinary for the coin (under half a sigma of its own history).
    const flat = ret24hZ != null && oiChg24hZ != null && Math.abs(ret24hZ) < 0.5 && Math.abs(oiChg24hZ) < 0.5;
    regime = flat ? "flat" : ret24 >= 0 ? (oiChg24h >= 0 ? "new_longs" : "short_covering") : oiChg24h >= 0 ? "new_shorts" : "long_liquidation";
  }

  return {
    mark,
    ret4hPct: ret4 == null ? null : (Math.exp(ret4) - 1) * 100,
    ret24hPct: ret24 == null ? null : (Math.exp(ret24) - 1) * 100,
    ret4hZ,
    ret24hZ,
    rangeZ,
    range72h,
    hi24h,
    lo24h,
    atr1h,
    fundingApr,
    fundingZ,
    fundingSpreadApr,
    fundingSpreadZ,
    oiChg4h,
    oiChg24h,
    oiChg4hZ,
    oiChg24hZ,
    oiSource,
    regime,
    dayVolumeUsd: d.ctx.dayNtlVlm,
    oiUsd: d.ctx.oi * mark,
    sweep: sweepRead(bars, now, d.liq),
    auction: auctionRead(bars, mark, now),
    flowEvents: flowEventRead(bars, d.oiHist?.points ?? null, now),
  };
}
