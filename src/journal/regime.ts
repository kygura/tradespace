// The regime read the gate uses: the scanner's own higher-timeframe read (Hyperliquid daily candles plus the cycle overlay from src/cycle/),
// refreshed hourly and kept in the store with the journal. It can only lower risk and cap Propr's leverage; it never
// raises anything.
import { CORE } from "../config.ts";
import { refreshCycle, type CycleCache, type KeepInputs } from "../cycle/index.ts";
import { regimeLimits, type MarketRegime } from "../regime.ts";
import { readRegime } from "../scan.ts";
import type { RegimeFit } from "./engine.ts";
import type { RegimeCache } from "./store.ts";

const TTL_MS = 3_600_000;
const RETRY_MS = 5 * 60_000;

/**
 * One fresh read. Never throws: a failed read comes back with its reason and no regime. `cycle` is the last cycle cache
 * the caller has (the journal meta's, or the scan's from the store, whichever is newer): the overlay is refetched only
 * when it is from an earlier UTC day, so the page does not spend bitcoin-data's daily quota. CYCLE=off skips it.
 * `keep` gets the inputs of a fresh fetch, for the Regime page's board (src/cycle/board.ts).
 */
export async function readRegimeNow(env: Record<string, string | undefined>, now = Date.now(), cycle: CycleCache | null = null, fetchFn: typeof fetch = fetch, keep?: KeepInputs): Promise<RegimeCache> {
  const venues: Record<string, string> = {};
  const off = env.CYCLE?.trim().toLowerCase() === "off";
  try {
    const next = off ? cycle : await refreshCycle(cycle, { fetch: fetchFn, env, now, keep });
    const m = await readRegime([...CORE], fetchFn, now, next?.overlay ?? null, venues);
    return { at: now, m, error: m ? null : venues.daily && venues.daily !== "ok" ? venues.daily : "not enough daily history", cycle: next };
  } catch (e) {
    return { at: now, m: null, error: e instanceof Error ? e.message : String(e), cycle };
  }
}

/** Hourly, or five minutes after a failed read. */
export const regimeStale = (c: RegimeCache | null, now = Date.now()) => !c || now - c.at > (c.m ? TTL_MS : RETRY_MS);

/** The same limits the scan puts on an idea, for a trade the owner types. The side does not enter. */
export function regimeFit(m: MarketRegime | null, coin: string): RegimeFit | null {
  if (!m || !coin) return null;
  const { riskScale, maxLeverage, note } = regimeLimits(coin, m);
  return { riskScale, maxLeverage, note };
}
