// Auction locations for the two trend setups (src/setups.ts balance_breakout and trend_pullback), from Hyperliquid's
// hourly bars with their volume. Pure: bars in, levels out.
//
//   value area     volume at price over a window, each bar's volume spread evenly across its high-low range in 0.1%
//                  log bins; POC is the busiest bin, the value area the 70% of volume around it
//   balance        the last three complete UTC days' value areas share a common band: the market agreed on a price
//   channel break  the last closed bar of the timeframe closes past the high (low) of the 20 bars before it, and it is the
//                  first close past that channel; for the 4h break it must also close outside the 3-day composite value,
//                  after a balance; for the daily break, outside the 7-day composite value
//   daily trend    the last daily close sits past the midpoint of the 20 days before it, and that midpoint has moved the
//                  same way over 5 days
//   pullback       a daily trend, and price back inside the last complete day's value area, at least half a daily ATR
//                  short of the trend's 20-day extreme
//
// The side comes from the channel break or the daily trend, never from a level: value-area rules on their own tested no
// better than a level at the same distance (80% rule, naked POC, value edges; trading/auction-test in the project files
// and the published tests in the flow-setups write-up). The levels give the entry zone, the stop and the target.
import { atr } from "./stats.ts";
import type { Bar } from "./types.ts";

const H = 3_600_000;
const DAY = 24 * H;
const BIN = 0.001;
export const VA_SHARE = 0.7;
/** Bars in the channel the break is measured against. */
export const CHANNEL_BARS = 20;
/** Daily value areas that must overlap for a balance. */
export const BALANCE_DAYS = 3;

export type Value = { poc: number; vah: number; val: number };

/** Volume profile of the bars: POC and the 70% value area. Bars with no volume count as one unit (time at price). */
export function profile(bars: Bar[]): Value | null {
  const ok = bars.filter((b) => b.h > 0 && b.l > 0 && b.h >= b.l);
  if (!ok.length) return null;
  const lo = Math.log(Math.min(...ok.map((b) => b.l)));
  const hi = Math.log(Math.max(...ok.map((b) => b.h)));
  const n = Math.max(1, Math.floor((hi - lo) / BIN) + 1);
  const vol = new Float64Array(n);
  const bin = (p: number) => Math.min(n - 1, Math.max(0, Math.floor((Math.log(p) - lo) / BIN)));
  for (const b of ok) {
    const a = bin(b.l);
    const z = bin(b.h);
    const w = (b.v > 0 ? b.v : 1) / (z - a + 1);
    for (let k = a; k <= z; k++) vol[k]! += w;
  }
  let poc = 0;
  for (let k = 1; k < n; k++) if (vol[k]! > vol[poc]!) poc = k;
  const total = vol.reduce((s, x) => s + x, 0);
  let i = poc;
  let j = poc;
  let sum = vol[poc]!;
  while (sum < VA_SHARE * total && (i > 0 || j < n - 1)) {
    const up = j < n - 1 ? vol[j + 1]! : -1;
    const dn = i > 0 ? vol[i - 1]! : -1;
    if (up >= dn) sum += vol[++j]!;
    else sum += vol[--i]!;
  }
  const px = (k: number) => Math.exp(lo + k * BIN);
  return { poc: px(poc + 0.5), vah: px(j + 1), val: px(i) };
}

/** Hourly bars whose hour has closed by `now`. */
export const closedHourly = (bars: Bar[], now: number): Bar[] => bars.filter((b) => b.t + H <= now);

/** Closed hourly bars into `hours`-long bars aligned to UTC, keeping only buckets with every hour present. */
export function aggregate(hourly: Bar[], hours: number): Bar[] {
  const size = hours * H;
  const out: Bar[] = [];
  let cur: Bar[] = [];
  const flush = () => {
    if (cur.length === hours) out.push({ t: cur[0]!.t, o: cur[0]!.o, h: Math.max(...cur.map((b) => b.h)), l: Math.min(...cur.map((b) => b.l)), c: cur.at(-1)!.c, v: cur.reduce((s, b) => s + b.v, 0) });
    cur = [];
  };
  for (const b of hourly) {
    if (cur.length && Math.floor(b.t / size) !== Math.floor(cur[0]!.t / size)) flush();
    cur.push(b);
  }
  flush();
  return out;
}

/** Value area of each complete UTC day in the closed hourly bars, oldest first. */
export function dailyValues(hourly: Bar[]): Array<Value & { day: number }> {
  const out: Array<Value & { day: number }> = [];
  const byDay = new Map<number, Bar[]>();
  for (const b of hourly) {
    const d = Math.floor(b.t / DAY) * DAY;
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d)!.push(b);
  }
  for (const [day, bs] of [...byDay].sort((a, b) => a[0] - b[0])) {
    if (bs.length < 24) continue;
    const v = profile(bs);
    if (v) out.push({ day, ...v });
  }
  return out;
}

/** The band every one of the value areas shares, or null when they don't overlap. */
export function overlap(values: Value[]): { lo: number; hi: number } | null {
  if (!values.length) return null;
  const lo = Math.max(...values.map((v) => v.val));
  const hi = Math.min(...values.map((v) => v.vah));
  return lo < hi ? { lo, hi } : null;
}

export type ChannelBreak = {
  tf: "4h" | "1D";
  side: "long" | "short";
  /** The broken level: the channel edge or the composite value edge, whichever is nearer to price on the far side. */
  level: number;
  channelHi: number;
  channelLo: number;
  close: number;
  /** Composite value of the window before the breaking bar. */
  value: Value;
  /** The timeframe's ATR(14). */
  atr: number;
  /** 4h only: the band the last three days' value shared. */
  balance?: { lo: number; hi: number };
};

/** First close past the CHANNEL_BARS channel on the last bar, outside the composite value of `valueBars`. */
export function channelBreak(tfBars: Bar[], valueBars: Bar[], tf: ChannelBreak["tf"]): Omit<ChannelBreak, "balance"> | null {
  if (tfBars.length < CHANNEL_BARS + 2) return null;
  const last = tfBars.at(-1)!;
  const prev = tfBars.at(-2)!;
  const win = tfBars.slice(-1 - CHANNEL_BARS, -1);
  const prevWin = tfBars.slice(-2 - CHANNEL_BARS, -2);
  const channelHi = Math.max(...win.map((b) => b.h));
  const channelLo = Math.min(...win.map((b) => b.l));
  const prevHi = Math.max(...prevWin.map((b) => b.h));
  const prevLo = Math.min(...prevWin.map((b) => b.l));
  const value = profile(valueBars);
  const a = atr(tfBars, 14);
  if (!value || !a) return null;
  if (last.c > channelHi && prev.c <= prevHi && last.c > value.vah) return { tf, side: "long", level: Math.max(channelHi, value.vah), channelHi, channelLo, close: last.c, value, atr: a };
  if (last.c < channelLo && prev.c >= prevLo && last.c < value.val) return { tf, side: "short", level: Math.min(channelLo, value.val), channelHi, channelLo, close: last.c, value, atr: a };
  return null;
}

export type DailyTrend = { side: "long" | "short"; mid: number; /** The 20-day high (long) or low (short), the last day included. */ extreme: number; atr: number };

export function dailyTrend(daily: Bar[]): DailyTrend | null {
  if (daily.length < CHANNEL_BARS + 6) return null;
  const mid = (bs: Bar[]) => (Math.max(...bs.map((b) => b.h)) + Math.min(...bs.map((b) => b.l))) / 2;
  const last = daily.at(-1)!;
  const now = mid(daily.slice(-1 - CHANNEL_BARS, -1));
  const before = mid(daily.slice(-6 - CHANNEL_BARS, -6));
  const a = atr(daily, 14);
  if (!a) return null;
  const recent = daily.slice(-CHANNEL_BARS);
  if (last.c > now && now > before) return { side: "long", mid: now, extreme: Math.max(...recent.map((b) => b.h)), atr: a };
  if (last.c < now && now < before) return { side: "short", mid: now, extreme: Math.min(...recent.map((b) => b.l)), atr: a };
  return null;
}

export type Pullback = { trend: DailyTrend; value: Value; atr4h: number };

export type AuctionRead = { breakout4h: ChannelBreak | null; breakout1d: ChannelBreak | null; pullback: Pullback | null };

/** Everything the two trend setups need, from the hourly bars and the live mark. */
export function auctionRead(bars1h: Bar[], mark: number, now: number): AuctionRead {
  const hourly = closedHourly(bars1h, now);
  const h4 = aggregate(hourly, 4);
  const d1 = aggregate(hourly, 24);
  const days = dailyValues(hourly);
  const atr4h = atr(h4, 14);

  let breakout4h: ChannelBreak | null = null;
  const lastH4 = h4.at(-1);
  if (lastH4 && days.length >= BALANCE_DAYS) {
    const balance = overlap(days.filter((d) => d.day + DAY <= lastH4.t).slice(-BALANCE_DAYS));
    const b = balance ? channelBreak(h4, hourly.filter((x) => x.t < lastH4.t && x.t >= lastH4.t - BALANCE_DAYS * DAY), "4h") : null;
    if (b && balance) breakout4h = { ...b, balance };
  }

  let breakout1d: ChannelBreak | null = null;
  const lastD = d1.at(-1);
  if (lastD) breakout1d = channelBreak(d1, hourly.filter((x) => x.t < lastD.t && x.t >= lastD.t - 7 * DAY), "1D");

  let pullback: Pullback | null = null;
  const trend = dailyTrend(d1);
  const yday = days.at(-1);
  if (trend && yday && atr4h) {
    const inside = mark >= yday.val && mark <= yday.vah;
    const offExtreme = trend.side === "long" ? mark <= trend.extreme - 0.5 * trend.atr : mark >= trend.extreme + 0.5 * trend.atr;
    if (inside && offExtreme) pullback = { trend, value: { poc: yday.poc, vah: yday.vah, val: yday.val }, atr4h };
  }
  return { breakout4h, breakout1d, pullback };
}
