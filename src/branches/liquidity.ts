// Cash out: a long perp trade run as branches, one per position size and leverage, each valued two ways. On paper it is
// the branch engine's own number: all in at the start day's close, marked at the last close, no costs. Cashed out, every
// fill goes through the volume that traded that day: at most `sharePct` of it a day, at the day's average price, moved
// against the trade by square-root impact, plus the venue's taker fee and the funding history. What separates the two is
// split into its causes, so a gain that only exists on paper shows as one.
import { getJson, pool, type Fetch } from "../http.ts";
import { hlContexts, hlFundingPage } from "../sources/hyperliquid.ts";
import type { CandleStore, loadCandles } from "./candles.ts";
import { normalizeCoins, type BranchConfig } from "./config.ts";
import { NoPriceDataError, simulate, type DailyClose, type EquityPoint } from "./sim.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** The leverages compared side by side for each size, as far as a venue goes. */
const LEVELS = [1, 2, 3, 4, 5, 10, 20];
/** A fall of the price worth its own line. */
const FALL = 0.2;
/** Days of closes behind each day's volatility. */
const VOL_DAYS = 30;
const ymd = (ts: number) => new Date(ts).toISOString().slice(0, 10);

/** Neither venue can hold this trade; the message says why. */
export class NoVenueError extends Error {}

// ---------- input ----------

export interface LiquidityInput {
  coin: string;
  accountUsd: number;
  positionsUsd: number[];
  leverages: number[];
  /** What a position size means: the margin put up (a branch's weight, so 3x of $100k holds $300k) or the notional held. */
  sizeIs: "margin" | "notional";
  startDate: string;
  endDate?: string;
  /** The most of a day's volume the trade may be, percent. */
  sharePct: number;
  /** Multiplies the slippage estimate: 0 none, 1 the standard square-root rule. */
  slippageX: number;
}

export function parseLiquidityInput(raw: unknown, now: number): { ok: true; input: LiquidityInput } | { ok: false; error: string } {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const no = (error: string) => ({ ok: false as const, error });
  const between = (x: unknown, lo: number, hi: number): x is number => typeof x === "number" && Number.isFinite(x) && x >= lo && x <= hi;
  const isDate = (x: unknown): x is string => typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x) && !Number.isNaN(Date.parse(x));
  if (typeof o.coin !== "string" || o.coin.length > 24 || !/^([A-Za-z0-9]+:)?[A-Za-z0-9]+$/.test(o.coin)) return no("coin: give one coin, e.g. VVV");
  if (!between(o.accountUsd, 1, 1e12)) return no("accountUsd: must be at least $1");
  const account = o.accountUsd;
  const sizeIs = o.sizeIs ?? "margin";
  if (sizeIs !== "margin" && sizeIs !== "notional") return no("sizeIs: margin or notional");
  const list = (x: unknown, max: number, lo: number, hi: number): number[] | null =>
    Array.isArray(x) && x.length > 0 && x.length <= max && x.every((n) => between(n, lo, hi)) ? [...new Set(x as number[])] : null;
  const leverages = list(o.leverages, 5, 1, 50);
  if (!leverages) return no("leverages: 1 to 5 numbers between 1 and 50");
  const positionsUsd = list(o.positionsUsd, 4, 1, 1e12);
  if (!positionsUsd) return no("positionsUsd: 1 to 4 sizes of at least $1");
  if (Math.max(...positionsUsd) / (sizeIs === "margin" ? 1 : Math.min(...leverages)) > account) return no("positionsUsd: the margin is more than the account");
  if (!isDate(o.startDate)) return no("startDate: YYYY-MM-DD");
  const end = o.endDate == null || o.endDate === "" ? undefined : o.endDate;
  if (end !== undefined && !isDate(end)) return no("endDate: YYYY-MM-DD, or leave it out for today");
  if (Date.parse(o.startDate) >= Math.min(end ? Date.parse(end) : Infinity, Math.floor(now / DAY) * DAY)) return no("startDate: must be before the end and before today");
  if (!between(o.sharePct, 0.1, 100)) return no("sharePct: between 0.1 and 100");
  const slippageX = o.slippageX ?? 1;
  if (!between(slippageX, 0, 10)) return no("slippageX: between 0 and 10");
  return { ok: true, input: { coin: o.coin, accountUsd: account, positionsUsd, leverages, sizeIs, startDate: o.startDate, ...(end && { endDate: end }), sharePct: o.sharePct, slippageX } };
}

// ---------- the trade through real volume (pure) ----------

export interface ExecuteOptions {
  accountUsd: number;
  notionalUsd: number;
  leverage: number;
  /** Fractions, not percents. */
  share: number;
  feeRate: number;
  /** Maintenance margin rate for a position worth this many dollars. */
  maintenance: (valueUsd: number) => number;
  slippageX: number;
  /** Funding summed per UTC day (a fraction of notional; longs pay a positive one). */
  funding: Map<number, number>;
}
/** One side of the trade. `slipPct` and `avgPx` are weighted by size. */
export interface Fills {
  from: string;
  to: string;
  /** First fill to last, both days counted. */
  days: number;
  avgPx: number;
  slipPct: number;
  /** The largest share of a day's volume it took. */
  peakSharePct: number;
  usd: number;
}
interface Fill {
  i: number;
  qty: number;
  px: number;
  slip: number;
  part: number;
}

/** The day's average price as far as a daily bar knows it. */
const typical = (b: DailyClose) => ((b.h ?? b.c) + (b.l ?? b.c) + b.c) / 3;
export const volumeUsd = (b: DailyClose) => (b.v ?? 0) * typical(b);

/** Daily volatility going into bar `i`: stdev of the 30 daily log returns before it. A coin with under 5 returns behind
 * it borrows the first 30 it has. */
export function dailyVol(bars: DailyClose[], i: number): number {
  const returns = (from: number, to: number) => {
    const r: number[] = [];
    for (let k = Math.max(1, from); k <= to && k < bars.length; k++) r.push(Math.log(bars[k]!.c / bars[k - 1]!.c));
    return r;
  };
  let r = returns(i - VOL_DAYS, i - 1);
  if (r.length < 5) r = returns(1, VOL_DAYS);
  if (r.length < 2) return 0;
  const m = r.reduce((s, x) => s + x, 0) / r.length;
  return Math.sqrt(r.reduce((s, x) => s + (x - m) ** 2, 0) / (r.length - 1));
}

function summary(fills: Fill[], bars: DailyClose[]): Fills | null {
  if (!fills.length) return null;
  const qty = fills.reduce((s, f) => s + f.qty, 0);
  const usd = fills.reduce((s, f) => s + f.qty * f.px, 0);
  const a = bars[fills[0]!.i]!.ts;
  const b = bars[fills.at(-1)!.i]!.ts;
  return {
    from: ymd(a),
    to: ymd(b),
    days: Math.round((b - a) / DAY) + 1,
    avgPx: usd / qty,
    slipPct: (fills.reduce((s, f) => s + f.qty * f.slip, 0) / qty) * 100,
    peakSharePct: Math.max(...fills.map((f) => f.part)) * 100,
    usd,
  };
}

/**
 * Buys `notionalUsd` from bar `i0` on and is flat by bar `i1`. The entry takes its share of each day until it is full;
 * the exit is planned backwards from the last day, so its first day is when selling had to start to be out by then.
 * Slippage per day is slippageX x daily volatility x sqrt(share of the day's volume). Isolated margin: from the day
 * after a fill, a low that takes the margin down to maintenance closes what is open and loses that margin.
 * Coins no day had room for are left over: their gain is reported, never counted as cash.
 */
export function execute(bars: DailyClose[], i0: number, i1: number, o: ExecuteOptions) {
  const slipAt = (i: number, part: number) => o.slippageX * dailyVol(bars, i) * Math.sqrt(part);
  const buys: Fill[] = [];
  let need = o.notionalUsd;
  for (let i = i0; i < i1 && need > 1e-6; i++) {
    const day = volumeUsd(bars[i]!);
    if (!(day > 0)) continue;
    const usd = Math.min(need, o.share * day);
    const slip = slipAt(i, usd / day);
    const px = typical(bars[i]!) * (1 + slip);
    buys.push({ i, qty: usd / px, px, slip, part: usd / day });
    need -= usd;
  }
  const sells: Fill[] = [];
  const total = buys.reduce((s, f) => s + f.qty, 0);
  let left = total;
  for (let i = i1; i > (buys.at(-1)?.i ?? i1) && left > total * 1e-9; i--) {
    const v = bars[i]!.v ?? 0;
    if (!(v > 0)) continue;
    const qty = Math.min(left, o.share * v);
    const slip = Math.min(0.99, slipAt(i, qty / v));
    sells.unshift({ i, qty, px: typical(bars[i]!) * (1 - slip), slip, part: qty / v });
    left -= qty;
  }

  const buyOn = new Map(buys.map((f) => [f.i, f]));
  const sellOn = new Map(sells.map((f) => [f.i, f]));
  const equity: EquityPoint[] = [];
  let qty = 0;
  let basis = 0; // what the open coins cost
  let openFunding = 0; // funding already taken out of the open coins' margin
  let realized = 0;
  let fees = 0;
  let funding = 0;
  let liquidatedOn: string | null = null;
  const done: { buys: Fill[]; sells: Fill[] } = { buys: [], sells: [] };
  for (let i = i0; i <= i1; i++) {
    const b = bars[i]!;
    if (qty > 0) {
      const low = b.l ?? b.c;
      const margin = basis / o.leverage - openFunding;
      if (margin + qty * low - basis <= o.maintenance(qty * low) * qty * low) {
        realized -= margin;
        qty = basis = openFunding = 0;
        liquidatedOn = ymd(b.ts);
      } else {
        const paid = qty * b.c * (o.funding.get(b.ts) ?? 0);
        funding += paid;
        openFunding += paid;
      }
    }
    const buy = liquidatedOn ? undefined : buyOn.get(i);
    if (buy) {
      qty += buy.qty;
      basis += buy.qty * buy.px;
      fees += o.feeRate * buy.qty * buy.px;
      done.buys.push(buy);
    }
    const sell = liquidatedOn ? undefined : sellOn.get(i);
    if (sell && qty > 0) {
      const f = Math.min(1, sell.qty / qty);
      realized += sell.qty * sell.px - basis * f;
      fees += o.feeRate * sell.qty * sell.px;
      qty *= 1 - f;
      basis *= 1 - f;
      openFunding *= 1 - f;
      done.sells.push(sell);
    }
    equity.push({ ts: b.ts, value: o.accountUsd + realized - fees - funding + qty * b.c - basis });
  }
  if (qty <= total * 1e-6) qty = basis = 0;
  return {
    equity,
    entry: summary(done.buys, bars),
    exit: summary(done.sells, bars),
    /** Price gain in cash, before fees and funding. */
    gross: realized,
    feesUsd: fees,
    fundingUsd: funding,
    pnlUsd: realized - fees - funding,
    leftoverUsd: qty * bars[i1]!.c,
    uncashedGainUsd: qty * bars[i1]!.c - basis,
    unfilledUsd: Math.max(0, need > 1e-6 ? need : 0),
    liquidatedOn,
  };
}

/** The deepest fall of an account curve from an earlier high. */
export function drawdown(equity: EquityPoint[]) {
  let peak = equity[0]!;
  let worst = { usd: 0, pct: 0, from: ymd(peak.ts), to: ymd(peak.ts) };
  for (const p of equity) {
    if (p.value > peak.value) peak = p;
    const pct = peak.value > 0 ? ((peak.value - p.value) / peak.value) * 100 : 0;
    if (pct > worst.pct) worst = { usd: peak.value - p.value, pct, from: ymd(peak.ts), to: ymd(p.ts) };
  }
  return worst;
}

export interface Fall {
  from: string;
  to: string;
  pricePct: number;
  /** What the account lost between the two closes, and that as a share of the profit it had at the top (null when none). */
  lostUsd: number;
  ofProfitPct: number | null;
}
/** Every fall of 20% or more on closes, from a high to the lowest close before that high was passed again, with what it
 * took from the account. */
export function falls(window: DailyClose[], equity: EquityPoint[], accountUsd: number): Fall[] {
  const out: Fall[] = [];
  const value = new Map(equity.map((p) => [p.ts, p.value]));
  let hi = window[0]!;
  let lo = hi;
  const close = () => {
    if (lo.c > hi.c * (1 - FALL)) return;
    const top = value.get(hi.ts) ?? accountUsd;
    const lost = top - (value.get(lo.ts) ?? accountUsd);
    out.push({ from: ymd(hi.ts), to: ymd(lo.ts), pricePct: (1 - lo.c / hi.c) * 100, lostUsd: lost, ofProfitPct: top > accountUsd ? (lost / (top - accountUsd)) * 100 : null });
  };
  for (const b of window) {
    if (b.c > hi.c) {
      close();
      hi = lo = b;
    } else if (b.c < lo.c) lo = b;
  }
  close();
  return out;
}

/** How far the price can fall from the entry before an isolated long closes, as a fraction (1: never). */
export const liquidationDrop = (leverage: number, maintenance: number) => 1 - (1 - 1 / leverage) / (1 - maintenance);

/** Share of the window's days on which buying at the close and holding to its end was never liquidated, on daily lows. */
export function survival(window: DailyClose[], drop: number): number | null {
  if (window.length < 2) return null;
  let low = Infinity;
  let ok = 0;
  for (let i = window.length - 1; i > 0; i--) {
    low = Math.min(low, window[i]!.l ?? window[i]!.c);
    if (drop >= 1 || low > window[i - 1]!.c * (1 - drop)) ok++;
  }
  return (ok / (window.length - 1)) * 100;
}

// ---------- the venues ----------

/** Up to `toUsd` of position, the venue allows `leverage` and asks for `maintenance` margin. */
interface Tier {
  toUsd: number;
  leverage: number;
  maintenance: number;
}
interface Venue {
  name: string;
  maxLeverage: number;
  /** By position size, as the venue sets them today. */
  tiers: Tier[];
  feeBps: number;
  bars: DailyClose[];
  /** Open interest now, in dollars. */
  oiUsd: number | null;
}

const BITGET = "https://api.bitget.com/api/v2/mix/market";
/** Bitget's USDT perp, for leverage Hyperliquid doesn't offer: the largest venue whose daily volume reaches back to a
 * coin's listing through an open API (Binance and Bybit futures refuse US servers). null when it doesn't list the coin. */
export async function bitgetVenue(coin: string, from: number, now: number, fetchFn?: Fetch): Promise<Venue | null> {
  if (!/^[A-Z0-9]+$/.test(coin)) return null;
  const q = (extra: Record<string, string> = {}) => new URLSearchParams({ symbol: `${coin}USDT`, productType: "usdt-futures", ...extra });
  let contract: { maxLever: string; takerFeeRate: string } | undefined;
  try {
    contract = (await getJson<{ data: { maxLever: string; takerFeeRate: string }[] | null }>(`${BITGET}/contracts?${q()}`, {}, fetchFn)).data?.[0];
  } catch (e) {
    if (/ 400$/.test(e instanceof Error ? e.message : "")) return null; // not listed
    throw e;
  }
  if (!contract) return null;
  const levels = (await getJson<{ data: { endUnit: string; leverage: string; keepMarginRate: string }[] | null }>(`${BITGET}/query-position-lever?${q()}`, {}, fetchFn)).data ?? [];
  const tiers = levels.map((t) => ({ toUsd: +t.endUnit, leverage: +t.leverage, maintenance: +t.keepMarginRate })).sort((a, b) => a.toUsd - b.toUsd);
  type Rows = { data: string[][] | null };
  const byTs = new Map<number, DailyClose>();
  const add = (rows: string[][] | null) => {
    for (const r of rows ?? []) {
      const b = { ts: +r[0]!, h: +r[2]!, l: +r[3]!, c: +r[4]!, v: +r[5]! };
      if (Object.values(b).every(Number.isFinite) && b.c > 0 && b.ts >= from) byTs.set(b.ts, b);
    }
  };
  for (let end = now, page = 0; page < 20 && end > from; page++) {
    const { data } = await getJson<Rows>(`${BITGET}/history-candles?${q({ granularity: "1Dutc", limit: "200", endTime: String(end) })}`, {}, fetchFn);
    add(data);
    const first = data?.length ? Math.min(...data.map((r) => +r[0]!)) : end;
    if (first >= end) break;
    end = first;
  }
  add((await getJson<Rows>(`${BITGET}/candles?${q({ granularity: "1Dutc", limit: "2" })}`, {}, fetchFn)).data); // today's bar, still forming
  const bars = [...byTs.values()].sort((a, b) => a.ts - b.ts);
  const oi = await getJson<{ data: { openInterestList: { size: string }[] } }>(`${BITGET}/open-interest?${q()}`, {}, fetchFn).catch(() => null);
  const size = Number(oi?.data?.openInterestList?.[0]?.size);
  return { name: "Bitget", maxLeverage: Number(contract.maxLever), tiers, feeBps: +(Number(contract.takerFeeRate) * 10_000).toFixed(2), bars, oiUsd: size > 0 && bars.length ? size * bars.at(-1)!.c : null };
}

interface FundingEntry {
  v: 1;
  from: number;
  /** [UTC day, the day's hourly rates summed], completed days only. */
  days: [number, number][];
}
export const fundingKey = (coin: string) => `funding:1d:${coin}`;

/** Hyperliquid's funding summed per UTC day. A year is about 18 calls of real rate-limit weight, so completed days are
 * kept in the desk's store and a later run fetches only what is new. */
export async function dailyFunding(coin: string, from: number, now: number, store: CandleStore, fetchFn?: Fetch): Promise<Map<number, number>> {
  const today = Math.floor(now / DAY) * DAY;
  const raw = (await store.get(fundingKey(coin)).catch(() => null)) as FundingEntry | null;
  const kept = raw?.v === 1 && raw.from <= from ? raw : null;
  const start = kept ? (kept.days.at(-1)?.[0] ?? kept.from - DAY) + DAY : from;
  const step = 500 * HOUR; // one full page
  const pages = Array.from({ length: Math.max(0, Math.ceil((now - start) / step)) }, (_, i) => start + i * step);
  const got = await pool(pages, 3, async (t) => (await hlFundingPage(coin, t, fetchFn)).rows.filter((r) => r.t >= t && r.t < t + step));
  const days = new Map<number, number>(kept?.days ?? []);
  for (const r of got.flat()) {
    const d = Math.floor(r.t / DAY) * DAY;
    days.set(d, (days.get(d) ?? 0) + r.r);
  }
  const done = [...days].filter(([d]) => d < today).sort((a, b) => a[0] - b[0]);
  if (done.length > (kept?.days.length ?? 0)) await store.set(fundingKey(coin), { v: 1, from: kept?.from ?? from, days: done } satisfies FundingEntry).catch(() => {});
  return days;
}

// ---------- the runs ----------

export interface LiquidityRun {
  name: string;
  positionUsd: number;
  leverage: number;
  marginUsd: number;
  notionalUsd: number;
  /** Why it could not run; the rest is then absent. */
  error?: string;
  venue?: string;
  /** The paper trade as a branch, ready to save. */
  config?: BranchConfig;
  paper?: { equity: EquityPoint[]; pnlUsd: number; finalUsd: number; positionUsd: number };
  real?: Omit<ReturnType<typeof execute>, "gross" | "uncashedGainUsd"> & { finalUsd: number };
  /** paper + these = the cashed-out gain. */
  gap?: { timingUsd: number; slippageUsd: number; uncashedUsd: number; feesUsd: number; fundingUsd: number };
  /** The whole paper position against one day's volume (the start day; the last 7 days' average), and the coins the real
   * entry got against the venue's open interest now (only for a run that ends today). */
  size?: { entryDayPct: number | null; exitDayPct: number | null; oiPct: number | null };
  /** The deepest fall of the account on the way, with the trade going through real volume. */
  drawdown?: ReturnType<typeof drawdown>;
  /** The price's falls of 20% or more on the way, and what each took back. */
  falls?: Fall[];
  /** How far under the entry the position closes, percent (100: never), and the share of the window's days it could have
   * been opened on and held to the end. */
  liquidationDropPct?: number;
  survivalPct?: number | null;
  /** Nobody could have held it: over the venue's size limit for this leverage, or over its whole open interest. */
  ghost?: boolean;
  /** Reasons not to trust even the cashed-out number. */
  warnings?: string[];
}

export interface LiquidityDeps {
  loadCandles: typeof loadCandles;
  store: CandleStore;
  fetchFn?: Fetch;
  now: number;
}

const compact = (n: number) => (n >= 1e6 ? `$${+(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${+(n / 1e3).toFixed(1)}k` : `$${Math.round(n)}`);

export async function liquidityRuns(input: LiquidityInput, deps: LiquidityDeps) {
  const { now, fetchFn, store } = deps;
  const start = Date.parse(input.startDate);
  const end = input.endDate ? Date.parse(input.endDate) : now;
  const from = start - (VOL_DAYS + 1) * DAY;
  const config: BranchConfig = normalizeCoins({ startDate: ymd(from + DAY), initialCapitalUsd: input.accountUsd, allocations: [{ coin: input.coin, weightPct: 100 }], rebalance: "none" });
  const coin = config.allocations[0]!.coin;
  const dex = coin.includes(":") ? coin.split(":")[0]! : "";
  const notes: string[] = [];
  const topLev = Math.max(...input.leverages, ...LEVELS);

  const [loaded, ctxs, funding] = await Promise.all([
    deps.loadCandles(config, now),
    hlContexts(fetchFn, dex).catch(() => null),
    dailyFunding(coin, start, now, store, fetchFn).catch(() => null),
  ]);
  notes.push(...loaded.notes);
  const ctx = ctxs?.find((c) => c.coin === coin);
  const venues: Venue[] = [];
  if (ctx || !ctxs) {
    if (!ctxs) notes.push("Hyperliquid's leverage cap and open interest could not be read: its cap is not applied.");
    venues.push({ name: "Hyperliquid", maxLeverage: ctx?.maxLeverage ?? Infinity, tiers: ctx ? [{ toUsd: Infinity, leverage: ctx.maxLeverage, maintenance: 1 / (2 * ctx.maxLeverage) }] : [], feeBps: 4.5, bars: loaded.candles[coin] ?? [], oiUsd: ctx ? ctx.oi * ctx.mark : null });
  }
  if (!venues.length || topLev > venues[0]!.maxLeverage || !venues[0]!.bars.length) {
    try {
      const b = await bitgetVenue(coin, from, now, fetchFn);
      if (b) venues.push(b);
    } catch {
      notes.push("Bitget could not be read, so leverage above Hyperliquid's cap has no venue.");
    }
  }
  const main = venues.find((v) => v.bars.length);
  if (!main) throw new NoPriceDataError(coin);
  if (!venues.some((v) => v.bars[0] && v.bars[0].ts <= start)) throw new NoVenueError(`${coin} has no daily bars before ${ymd(main.bars[0]!.ts)}: start then or later`);
  if (!funding) notes.push("Funding history could not be read: funding is counted as zero.");
  else if (!funding.size) notes.push(`Hyperliquid has no funding history for ${coin} over these dates: funding is counted as zero.`);

  // The month's low, so a start picked as "the low" can be checked.
  const month = main.bars.filter((b) => ymd(b.ts).slice(0, 7) === input.startDate.slice(0, 7));
  const low = month.length ? month.reduce((a, b) => (b.c < a.c ? b : a)) : null;

  const one = (positionUsd: number, leverage: number): LiquidityRun => {
    const marginUsd = input.sizeIs === "margin" ? positionUsd : positionUsd / leverage;
    const notionalUsd = marginUsd * leverage;
    const base = { name: `${coin} ${compact(positionUsd)} ${leverage}x`, positionUsd, leverage, marginUsd, notionalUsd };
    const venue = venues.find((v) => leverage <= v.maxLeverage && v.bars[0] && v.bars[0].ts <= start);
    if (!venue) {
      const caps = venues.map((v) => `${v.name} allows ${v.maxLeverage}x${v.bars[0] ? ` from ${ymd(v.bars[0].ts)}` : ""}`).join(", ");
      return { ...base, error: `No venue for ${leverage}x from ${input.startDate}: ${caps}` };
    }
    const bars = venue.bars;
    const i0 = bars.findIndex((b) => b.ts >= start);
    let i1 = bars.length - 1;
    while (i1 > 0 && bars[i1]!.ts > end) i1--;
    if (i0 < 0 || i1 <= i0) return { ...base, error: `${venue.name} has no ${coin} bars between these dates` };

    const weightPct = (marginUsd / input.accountUsd) * 100;
    const branch: BranchConfig = {
      description: `Paper run of ${compact(positionUsd)} ${input.sizeIs} in ${coin} at ${leverage}x, marked to market with no costs.`,
      startDate: input.startDate,
      ...(input.endDate && { endDate: input.endDate }),
      initialCapitalUsd: input.accountUsd,
      allocations: [{ coin, weightPct, ...(leverage > 1 && { leverage }) }, { coin: "USDC", weightPct: 100 - weightPct }],
      rebalance: "none",
      rollingWindowDays: 0,
    };
    // The venue's own days are the grid, so both numbers cover the same days.
    const window = bars.slice(i0, i1 + 1);
    const paper = simulate(branch, { BTC: window, [coin]: window });
    const paperPnl = paper.stats.finalValue - input.accountUsd;
    // The venue's own size limits, as they are today. Over them the run still shows what the leverage would have done, at
    // the usual maintenance of half the initial margin.
    const tier = venue.tiers.find((t) => notionalUsd <= t.toUsd);
    const allowed = venue.tiers.length ? (tier?.leverage ?? 0) : Infinity;
    const usual = 1 / (2 * leverage);
    const maintenance = (value: number) => (allowed < leverage || !venue.tiers.length ? usual : (venue.tiers.find((t) => value <= t.toUsd) ?? venue.tiers.at(-1)!).maintenance);
    const opts: ExecuteOptions = {
      accountUsd: input.accountUsd,
      notionalUsd,
      leverage,
      share: input.sharePct / 100,
      feeRate: venue.feeBps / 10_000,
      maintenance,
      slippageX: input.slippageX,
      funding: funding ?? new Map(),
    };
    const { gross, uncashedGainUsd, ...real } = execute(bars, i0, i1, opts);
    const free = execute(bars, i0, i1, { ...opts, slippageX: 0 });
    const marked = gross + uncashedGainUsd;
    const markedFree = free.gross + free.uncashedGainUsd;

    const coins = notionalUsd / bars[i0]!.c;
    const positionNow = coins * bars[i1]!.c;
    // Today's bar is still forming, so it is left out of the average day.
    const week = bars.slice(Math.max(i0, i1 - 7), i1 + 1).filter((b) => b.ts + DAY <= now).slice(-7);
    const weekVol = week.reduce((s, b) => s + volumeUsd(b), 0) / (week.length || 1);
    const entryVol = volumeUsd(bars[i0]!);
    const held = real.entry ? (real.entry.usd / real.entry.avgPx) * bars[i1]!.c : 0;
    const oiPct = venue.oiUsd && end >= now - 2 * DAY && !real.liquidatedOn ? (held / venue.oiUsd) * 100 : null;
    const warnings: string[] = [];
    if (allowed < leverage) warnings.push(`${venue.name} would not open this: at ${compact(notionalUsd)} it allows ${allowed ? `${allowed}x` : "no position"} today. Shown for what ${leverage}x would have done.`);
    if (oiPct !== null && oiPct >= 100) warnings.push(`Not a real position: by the end it is ${(oiPct / 100).toFixed(1)}x everything open on ${venue.name} now (${compact(venue.oiUsd!)}). There is no counterparty for it, so read the cashed-out gain as out of reach too.`);
    else if (oiPct !== null && oiPct >= 20) warnings.push(`By the end it is ${Math.round(oiPct)}% of everything open on ${venue.name} now (${compact(venue.oiUsd!)}): the exit would likely cost more than shown.`);
    if (real.unfilledUsd > 0) warnings.push(`The entry never filled: ${compact(real.unfilledUsd)} found no volume.`);
    if (real.leftoverUsd > 0) warnings.push(`${compact(real.leftoverUsd)} could not be sold by the end. Its gain is not counted.`);
    if (real.exit && real.exit.days > 7) warnings.push(`To be out by the end, selling had to start on ${real.exit.from} and took ${real.exit.days} days.`);
    if (real.liquidatedOn) warnings.push(`Liquidated on ${real.liquidatedOn}: the margin is lost.`);
    return {
      ...base,
      venue: venue.name,
      config: branch,
      paper: { equity: paper.equity, pnlUsd: paperPnl, finalUsd: paper.stats.finalValue, positionUsd: positionNow },
      real: { ...real, finalUsd: input.accountUsd + real.pnlUsd },
      gap: { timingUsd: markedFree - paperPnl, slippageUsd: marked - markedFree, uncashedUsd: -uncashedGainUsd, feesUsd: -real.feesUsd, fundingUsd: -real.fundingUsd },
      size: {
        entryDayPct: entryVol > 0 ? (notionalUsd / entryVol) * 100 : null,
        exitDayPct: weekVol > 0 ? (positionNow / weekVol) * 100 : null,
        oiPct,
      },
      drawdown: drawdown(real.equity),
      falls: falls(window, real.equity, input.accountUsd),
      liquidationDropPct: Math.min(1, liquidationDrop(leverage, maintenance(notionalUsd))) * 100,
      survivalPct: survival(window, liquidationDrop(leverage, maintenance(notionalUsd))),
      ghost: allowed < leverage || (oiPct ?? 0) >= 100,
      warnings,
    };
  };
  const runs = input.positionsUsd.flatMap((p) => input.leverages.map((l) => one(p, l)));

  // The same trade at every leverage a venue offers, without the curves: leverage, drawdown and profit side by side.
  const most = Math.max(...venues.map((v) => (Number.isFinite(v.maxLeverage) ? v.maxLeverage : topLev)));
  const steps = [...new Set([...LEVELS.filter((l) => l <= most), ...input.leverages])].sort((a, b) => a - b);
  const levels = input.positionsUsd.map((positionUsd) => ({
    positionUsd,
    runs: steps
      .map((l) => (input.sizeIs === "margin" || positionUsd / l <= input.accountUsd ? one(positionUsd, l) : null))
      .filter((r) => r !== null)
      .map(({ paper, real, config: _config, ...r }) => ({ ...r, ...(paper && { paperUsd: paper.pnlUsd }), ...(real && { realUsd: real.pnlUsd, liquidatedOn: real.liquidatedOn }) })),
  }));

  const used = venues.filter((v) => [...runs, ...levels.flatMap((l) => l.runs)].some((r) => r.venue === v.name));
  if (used.some((v) => v.name === "Bitget")) {
    const cap = ctx ? `Hyperliquid caps ${coin} at ${ctx.maxLeverage}x today` : `Hyperliquid doesn't list ${coin}`;
    notes.push(`${cap}. The runs marked Bitget trade its perp at its own price and volume; their funding is Hyperliquid's: Bitget only publishes the last few months.`);
  }
  return {
    coin,
    input: { ...input, coin },
    computed_at: new Date(now).toISOString(),
    runs,
    levels,
    venues: used.map((v) => {
      const bar = v.bars.find((b) => b.ts >= start)!;
      return { name: v.name, maxLeverage: Number.isFinite(v.maxLeverage) ? v.maxLeverage : null, tiers: v.tiers.map((t) => ({ toUsd: Number.isFinite(t.toUsd) ? t.toUsd : null, leverage: t.leverage })), feeBps: v.feeBps, startPx: bar.c, startVolumeUsd: volumeUsd(bar), oiUsd: v.oiUsd };
    }),
    monthLow: low && { date: ymd(low.ts), px: low.c },
    notes,
  };
}
export type LiquidityResult = Awaited<ReturnType<typeof liquidityRuns>>;
