// Daily candles for a branch replay. Hyperliquid's daily bars first (the latest 5000, so about 13 years, but nothing
// before a coin's listing); below the listing, Binance spot <COIN>USDT from data-api.binance.vision (the keyless
// market-data mirror, not geo-blocked like api.binance.com). Same order hypertrade's candle sync uses, without its
// database: a run fetches what it needs and keeps nothing.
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

export async function hlDaily(coin: string, from: number, to: number, fetchFn?: Fetch): Promise<DailyClose[]> {
  const rows = await postJson<Array<{ t: number; h: string; l: string; c: string }>>(hlUrl(), { type: "candleSnapshot", req: { coin, interval: "1d", startTime: from, endTime: to } }, fetchFn);
  return rows.map((r) => ({ ts: r.t, c: +r.c, l: +r.l, h: +r.h })).filter((b) => b.c > 0).sort((a, b) => a.ts - b.ts);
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
      const bar = { ts: Number(r[0]), h: Number(r[2]) * m.scale, l: Number(r[3]) * m.scale, c: Number(r[4]) * m.scale };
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
  const from = Date.parse(config.startDate) - DAY; // a bar before the start, so day 0 has a close to carry
  const coins = branchCoins(config);
  const notes: string[] = [];
  const series = await pool(coins, 3, async (coin) => {
    const hl = await hlDaily(coin, from, now, fetchFn).catch(() => [] as DailyClose[]);
    const floor = hl[0]?.ts ?? now;
    if (floor - from <= 2 * DAY) return hl;
    const older = await binanceDaily(coin, from, floor, fetchFn).catch(() => [] as DailyClose[]);
    if (older.length) notes.push(`${coin}: Binance spot from ${day(older[0]!.ts)}${hl.length ? `, Hyperliquid from ${day(floor)}` : ""}`);
    return [...older, ...hl];
  });
  return { candles: Object.fromEntries(coins.map((c, i) => [c, series[i]!])), notes };
}

const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);
