// What every run reads before it judges the research (docs/setups.md): one short block of market data per asset, measured
// by code, with no model in it. A reading that couldn't be made is named in `gaps`, never filled in from an older one.
//
// Store keys: desk:data    the newest block, kept so the page shows what the run saw
//             desk:looked  when a run last held each asset's research against its block
import { pool, type Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { hlCandles, hlContexts } from "../sources/hyperliquid.ts";
import type { Bar, HlCtx } from "../types.ts";
import { hlDex } from "../watch/assets.ts";
import { readForcedMap, type ForcedMap } from "../watch/forced-store.ts";

export const DATA_KEY = "desk:data";
export const LOOKED_KEY = "desk:looked";
/** Runs closer together than this share one block. */
const FRESH_MS = 10 * 60_000;
const H = 3_600_000, DAY = 24 * H;
/** How far back the 4h bars go: a month's range, and the 20-day average of five days ago. */
const HOURS = 31 * 24;
/** Candle requests at once. */
const AT_ONCE = 6;
/** The spans an asset's place in its range is read over, in days. */
export const SPANS = { day: 1, week: 7, month: 30 } as const;
export type Span = keyof typeof SPANS;
export type Trend = "up" | "down" | "sideways";

export interface AssetData {
  px: number | null;
  /** Low and high of each span, up to now. */
  range: Record<Span, { lo: number; hi: number }> | null;
  trend: { "4h": Trend; "1d": Trend } | null;
  /** Percent a year; longs pay when it is above 0. */
  funding: number | null;
  /** In coins, so a price move alone doesn't change it, and its change over about a day in percent. */
  oi: number | null;
  oiDay: number | null;
  /** The nearest estimated liquidation cluster of each side, from the watch's map, and when that was read. */
  forced: { longs: number | null; shorts: number | null; at: string } | null;
  gaps: string[];
}
export interface DataDoc {
  at: string;
  sources: Record<"price, funding and open interest" | "ranges and trend" | "forced exits", string>;
  coins: Record<string, AssetData>;
  /** Open interest at earlier runs, oldest first: what `oiDay` is measured against. */
  oiLog: Record<string, Array<[number, number]>>;
}
const SOURCES: DataDoc["sources"] = {
  "price, funding and open interest": "Hyperliquid, metaAndAssetCtxs",
  "ranges and trend": "Hyperliquid, 4h candles",
  "forced exits": "the watch's estimate (watch:forced), at its own time",
};

const mean = (x: readonly number[]) => x.reduce((a, b) => a + b, 0) / x.length;
/** The last closed bar against its 20-bar average, and where that average was five bars ago. Null: too few bars. */
export function trendOf(closes: readonly number[]): Trend | null {
  if (closes.length < 25) return null;
  const now = mean(closes.slice(-20)), was = mean(closes.slice(-25, -5)), last = closes.at(-1)!;
  return last > now && now > was ? "up" : last < now && now < was ? "down" : "sideways";
}

function fromBars(bars: readonly Bar[], now: number): Pick<AssetData, "range" | "trend"> {
  const closed = bars.filter((b) => b.t + 4 * H <= now);
  const days = new Map<number, number>();
  for (const b of closed) days.set(Math.floor(b.t / DAY), b.c);
  days.delete(Math.floor(now / DAY));
  const [h4, d1] = [trendOf(closed.map((b) => b.c)), trendOf([...days.values()])];
  const spans = Object.entries(SPANS).map(([k, d]) => {
    const in_ = bars.filter((b) => b.t + 4 * H > now - d * DAY);
    return [k, { lo: Math.min(...in_.map((b) => b.l)), hi: Math.max(...in_.map((b) => b.h)) }] as const;
  });
  const whole = !!bars.length && bars[0]!.t <= now - (SPANS.month - 1) * DAY && spans.every(([, r]) => Number.isFinite(r.lo) && r.hi > 0);
  return { range: whole ? (Object.fromEntries(spans) as AssetData["range"]) : null, trend: h4 && d1 ? { "4h": h4, "1d": d1 } : null };
}

/** The change over about a day; null until a run from 20 to 28 hours ago has left its reading. */
function oiDay(log: ReadonlyArray<[number, number]>, oi: number | null, now: number): number | null {
  const near = log.filter(([t, v]) => v > 0 && now - t >= 20 * H && now - t <= 28 * H).sort((a, b) => Math.abs(now - a[0] - DAY) - Math.abs(now - b[0] - DAY))[0];
  return near && oi ? (oi / near[1] - 1) * 100 : null;
}

export function assetData(ctx: HlCtx | null, bars: readonly Bar[] | null, forced: ForcedMap | null, coin: string, log: ReadonlyArray<[number, number]>, now: number): AssetData {
  const px = ctx?.mark ?? null, b = bars ? fromBars(bars, now) : { range: null, trend: null };
  const f = forced?.coins[coin];
  const cluster = (side: "long" | "short") => f?.pressure.find((p) => p.kind === "liq_cluster" && p.side === side && p.level != null)?.level ?? null;
  const day = oiDay(log, ctx?.oi ?? null, now);
  return {
    px, ...b, funding: ctx ? ctx.funding * 24 * 365 * 100 : null, oi: ctx?.oi ?? null, oiDay: day,
    forced: f ? { longs: cluster("long"), shorts: cluster("short"), at: forced!.at } : null,
    gaps: [!ctx && "price, funding and open interest", !b.range && "ranges", !b.trend && "trend", ctx && day == null && "the day's change in open interest", !f && "forced exits"].filter((x): x is string => !!x),
  };
}

export const readData = async (kv: Kv): Promise<DataDoc | null> => {
  const v = (await kv.get(DATA_KEY)) as DataDoc | null;
  return v && typeof v === "object" && v.coins && v.oiLog ? v : null;
};

/** The block for these assets, measured now unless a run did it in the last ten minutes. A source that fails leaves gaps. */
export async function refreshData(kv: Kv, coins: readonly string[], markets: Readonly<Record<string, string>>, f: Fetch, now: number): Promise<DataDoc> {
  const was = await readData(kv);
  const age = was ? now - Date.parse(was.at) : Infinity;
  if (was && age >= 0 && age < FRESH_MS && coins.every((c) => was.coins[c])) return was;
  const market = (c: string) => markets[c] ?? c;
  const [ctxs, forced, bars] = await Promise.all([
    Promise.all([...new Set(coins.map((c) => hlDex(market(c))))].map((dex) => hlContexts(f, dex).catch(() => []))),
    readForcedMap(kv),
    pool([...coins], AT_ONCE, (c) => hlCandles(market(c), "4h", HOURS, f, now).catch(() => null)),
  ]);
  const by = new Map(ctxs.flat().map((x) => [x.coin, x]));
  const doc: DataDoc = { at: new Date(now).toISOString(), sources: SOURCES, coins: {}, oiLog: {} };
  for (const [i, c] of coins.entries()) {
    const ctx = by.get(market(c)) ?? null, log = (was?.oiLog[c] ?? []).filter(([t]) => t <= now && now - t <= 28 * H);
    doc.coins[c] = assetData(ctx, bars[i] ?? null, forced, c, log, now);
    // One reading every two hours is enough to find the one a day old.
    doc.oiLog[c] = ctx && now - (log.at(-1)?.[0] ?? 0) >= 2 * H ? [...log, [now, ctx.oi]] : log;
  }
  await kv.set(DATA_KEY, doc);
  return doc;
}

const pct = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(1)}%`;
const big = (x: number) => new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 4 }).format(x);
const p = (x: number) => String(Number(x.toPrecision(5)));
/** Where the price sits between the low (0) and the high (100). */
export const place = (px: number, r: { lo: number; hi: number }) => (r.hi > r.lo ? Math.round(Math.min(1, Math.max(0, (px - r.lo) / (r.hi - r.lo))) * 100) : 50);

/** One asset's block as the model reads it. */
export function dataLine(d: AssetData): string {
  const { px, range, trend, forced } = d;
  return [
    px != null && `price ${p(px)}`,
    range && (Object.keys(SPANS) as Span[]).map((k) => `${SPANS[k]}d ${p(range[k].lo)} to ${p(range[k].hi)}${px == null ? "" : ` (at ${place(px, range[k])}%)`}`).join(", "),
    trend && `trend 4h ${trend["4h"]}, 1d ${trend["1d"]}`,
    d.funding != null && `funding ${pct(d.funding)} a year`,
    d.oi != null && `OI ${big(d.oi)} coins${d.oiDay == null ? "" : `, ${pct(d.oiDay)} in a day`}`,
    (forced?.longs != null || forced?.shorts != null) && `forced out: ${[forced.longs != null && `longs ${p(forced.longs)}`, forced.shorts != null && `shorts ${p(forced.shorts)}`].filter(Boolean).join(", ")}`,
    d.gaps.length && `not read: ${d.gaps.join(", ")}`,
  ].filter(Boolean).join("; ");
}

/** When a run last held each asset's research against its data. Kept apart from the research: looking changes no text. */
export type Looked = Record<string, string>;
export const readLooked = async (kv: Kv): Promise<Looked> => {
  const v = await kv.get(LOOKED_KEY);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Looked) : {};
};
export async function markLooked(kv: Kv, coins: readonly string[], now: number): Promise<void> {
  if (coins.length) await kv.set(LOOKED_KEY, { ...(await readLooked(kv)), ...Object.fromEntries(coins.map((c) => [c, new Date(now).toISOString()])) });
}
