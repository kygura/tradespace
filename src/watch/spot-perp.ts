// Spot-led vs perp-led flow: hypertrade's spot_led / perp_led flow detectors (src/server/intel/flows.ts, the sum
// metrics of intel/windows.ts) on OKX's public 1h candles. Hypertrade read spot volume from Coinalyze; the watch has no
// key there, so both legs come from OKX: the spot pair (BTC-USDT) and the USDT swap (BTC-USDT-SWAP), quote volume.
//
//   volume z6h   the last 6 closed hours' quote volume summed, as log(1 + USD), against the non-overlapping 6h sums
//                of the 7 days before it: (x − median) / max(0.5, MAD · 1.4826); ≥ 20 history windows, ≥ 5 of them
//                nonzero, every window all 6 hours (else z null)
//   gap          z6h(spot) − z6h(perp)
//   decision     price 6h |z| ≥ 2 and gap ≥ 1 → spot_led; gap ≤ −1 → perp_led; symmetric for up and down moves.
//                Any condition false → no flow; a condition unread and none false → `degraded` (unknown, never a
//                false negative), as hypertrade's flags.
//
// Fetched once an hour per coin (SpotPerpCache), nothing stored, no key, no Hyperliquid weight. A snapshot fact and a
// trap.ts input only: it fires nothing and gates nothing.
import type { Fetch } from "../http.ts";
import { okxCandles1h, type VolBar } from "../sources/okx.ts";
import { okxInst, okxSpotInst } from "../sources/symbols.ts";
import { median, robustSigma, round } from "../stats.ts";

const H = 3_600_000;
const DAY = 24 * H;
export const FLOW_SOURCE = "okx spot/swap 1h volume";
/** The window the flow is read over and the history its z is taken against. */
export const WINDOW_H = 6;
export const LOOKBACK_DAYS = 7;
/** hypertrade's 6h minimum (LOOKBACK["6h"].min) and its sum-metric rules (SUM_FLOOR, MIN_NONZERO_SUMS). */
export const MIN_HISTORY = 20;
const SUM_FLOOR = 0.5;
const MIN_NONZERO = 5;
/** The decision's cuts (hypertrade's). */
export const PRICE_Z_MIN = 2;
export const GAP_MIN = 1;

export type VolZ = { usd: number | null; z: number | null };

/** The 6h quote volume ending at the last closed hour and its robust z against the 7 days before it. Pure. */
export function volumeZ6h(bars: VolBar[] | null | undefined, now: number): VolZ {
  const out: VolZ = { usd: null, z: null };
  const vol = new Map((bars ?? []).filter((b) => b.t + H <= now).map((b) => [b.t, b.usd]));
  if (!vol.size) return out;
  const end = Math.max(...vol.keys()) + H;
  const sum = (to: number): number | null => {
    let s = 0;
    for (let t = to - WINDOW_H * H; t < to; t += H) {
      const v = vol.get(t);
      if (v == null) return null;
      s += v;
    }
    return s;
  };
  const cur = sum(end);
  if (cur == null) return out;
  out.usd = Math.round(cur);
  const hist: number[] = [];
  for (let to = end - WINDOW_H * H; to - WINDOW_H * H >= end - LOOKBACK_DAYS * DAY; to -= WINDOW_H * H) {
    const s = sum(to);
    if (s != null) hist.push(Math.log1p(s));
  }
  if (hist.length < MIN_HISTORY || hist.filter((x) => x > 0).length < MIN_NONZERO) return out;
  out.z = round((Math.log1p(cur) - median(hist)) / robustSigma(hist, SUM_FLOOR), 2);
  return out;
}

export type SpotPerpFlow = {
  /** The lead when no condition is false; null when the flow is quiet, or when a leg is unread and the gap too. */
  flow: "spot_led" | "perp_led" | null;
  /** A condition could not be read (a z short of history): the outcome is unknown, not quiet. */
  degraded: boolean;
  direction: "up" | "down" | null;
  priceZ6h: number | null;
  pricePct6h: number | null;
  spotZ6h: number | null;
  perpZ6h: number | null;
  gap: number | null;
  spotUsd6h: number | null;
  perpUsd6h: number | null;
  source: typeof FLOW_SOURCE;
  /** Where the price leg came from: the watch's own 1h bars. */
  priceSource: string;
  /** When OKX's candles were fetched (ISO). */
  at: string;
  note: string;
};

export type SpotPerpRaw = { spot: VolBar[] | null; perp: VolBar[] | null; at: string };

/** hypertrade's spot_led / perp_led conditions on the three z's: |price z6h| ≥ 2 and gap ≥ 1 (spot) or ≤ −1 (perp),
 * whichever way price moved. Any condition false → quiet; one unread and none false → degraded. Pure. */
export function decideFlow(priceZ: number | null, spotZ: number | null, perpZ: number | null): { flow: SpotPerpFlow["flow"]; degraded: boolean; quiet: boolean; gap: number | null; direction: SpotPerpFlow["direction"] } {
  const gap = spotZ == null || perpZ == null ? null : round(spotZ - perpZ, 2);
  const move = priceZ == null ? null : Math.abs(priceZ) >= PRICE_Z_MIN;
  const lead: SpotPerpFlow["flow"] | false = gap == null ? null : gap >= GAP_MIN ? "spot_led" : gap <= -GAP_MIN ? "perp_led" : false;
  const quiet = move === false || lead === false;
  return { flow: quiet || !lead ? null : lead, degraded: !quiet && (move == null || lead == null), quiet, gap, direction: priceZ == null || priceZ === 0 ? null : priceZ > 0 ? "up" : "down" };
}

const fmt = (x: number | null) => (x == null ? "n/a" : String(round(x, 2)));

/** The decision. Null when OKX lists only one of the two markets (hypertrade: no spot series → skipped). Pure. */
export function spotPerpFlow(raw: SpotPerpRaw | null | undefined, price: { z: number | null; pct: number | null }, now: number, priceSource = "hyperliquid 1h bars"): SpotPerpFlow | null {
  if (!raw?.spot?.length || !raw.perp?.length) return null;
  const spot = volumeZ6h(raw.spot, now);
  const perp = volumeZ6h(raw.perp, now);
  const { flow, degraded, gap, direction, quiet } = decideFlow(price.z, spot.z, perp.z);
  const what = flow === "spot_led" ? "spot volume ahead of perp volume" : flow === "perp_led" ? "perp volume ahead of spot volume" : quiet ? "no lead" : "unread";
  return {
    flow,
    degraded,
    direction,
    priceZ6h: price.z,
    pricePct6h: price.pct,
    spotZ6h: spot.z,
    perpZ6h: perp.z,
    gap,
    spotUsd6h: spot.usd,
    perpUsd6h: perp.usd,
    source: FLOW_SOURCE,
    priceSource,
    at: raw.at,
    note: `price 6h ${fmt(price.pct)}% (z ${fmt(price.z)}), volume z6h spot ${fmt(spot.z)} vs perp ${fmt(perp.z)} (gap ${fmt(gap)}): ${what}${degraded ? " (a leg unread)" : ""}`,
  };
}

/** What an event's facts carry: the lead and its numbers, only when there is a lead (degraded marked). */
export function spotPerpBrief(f: SpotPerpFlow | null | undefined): Pick<SpotPerpFlow, "flow" | "degraded" | "direction" | "priceZ6h" | "spotZ6h" | "perpZ6h" | "gap" | "source" | "at"> | null {
  if (!f?.flow) return null;
  const { flow, degraded, direction, priceZ6h, spotZ6h, perpZ6h, gap, source, at } = f;
  return { flow, degraded, direction, priceZ6h, spotZ6h, perpZ6h, gap, source, at };
}

/** OKX's spot and swap candles per coin, fetched at most once per UTC hour: a hit, or a market OKX does not list (null),
 * holds for the hour; a failed fetch is retried on the next tick. In memory only. */
export class SpotPerpCache {
  #byCoin = new Map<string, { hour: number; value: SpotPerpRaw }>();
  constructor(private fetchFn: Fetch = fetch) {}
  peek(coin: string, now: number): SpotPerpRaw | undefined {
    const hit = this.#byCoin.get(coin);
    return hit && hit.hour === Math.floor(now / H) ? hit.value : undefined;
  }
  /** The hour's candles for the coin; throws when OKX failed (not when it lists neither market). */
  async get(coin: string, now: number, fetchFn: Fetch = this.fetchFn): Promise<SpotPerpRaw> {
    const hit = this.peek(coin, now);
    if (hit) return hit;
    const [spot, perp] = await Promise.all([okxCandles1h(okxSpotInst(coin), fetchFn), okxCandles1h(okxInst(coin), fetchFn)]);
    const value = { spot, perp, at: new Date(now).toISOString() };
    this.#byCoin.set(coin, { hour: Math.floor(now / H), value });
    return value;
  }
}
