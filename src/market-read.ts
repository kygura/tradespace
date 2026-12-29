// One read of the market around a price, for every action on an order or a stop: opening, moving, trailing, tightening,
// reducing, closing, withdrawing. All of them ask here, so none decides on less than the others.
//
//   zones    where forced flow rests: liquidation clusters (the measured map when it is fresh and covers enough, else the
//            watch's map), resting-stop clusters the crawler has seen, and the obvious levels where stops pool. A long's
//            sit below the price, a short's above. Read from the store each time; no level is written in code.
//   crowd    who is crowded and whether they are being forced out; dated events that press a side.
//   gaps     what was missing or too old, in words, for the record. A missing map never blocks an action.
//
// A stop inside a zone, or just in front of or behind it, is hit by the run into the zone itself. `clearOf` gives the
// price past its far side. Where an account limit needs a tighter stop than that, the limit wins (src/guard).
import { FORCED_MAX_AGE_DEFAULT_MIN, type StopAtCluster } from "./gates.ts";
import type { Kv } from "./journal/store.ts";
import { parseTimeframe, tfEnv } from "./timeframe.ts";
import type { Bar } from "./types.ts";
import { bucketBounds, bucketIndex, BUCKET_BPS } from "./watch/clusters.ts";
import { DEFAULT_FORCED, type ForcedFlow } from "./watch/forced.ts";
import { readForcedMap, type ForcedMap } from "./watch/forced-store.ts";
import type { Cluster, MeasuredLiq } from "./watch/types.ts";

type Side = "long" | "short";
/** `liq` only on a liquidation cluster: its size, and whether the crawl measured it or the watch estimated it. */
export type Zone = { lo: number; hi: number; name: string; liq?: { usd: number | null; measured: boolean; at: string } };
export type MarketRead = {
  coin: string;
  mark: number | null;
  /** By the side that is forced out there, nearest to the price first. */
  zones: Record<Side, Zone[]>;
  crowd: string | null;
  events: string[];
  gaps: string[];
};
/** What of `stops:latest` is read here (src/stops/loop.ts writes it; not imported, it needs SQLite and this runs on the web too). */
type StopsLatest = { liq?: MeasuredLiq[]; coins: Array<Pick<MeasuredLiq, "coin" | "at" | "long" | "short" | "biggestLong" | "biggestShort">> };
export type Maps = { forced: ForcedMap | null; stops: StopsLatest | null; failed: string[] };

/** Room kept from a zone's edge, as a share of the trade's own ATR. Without an ATR: one cell of the cluster grid. */
export const EDGE_ATR = 0.1;
export const edgeOf = (px: number, atr: number | null | undefined) => (atr != null && atr > 0 ? EDGE_ATR * atr : (px * BUCKET_BPS) / 1e4);

const px = (x: number) => String(Number(x.toPrecision(6)));
const usd = (x: number) => (x >= 1e9 ? `$${(x / 1e9).toFixed(1)}B` : x >= 1e6 ? `$${(x / 1e6).toFixed(1)}M` : `$${Math.round(x / 1e3)}K`);
const span = (lo: number, hi: number) => (lo === hi ? px(lo) : `${px(lo)}-${px(hi)}`);
const old = (at: string, now: number, maxMin: number): string | null => {
  const min = (now - Date.parse(at)) / 60_000;
  return !Number.isFinite(min) ? "has no time" : min > maxMin ? `is ${Math.round(min)}m old (over ${maxMin}m)` : null;
};

/** Both maps from the store. A read that fails is a gap, never an error. */
export async function loadMaps(kv: Kv | null): Promise<Maps> {
  const failed: string[] = [];
  const [forced, stops] = await Promise.all([
    kv ? readForcedMap(kv).catch(() => (failed.push("the watch's map could not be read"), null)) : null,
    kv ? (kv.get("stops:latest") as Promise<StopsLatest | null>).catch(() => (failed.push("the stop and liquidation crawl could not be read"), null)) : null,
  ]);
  return { forced, stops, failed };
}

/** The read of one coin from the maps, at the price now. Pure. A document it cannot make sense of is a gap too. */
export function marketRead(maps: Maps, coin: string, mark: number | null, now: number, maxAgeMin = FORCED_MAX_AGE_DEFAULT_MIN): MarketRead {
  try {
    return readOf(maps, coin, mark, now, maxAgeMin);
  } catch {
    return { coin, mark, zones: { long: [], short: [] }, crowd: null, events: [], gaps: [...maps.failed, "the maps could not be understood"] };
  }
}
function readOf(maps: Maps, coin: string, mark: number | null, now: number, maxAgeMin: number): MarketRead {
  const same = (x: string) => x.toUpperCase() === coin.toUpperCase();
  const gaps = [...maps.failed];
  const zones: MarketRead["zones"] = { long: [], short: [] };
  const add = (side: Side, lo: number, hi: number, name: string, liq?: Zone["liq"]) => {
    if (!(lo > 0) || !(hi >= lo) || zones[side].some((z) => z.lo === lo && z.hi === hi)) return;
    // Price has gone right through it: whatever rested there is done.
    if (mark != null && (side === "long" ? lo >= mark : hi <= mark)) return;
    zones[side].push({ lo, hi, name, ...(liq ? { liq } : {}) });
  };

  // The watch's map, when it is young enough.
  const key = Object.keys(maps.forced?.coins ?? {}).find(same);
  let f: ForcedFlow | null = key ? maps.forced!.coins[key]! : null;
  let noWatch: string | null = null;
  if (!f) noWatch = "the watch has no map of it";
  else {
    const late = old(f.at, now, maxAgeMin);
    if (late) [f, noWatch] = [null, `the watch's map ${late}`];
  }

  // Liquidations: measured first, else the watch's.
  const liq = maps.stops?.liq?.find((x) => same(x.coin)) ?? null;
  const crawlMax = parseTimeframe(DEFAULT_FORCED.liqMeasuredMaxAge)!;
  const noMeasured = !liq ? "no measured liquidation map" : old(liq.at, now, crawlMax) ? `the measured liquidation map ${old(liq.at, now, crawlMax)}` : (liq.coverage ?? 0) < DEFAULT_FORCED.liqMeasuredMinCoverage ? "the measured liquidation map covers too little" : null;
  const cells = (c: Array<[Cluster | null, Side]>, what: string, crawledAt?: string) => {
    for (const [x, side] of c) if (x) add(side, x.priceLo, x.priceHi, `${side} ${what} ${span(x.priceLo, x.priceHi)} (${usd(x.notionalUsd)})`, crawledAt ? { usd: x.notionalUsd, measured: true, at: crawledAt } : undefined);
  };
  if (liq && !noMeasured) cells([[liq.long, "long"], [liq.biggestLong, "long"], [liq.short, "short"], [liq.biggestShort, "short"]], "liquidations", liq.at);
  else if (f) {
    for (const p of f.pressure) {
      if (p.kind !== "liq_cluster" || p.level == null) continue;
      // The map keeps a cluster's middle; its edges are those of its cell.
      const b = bucketBounds(bucketIndex(p.level));
      add(p.side, b.priceLo, b.priceHi, `${p.side} liquidations ${span(b.priceLo, b.priceHi)}${p.sizeUsd ? ` (${usd(p.sizeUsd)}${/measured/.test(p.note) ? "" : ", estimated"})` : ""}`, { usd: p.sizeUsd ?? null, measured: /\bmeasured\b/.test(p.note), at: f.at });
    }
  }
  if (noWatch) gaps.push(noWatch);
  if (noMeasured && !f) gaps.push(noMeasured);

  // Resting stops the crawler has seen, and the obvious levels.
  const st = maps.stops?.coins?.find((x) => same(x.coin)) ?? null;
  const lateStops = st ? old(st.at, now, crawlMax) : null;
  if (st && !lateStops) cells([[st.long, "long"], [st.biggestLong, "long"], [st.short, "short"], [st.biggestShort, "short"]], "stops");
  else gaps.push(st ? `the resting-stop map ${lateStops}` : "no resting-stop map");
  for (const p of f?.pressure ?? []) if (p.kind === "stop_pool" && p.level != null) add(p.side, p.level, p.level, p.note);

  zones.long.sort((a, b) => b.hi - a.hi);
  zones.short.sort((a, b) => a.lo - b.lo);
  return {
    coin,
    mark,
    zones,
    crowd: !f ? null : f.trappedSide === "none" ? "no side crowded" : `${f.trappedSide}s crowded${f.breaking ? " and being forced out" : ""}`,
    events: (f?.pressure ?? []).filter((p) => p.kind === "expiry" || p.kind === "unlock" || p.kind === "funding_cost").map((p) => p.note),
    gaps,
  };
}

/** The read of one coin, straight from the store. */
export async function readMarket(kv: Kv | null, coin: string, mark: number | null, now: number, maxAgeMin?: number): Promise<MarketRead> {
  return marketRead(await loadMaps(kv), coin, mark, now, maxAgeMin);
}

/** FORCED_MAX_AGE (a timeframe): how old the watch's map may be, in minutes. */
export const mapMaxAge = (env: Record<string, string | undefined>) => tfEnv(env, ["FORCED_MAX_AGE"], FORCED_MAX_AGE_DEFAULT_MIN, 15, 1440);

const within = (z: Zone, at: number, edge: number) => at > z.lo - edge * (1 - 1e-9) && at < z.hi + edge * (1 - 1e-9);
/** The zone a price of this side's trade (its stop, or its entry) sits in or within `edge` of; null when clear. */
export const zoneAt = (r: MarketRead | null | undefined, side: Side, at: number, edge: number): Zone | null =>
  r?.zones[side].find((z) => within(z, at, edge)) ?? null;

/** The nearest price away from the market that is clear of every zone, and the zones it had to pass. */
export function clearOf(r: MarketRead | null | undefined, side: Side, at: number, edge: number): { px: number; past: Zone[] } {
  const past: Zone[] = [];
  let to = at;
  for (let z = zoneAt(r, side, to, edge); z; z = zoneAt(r, side, to, edge)) {
    past.push(z);
    to = side === "long" ? z.lo - edge : z.hi + edge;
  }
  return { px: to, past };
}

/** A new entry whose stop sits at a cluster read now: which one, in words with the clear price, and whether the trade's own
 * `claim` is about that cluster. Null when the stop is clear, or no map says otherwise. */
export function stopAtCluster(r: MarketRead | null | undefined, side: Side, stop: number, atr: number | null | undefined, claim?: StopAtCluster | null): { kept: boolean; words: string } | null {
  const edge = edgeOf(stop, atr);
  const first = zoneAt(r, side, stop, edge);
  if (!first) return null;
  const named = claim ? r!.zones[side].find((z) => within(z, stop, edge) && within(z, claim.at, edge)) : undefined;
  if (named) return { kept: true, words: `the stop ${px(stop)} sits at ${named.name} on purpose: ${claim!.why}` };
  return { kept: false, words: `the stop ${px(stop)} sits at ${first.name}: clear of it is ${side === "long" ? "under" : "over"} ${px(clearOf(r, side, stop, edge).px)}${claim ? `; stop_at_cluster names ${px(claim.at)}, which is not in that cluster` : ""}` };
}
/** What follows for accounts that do not refuse it themselves. */
export const AUTO_REFUSES = "an account on auto refuses this entry unless stop_at_cluster says why the stop stays there";

/** Share of a bar's range its wick must take for an entry on it to count as a sweep. */
const WICK_SHARE = 0.5;
/** Whether the entry filled on a wick price has not come back to: the bar it filled in ran through the entry, closed well
 * away from it, and no closed bar since has traded there. Null when that bar is not among `bars` (closed, oldest first). */
export function onWick(side: Side, entry: number, opened: number, bars: Bar[]): boolean | null {
  if (bars.length < 2) return null;
  const ms = bars[1]!.t - bars[0]!.t;
  const i = bars.findIndex((b) => b.t <= opened && opened < b.t + ms);
  if (i < 0) return null;
  const b = bars[i]!;
  const long = side === "long";
  const body = long ? Math.min(b.o, b.c) : Math.max(b.o, b.c);
  const wick = long ? body - b.l : b.h - body;
  if (!(b.h > b.l) || wick < WICK_SHARE * (b.h - b.l) || (long ? entry >= body : entry <= body)) return false;
  return bars.slice(i + 1).every((x) => (long ? x.l > entry : x.h < entry));
}

/** The read in one line, for the record of an action on a trade of this side. `stop`: where its stop goes or stands. */
export function marketLine(r: MarketRead, side: Side, o: { stop?: number | null; atr?: number | null } = {}): string {
  const z = o.stop != null ? zoneAt(r, side, o.stop, edgeOf(o.stop, o.atr)) : null;
  const near = r.zones[side][0];
  return [
    ...(z ? [`stop ${px(o.stop!)} sits at ${z.name}`] : []),
    ...(near && near !== z ? [`nearest: ${near.name}`] : []),
    ...(r.crowd ? [r.crowd] : []),
    ...r.events.slice(0, 2),
    ...(r.gaps.length ? [`not known: ${r.gaps.join(", ")}`] : []),
  ].join("; ");
}

/** The read when the side is not known (a withdrawn order): the crowd, what is dated, and what is missing. */
export const marketWords = (r: MarketRead): string => [...(r.crowd ? [r.crowd] : []), ...r.events.slice(0, 2), ...(r.gaps.length ? [`not known: ${r.gaps.join(", ")}`] : [])].join("; ");
