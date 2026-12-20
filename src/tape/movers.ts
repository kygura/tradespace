// Movers: the liquid OKX USDT perps (BTC and ETH aside, $50M+ traded in 24h) that moved most in 24h, with their OI.
// A screen for the agent: which alt is where the action is today. Read once an hour (TAPE_MOVERS_EVERY).
import type { Fetch } from "../http.ts";
import { okxSwapOiUsd, okxSwapTickers } from "../sources/okx.ts";

export const MOVERS = { minVolumeUsd: 50_000_000, count: 5 } as const;

export type Mover = { coin: string; chg24hPct: number; oiUsd: number; volumeUsd: number };

/** Pure: filter, rank by the size of the 24h move, keep the top `count`. */
export function pickMovers(tickers: Array<{ instId: string; last: number; open24h: number; volCcy24h: number }>, oi: Map<string, number>, count: number = MOVERS.count): Mover[] {
  return tickers
    .filter((x) => x.instId.endsWith("-USDT-SWAP") && !/^(BTC|ETH)-/.test(x.instId) && x.last > 0 && x.open24h > 0 && x.volCcy24h * x.last >= MOVERS.minVolumeUsd)
    .map((x) => ({ coin: x.instId.split("-")[0]!, chg24hPct: Math.round((x.last / x.open24h - 1) * 10_000) / 100, oiUsd: Math.round(oi.get(x.instId) ?? 0), volumeUsd: Math.round(x.volCcy24h * x.last) }))
    .sort((a, b) => Math.abs(b.chg24hPct) - Math.abs(a.chg24hPct))
    .slice(0, count);
}

export async function readMovers(f: Fetch): Promise<Mover[]> {
  const [tk, oi] = await Promise.all([okxSwapTickers(f), okxSwapOiUsd(f)]);
  return pickMovers(tk, oi);
}

const usd = (x: number) => (x >= 1e9 ? `$${(x / 1e9).toFixed(2)}B` : `$${Math.round(x / 1e6)}M`);
export const moversLine = (m: Mover[]): string =>
  m.length ? `movers 24h (OKX perps $50M+): ${m.map((x) => `${x.coin} ${x.chg24hPct >= 0 ? "+" : "−"}${Math.abs(x.chg24hPct).toFixed(1)}% (OI ${usd(x.oiUsd)})`).join(", ")}` : "movers 24h: none over $50M volume";
