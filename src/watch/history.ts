// A compact row per coin per tick, kept 48 hours: what the API's /v1/history and the data branch's history.json serve,
// so a reader can see how a reading got where it is without keeping its own copy. Pure.
import type { CoinSnapshot } from "./types.ts";

export type HistoryRow = {
  t: string;
  coin: string;
  mark: number;
  chgH1: number | null;
  fundingApr: number;
  oiH1: number | null;
  oiH4: number | null;
  takerBuyH1: number | null;
  /** Sweep flags per zone, as "zoneId:ab" (only zones with a flag up). */
  sweeps: string[];
};

export const HISTORY_KEEP_MS = 48 * 3_600_000;

export function historyRows(coins: Record<string, CoinSnapshot>): HistoryRow[] {
  return Object.values(coins).map((s) => ({
    t: s.t,
    coin: s.coin,
    mark: s.mark,
    chgH1: s.chg.h1,
    fundingApr: s.funding.hl,
    oiH1: s.oi.h1,
    oiH4: s.oi.h4,
    takerBuyH1: s.takerBuyPct.h1,
    sweeps: s.sweeps.filter((f) => f.a || f.b || f.c).map((f) => `${f.zoneId}:${f.a ? "a" : ""}${f.b ? "b" : ""}${f.c ? "c" : ""}`),
  }));
}

/** Append this tick's rows and drop what is older than 48 h. Oldest first. */
export const rollHistory = (prev: HistoryRow[], fresh: HistoryRow[], now: number) => [...prev, ...fresh].filter((r) => now - Date.parse(r.t) <= HISTORY_KEEP_MS);
