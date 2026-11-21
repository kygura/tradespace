// Entry gate: the sweep pattern every trade must show before it fires.
//
//   1. No unswept pocket. A long never fires while an unswept long-liquidation pocket sits within reach below price
//      (a short never fires under an unswept short pocket above): the sweep comes first, or the order goes beyond it.
//   2. FLUSH  the pocket was swept: the last closed 4h or 1d bar wicked through an obvious level and closed back
//             (src/levels.ts sweepRead), on the trade's side (a low sweep before a long).
//   3. RESET  open interest down at least RESET_OI_DROP over 4h or 24h, and funding no longer paid by the side being
//             traded: at or under the venues' ~11% APR baseline before a long, at or over zero before a short.
//   4. RECLAIM the last closed 1h bar closed back beyond the swept level, and price is still beyond it.
//
// Pockets are modelled: obvious price levels (prior day/week lows, the 20-bar 4h range, the 12-week extreme, equal
// lows) stand in for where liquidations cluster, because no free source publishes a liquidation map. A pocket is
// "confirmed" only when a second source (hypertrade's liquidation board) puts a cluster at the same price; otherwise
// it is labelled single-source. Pure: features in, a verdict out.
import { liquidityLevels, resample, type LiqLevel } from "./levels.ts";
import { atr } from "./stats.ts";
import type { Bar, Features } from "./types.ts";

const H = 3_600_000;
const D = 24 * H;
const W = 7 * D;

/** A pocket counts when it lies within this many daily ATRs of price. */
export const POCKET_REACH_ATR1D = 1;
/** Levels this close to the sweep's own wick are the flushed pocket, not a new one (daily ATRs). */
export const FLUSHED_TOL_ATR1D = 0.1;
/** Two sources agree on a pocket when their prices sit this close (daily ATRs). */
export const CONFIRM_TOL_ATR1D = 0.25;
/** RESET: open interest down at least this share over 4h or 24h. */
export const RESET_OI_DROP = 0.04;
/** RESET before a long: funding at or under this APR (Hyperliquid's and the CEXs' baseline is ~10.95%: flat or negative). */
export const RESET_LONG_MAX_FUNDING_APR = 11;
/** RESET before a short: funding at or over this APR (shorts no longer paying). */
export const RESET_SHORT_MIN_FUNDING_APR = 0;

export type Pocket = {
  px: number;
  /** below = long liquidations (under price), above = short liquidations. */
  side: "below" | "above";
  key: string;
  touches: number;
  /** Distance from price in daily ATRs. */
  distAtr1d: number;
  /** Where the level came from; two entries = cross-checked. */
  sources: string[];
  confirmed: boolean;
};

const PRIORITY: Record<LiqLevel["source"], number> = { equal: 5, pwh: 4, pwl: 4, pdh: 3, pdl: 3, range20: 2, range12w: 2, round: 1 };
const weekStart = (t: number) => Math.floor((t - 4 * D) / W) * W + 4 * D;

/** When a level's source window ended: anything traded through it after that swept it. */
function formedBy(l: LiqLevel, now: number): number {
  if (l.source === "pwh" || l.source === "pwl") return weekStart(now);
  if (l.source === "pdh" || l.source === "pdl" || l.source === "range12w") return Math.floor(now / D) * D;
  return Math.floor(now / (4 * H)) * 4 * H;
}

/**
 * The strongest unswept pocket on each side within POCKET_REACH_ATR1D daily ATRs of `mark`. A lone round number is
 * not a pocket (one always sits within an ATR); one merged into a real level counts. `flushedAt` drops levels at the
 * wick of a sweep on that side, which are what the flush just cleared.
 */
export function unsweptPockets(bars1h: Bar[], now: number, mark: number, flushedAt: { below?: number; above?: number } = {}): { below: Pocket | null; above: Pocket | null; atr1d: number | null } {
  const c4h = resample(bars1h, 4 * H, now);
  const c1d = resample(bars1h, D, now);
  const atr1d = atr(c1d, 14);
  if (!atr1d || !(mark > 0)) return { below: null, above: null, atr1d: atr1d ?? null };
  const levels = liquidityLevels({ mark, c4h, c1d, atr1d, now }).filter((l) => l.source !== "round" || l.touches > 1);
  const pick = (side: "below" | "above"): Pocket | null => {
    const lows = side === "below";
    const flushed = flushedAt[side];
    const cands = levels.filter((l) => {
      if (l.side !== (lows ? "low" : "high")) return false;
      if (Math.abs(mark - l.px) > POCKET_REACH_ATR1D * atr1d) return false;
      if (flushed != null && Math.abs(l.px - flushed) <= FLUSHED_TOL_ATR1D * atr1d) return false;
      if (flushed != null && (lows ? l.px >= flushed : l.px <= flushed)) return false;
      const since = formedBy(l, now);
      const after = bars1h.filter((b) => b.t >= since && b.t < now);
      return !after.some((b) => (lows ? b.l < l.px : b.h > l.px));
    });
    const best = cands.sort((a, b) => PRIORITY[b.source] - PRIORITY[a.source] || b.touches - a.touches || Math.abs(mark - a.px) - Math.abs(mark - b.px))[0];
    return best ? { px: best.px, side, key: best.key, touches: best.touches, distAtr1d: Math.abs(mark - best.px) / atr1d, sources: ["price levels (modelled)"], confirmed: false } : null;
  };
  return { below: pick("below"), above: pick("above"), atr1d };
}

/** Cross-check a pocket against a second source's cluster. Returns the pocket with that source added when they agree,
 * or the second source's cluster as its own unconfirmed pocket when there was none and it lies within reach. */
export function crossCheck(p: Pocket | null, cluster: { priceLo: number; priceHi: number } | null | undefined, mark: number, atr1d: number | null, side: "below" | "above", label: string): Pocket | null {
  if (!cluster || !atr1d) return p;
  const mid = (cluster.priceLo + cluster.priceHi) / 2;
  const tol = CONFIRM_TOL_ATR1D * atr1d;
  if (p) {
    const agrees = p.px >= cluster.priceLo - tol && p.px <= cluster.priceHi + tol;
    return agrees ? { ...p, sources: [...p.sources, label], confirmed: true } : p;
  }
  const onSide = side === "below" ? mid < mark : mid > mark;
  if (!onSide || Math.abs(mark - mid) > POCKET_REACH_ATR1D * atr1d) return null;
  return { px: mid, side, key: "liq cluster", touches: 1, distAtr1d: Math.abs(mark - mid) / atr1d, sources: [label], confirmed: false };
}

export type EntryGate = {
  side: "long" | "short";
  /** The unswept pocket the trade would sit on (below a long, above a short), if any. */
  pocket: Pocket | null;
  inPocket: boolean;
  flush: boolean;
  reset: boolean;
  reclaim: boolean;
  /** No pocket in the way and flush, reset and reclaim all seen. */
  ok: boolean;
  /** What is missing, one short line each. */
  missing: string[];
};

const fmt = (x: number) => (x >= 1000 ? x.toLocaleString("en-US", { maximumFractionDigits: 0 }) : x >= 1 ? String(Number(x.toFixed(3))) : x.toPrecision(4));

export function pocketText(p: Pocket): string {
  return `${p.side === "below" ? "long" : "short"} pocket at ${fmt(p.px)} (${p.key}, ${p.distAtr1d.toFixed(2)} ATR(1d) away; ${p.confirmed ? `confirmed by ${p.sources.join(" + ")}` : `single source: ${p.sources.join(", ")}`})`;
}

/** The gate for a trade on `side` with these features. */
export function entryGate(side: "long" | "short", f: Features): EntryGate {
  const long = side === "long";
  const pocket = (long ? f.pockets?.below : f.pockets?.above) ?? null;
  const missing: string[] = [];
  const inPocket = pocket != null;
  if (pocket) missing.push(`unswept ${pocketText(pocket)}: wait for the sweep or put the order beyond it`);
  else if (f.pockets === undefined) missing.push("pocket read unavailable");

  const sw = f.sweep && f.sweep.side === (long ? "low" : "high") ? f.sweep : null;
  const flush = sw != null;
  if (!flush) missing.push(`no flush: the last closed 4h/1d bar did not sweep a ${long ? "low" : "high"} and close back`);

  const oi = [f.oiChg4h, f.oiChg24h].filter((x): x is number => x != null);
  const oiDrop = oi.length ? Math.min(...oi) : null;
  const fundOk = long ? f.fundingApr <= RESET_LONG_MAX_FUNDING_APR : f.fundingApr >= RESET_SHORT_MIN_FUNDING_APR;
  const reset = oiDrop != null && oiDrop <= -RESET_OI_DROP && fundOk;
  if (!reset) {
    const bits: string[] = [];
    if (oiDrop == null) bits.push("OI change unknown");
    else if (oiDrop > -RESET_OI_DROP) bits.push(`OI ${(oiDrop * 100).toFixed(1)}%, needs −${RESET_OI_DROP * 100}%`);
    if (!fundOk) bits.push(`funding ${f.fundingApr.toFixed(0)}% APR, needs ${long ? `≤ ${RESET_LONG_MAX_FUNDING_APR}` : `≥ ${RESET_SHORT_MIN_FUNDING_APR}`}`);
    missing.push(`no reset (${bits.join(", ")})`);
  }

  let reclaim = false;
  if (sw) {
    const lvl = sw.level.px;
    const c = f.close1h;
    reclaim = c != null && (long ? c > lvl && f.mark > lvl : c < lvl && f.mark < lvl);
    if (!reclaim) missing.push(`no reclaim: needs a 1h close and price ${long ? "back above" : "back below"} ${fmt(lvl)}`);
  } else missing.push("no reclaim (nothing swept)");

  return { side, pocket, inPocket, flush, reset, reclaim, ok: !inPocket && flush && reset && reclaim && f.pockets !== undefined, missing };
}
