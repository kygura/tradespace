// One coin's measurements from one tick's raw data. Pure: same inputs, same snapshot.
import { sweepRead } from "../levels.ts";
import { aprFromHourly, atr, median, robustSigma, round, spanReturns, zRobust } from "../stats.ts";
import type { Bar, OiPoint } from "../types.ts";
import { clustersOf, estimateMap } from "./clusters.ts";
import { spotPerpFlow, WINDOW_H } from "./spot-perp.ts";
import { fundingOiBuild, trapOf } from "./trap.ts";
import { oiChangeZ } from "./units.ts";
import type { CoinRaw, CoinSnapshot, Crowd, Moves, Zone, ZoneRead } from "./types.ts";

const M = 60_000;
const H = 60 * M;
/** How far from the window's start a sample may sit and still count as its value. */
const TOL = { h1: 10 * M, h4: 20 * M, h24: 45 * M } as const;
export const RING_MS = 25 * H;

/** % change of the series from `hours` ago to its last point, or null when no sample sits close enough to that time. */
export function pctChange(points: OiPoint[], ms: number, tol: number): number | null {
  const last = points.at(-1);
  if (!last) return null;
  const at = last.t - ms;
  let best: OiPoint | null = null;
  for (const p of points) if (Math.abs(p.t - at) <= tol && (!best || Math.abs(p.t - at) < Math.abs(best.t - at))) best = p;
  return best && best.oi > 0 ? round((last.oi / best.oi - 1) * 100, 2) : null;
}

/** Append this tick's Hyperliquid OI to the ring and drop what is older than 25h. */
export function pushRing(ring: OiPoint[] | undefined, t: number, oi: number): OiPoint[] {
  const out = (ring ?? []).filter((p) => p.t > t - RING_MS && p.t < t);
  if (oi > 0) out.push({ t, oi });
  return out;
}

export const HOURLY_MS = 7 * 24 * H + 2 * H;

/** Hyperliquid OI once per UTC hour: the first tick of an hour adds a sample stamped at the hour's start (the hourly
 * series a CEX publishes); later ticks of that hour change nothing. Keeps 7 days and 2 hours. */
export function pushHourly(series: OiPoint[] | undefined, t: number, oi: number): OiPoint[] {
  const hour = Math.floor(t / H) * H;
  const out = (series ?? []).filter((p) => p.t > t - HOURLY_MS && p.t <= hour);
  if (oi > 0 && out.at(-1)?.t !== hour) out.push({ t: hour, oi });
  return out;
}

/** % change of price from the close `ms` before the last close. Bars sorted oldest first. */
function priceChange(bars: Bar[], mark: number, ms: number, now: number): number | null {
  const at = now - ms;
  // The bar open at or just before `at`; its open is the price then.
  let ref: Bar | null = null;
  for (const b of bars) if (b.t <= at) ref = b;
  return ref && ref.o > 0 && now - ms - ref.t < 2 * H ? round((mark / ref.o - 1) * 100, 2) : null;
}

/** Robust z of the latest closed bar's log return against the bars before it. */
function lastReturnZ(bars: Bar[], now: number, span: number): number | null {
  const closed = bars.filter((b) => b.t + span <= now);
  const closes = closed.map((b) => b.c);
  if (closes.length < 30) return null;
  const rets = spanReturns(closes, 1, 1);
  const last = Math.log(closes.at(-1)! / closes.at(-2)!);
  const z = zRobust(last, rets.slice(0, -1), 1e-5, 30);
  return z == null ? null : round(z, 2);
}

// ---------- session-aware bar z for equity perps ----------
//
// HIP-3 equity perps trade around the clock, but outside US hours they barely move (weekend 15m bars of a few bp), so
// a robust sigma over every bar is tiny and each session open reads as a huge z. For an asset read by session, a bar's
// z is judged only against comparable bars: an intraday or off-hours bar against regular-session bars (flat and
// zero-volume bars left out), and an opening bar by its gap from the prior session close against the earlier opens'
// gaps. US holidays and half days are not modelled; their flat bars mostly fall to the flat-bar filter.

const D = 24 * H;
/** Sigma floor for the session baselines, as lastReturnZ. */
const SESSION_FLOOR = 1e-5;
/** A session baseline needs this many bars or gaps: 24 regular 15m bars are one day, 72h of 15m bars hold a Friday. */
export const SESSION_MIN = 20;

const nthSunday = (y: number, month: number, n: number) => {
  const first = Date.UTC(y, month, 1);
  return first + (((7 - new Date(first).getUTCDay()) % 7) + 7 * (n - 1)) * D;
};
/** New York's offset from UTC at `t` (ms): -4h in US daylight time (2nd Sunday of March to 1st Sunday of November). */
export function nyOffset(t: number): number {
  const y = new Date(t).getUTCFullYear();
  return t >= nthSunday(y, 2, 2) + 7 * H && t < nthSunday(y, 10, 1) + 6 * H ? -4 * H : -5 * H;
}

export type Session = "open" | "rth" | "off";
/** Where the bar opened at `t` and `span` long sits in the US session (New York, Mon–Fri): "open" when it closes in the
 * first 30 minutes after 9:30 (the 9:30 and 9:45 15m bars, the 9:00 1h bar), "rth" when it lies inside 10:00–16:00,
 * "off" otherwise (nights, weekends). */
export function sessionOf(t: number, span: number): Session {
  const local = t + nyOffset(t);
  const dow = new Date(local).getUTCDay();
  if (dow === 0 || dow === 6) return "off";
  const start = local - Math.floor(local / D) * D;
  const end = start + span;
  if (end > 9.5 * H && end <= 10 * H) return "open";
  return start >= 10 * H && end <= 16 * H ? "rth" : "off";
}

/** The last 16:00 New York close on a weekday at or before `t` (UTC ms). */
export function priorSessionClose(t: number): number {
  const local = t + nyOffset(t);
  let c = Math.floor(local / D) * D + 16 * H;
  for (let dow = new Date(c).getUTCDay(); c > local || dow === 0 || dow === 6; dow = new Date(c).getUTCDay()) c -= D;
  return c - nyOffset(c + 5 * H);
}

/** One series' closes for the session read: the window's bars (span), its 1h bars, and the window's bars that carry a
 * trade (range and volume), by open time. */
type SessionPx = { c: Map<number, number>; h: Map<number, number>; live: Set<number> };
const sessionPx = (bars: Bar[], bars1h: Bar[], span: number, now: number): SessionPx => ({
  c: closesOf(bars, span, now),
  h: closesOf(bars1h, H, now),
  live: new Set(bars.filter((b) => b.v > 0 && b.h > b.l).map((b) => b.t)),
});
/** Log move from the prior session close (an hourly close) to the close of the bar opened at `t` in `c`. */
function gapOf(c: Map<number, number>, h: Map<number, number>, t: number): number | null {
  const ref = h.get(priorSessionClose(t) - H);
  const p = c.get(t);
  return ref && p ? Math.log(p / ref) : null;
}

/** Robust z of the last closed bar for an asset read by session, net of `beta` × its market's when `mkt` is given (the
 * residual), else its own. An opening bar is its gap from the prior close against the gaps of earlier openings (from
 * 1h bars, which reach back far enough; the 1h opening closes at 10:00); any other bar is its return against the
 * regular-session bars before it. `gap` is that opening gap in %, null for other bars. Pure. */
export function sessionBarZ(own: Pick<CoinRaw, "bars1h">, bars: Bar[], now: number, span: number, mkt: { bars: Bar[]; bars1h: Bar[]; beta: number } | null = null): { z: number | null; gap: number | null } {
  const a = sessionPx(bars, own.bars1h, span, now);
  const m = mkt ? sessionPx(mkt.bars, mkt.bars1h, span, now) : null;
  const ts = [...a.c.keys()].sort((x, y) => x - y);
  const last = ts.at(-1);
  if (last == null) return { z: null, gap: null };
  const net = (y: number | null, x: () => number | null) => {
    if (y == null || !m) return y;
    const v = x();
    return v == null ? null : y - mkt!.beta * v;
  };
  if (sessionOf(last, span) === "open") {
    const g = gapOf(a.c, a.h, last);
    const now0 = net(g, () => gapOf(m!.c, m!.h, last));
    const hist = [...a.h.keys()].filter((t) => t < last && sessionOf(t, H) === "open").flatMap((t) => net(gapOf(a.h, a.h, t), () => gapOf(m!.h, m!.h, t)) ?? []);
    const z = now0 == null ? null : zRobust(now0, hist, SESSION_FLOOR, SESSION_MIN);
    return { z: z == null ? null : round(z, 2), gap: g == null ? null : round(Math.expm1(g) * 100, 2) };
  }
  const ret = (t: number) => net(logChg(a.c, t, span), () => logChg(m!.c, t, span));
  const now0 = ret(last);
  const base = ts.slice(0, -1).filter((t) => sessionOf(t, span) === "rth" && a.live.has(t) && (!m || m.live.has(t))).flatMap((t) => ret(t) ?? []);
  const z = now0 == null ? null : zRobust(now0, base, SESSION_FLOOR, SESSION_MIN);
  return { z: z == null ? null : round(z, 2), gap: null };
}

export function zoneRead(z: Zone, mark: number): ZoneRead {
  const inside = mark >= z.lo && mark <= z.hi;
  const dist = inside ? 0 : mark < z.lo ? (z.lo - mark) / mark : (mark - z.hi) / mark;
  return { id: z.id, label: z.label, side: z.side, lo: z.lo, hi: z.hi, distPct: round(dist * 100, 2), inside, timeframe: z.timeframe, setAt: z.setAt, validUntil: z.validUntil };
}

/** Closed daily bars (UTC days) built from 1h bars; a day missing hours is skipped. */
export function dailyFrom1h(bars1h: Bar[], now: number): Bar[] {
  const D = 86_400_000;
  const days = new Map<number, Bar[]>();
  for (const b of bars1h) {
    const d = Math.floor(b.t / D) * D;
    if (d + D > now) continue;
    (days.get(d) ?? days.set(d, []).get(d)!).push(b);
  }
  return [...days.entries()]
    .filter(([, bs]) => bs.length === 24)
    .sort((a, b) => a[0] - b[0])
    .map(([t, bs]) => ({ t, o: bs[0]!.o, h: Math.max(...bs.map((b) => b.h)), l: Math.min(...bs.map((b) => b.l)), c: bs.at(-1)!.c, v: bs.reduce((a, b) => a + b.v, 0) }));
}

const atrPctOf = (bars: Bar[], mark: number) => {
  const a = atr(bars, 14);
  return a == null || !(mark > 0) ? null : round((a / mark) * 100, 3);
};

// ---------- moves vs BTC: hypertrade's price_dislocation math (src/server/extremes/detect.ts) on closed 1h bars ----------

/** The coin whose return the residual removes when nothing else is named (TickOptions.factors); judged on its own move. */
export const FACTOR_COIN = "BTC";
/** History the z baselines and the beta read. */
const LOOKBACK_MS = 30 * 24 * H;
/** A z or a beta needs at least this many history windows. */
const MIN_SAMPLES = 40;
const BETA_RANGE = [0, 2] as const;
/** Robust sigma floor for log returns (0.01%), as hypertrade's price metric. */
const PRICE_FLOOR = 1e-4;
const WINDOWS = { h4: 4 * H, h24: 24 * H, h72: 72 * H } as const;

/** Closes of the bars closed by `now`, by open time. */
const closesOf = (bars: Bar[], span: number, now: number) => new Map(bars.filter((b) => b.t + span <= now && b.c > 0).map((b) => [b.t, b.c]));

/** Log return from the close `ms` before the close of the bar opened at `t` to that close. */
function logChg(c: Map<number, number>, t: number, ms: number): number | null {
  const a = c.get(t - ms);
  const b = c.get(t);
  return a && b ? Math.log(b / a) : null;
}

/** Ends of the history windows of length `ms` before the one ending at `last`: non-overlapping up to 4h, 4h apart beyond. */
function historyEnds(last: number, ms: number): number[] {
  const out: number[] = [];
  for (let end = last - ms; end - ms >= last - LOOKBACK_MS; end -= Math.min(ms, 4 * H)) out.push(end);
  return out;
}

/** OLS beta of 4h coin returns on BTC's over the lookback, clamped; null below MIN_SAMPLES pairs. */
function betaOf(c: Map<number, number>, b: Map<number, number>, last: number): number | null {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let end = last; end - 4 * H >= last - LOOKBACK_MS; end -= 4 * H) {
    const y = logChg(c, end, 4 * H);
    const x = logChg(b, end, 4 * H);
    if (x != null && y != null) xs.push(x), ys.push(y);
  }
  if (xs.length < MIN_SAMPLES) return null;
  const mx = xs.reduce((a, v) => a + v, 0) / xs.length;
  const my = ys.reduce((a, v) => a + v, 0) / ys.length;
  let cov = 0;
  let vx = 0;
  for (let i = 0; i < xs.length; i++) cov += (xs[i]! - mx) * (ys[i]! - my), vx += (xs[i]! - mx) ** 2;
  return vx > 0 ? Math.min(BETA_RANGE[1], Math.max(BETA_RANGE[0], cov / vx)) : null;
}

/** Robust z of the last closed bar's BTC residual against the residuals of the bars before it (as lastReturnZ). */
function barResidualZ(bars: Bar[], btc: Bar[], beta: number, now: number, span: number): number | null {
  const c = closesOf(bars, span, now);
  const b = closesOf(btc, span, now);
  const ts = [...c.keys()].sort((x, y) => x - y);
  const last = ts.at(-1);
  if (last == null || !b.has(last)) return null;
  const res = (t: number) => {
    const y = logChg(c, t, span);
    const x = logChg(b, t, span);
    return y != null && x != null ? y - beta * x : null;
  };
  const now0 = res(last);
  const base = ts.slice(0, -1).flatMap((t) => res(t) ?? []);
  if (now0 == null) return null;
  const z = zRobust(now0, base, 1e-5, 30);
  return z == null ? null : round(z, 2);
}

/** The watch's own price z (movesOf's) over any window: the log return of closed 1h bars over `ms` in robust sigmas of
 * the coin's same-length returns over 30 days, and that return in %. Null below MIN_SAMPLES history windows. Pure. */
export function priceZOf(bars1h: Bar[], now: number, ms: number): { z: number | null; pct: number | null } {
  const c = closesOf(bars1h, H, now);
  const last = Math.max(...c.keys());
  const x = Number.isFinite(last) ? logChg(c, last, ms) : null;
  if (x == null) return { z: null, pct: null };
  const hist = historyEnds(last, ms).flatMap((e) => logChg(c, e, ms) ?? []);
  return { z: hist.length >= MIN_SAMPLES ? round(x / robustSigma(hist, PRICE_FLOOR), 2) : null, pct: round(Math.expm1(x) * 100, 2) };
}

/** The coin's moves against its own history and against its market `vs` (null for a market itself), from that
 * market's bars (`btc`; null when it did not answer). Pure. */
export function movesOf(raw: Pick<CoinRaw, "bars1h" | "bars15m">, btc: Pick<CoinRaw, "bars1h" | "bars15m"> | null, now: number, vs: string | null = btc ? FACTOR_COIN : null, session = false): Moves {
  const nul = { h4: null, h24: null, h72: null };
  const out: Moves = { z: { ...nul }, vs, beta: null, residualPct: { ...nul }, residualZ: { ...nul }, barResidualZ: { m15: null, h1: null } };
  const c = closesOf(raw.bars1h, H, now);
  const last = Math.max(...c.keys());
  if (!Number.isFinite(last)) return out;
  const b = btc ? closesOf(btc.bars1h, H, now) : null;
  const beta = b?.has(last) ? betaOf(c, b, last) : null;
  out.beta = beta == null ? null : round(beta, 3);
  for (const [w, ms] of Object.entries(WINDOWS) as Array<[keyof typeof WINDOWS, number]>) {
    const x = logChg(c, last, ms);
    if (x == null) continue;
    const hist = historyEnds(last, ms).flatMap((e) => logChg(c, e, ms) ?? []);
    if (hist.length >= MIN_SAMPLES) out.z[w] = round(x / robustSigma(hist, PRICE_FLOOR), 2);
    const bx = beta != null && b ? logChg(b, last, ms) : null;
    if (beta == null || bx == null || !b) continue;
    const resid = x - beta * bx;
    out.residualPct[w] = round(Math.expm1(resid) * 100, 2);
    const rh = historyEnds(last, ms).flatMap((e) => {
      const y = logChg(c, e, ms);
      const bxe = logChg(b, e, ms);
      return y != null && bxe != null ? [y - beta * bxe] : [];
    });
    if (rh.length >= MIN_SAMPLES) out.residualZ[w] = round(resid / robustSigma(rh, PRICE_FLOOR), 2);
  }
  if (beta != null && btc && session) {
    const mz = (bars: Bar[], mbars: Bar[], span: number) => sessionBarZ(raw, bars, now, span, { bars: mbars, bars1h: btc.bars1h, beta }).z;
    out.barResidualZ = { m15: mz(raw.bars15m, btc.bars15m, 15 * M), h1: mz(raw.bars1h, btc.bars1h, H) };
  } else if (beta != null && btc) out.barResidualZ = { m15: barResidualZ(raw.bars15m, btc.bars15m, beta, now, 15 * M), h1: barResidualZ(raw.bars1h, btc.bars1h, beta, now, H) };
  return out;
}

/** Funding now against its hourly history and the latest CEX OI against its hourly history (hypertrade's
 * crowded_asymmetry readings, on the 7 days the watch has). Null below MIN_SAMPLES hours of either. Pure. */
export function crowdOf(fundingHourly: number, fundingHist: number[] | null | undefined, oi1h: OiPoint[] | null, z24h: number | null): Crowd | null {
  const fh = (fundingHist ?? []).filter(Number.isFinite);
  const oh = (oi1h ?? []).map((p) => p.oi).filter((x) => x > 0);
  if (fh.length < MIN_SAMPLES || oh.length < MIN_SAMPLES || !fundingHourly || !Number.isFinite(fundingHourly)) return null;
  const pctile = (xs: number[], v: number) => round(xs.filter((x) => x <= v).length / xs.length, 3);
  // Funding sits on one resting rate for days: hours equal to the current one count half, so a flat week reads as the
  // middle of its history, not its top.
  const midRank = (xs: number[], v: number) => round(xs.reduce((a, x) => a + (Math.abs(x - v) < 1e-12 ? 0.5 : x < v ? 1 : 0), 0) / xs.length, 3);
  // The floor keeps a flat-funding week (HL's 11% APR default) from turning any move into tens of sigmas.
  const fz = zRobust(fundingHourly, fh, Math.max(1e-6, 0.25 * Math.abs(median(fh))), MIN_SAMPLES);
  return { fundingPctile: midRank(fh, fundingHourly), fundingZ: fz == null ? null : round(fz, 2), oiPctile: pctile(oh, oh.at(-1)!), z24h, hours: { funding: fh.length, oi: oh.length } };
}

/** Robust z of the latest 24h log change of hourly OI (coins) against the 24h changes ending at every earlier hour of
 * the series (hypertrade's OI 24h z in its flow detectors, on the 7 days the watch holds). Null below MIN_SAMPLES of
 * them or when the last point has no sample 24h before it. Pure. */
export function oiChangeZ24h(oi1h: OiPoint[] | null | undefined): number | null {
  const pts = (oi1h ?? []).filter((p) => p.oi > 0);
  const at = new Map(pts.map((p) => [Math.floor(p.t / H) * H, p.oi]));
  const chg = (t: number) => {
    const a = at.get(t - 24 * H), b = at.get(t);
    return a && b ? Math.log(b / a) : null;
  };
  const last = pts.at(-1);
  if (!last) return null;
  const end = Math.floor(last.t / H) * H;
  const x = chg(end);
  if (x == null) return null;
  const hist = [...at.keys()].filter((t) => t < end).flatMap((t) => chg(t) ?? []);
  // A 0.1% floor keeps a flat week of OI from turning any change into tens of sigmas.
  const z = zRobust(x, hist, 1e-3, MIN_SAMPLES);
  return z == null ? null : round(z, 2);
}

/** `market`: the coin the residual is read against and its raw this tick (raw null when it did not answer); null for a
 * market itself (BTC, the equity index). `session`: the bar z is read by US session (sessionBarZ; equities). */
export function measure(raw: CoinRaw, ring: OiPoint[], zones: Zone[], now: number, market: { coin: string; raw: CoinRaw | null } | null = null, session = false): Omit<CoinSnapshot, "sweeps"> {
  const { mark } = raw;
  const hl = { h1: pctChange(ring, H, TOL.h1), h4: pctChange(ring, 4 * H, TOL.h4), h24: pctChange(ring, 24 * H, TOL.h24) };
  const cexPts = raw.cexOi?.points ?? [];
  const cex = raw.cexOi ? { venue: raw.cexOi.venue, h1: pctChange(cexPts, H, TOL.h1), h4: pctChange(cexPts, 4 * H, TOL.h4), h24: pctChange(cexPts, 24 * H, TOL.h24) } : null;
  const hlApr = round(aprFromHourly(raw.hlFundingHourly), 2);
  const venues = [hlApr, raw.funding.binance, raw.funding.bybit, raw.funding.okx].filter((x): x is number => x != null && Number.isFinite(x));
  const takerShare = (ms: number) => {
    const rows = (raw.taker ?? []).filter((r) => r.t >= now - ms);
    const buy = rows.reduce((a, r) => a + r.buy, 0);
    const tot = buy + rows.reduce((a, r) => a + r.sell, 0);
    return rows.length && tot > 0 ? round((buy / tot) * 100, 1) : null;
  };
  const liqSum = (ms: number, side: "long" | "short") => Math.round((raw.liq?.events ?? []).filter((e) => e.side === side && e.t >= now - ms).reduce((a, e) => a + e.usd, 0));
  const liq4h = (side: "long" | "short") => (raw.liq && raw.liq.windowMin * M >= 4 * H ? liqSum(4 * H, side) : null);
  const estimated = raw.cexOi1h?.length && raw.bars1h.length ? clustersOf(estimateMap(raw.bars1h.slice(-168), raw.cexOi1h, mark), mark) : null;
  const closed1h = raw.bars1h.filter((b) => b.t + 3_600_000 <= now);
  const moves = movesOf(raw, market?.raw ?? null, now, market?.coin ?? null, session);
  const sz = session ? { m15: sessionBarZ(raw, raw.bars15m, now, 15 * M), h1: sessionBarZ(raw, raw.bars1h, now, H) } : null;
  const others = Object.fromEntries(Object.entries(raw.perVenue ?? {}).flatMap(([v, r]) => (v !== "okx" && r.apr != null && Number.isFinite(r.apr) ? [[v, r.apr]] : [])));
  const all = [...venues, ...Object.values(others)];
  const hlUsd = Math.round(raw.hlOi * mark);
  const venuesUsd: Record<string, number> = { hyperliquid: hlUsd, ...Object.fromEntries(Object.entries(raw.perVenue ?? {}).flatMap(([v, r]) => (r.oiUsd != null && r.oiUsd > 0 ? [[v, r.oiUsd]] : []))) };
  const oi = { h1: hl.h1 ?? cex?.h1 ?? null, h4: hl.h4 ?? cex?.h4 ?? null, h24: hl.h24 ?? cex?.h24 ?? null };
  const oiZ = { h1: oiChangeZ(oi.h1, raw.cexOi1h, 1), h4: oiChangeZ(oi.h4, raw.cexOi1h, 4), h24: oiChangeZ(oi.h24, raw.cexOi1h, 24) };
  const atrD1 = atrPctOf(dailyFrom1h(raw.bars1h, now), mark);
  const spotPerp = raw.spotPerp === undefined ? undefined : spotPerpFlow(raw.spotPerp, priceZOf(raw.bars1h, now, WINDOW_H * H), now);
  return {
    coin: raw.coin,
    t: new Date(now).toISOString(),
    mark,
    atrPct: { h1: atrPctOf(closed1h, mark), d1: atrD1 },
    chg: {
      m15: priceChange(raw.bars15m, mark, 15 * M, now),
      h1: priceChange(raw.bars15m, mark, H, now),
      h4: priceChange(raw.bars1h, mark, 4 * H, now),
      h24: priceChange(raw.bars1h, mark, 24 * H, now),
    },
    z: sz ? { m15: sz.m15.z, h1: sz.h1.z } : { m15: lastReturnZ(raw.bars15m, now, 15 * M), h1: lastReturnZ(raw.bars1h, now, H) },
    ...(sz ? { gapPct: { m15: sz.m15.gap, h1: sz.h1.gap } } : {}),
    funding: { hl: hlApr, binance: raw.funding.binance, bybit: raw.funding.bybit, okx: raw.funding.okx, spread: venues.length > 1 ? round(Math.max(...venues) - Math.min(...venues), 2) : null,
      ...(Object.keys(others).length ? { others, spreadAll: all.length > 1 ? round(Math.max(...all) - Math.min(...all), 2) : null } : {}),
    },
    oi: {
      hlCoins: raw.hlOi,
      hlUsd,
      ...(raw.perVenue ? { venuesUsd, totalUsd: Object.values(venuesUsd).reduce((a, b) => a + b, 0) } : {}),
      hl,
      cex,
      ...oi,
    },
    oiZ,
    longShort: raw.longShort,
    takerBuyPct: { h1: takerShare(H), h4: takerShare(4 * H) },
    liq: raw.liq ? { venue: raw.liq.venue, long1h: liqSum(H, "long"), short1h: liqSum(H, "short"), long4h: liq4h("long"), short4h: liq4h("short"), windowMin: raw.liq.windowMin } : null,
    clusters: { estimated },
    zones: zones.filter((z) => z.coin === raw.coin).map((z) => zoneRead(z, mark)),
    levelSweep: raw.bars1h.length >= 24 * 30 ? sweepRead(raw.bars1h, now, raw.liq) : null,
    moves,
    crowd: crowdOf(raw.hlFundingHourly, raw.fundingHist, raw.cexOi1h, moves.z.h24),
    trap: trapOf({ bars1h: raw.bars1h, mark, now, oiChangePct: oi.h24, oiZ: oiZ.h24, atrPctD1: atrD1, fundingHist: raw.fundingHist, premiumHist: raw.premiumHist, spotPerp }),
    fundingOiBuild: fundingOiBuild({ fundingApr: hlApr, oiPct24h: oi.h24, oiZ24h: oiChangeZ24h(raw.cexOi1h), pricePct24h: priceChange(raw.bars1h, mark, 24 * H, now), priceZ24h: moves.z.h24 }),
    ...(spotPerp !== undefined ? { spotPerp } : {}),
    ...(raw.sources ? { sources: raw.sources } : {}),
  };
}
