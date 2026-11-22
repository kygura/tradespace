// One coin's measurements from one tick's raw data. Pure: same inputs, same snapshot.
import { sweepRead } from "../levels.ts";
import { aprFromHourly, atr, round, spanReturns, zRobust } from "../stats.ts";
import type { Bar, OiPoint } from "../types.ts";
import { clustersOf, estimateMap } from "./clusters.ts";
import type { CoinRaw, CoinSnapshot, Zone, ZoneRead } from "./types.ts";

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

export function zoneRead(z: Zone, mark: number): ZoneRead {
  const inside = mark >= z.lo && mark <= z.hi;
  const dist = inside ? 0 : mark < z.lo ? (z.lo - mark) / mark : (mark - z.hi) / mark;
  return { id: z.id, label: z.label, side: z.side, lo: z.lo, hi: z.hi, distPct: round(dist * 100, 2), inside, order: z.order, sweepOdds: z.sweepOdds, overshoot: z.overshoot };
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

export function measure(raw: CoinRaw, ring: OiPoint[], zones: Zone[], now: number): Omit<CoinSnapshot, "sweeps"> {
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
  const estimated = raw.cexOi1h?.length && raw.bars1h.length ? clustersOf(estimateMap(raw.bars1h.slice(-168), raw.cexOi1h, mark), mark) : null;
  const closed1h = raw.bars1h.filter((b) => b.t + 3_600_000 <= now);
  return {
    coin: raw.coin,
    t: new Date(now).toISOString(),
    mark,
    atrPct: { h1: atrPctOf(closed1h, mark), d1: atrPctOf(dailyFrom1h(raw.bars1h, now), mark) },
    chg: {
      m15: priceChange(raw.bars15m, mark, 15 * M, now),
      h1: priceChange(raw.bars15m, mark, H, now),
      h4: priceChange(raw.bars1h, mark, 4 * H, now),
      h24: priceChange(raw.bars1h, mark, 24 * H, now),
    },
    z: { m15: lastReturnZ(raw.bars15m, now, 15 * M), h1: lastReturnZ(raw.bars1h, now, H) },
    funding: { hl: hlApr, binance: raw.funding.binance, bybit: raw.funding.bybit, okx: raw.funding.okx, spread: venues.length > 1 ? round(Math.max(...venues) - Math.min(...venues), 2) : null },
    oi: {
      hlCoins: raw.hlOi,
      hlUsd: Math.round(raw.hlOi * mark),
      hl,
      cex,
      h1: hl.h1 ?? cex?.h1 ?? null,
      h4: hl.h4 ?? cex?.h4 ?? null,
      h24: hl.h24 ?? cex?.h24 ?? null,
    },
    longShort: raw.longShort,
    takerBuyPct: { h1: takerShare(H), h4: takerShare(4 * H) },
    liq: raw.liq ? { venue: raw.liq.venue, long1h: liqSum(H, "long"), short1h: liqSum(H, "short"), long4h: liqSum(4 * H, "long"), short4h: liqSum(4 * H, "short"), windowMin: raw.liq.windowMin } : null,
    clusters: { tracked: raw.tracked, estimated },
    zones: zones.filter((z) => z.coin === raw.coin).map((z) => zoneRead(z, mark)),
    levelSweep: raw.bars1h.length >= 24 * 30 ? sweepRead(raw.bars1h, now, raw.liq) : null,
  };
}
