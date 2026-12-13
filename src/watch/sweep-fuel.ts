// What a level sweep took out, attached to the level_sweep event's facts (docs/radar-watch.md, docs/stops.md). Ported
// from hypertrade PR #190 (routine/liquidity.ts clearedLiquidity, platform/sweepLoop.ts sweepAlert facts and
// oiChangeOverBar, platform/bookDepth.ts sigFigsFor and bookWalls, the bookFromL2 part of platform/costs.ts).
//
//   clearedLiqUsd  measured liquidation notional (crawled positions, liq_snapshots) between the level and the wick,
//                  from the newest snapshot taken at or before the bar's open: after the bar those positions are gone
//   stopsUsd       resting stops of the polled wallets in the same zone (snapshots), from the snapshot before the bar
//   coverage       each map's tracked notional over both sides of OI: the sums above are lower bounds by that ratio
//   oiChgPct       Hyperliquid OI in coins over the sweep bar, from the watch's own samples
//   walls          book levels near the swept level from one l2Book read (weight 2), made only when a sweep fires
//
// Facts only: none of them gates or ranks the event. Null is unknown (no snapshot, coin not crawled, no coverage, book
// not read), never 0. The pure parts take their inputs; attachSweepFuel takes the store read and the fetch injected.
import { postJson } from "../http.ts";
import { src, type Src } from "../provenance.ts";
import { hlUrl } from "../sources/hyperliquid.ts";
import type { LiqSnapshot, Snapshot } from "../stops/store.ts";
import { parseTimeframe } from "../timeframe.ts";
import type { SweepRead } from "../levels.ts";
import type { OiPoint } from "../types.ts";
import type { Cell } from "./clusters.ts";
import type { RadarEvent } from "./types.ts";

const MIN = 60_000;
/**
 * Timeframes, never minutes in code.
 * - maxSnapAge: a snapshot older than this before the bar's open is not "the map before the bar" (the stops loop maps
 *   every STOPS_EVERY, 15m by default).
 * - oiTolerance: an OI sample counts for a bar edge when it is at most this much before it (the watch samples every tick).
 */
export const SWEEP_FUEL = { maxSnapAge: "1h", oiTolerance: "30m" } as const;
const tfMs = (tf: string) => (parseTimeframe(tf) ?? 60) * MIN;

/** src/stops/crawl.ts coverage, repeated here because crawl.ts imports zod and the watch image installs no packages:
 * tracked notional over both sides of OI (2 × OI × mark), capped at 1; null without OI. */
const coverage = (trackedUsd: number, oiCoins: number, mark: number): number | null => {
  const both = 2 * oiCoins * mark;
  return both > 0 ? Math.min(1, trackedUsd / both) : null;
};

const r2 = (x: number) => Math.round(x * 100) / 100;
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

/** Notional of one side's cells inside [lo, hi]; a cell partly inside counts in proportion to the overlap. */
export function zoneUsd(cells: Cell[], key: "longUsd" | "shortUsd", lo: number, hi: number): number {
  let usd = 0;
  for (const c of cells) {
    const overlap = Math.min(hi, c.priceHi) - Math.max(lo, c.priceLo);
    if (overlap > 0 && c.priceHi > c.priceLo) usd += (c[key] * overlap) / (c.priceHi - c.priceLo);
  }
  return usd;
}

/** The zone a sweep cleared: wick low to level for a low sweep (longs' side), level to wick high for a high sweep (shorts'). */
export function sweepZone(s: Pick<SweepRead, "side" | "level" | "extreme">): { lo: number; hi: number; key: "longUsd" | "shortUsd" } {
  return s.side === "low" ? { lo: s.extreme, hi: s.level.px, key: "longUsd" } : { lo: s.level.px, hi: s.extreme, key: "shortUsd" };
}

/** The newest snapshot taken at or before `t` and no older than maxSnapAge before it; null otherwise. */
export function snapBefore<T extends { ts: number }>(snaps: T[], t: number, maxAgeMs = tfMs(SWEEP_FUEL.maxSnapAge)): T | null {
  let best: T | null = null;
  for (const s of snaps) if (s.ts <= t && s.ts >= t - maxAgeMs && (!best || s.ts > best.ts)) best = s;
  return best;
}

export interface ClearedLiquidity {
  /** Measured liquidation notional between the level and the wick. Null = unknown (no snapshot or no coverage). */
  clearedLiqUsd: number | null;
  /** clearedLiqUsd over that side's measured notional in the snapshot (±15% of its mark). */
  shareOfSide: number | null;
  /** Resting stops of the polled wallets in the zone (long stops for a low sweep, short stops for a high one). */
  stopsUsd: number | null;
  coverage: { liq: number | null; stops: number | null };
  /** When each snapshot was taken. */
  liqAt: string | null;
  stopsAt: string | null;
  zone: { lo: number; hi: number };
  src: Src[];
  /** Why a figure is null, when one is. */
  notes: string[];
}

/**
 * hypertrade's clearedLiquidity on tradespace's maps. `liq` and `stops` are the snapshots before the bar (snapBefore);
 * a sum is given only with a coverage ratio (both sides of OI known), so a missing denominator reads as unknown.
 */
export function clearedLiquidity(i: { sweep: Pick<SweepRead, "side" | "level" | "extreme" | "t">; liq: LiqSnapshot | null; stops: Snapshot | null }): ClearedLiquidity {
  const z = sweepZone(i.sweep);
  const notes: string[] = [];
  const out: ClearedLiquidity = { clearedLiqUsd: null, shareOfSide: null, stopsUsd: null, coverage: { liq: null, stops: null }, liqAt: null, stopsAt: null, zone: { lo: z.lo, hi: z.hi }, src: [], notes };
  const side = z.key === "longUsd" ? "long" : "short";
  if (i.liq) {
    const cov = coverage(i.liq.trackedUsd, i.liq.oi, i.liq.mark);
    out.liqAt = new Date(i.liq.ts).toISOString();
    out.coverage.liq = cov == null ? null : r4(cov);
    if (cov == null) notes.push("liquidation map has no OI to measure coverage against");
    else {
      const cleared = zoneUsd(i.liq.cells, z.key, z.lo, z.hi);
      const total = i.liq.cells.reduce((a, c) => a + c[z.key], 0);
      out.clearedLiqUsd = Math.round(cleared);
      out.shareOfSide = total > 0 ? r2(cleared / total) : null;
      out.src.push(src(`${side} liquidation notional ${z.lo}-${z.hi} (measured liq map, crawled positions, coverage ${out.coverage.liq})`, "hyperliquid", i.liq.ts, out.clearedLiqUsd));
    }
  } else notes.push(`no liquidation map within ${SWEEP_FUEL.maxSnapAge} before the bar`);
  if (i.stops) {
    const cov = coverage(i.stops.stopWalletsUsd, i.stops.oi, i.stops.mark);
    out.stopsAt = new Date(i.stops.ts).toISOString();
    out.coverage.stops = cov == null ? null : r4(cov);
    if (cov == null) notes.push("stop map has no OI to measure coverage against");
    else {
      out.stopsUsd = Math.round(zoneUsd(i.stops.cells, z.key, z.lo, z.hi));
      out.src.push(src(`${side} stops ${z.lo}-${z.hi} (stop map, frontendOpenOrders of the polled wallets, coverage ${out.coverage.stops})`, "hyperliquid", i.stops.ts, out.stopsUsd));
    }
  } else notes.push(`no stop map within ${SWEEP_FUEL.maxSnapAge} before the bar`);
  return out;
}

/**
 * hypertrade's oiChangeOverBar on the watch's own Hyperliquid OI samples (coins): the last sample at or before the bar's
 * open to the last one at or before its close, each within oiTolerance. %; null when the samples do not cover both edges.
 */
export function oiChangeOverBar(samples: OiPoint[], bar: { t: number; spanMs: number }, tolMs = tfMs(SWEEP_FUEL.oiTolerance)): { pct: number; from: OiPoint; to: OiPoint } | null {
  const at = (edge: number) => {
    let best: OiPoint | null = null;
    for (const p of samples) if (p.t <= edge && p.t >= edge - tolMs && p.oi > 0 && (!best || p.t > best.t)) best = p;
    return best;
  };
  const from = at(bar.t);
  const to = at(bar.t + bar.spanMs);
  if (!from || !to || to.t <= from.t) return null;
  return { pct: Math.round((to.oi / from.oi - 1) * 1000) / 10, from, to };
}

// ---- Book walls (hypertrade platform/bookDepth.ts, costs.ts bookFromL2). A wall is a snapshot and can be pulled the
// next second: context, never a condition.

export type BookLevel = { px: number; sz: number };
/** bids best (highest) first, asks best (lowest) first, as Hyperliquid returns them. */
export type Book = { bids: BookLevel[]; asks: BookLevel[] };

const clean = (rows: BookLevel[]) => rows.filter((l) => Number.isFinite(l.px) && Number.isFinite(l.sz) && l.px > 0 && l.sz > 0);

/** A raw l2Book payload ({levels: [bids, asks]} of {px, sz} strings). Null when a side is empty or the book is crossed. */
export function bookFromL2(raw: unknown): Book | null {
  const lv = (raw as { levels?: unknown } | null)?.levels;
  if (!Array.isArray(lv) || lv.length < 2 || !Array.isArray(lv[0]) || !Array.isArray(lv[1])) return null;
  const side = (rows: Array<{ px?: unknown; sz?: unknown }>) => clean(rows.map((r) => ({ px: Number(r?.px), sz: Number(r?.sz) })));
  const book = { bids: side(lv[0]), asks: side(lv[1]) };
  const bid = Math.max(...book.bids.map((l) => l.px));
  const ask = Math.min(...book.asks.map((l) => l.px));
  return Number.isFinite(bid) && Number.isFinite(ask) && ask > bid ? book : null;
}

/** Hyperliquid's l2Book returns 20 levels a side; nSigFigs 2-5 aggregates them. */
const BOOK_LEVELS = 20;
const SIG_FIGS = [5, 4, 3, 2] as const;
export const WALL = {
  /** Book half-width the aggregation aims to cover, in ATR. */
  coverAtr: 2,
  /** A level this many times the median level's USD is a wall. */
  multiple: 3,
  /** A wall this close to the level, in ATR, is listed. */
  nearAtr: 0.25,
} as const;

/** Aggregation step of nSigFigs `n` at `px`: one unit in the n-th significant figure. */
export const sigStep = (px: number, n: number) => 10 ** (Math.floor(Math.log10(px)) - n + 1);

/** The finest nSigFigs whose 20 levels a side still span coverAtr × ATR; 2 (the coarsest) when none does. */
export function sigFigsFor(px: number, atr: number): (typeof SIG_FIGS)[number] {
  for (const n of SIG_FIGS) if (BOOK_LEVELS * sigStep(px, n) >= WALL.coverAtr * atr) return n;
  return 2;
}

export interface BookWall {
  side: "bid" | "ask";
  px: number;
  usd: number;
  /** usd over the median level's usd (both sides). */
  multiple: number;
  /** |px − level| in ATR. */
  distAtr: number;
}

/** Book levels of at least WALL.multiple × the median level (USD, both sides) within WALL.nearAtr × ATR of `levelPx`. Largest first. */
export function bookWalls(book: Book, levelPx: number, atr: number): BookWall[] {
  if (!(atr > 0)) return [];
  const rows = [...clean(book.bids).map((l) => ({ side: "bid" as const, px: l.px, usd: l.px * l.sz })), ...clean(book.asks).map((l) => ({ side: "ask" as const, px: l.px, usd: l.px * l.sz }))];
  if (rows.length < 5) return [];
  const sorted = rows.map((r) => r.usd).sort((a, b) => a - b);
  const median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2]! : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
  if (!(median > 0)) return [];
  const out: BookWall[] = [];
  for (const r of rows) {
    const d = Math.abs(r.px - levelPx) / atr;
    if (r.usd >= WALL.multiple * median && d <= WALL.nearAtr) out.push({ side: r.side, px: r.px, usd: Math.round(r.usd), multiple: r2(r.usd / median), distAtr: r2(d) });
  }
  return out.sort((a, b) => b.usd - a.usd);
}

// ---- Wiring

/** The stop and liquidation snapshots of `coin` taken at or before `t` (newest first is fine), or null when the coin is
 * not crawled in this process. Read from the stops loop's SQLite file (src/server/main.ts), never the shared store. */
export type SweepSnapshots = (coin: string, t: number) => { liq: LiqSnapshot[]; stops: Snapshot[] } | null;
/** One l2Book read (weight 2): the raw payload. */
export type L2Book = (coin: string, nSigFigs: number) => Promise<unknown>;

export const hlL2Book: L2Book = (coin, nSigFigs) => postJson<unknown>(hlUrl(), { type: "l2Book", coin, nSigFigs });

export interface SweepFuel extends Omit<ClearedLiquidity, "src" | "notes"> {
  /** OI in coins over the sweep bar, %; null when the watch's samples do not cover both edges. */
  oiChgPct: number | null;
  /** Book walls near the swept level, read when the event fired (largest first; [] = read, none). Null = not read. */
  walls: BookWall[] | null;
  /** The aggregation the book was read at. */
  bookSigFigs: number | null;
  /** Which maps the dollar figures come from. */
  fuelSource: string;
  /** The readings behind every figure above. */
  fuelSrc: Src[];
  /** Why a figure is null, when one is. */
  fuelNotes: string[];
}

const usd = (x: number) => (x >= 1e6 ? `$${(x / 1e6).toFixed(1)}M` : x >= 1e3 ? `$${Math.round(x / 1e3)}k` : `$${Math.round(x)}`);
const pctOf = (x: number | null) => (x == null ? "n/a" : `${Math.round(x * 1000) / 10}%`);

/** The one-line tail added to the event text: only the figures that are known. */
export function fuelLine(f: SweepFuel): string {
  const parts: string[] = [];
  if (f.clearedLiqUsd != null) parts.push(`${usd(f.clearedLiqUsd)} measured liquidations in the zone (coverage ${pctOf(f.coverage.liq)})`);
  if (f.stopsUsd != null) parts.push(`${usd(f.stopsUsd)} resting stops (coverage ${pctOf(f.coverage.stops)})`);
  if (f.oiChgPct != null) parts.push(`OI ${f.oiChgPct > 0 ? "+" : ""}${f.oiChgPct.toFixed(1)}% over the bar`);
  if (f.walls?.length) parts.push(`${f.walls[0]!.side} wall ${usd(f.walls[0]!.usd)} at ${f.walls[0]!.px} (${f.walls[0]!.multiple}x median)`);
  return parts.join("; ");
}

/**
 * Adds the sweep's fuel to each level_sweep event in `events` (the ones that fired this tick, after dedupe), in place of
 * nothing: other events pass through unchanged. One store read and at most one l2Book call per level_sweep event.
 * `hlName` maps the event's symbol to its Hyperliquid name; `oi` gives the watch's OI samples for a symbol.
 */
export async function attachSweepFuel(
  events: RadarEvent[],
  d: { snapshots?: SweepSnapshots | null; l2Book?: L2Book | null; oi: (coin: string) => OiPoint[]; hlName?: (coin: string) => string; now: number },
): Promise<RadarEvent[]> {
  if (!events.some((e) => e.kind === "level_sweep")) return events;
  const name = d.hlName ?? ((c: string) => c);
  return Promise.all(
    events.map(async (e) => {
      const s = e.kind === "level_sweep" ? (e.facts.sweep as SweepRead | undefined) : undefined;
      if (!s || !(s.level?.px > 0) || !(s.extreme > 0)) return e;
      const coin = name(e.coin);
      let snaps: ReturnType<SweepSnapshots> = null;
      let storeNote: string | null = null;
      try {
        snaps = d.snapshots ? d.snapshots(coin, s.t) : null;
        if (!d.snapshots) storeNote = "no stop map in this process";
        else if (!snaps) storeNote = `${coin} is not crawled by the stops loop`;
      } catch (err) {
        storeNote = `stop map read failed: ${err instanceof Error ? err.message : err}`;
      }
      const cleared = clearedLiquidity({ sweep: s, liq: snaps ? snapBefore(snaps.liq, s.t) : null, stops: snaps ? snapBefore(snaps.stops, s.t) : null });
      if (storeNote) cleared.notes.splice(0, cleared.notes.length, storeNote);
      const oi = oiChangeOverBar(d.oi(e.coin), s);
      if (oi) cleared.src.push(src("Hyperliquid OI in coins at the bar's open (metaAndAssetCtxs, watch sample)", "hyperliquid", oi.from.t, oi.from.oi), src("Hyperliquid OI in coins at the bar's close (metaAndAssetCtxs, watch sample)", "hyperliquid", oi.to.t, oi.to.oi));
      else cleared.notes.push("OI samples do not cover the bar");
      let walls: BookWall[] | null = null;
      let bookSigFigs: number | null = null;
      if (d.l2Book && s.atr > 0) {
        bookSigFigs = sigFigsFor(s.level.px, s.atr);
        try {
          const book = bookFromL2(await d.l2Book(coin, bookSigFigs));
          if (book) {
            walls = bookWalls(book, s.level.px, s.atr);
            cleared.src.push(src(`l2Book nSigFigs ${bookSigFigs}: walls within ${WALL.nearAtr} ATR of ${s.level.px}`, "hyperliquid", d.now, walls.length));
          } else cleared.notes.push("l2Book answer empty or crossed");
        } catch (err) {
          cleared.notes.push(`l2Book failed: ${err instanceof Error ? err.message : err}`);
        }
      }
      const { src: fuelSrc, notes: fuelNotes, ...figures } = cleared;
      const fuel: SweepFuel = {
        ...figures,
        oiChgPct: oi?.pct ?? null,
        walls,
        bookSigFigs: walls ? bookSigFigs : null,
        fuelSource: "Hyperliquid only: crawled positions' liquidation prices (liq_snapshots) and polled wallets' reduce-only stops (snapshots), a sample; read with coverage",
        fuelSrc,
        fuelNotes,
      };
      const tail = fuelLine(fuel);
      return { ...e, text: tail ? `${e.text}; ${tail}` : e.text, facts: { ...e.facts, ...fuel } };
    }),
  );
}
