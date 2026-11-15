// The regime read the gate uses: the scanner's own higher-timeframe read (Hyperliquid daily candles plus hl-cycles),
// refreshed hourly. It can only lower risk and cap Propr's leverage; it never raises anything.
import { CORE } from "../config.ts";
import { DEFAULT_HL_CYCLES_URL, regimeFor, stanceFor, type MarketRegime } from "../regime.ts";
import { readRegime } from "../scan.ts";
import type { RegimeFit } from "./engine.ts";

const TTL_MS = 3_600_000;
let cache: { at: number; m: MarketRegime | null; error: string | null } | null = null;
let inflight: Promise<void> | null = null;

export function refreshRegime(env: Record<string, string | undefined>, now = Date.now()): Promise<void> {
  if (inflight) return inflight;
  const url = env.HL_CYCLES_URL?.trim();
  const cycleUrl = url === "off" ? null : url || DEFAULT_HL_CYCLES_URL;
  const venues: Record<string, string> = {};
  inflight = readRegime([...CORE], fetch, now, cycleUrl, venues)
    .then((m) => void (cache = { at: Date.now(), m, error: m ? null : venues.daily && venues.daily !== "ok" ? venues.daily : "not enough daily history" }))
    .catch((e) => void (cache = { at: Date.now(), m: cache?.m ?? null, error: e instanceof Error ? e.message : String(e) }))
    .finally(() => (inflight = null));
  return inflight;
}

/** The cached read; starts a refresh in the background when it's older than an hour. */
export function currentRegime(env: Record<string, string | undefined>): { m: MarketRegime | null; at: number | null; error: string | null } {
  if (!cache || Date.now() - cache.at > (cache.m ? TTL_MS : 5 * 60_000)) void refreshRegime(env);
  return { m: cache?.m ?? null, at: cache?.at ?? null, error: cache?.error ?? null };
}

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
