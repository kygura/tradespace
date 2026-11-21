// The regime read the gate uses: the scanner's own higher-timeframe read (Hyperliquid daily candles plus the cycle overlay from src/cycle/),
// refreshed hourly and kept in the store with the journal. It can only lower risk and cap Propr's leverage; it never
// raises anything.
import { CORE } from "../config.ts";
import { refreshCycle, type CycleCache } from "../cycle/index.ts";
import { capForMarket, regimeFor, stanceFor, type MarketRegime } from "../regime.ts";
import { readRegime } from "../scan.ts";
import type { RegimeFit } from "./engine.ts";
import type { RegimeCache } from "./store.ts";

const TTL_MS = 3_600_000;
const RETRY_MS = 5 * 60_000;

/**
 * One fresh read. Never throws: a failed read comes back with its reason and no regime. `cycle` is the last cycle cache
 * the caller has (the journal meta's, or the scan's from the store, whichever is newer): the overlay is refetched only
 * when it is from an earlier UTC day, so the page does not spend bitcoin-data's daily quota. CYCLE=off skips it.
 */
export async function readRegimeNow(env: Record<string, string | undefined>, now = Date.now(), cycle: CycleCache | null = null, fetchFn: typeof fetch = fetch): Promise<RegimeCache> {
  const venues: Record<string, string> = {};
  const off = env.CYCLE?.trim().toLowerCase() === "off";
  try {
    const next = off ? cycle : await refreshCycle(cycle, { fetch: fetchFn, env, now });
    const m = await readRegime([...CORE], fetchFn, now, next?.overlay ?? null, venues);
    return { at: now, m, error: m ? null : venues.daily && venues.daily !== "ok" ? venues.daily : "not enough daily history", cycle: next };
  } catch (e) {
    return { at: now, m: null, error: e instanceof Error ? e.message : String(e), cycle };
  }
}

/** Hourly, or five minutes after a failed read. */
export const regimeStale = (c: RegimeCache | null, now = Date.now()) => !c || now - c.at > (c.m ? TTL_MS : RETRY_MS);

/** The same weighting the executor gives an idea, for a trade he types (no setup bonus). */
export function regimeFit(m: MarketRegime | null, coin: string, side: "long" | "short"): RegimeFit | null {
  if (!m || !coin) return null;
  const r = regimeFor(coin, m);
  const s = stanceFor(r.label, r.zone, r.risk);
  const w = Math.round((side === "long" ? s.long : s.short) * 100) / 100;
  const fit: RegimeFit["fit"] = w >= 1.1 ? "with" : w <= 0.9 ? "against" : "neutral";
  // A market capitulation caps every coin at half risk and 2x, whatever its own structure reads.
  const cap = capForMarket(m, Math.min(1, fit === "against" ? s.riskScale * 0.75 : s.riskScale), fit === "with" ? s.maxLeverage : fit === "neutral" ? Math.max(2, Math.floor(s.maxLeverage / 2)) : Math.min(3, s.maxLeverage));
  const riskScale = Math.round(cap.riskScale * 100) / 100;
  const maxLeverage = cap.maxLeverage;
  const where = r.label === "range" && r.zone ? `range, ${r.zone} part` : r.label.replace("_", " ");
  const note = `${r.own ? coin : "Market"} ${where}: ${fit === "with" ? "with the regime" : fit === "against" ? "against the regime" : "neutral"}${riskScale < 1 ? `, risk ×${riskScale.toFixed(2)}` : ""}, Propr leverage up to ${maxLeverage}x.`;
  return { riskScale, maxLeverage, fit, note };
}
