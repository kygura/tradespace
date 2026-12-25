// Daily candles for a branch replay. Hyperliquid's daily bars first (the latest 5000, so about 13 years, but nothing
// before a coin's listing); below the listing, Binance spot <COIN>USDT from data-api.binance.vision (the keyless
// market-data mirror, not geo-blocked like api.binance.com). Same order hypertrade's candle sync uses. The desk caches
// completed days in its store (cachedCandles below), so a run only fetches the days since the last one it kept.
import { getJson, pool, postJson, type Fetch } from "../http.ts";
import { hlUrl } from "../sources/hyperliquid.ts";
import { STABLES, type BranchConfig } from "./config.ts";
import type { DailyClose } from "./sim.ts";

const DAY = 86_400_000;
const BINANCE_KLINES = "https://data-api.binance.vision/api/v3/klines";

/** Every non-stable coin a branch needs (allocations, DCA, scheduled moves and their reference coins), BTC always
 * (the grid and the benchmark). */
export function branchCoins(c: BranchConfig): string[] {
  const moves = (c.schedule ?? []).flatMap((s) => [...s.allocations.map((a) => a.coin), ...(s.until ? [s.ref ?? "BTC"] : [])]);
  return [...new Set(["BTC", ...c.allocations.map((a) => a.coin), ...(c.dca ?? []).map((d) => d.coin), ...moves])].filter((x) => !STABLES.has(x));
}

/** The day's volume in coins, left out when the venue didn't send one. */
const volume = (v: unknown, scale = 1): { v?: number } => (v != null && Number.isFinite(Number(v)) ? { v: Number(v) / scale } : {});

export async function hlDaily(coin: string, from: number, to: number, fetchFn?: Fetch): Promise<DailyClose[]> {
  const rows = await postJson<Array<{ t: number; h: string; l: string; c: string; v?: string }>>(hlUrl(), { type: "candleSnapshot", req: { coin, interval: "1d", startTime: from, endTime: to } }, fetchFn);
  return rows.map((r) => ({ ts: r.t, c: +r.c, l: +r.l, h: +r.h, ...volume(r.v) })).filter((b) => b.c > 0).sort((a, b) => a.ts - b.ts);
}

/** HL lists some coins in thousands (kPEPE = 1000 PEPE); Binance quotes the token, so its prices scale up. */
function binanceBase(coin: string): { base: string; scale: number } | null {
  if (coin.includes(":")) return null; // a HIP-3 builder market: no spot twin
  const k = /^k([A-Z0-9]+)$/.exec(coin);
  return k ? { base: k[1]!, scale: 1000 } : /^[A-Z0-9]+$/.test(coin) ? { base: coin, scale: 1 } : null;
}

/** Binance spot daily bars from `from` up to (not including) `before`, paged forward 1000 at a time. [] when there's no such market. */
export async function binanceDaily(coin: string, from: number, before: number, fetchFn?: Fetch): Promise<DailyClose[]> {
  const m = binanceBase(coin);
  if (!m) return [];
  const out: DailyClose[] = [];
  let start = from;
  for (let page = 0; page < 10 && start < before; page++) {
    const q = new URLSearchParams({ symbol: `${m.base}USDT`, interval: "1d", startTime: String(start), endTime: String(before - 1), limit: "1000" });
    let rows: unknown[][];
    try {
      rows = await getJson<unknown[][]>(`${BINANCE_KLINES}?${q}`, {}, fetchFn);
    } catch (e) {
      if (/ 400$/.test(e instanceof Error ? e.message : "")) return out; // no <COIN>USDT market
      throw e;
    }
    for (const r of rows) {
      const bar = { ts: Number(r[0]), h: Number(r[2]) * m.scale, l: Number(r[3]) * m.scale, c: Number(r[4]) * m.scale, ...volume(r[5], m.scale) };
      if ([bar.ts, bar.h, bar.l, bar.c].every(Number.isFinite) && bar.c > 0 && bar.ts < before) out.push(bar);
    }
    if (rows.length < 1000) break;
    start = out.at(-1)!.ts + DAY;
  }
  return out;
}

export type Loaded = { candles: Record<string, DailyClose[]>; notes: string[] };

/** Daily bars for every coin the branch needs, from its start date to now. A coin neither venue has comes back empty
 * (the replay then fails on it by name). `notes` says where Binance filled history below Hyperliquid's listing. */
export async function loadCandles(config: BranchConfig, now = Date.now(), fetchFn?: Fetch): Promise<Loaded> {
  return loadWith(config, (coin, from) => fetchCoinDaily(coin, from, now, fetchFn));
}

/** One coin's daily bars from `from` to `now`: Hyperliquid, then Binance below its listing (with a note saying so). */
export async function fetchCoinDaily(coin: string, from: number, now: number, fetchFn?: Fetch): Promise<{ bars: DailyClose[]; note?: string }> {
  const hl = await hlDaily(coin, from, now, fetchFn).catch(() => [] as DailyClose[]);
  const floor = hl[0]?.ts ?? now;
  if (floor - from <= 2 * DAY) return { bars: hl };
  const older = await binanceDaily(coin, from, floor, fetchFn).catch(() => [] as DailyClose[]);
  if (!older.length) return { bars: hl };
  return { bars: [...older, ...hl], note: `${coin}: Binance spot from ${day(older[0]!.ts)}${hl.length ? `, Hyperliquid from ${day(floor)}` : ""}` };
}

type CoinLoader = (coin: string, from: number) => Promise<{ bars: DailyClose[]; note?: string }>;

async function loadWith(config: BranchConfig, one: CoinLoader): Promise<Loaded> {
  const from = Date.parse(config.startDate) - DAY; // a bar before the start, so day 0 has a close to carry
  const coins = branchCoins(config);
  const got = await pool(coins, 3, (coin) => one(coin, from));
  return { candles: Object.fromEntries(coins.map((c, i) => [c, got[i]!.bars])), notes: got.flatMap((g) => (g.note ? [g.note] : [])) };
}

// ---------- the desk's candle cache ----------

/** What the store keeps per coin: completed daily bars from `from` on, compact ([ts, close, low, high, volume in coins]).
 * v 1 had no volume: such an entry is refetched. */
interface CacheEntry {
  v: 2;
  /** The earliest day asked for when the series was fetched: anything the venues have from here on is in `bars`. */
  from: number;
  bars: [number, number, number, number, number | null][];
  note?: string;
}

export const candleKey = (coin: string) => `candles:1d:${coin}`;
/** Upstash's free plan refuses a request over 10 MB; a series this big is not kept (none is near it). */
const MAX_ENTRY_BYTES = 8_000_000;

const toEntry = (from: number, bars: DailyClose[], note?: string): CacheEntry => ({
  v: 2,
  from,
  bars: bars.map((b) => [b.ts, b.c, b.l ?? b.c, b.h ?? b.c, b.v ?? null]),
  ...(note && { note }),
});
const fromEntry = (e: CacheEntry): DailyClose[] => e.bars.map(([ts, c, l, h, v]) => ({ ts, c, l, h, ...volume(v) }));
const isEntry = (x: unknown): x is CacheEntry => !!x && typeof x === "object" && (x as CacheEntry).v === 2 && Array.isArray((x as CacheEntry).bars);

/** The store calls the cache needs (the desk's Kv has them). */
export interface CandleStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

/**
 * A loadCandles that keeps completed daily bars per coin in the desk's store. On a hit it fetches only the days from
 * the last kept one to now (Hyperliquid, then Binance for a coin Hyperliquid no longer lists); on a miss, or a start
 * before what is kept, it fetches the whole range as loadCandles does. Today's bar is still forming, so it is returned
 * but never kept. A write happens only when a new day completed. Within one loader a coin is read from the store
 * once, so a question that runs several paths reads each coin one time. A store that fails falls back to fetching.
 */
export function cachedCandles(store: CandleStore, fetchFn?: Fetch) {
  const memo = new Map<string, CacheEntry>();
  return async (config: BranchConfig, now = Date.now()): Promise<Loaded> => {
    const today = Math.floor(now / DAY) * DAY;
    const keep = async (coin: string, e: CacheEntry, changed: boolean) => {
      memo.set(coin, e);
      if (!changed || JSON.stringify(e).length > MAX_ENTRY_BYTES) return;
      await store.set(candleKey(coin), e).catch(() => {});
    };
    return loadWith(config, async (coin, from) => {
      let entry = memo.get(coin);
      if (!entry) {
        const raw = await store.get(candleKey(coin)).catch(() => null);
        if (isEntry(raw)) entry = raw;
      }
      if (!entry || entry.from > from) {
        const full = await fetchCoinDaily(coin, from, now, fetchFn);
        await keep(coin, toEntry(from, full.bars.filter((b) => b.ts < today), full.note), true);
        return full;
      }
      const kept = fromEntry(entry);
      const last = kept.at(-1)?.ts ?? from;
      let tail = await hlDaily(coin, last, now, fetchFn).catch(() => [] as DailyClose[]);
      if (!tail.length) tail = await binanceDaily(coin, last, now + DAY, fetchFn).catch(() => [] as DailyClose[]);
      const bars = [...kept.filter((b) => b.ts < (tail[0]?.ts ?? Infinity)), ...tail];
      const done = bars.filter((b) => b.ts < today);
      await keep(coin, toEntry(entry.from, done, entry.note), (done.at(-1)?.ts ?? 0) > last);
      return { bars: bars.filter((b) => b.ts >= from), note: entry.note };
    });
  };
}

const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);
