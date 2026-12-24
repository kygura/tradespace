// The shared daily volatility read, one per coin: how far price travels on a normal day, how much it has really moved over
// 7d, 14d and 30d, what options price in (Deribit's DVOL, BTC and ETH), and whether that is rising or falling. Every figure
// is ranked against the coin's own past year, so "quiet" and "wild" mean quiet or wild for that coin.
//
// The desk snapshot, the relay, the scan (idea evidence), the desk agent, the setups decider and Today all read this one.
// It carries no side, and it never blocks a trade or changes score, side, stop or size: it says what a stop is worth in
// normal days and what size follows from that distance.
import { pool, type Fetch } from "./http.ts";
import { deribitDvolDays } from "./sources/deribit.ts";
import { hlCandles } from "./sources/hyperliquid.ts";
import { atr, robustSigma, round } from "./stats.ts";
import { tfEnv } from "./timeframe.ts";
import type { Bar, Idea } from "./types.ts";
import { percentileAt, sdSample, VOL_COINS } from "./volatility.ts";

type Env = Record<string, string | undefined>;
const DAY_MS = 86_400_000;

export const DAY_VOL = {
  /** Bars of the average true range. */
  atr: 14,
  /** Realized volatility windows, in days. */
  windows: [7, 14, 30],
  /** Days each figure is ranked against: the coin's past year. A younger coin ranks against what it has. */
  lookback: 365,
  /** Under this many earlier values there is no rank and no trend. */
  minRank: 90,
  /** Rising or falling: the change over this many days... */
  trendDays: 7,
  /** ...counts from this share of the coin's own usual change of that length (robust sigma); less is flat. */
  trendSigma: 0.5,
  /** Days of candles read: the ranking year, the longest window and a few spare. */
  historyDays: 420,
  /** A last bar or DVOL value older than this many days is not today's volatility: no read. */
  staleDays: 3,
} as const;

export type VolTrend = "rising" | "falling" | "flat";
/** A figure in %, and the share (0–100) of the earlier values it sits above. `days`: how many it was ranked against. */
export type Ranked = { pct: number; rank: number | null; days: number };

export type DayVol = {
  coin: string;
  tf: "1d";
  /** Close time of the last closed day read. */
  at: number;
  close: number;
  /** A normal day's range: ATR 14 on 1d candles, in price and as % of the close. */
  range: Ranked & { abs: number; trend: VolTrend | null };
  /** Annualized realized volatility of daily closes. Null: too few days. */
  realized: { d7: Ranked | null; d14: Ranked | null; d30: Ranked | null };
  /** Deribit's 30d implied volatility index, BTC and ETH only. `at` is the time of its daily row. */
  dvol: (Ranked & { at: number; trend: VolTrend | null }) | null;
};

/** The last value ranked against up to a year of the values before it. */
function ranked(series: Array<number | null>): Ranked | null {
  const i = series.length - 1;
  const v = series[i];
  if (v == null) return null;
  let days = 0;
  while (days < DAY_VOL.lookback && series[i - 1 - days] != null) days++;
  const rank = days >= DAY_VOL.minRank ? percentileAt(series, i, days) : null;
  return { pct: round(v, 2), rank: rank == null ? null : Math.round(rank), days };
}

/** Is the series rising or falling, measured against its own usual change of the same length? Null: too little history. */
export function trendOf(series: Array<number | null>): VolTrend | null {
  const n = DAY_VOL.trendDays;
  const chg = (i: number) => {
    const a = series[i - n], b = series[i];
    return a != null && b != null && a > 0 && b > 0 ? Math.log(b / a) : null;
  };
  const last = series.length - 1;
  const now = chg(last);
  const past: number[] = [];
  for (let i = Math.max(n, last - DAY_VOL.lookback); i < last; i++) {
    const c = chg(i);
    if (c != null) past.push(c);
  }
  if (now == null || past.length < DAY_VOL.minRank) return null;
  if (now === 0 || Math.abs(now) < DAY_VOL.trendSigma * robustSigma(past, 0)) return "flat";
  return now > 0 ? "rising" : "falling";
}

/** The read on closed daily `bars` (oldest first) and DVOL's daily values. Null when there are too few bars or they are old. */
export function dayVolRead(coin: string, bars: Bar[], dvol: Array<{ t: number; v: number }> | null, now: number): DayVol | null {
  const last = bars.at(-1);
  if (!last || !(last.c > 0) || now - (last.t + DAY_MS) > DAY_VOL.staleDays * DAY_MS) return null;
  const abs = atr(bars, DAY_VOL.atr);
  if (abs == null || !(abs > 0)) return null;
  const ranges = bars.map((b, i) => {
    const a = i < DAY_VOL.atr ? null : atr(bars.slice(i - DAY_VOL.atr, i + 1), DAY_VOL.atr);
    return a == null ? null : (a / b.c) * 100;
  });
  const rets = bars.map((b, i) => (i ? Math.log(b.c / bars[i - 1]!.c) : null));
  const realized = (n: number) => ranked(bars.map((_, i) => (i < n ? null : sdSample(rets.slice(i - n + 1, i + 1) as number[]) * Math.sqrt(365) * 100)));
  const [d7, d14, d30] = DAY_VOL.windows.map(realized);
  const iv = dvol?.length ? dvol.map((x) => x.v) : null;
  const ivAt = dvol?.at(-1)?.t ?? 0;
  const ivRead = iv && now - ivAt <= DAY_VOL.staleDays * DAY_MS ? ranked(iv) : null;
  return {
    coin,
    tf: "1d",
    at: last.t + DAY_MS,
    close: last.c,
    range: { ...ranked(ranges)!, abs, trend: trendOf(ranges) },
    realized: { d7: d7!, d14: d14!, d30: d30! },
    dvol: ivRead ? { ...ivRead, at: ivAt, trend: trendOf(iv!) } : null,
  };
}

const nth = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")}`;
const span = (days: number) => (days >= DAY_VOL.lookback ? "1y" : `${days}d`);
const p1 = (x: number) => `${x.toFixed(1)}%`;

/** The read in one plain line, the same words everywhere it is shown. */
export function dayVolLine(r: DayVol): string {
  const tail = (x: Ranked, trend?: VolTrend | null) => {
    const s = [x.rank == null ? null : nth(x.rank), trend ?? null].filter(Boolean).join(", ");
    return s ? ` (${s})` : "";
  };
  const g = r.range;
  const own = [g.rank == null ? `only ${g.days}d of history, not ranked` : `${nth(g.rank)} percentile of its ${span(g.days)}`, g.trend].filter(Boolean).join(", ");
  const rv = ([["7d", r.realized.d7], ["14d", r.realized.d14], ["30d", r.realized.d30]] as const).filter(([, x]) => x).map(([w, x]) => `${w} ${x!.pct.toFixed(0)}%${tail(x!)}`);
  return `${r.coin} normal 1d range ${p1(g.pct)} (${own})${rv.length ? `; realized, annualized: ${rv.join(", ")}` : ""}${r.dvol ? `; DVOL ${r.dvol.pct.toFixed(0)}${tail(r.dvol, r.dvol.trend)}` : ""}`;
}

/** A stop in normal days: its distance over the 1d ATR, and the position (as a multiple of equity) each 1% of equity at
 * risk buys at that distance and at a stop one normal day wide. Null when a figure is missing. */
export function stopInDays(entry: number, stop: number, dayAtr: number | null | undefined): { stopPct: number; dayPct: number; days: number; perPct: number; perPctOneDay: number } | null {
  const d = Math.abs(entry - stop);
  if (!(entry > 0) || !(d > 0) || !(dayAtr != null && dayAtr > 0)) return null;
  return { stopPct: (d / entry) * 100, dayPct: (dayAtr / entry) * 100, days: d / dayAtr, perPct: entry / d / 100, perPctOneDay: entry / dayAtr / 100 };
}

/** The same as words, for an idea or a setup that has no account yet. */
export function stopNote(entry: number, stop: number, dayAtr: number | null | undefined): string | null {
  const s = stopInDays(entry, stop, dayAtr);
  return s && `stop ${s.stopPct.toFixed(2)}% away is ${s.days.toFixed(2)}x a normal 1d range (${p1(s.dayPct)}): each 1% of equity at risk buys ${s.perPct.toFixed(2)}x equity, ${s.perPctOneDay.toFixed(2)}x with a stop one normal day wide`;
}

/** The read on an idea's evidence line, for every coin that has one. Text only: score, side, stop and size stay as they were. */
export function withDayVol(i: Idea, r: DayVol | undefined): Idea {
  if (!r) return i;
  const part = [`volatility: ${dayVolLine(r)}`, stopNote(i.entry, i.stop, r.range.abs)].filter(Boolean).join("; ");
  return { ...i, evidence: i.evidence ? `${i.evidence}; ${part}` : `evidence: ${part}` };
}

// ------------------------------------------------------------------------------------------------------ reading it

/** How long a coin's daily candles and DVOL are kept in this process (VOL_EVERY, a timeframe, default 1h). */
export const volEveryMs = (env: Env) => tfEnv(env, ["VOL_EVERY"], 60, 5, 1440) * 60_000;

type Kept = { at: number; p: Promise<unknown> };
// One cache per fetch function, so a test's stand-in never reads another's data. A new UTC day reads again.
const caches = new WeakMap<Fetch, Map<string, Kept>>();
function kept<T>(f: Fetch, key: string, now: number, everyMs: number, get: () => Promise<T>): Promise<T> {
  const c = caches.get(f) ?? new Map<string, Kept>();
  caches.set(f, c);
  const hit = c.get(key);
  if (hit && now >= hit.at && now - hit.at < everyMs && Math.floor(now / DAY_MS) === Math.floor(hit.at / DAY_MS)) return hit.p as Promise<T>;
  const p = get();
  c.set(key, { at: now, p });
  // A failed read is not kept: the next caller tries again.
  p.catch(() => c.get(key)?.p === p && c.delete(key));
  return p;
}

/** Closed 1d candles, about 14 months, kept in process: the regime and this read share one call a coin. */
export const closedDays = (coin: string, f: Fetch, now: number, env: Env = {}): Promise<Bar[]> =>
  kept(f, `1d:${coin}`, now, volEveryMs(env), async () => (await hlCandles(coin, "1d", DAY_VOL.historyDays * 24, f, now)).filter((b) => b.t + DAY_MS <= now));

export type DayVols = { reads: Record<string, DayVol>; gaps: Record<string, string> };

/** The read for each coin. Never throws: a coin without one is left out and `gaps` says why; DVOL alone failing leaves
 * the rest of the read in place. */
export async function readDayVol(coins: string[], f: Fetch, now: number, env: Env = {}): Promise<DayVols> {
  const out: DayVols = { reads: {}, gaps: {} };
  const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
  await pool([...new Set(coins)], 4, async (coin) => {
    const iv = VOL_COINS.includes(coin) ? kept(f, `dvol:${coin}`, now, volEveryMs(env), () => deribitDvolDays(coin, now, DAY_VOL.historyDays, f)).catch((e) => void (out.gaps[coin] = `DVOL: ${msg(e)}`)) : null;
    try {
      const bars = await closedDays(coin, f, now, env);
      const r = dayVolRead(coin, bars, (await iv) ?? null, now);
      if (!r) out.gaps[coin] = "too few closed 1d candles, or none recent";
      else {
        out.reads[coin] = r;
        if (iv && !r.dvol) out.gaps[coin] ??= "DVOL: no recent value";
      }
    } catch (e) {
      await iv;
      out.gaps[coin] = msg(e);
    }
  });
  // In the order asked for, whichever answered first.
  return { ...out, reads: Object.fromEntries(coins.flatMap((c) => (out.reads[c] ? [[c, out.reads[c]!]] : []))) };
}
