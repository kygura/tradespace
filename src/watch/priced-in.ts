// Priced-in check: how far price and OI have already moved since a story was first seen. Ported from hypertrade's
// src/server/intel/pricedIn.ts (pricedIn, pricedInText); code, no model, so the routine reads the number instead of
// guessing from the chart. On what the watch already holds: the 1h bars (45 days) and Hyperliquid OI in coins (the
// 25h per-tick ring, then the 7-day hourly samples). Differences from hypertrade: the base is the open of the 1h bar
// that contains first-seen (hypertrade took its close), so a reaction inside the hour of the news counts as priced;
// OI is in coins, so a price move alone does not read as OI. Null when the bars do not reach back to first-seen; oiPct
// null when no OI sample sits within OI_TOL of the base. Pure.
import { round } from "../stats.ts";
import type { Bar, OiPoint } from "../types.ts";

const H = 3_600_000;
/** How far from the base bar's open an OI sample may sit and still count as the OI then. */
export const OI_TOL_MS = 20 * 60_000;

export type PricedIn = { pricePct: number; oiPct: number | null; since: string };

const okNum = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n);

function nearest(points: OiPoint[], at: number): OiPoint | null {
  let best: OiPoint | null = null;
  for (const p of points) if (p.oi > 0 && Math.abs(p.t - at) <= OI_TOL_MS && (!best || Math.abs(p.t - at) < Math.abs(best.t - at))) best = p;
  return best;
}

/** From the 1h bar containing `firstSeen` to now. `oi`: OI series in coins, tried in order (the ring, then hourly);
 * the latest sample of the first series is OI now. */
export function pricedInSince(input: { bars1h: Bar[]; mark: number; oi: Array<OiPoint[] | null | undefined>; firstSeen: number; now: number }): PricedIn | null {
  const { bars1h, mark, firstSeen, now } = input;
  if (!okNum(firstSeen) || firstSeen > now || !(mark > 0)) return null;
  const bar = bars1h.find((b) => b.t <= firstSeen && firstSeen < b.t + H);
  if (!bar || !(bar.o > 0)) return null;
  const series = input.oi.filter((s): s is OiPoint[] => !!s?.length);
  const nowOi = series[0]?.at(-1)?.oi;
  let oiPct: number | null = null;
  if (okNum(nowOi) && nowOi > 0) {
    for (const s of series) {
      const base = nearest(s, bar.t);
      if (base) {
        oiPct = round((nowOi / base.oi - 1) * 100, 2);
        break;
      }
    }
  }
  return { pricePct: round((mark / bar.o - 1) * 100, 2), oiPct, since: new Date(bar.t).toISOString() };
}

const signed = (n: number, digits: number) => {
  const s = Math.abs(n).toFixed(digits);
  return Number(s) === 0 ? `${s}%` : `${n < 0 ? "−" : "+"}${s}%`;
};

/** "already −4.1%, OI −8%" (OI part omitted when unknown). hypertrade's wording. */
export function pricedInText(p: PricedIn): string {
  return `already ${signed(p.pricePct, 1)}${p.oiPct == null ? "" : `, OI ${signed(p.oiPct, 0)}`}`;
}

/** The earliest parseable time in a narrative's history: when it was first seen. Null without one. */
export function firstSeenOf(history: Array<{ at: string }>): number | null {
  const ts = history.map((h) => Date.parse(h.at)).filter(Number.isFinite);
  return ts.length ? Math.min(...ts) : null;
}

/** A lookup over one tick's coins: priced-in for `coin` since `firstSeen`, null when the coin is not watched. */
export type PricedInLookup = (coin: string, firstSeen: number) => PricedIn | null;

export function pricedInLookup(coins: Array<{ coin: string; bars1h: Bar[]; mark: number }>, rings: Record<string, OiPoint[]>, hourly: Record<string, OiPoint[]> | undefined, now: number): PricedInLookup {
  const by = new Map(coins.map((c) => [c.coin, c]));
  return (coin, firstSeen) => {
    const c = by.get(coin);
    return c ? pricedInSince({ bars1h: c.bars1h, mark: c.mark, oi: [rings[coin], hourly?.[coin]], firstSeen, now }) : null;
  };
}
