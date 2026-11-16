// The regime read the gate uses: the scanner's own higher-timeframe read (Hyperliquid daily candles plus hl-cycles),
// refreshed hourly and kept in the store with the journal. It can only lower risk and cap Propr's leverage; it never
// raises anything.
import { CORE } from "../config.ts";
import { DEFAULT_HL_CYCLES_URL, regimeFor, stanceFor, type MarketRegime } from "../regime.ts";
import { readRegime } from "../scan.ts";
import type { RegimeFit } from "./engine.ts";
import type { RegimeCache } from "./store.ts";

const TTL_MS = 3_600_000;
const RETRY_MS = 5 * 60_000;

/** One fresh read. Never throws: a failed read comes back with its reason and no regime. */
export async function readRegimeNow(env: Record<string, string | undefined>, now = Date.now(), fetchFn: typeof fetch = fetch): Promise<RegimeCache> {
  const url = env.HL_CYCLES_URL?.trim();
  const cycleUrl = url === "off" ? null : url || DEFAULT_HL_CYCLES_URL;
  const venues: Record<string, string> = {};
  try {
    const m = await readRegime([...CORE], fetchFn, now, cycleUrl, venues);
    return { at: now, m, error: m ? null : venues.daily && venues.daily !== "ok" ? venues.daily : "not enough daily history" };
  } catch (e) {
    return { at: now, m: null, error: e instanceof Error ? e.message : String(e) };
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
  const riskScale = Math.round(Math.min(1, fit === "against" ? s.riskScale * 0.75 : s.riskScale) * 100) / 100;
  const maxLeverage = fit === "with" ? s.maxLeverage : fit === "neutral" ? Math.max(2, Math.floor(s.maxLeverage / 2)) : Math.min(3, s.maxLeverage);
  const where = r.label === "range" && r.zone ? `range, ${r.zone} part` : r.label.replace("_", " ");
  const note = `${r.own ? coin : "Market"} ${where}: ${fit === "with" ? "with the regime" : fit === "against" ? "against the regime" : "neutral"}${riskScale < 1 ? `, risk ×${riskScale.toFixed(2)}` : ""}, Propr leverage up to ${maxLeverage}x.`;
  return { riskScale, maxLeverage, fit, note };
}
