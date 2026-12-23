// The units the watch reads positioning in, so that no cut assumes what is expensive, large or crowded for a coin: funding
// against what the coin moves in a day, liquidations against its open interest, OI and account ratios against their own
// last days. Each works the same for longs and shorts. Pure.
import { aprFromHourly, round, zRobust } from "../stats.ts";
import type { OiPoint } from "../types.ts";

const H = 3_600_000;

/** Hyperliquid's resting funding, 0.00125% an hour, annualized: what a perp pays with no premium either way. */
export const RESTING_FUNDING_APR = aprFromHourly(0.0000125);

/** A day of funding over (+, longs paying) or under (−, shorts paying) the resting rate, as a share of the coin's daily
 * ATR. 0.04 is 44% APR over resting for a coin that moves 3% a day, 15% for one that moves 1%. Null without the ATR. */
export function fundingLean(apr: number | null | undefined, atrPctD1: number | null | undefined): number | null {
  if (apr == null || !Number.isFinite(apr) || !atrPctD1 || !(atrPctD1 > 0)) return null;
  return round((apr - RESTING_FUNDING_APR) / 365 / atrPctD1, 4);
}

/** Fewest hourly samples a z is quoted on. */
const MIN_HOURS = 48;

/** The change `pct` (%) of OI over `hours` against the coin's own changes of that length in its hourly history. */
export function oiChangeZ(pct: number | null, oi1h: OiPoint[] | null | undefined, hours: number, floor = 0.005): number | null {
  if (pct == null || pct <= -100) return null;
  const at = new Map((oi1h ?? []).filter((p) => p.oi > 0).map((p) => [Math.floor(p.t / H), p.oi]));
  const last = Math.max(...at.keys());
  const hist = [...at].flatMap(([h, oi]) => {
    const a = at.get(h - hours);
    return h < last && a ? [Math.log(oi / a)] : [];
  });
  const z = zRobust(Math.log(1 + pct / 100), hist, floor, MIN_HOURS);
  return z == null ? null : round(z, 2);
}

/** The accounts long/short ratio against its own hourly history on the same venue (the ratio is kept in `oi`). Positive:
 * more accounts long than usual for this coin. */
export function ratioZ(ratio: number | null | undefined, hist: OiPoint[] | null | undefined): number | null {
  if (!ratio || !(ratio > 0)) return null;
  const z = zRobust(Math.log(ratio), (hist ?? []).filter((p) => p.oi > 0).map((p) => Math.log(p.oi)), 0.02, MIN_HOURS);
  return z == null ? null : round(z, 2);
}

/** Liquidations under this many dollars are noise whatever the coin's size. */
export const LIQ_NOISE_USD = 100_000;
/** Is `usd` of liquidations at least `share` of the coin's open interest? */
export const liqLarge = (usd: number, oiUsd: number, share: number): boolean => oiUsd > 0 && usd >= LIQ_NOISE_USD && usd >= share * oiUsd;
