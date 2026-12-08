// Positioning and flow for the coins the desk holds or has tickets on, ported from propr-desk (agent/src/flow.ts): funding,
// open interest against price, the mark/oracle premium and the order book near the mid, from the free Hyperliquid info API.
// Rendered as one terse line per coin. Nothing here throws out of `flowBlock`: a failure shows as "flow: unavailable".
import { postJson, type Fetch } from "../http.ts";
import { hlContexts, hlFundingHistory, hlUrl } from "../sources/hyperliquid.ts";

const HOUR = 3_600_000;
const PX_EPS = 0.05, OI_EPS = 0.3; // percent: smaller is "flat"
const FUNDING_EPS = 2e-6;
const KEEP_MS = 5 * HOUR;

export interface Sample { t: number; oi: number; px: number }
export interface Lvl { px: number; sz: number }

export const pctChange = (from: number, to: number) => ((to - from) / from) * 100;
export const annualPct = (hourly: number) => hourly * 8760 * 100;

/** Price direction x open-interest direction; either inside its flat band gives no label. */
export function oiLabel(pxPct: number, oiPct: number): string {
  if (Math.abs(pxPct) < PX_EPS || Math.abs(oiPct) < OI_EPS) return "no clear signal";
  return pxPct > 0 ? (oiPct > 0 ? "new longs" : "short covering") : oiPct > 0 ? "new shorts" : "long liquidation";
}

/** Hourly rates, oldest first: the last 8 against the 16 before. */
export function fundingTrend(rates: number[]): { avg8: number; trend: "rising" | "falling" | "flat" | null } | null {
  const r = rates.slice(-24).filter(Number.isFinite);
  if (!r.length) return null;
  const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
  const recent = r.slice(-8), prior = r.slice(0, -8), d = prior.length >= 4 ? mean(recent) - mean(prior) : null;
  return { avg8: mean(recent), trend: d === null ? null : d > FUNDING_EPS ? "rising" : d < -FUNDING_EPS ? "falling" : "flat" };
}

/** Notional within pct% of the mid on one side; null when the book ends inside the band. */
export function depth(levels: Lvl[], mid: number, pct: number): number | null {
  const far = levels.at(-1);
  if (!far || (Math.abs(far.px - mid) / mid) * 100 < pct) return null;
  return levels.filter((l) => (Math.abs(l.px - mid) / mid) * 100 <= pct).reduce((s, l) => s + l.px * l.sz, 0);
}
export const imbalance = (bid: number, ask: number): number | null => (bid + ask > 0 ? ((bid - ask) / (bid + ask)) * 100 : null);

/** The OI change over `hours` from the ring, against the price change over the same span. */
export function oiChange(ring: Sample[], now: Sample, hours: number): { pxPct: number; oiPct: number } | null {
  const then = [...ring].reverse().find((s) => now.t - s.t >= hours * HOUR * 0.9);
  return then && then.oi > 0 && then.px > 0 ? { pxPct: pctChange(then.px, now.px), oiPct: pctChange(then.oi, now.oi) } : null;
}

const k = (n: number) => (Math.abs(n) >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${(n / 1e3).toFixed(0)}k`);

/** The flow reader: keeps an OI ring per coin between calls (sampled each time it is read). */
export function createFlow(fetchFn?: Fetch, now: () => number = Date.now) {
  const ring = new Map<string, Sample[]>();
  return async function flowBlock(coins: string[]): Promise<string | null> {
    if (!coins.length) return null;
    try {
      const ctxs = await hlContexts(fetchFn);
      const lines: string[] = [];
      for (const coin of coins) {
        const c = ctxs.find((x) => x.coin === coin);
        if (!c) continue;
        const t = now(), cur = { t, oi: c.oi, px: c.mark };
        const r = (ring.get(coin) ?? []).filter((s) => t - s.t <= KEEP_MS);
        const parts = [`fund ${annualPct(c.funding).toFixed(1)}%apr`];
        const fr = await hlFundingHistory(coin, 24, fetchFn, t).then(fundingTrend).catch(() => null);
        if (fr?.trend) parts.push(`8h avg ${annualPct(fr.avg8).toFixed(1)}%apr ${fr.trend}`);
        for (const h of [1, 4]) { const ch = oiChange(r, cur, h); if (ch) parts.push(`${h}h OI ${ch.oiPct >= 0 ? "+" : ""}${ch.oiPct.toFixed(2)}% px ${ch.pxPct >= 0 ? "+" : ""}${ch.pxPct.toFixed(2)}% (${oiLabel(ch.pxPct, ch.oiPct)})`); }
        parts.push(`premium ${pctChange(c.oracle, c.mark).toFixed(3)}%`);
        const book = await postJson<{ levels: [Array<{ px: string; sz: string }>, Array<{ px: string; sz: string }>] }>(hlUrl(), { type: "l2Book", coin }, fetchFn).catch(() => null);
        if (book) {
          const side = (i: 0 | 1) => book.levels[i].map((l) => ({ px: Number(l.px), sz: Number(l.sz) }));
          const bid = depth(side(0), c.mark, 0.25), ask = depth(side(1), c.mark, 0.25), im = bid != null && ask != null ? imbalance(bid, ask) : null;
          if (im != null) parts.push(`book 0.25%: bids ${k(bid!)} asks ${k(ask!)} (${im >= 0 ? "+" : ""}${im.toFixed(0)}%)`);
        }
        ring.set(coin, [...r, cur]);
        lines.push(`${coin}: ${parts.join(", ")}`);
      }
      return lines.length ? `flow (Hyperliquid):\n${lines.join("\n")}` : null;
    } catch (e) {
      return `flow: unavailable (${(e as Error).message.slice(0, 80)})`;
    }
  };
}
